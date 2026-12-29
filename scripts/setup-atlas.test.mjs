import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, symlinkSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

function fixture(t) {
  if (process.platform !== 'linux' || Number(process.versions.node.split('.')[0]) < 24) {
    t.skip('Atlas runs on Linux or WSL with Node 24+');
    return;
  }
  const home = mkdtempSync(join(tmpdir(), 'atlas setup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const workspace = join(home, 'projects/agent-workspace');
  const root = join(home, 'projects/demo');
  const dir = join(home, '.config/road-map-journal/atlas');
  const bin = join(home, '.local/bin');
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  cpSync(join(import.meta.dirname, '../examples/board-example/board'), join(workspace, 'projects/demo/board'), { recursive: true });
  const env = { HOME: home, PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
  const run = (...args) => spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', timeout: 15000 });
  const setup = (...args) => run(join(import.meta.dirname, 'setup-atlas.mjs'), ...args);
  const plan = (...args) => {
    const result = setup(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const guide = (input, ...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'setup-atlas.mjs'), '--guide', ...args],
    { input, cwd: root, env, encoding: 'utf8', timeout: 10000 });
  const launch = (input, ...args) => spawnSync(join(import.meta.dirname, '../atlas'), args,
    { input, cwd: root, env, encoding: 'utf8', timeout: 15000 });
  const atlas = (...args) => launch('', ...args);
  return { home, dir, workspace, bin, run, setup, plan, root, guide, atlas, launch, env };
}

test('try uses the real routing decision without echoing or dispatching a request', t => {
  const f = fixture(t);
  if (!f) return;
  const preview = (...args) => {
    const r=f.atlas('try', ...args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.deepEqual(preview().cases.map(c=>c.mode), ['quick','action','persistent']);
  for (const [text,mode] of [['Покажи список задач','quick'],['Сохрани задачу «PrivateTitle» в журнале.','action'],
    ['Не меняй код и проверь оба проекта.','persistent'],['Есть ли способ улучшить режим?','chat'],
    ['Спасибо! Останови очередь.','action'],['Останови очередь и отключи уведомления.','persistent'],
    ['Исследуй ошибку, исправь её и проверь тестами до готового результата','persistent'],['Привет','chat']]) {
    const report=preview(text);
    assert.equal(report.mode,'preview');
    assert.equal(report.cases[0].mode,mode);
    assert.ok(report.cases[0].detail);
    assert(!JSON.stringify(report).includes(text));
    assert(!JSON.stringify(report).includes('PrivateTitle'));
  }
  for(const args of [['--apply'],[' '],['a','b'],['x'.repeat(5000)]]) assert.notEqual(f.atlas('try',...args).status,0);
  assert(!existsSync(f.dir));
  assert.deepEqual(readdirSync(f.bin),[]);
});

test('clients detects supported executables without invoking or reading their settings',t=>{
  const f=fixture(t);
  if (!f) return;
  const file=join(f.bin,'codex');
  writeFileSync(file,'#!/bin/sh\ntouch "$HOME/unexpected"\n',{mode:0o700});
  const result=f.atlas('clients','--json');
  assert.equal(result.status,0,result.stderr);
  const clients=JSON.parse(result.stdout).clients;
  assert.deepEqual(clients.map(c=>c.id).sort(),['claude','codex','dsh','hermes','mcp','openclaw']);
  assert.equal(clients.find(c=>c.id==='codex').installed,true);
  assert.equal(clients.find(c=>c.id==='codex').browser,'./atlas connect codex browser');
  assert.deepEqual(JSON.parse(f.atlas('clients').stdout).clients,clients);
  assert.notEqual(f.atlas('clients','--apply').status,0);
  assert(!existsSync(join(f.home,'unexpected')));
  assert(!existsSync(f.dir));
});

test('the owner browser readiness check neither installs nor changes the CLI exit code',t=>{
  const f=fixture(t);
  if (!f) return;
  const entry=pathToFileURL(join(import.meta.dirname,'atlas-browser.mjs')).href;
  const r=f.run('--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import { prepareBrowser } from ${JSON.stringify(entry)};
    const empty=await prepareBrowser();
    assert.equal(empty.ready,false);
    assert.ok(['install_required','linux_x64_bubblewrap_required'].includes(empty.reason));
    await assert.rejects(prepareBrowser('open'));
    await assert.rejects(prepareBrowser({action:'install'}));
    assert.equal(process.exitCode,undefined);
  `);
  assert.equal(r.status,0,r.stderr);
  assert(!existsSync(join(f.home,'.local/share/atlas')));
  assert(!existsSync(f.dir));
});

test('browser connection helps a new user and fails closed before touching the client', t=>{
  const f=fixture(t);
  if (!f) return;
  const r=f.atlas('connect','codex','browser');
  assert.equal(r.status,0,r.stderr);
  const report=JSON.parse(r.stdout);
  assert.equal(report.ready,false);
  assert.equal(report.next,report.reason==='install_required'?'./atlas browser install --mcp':'./atlas browser doctor --mcp');
  assert.equal(report.server,'atlas-browser');
  const doctor=f.atlas('browser','doctor','--mcp');
  assert.notEqual(doctor.status,0);
  assert.equal(JSON.parse(doctor.stdout).mcpReady,false);
  assert.notEqual(f.atlas('connect','codex','browser','--apply').status,0);
  assert(!existsSync(join(f.home,'.codex')));
  assert(!existsSync(join(f.home,'.local/share/atlas')));
  assert(!existsSync(f.dir));
});

test('standalone tools need no agent or board and can gain a role without reinstalling', t => {
  const f = fixture(t);
  if (!f) return;
  rmSync(f.workspace, { recursive: true });
  assert.equal(f.plan('tools').roadctl, 'install');
  assert.equal(JSON.parse(f.guide('0\nнет\n').stdout).mode, 'preview');
  assert.equal(existsSync(join(f.bin, 'roadctl')), false);
  assert.notEqual(f.setup('tools', '--host', 'cli', '--apply').status, 0);
  const result = f.guide('0\nда\n');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).source, 'off');
  assert(!existsSync(f.dir));
  assert(!existsSync(join(f.home, '.config/systemd/user')));
  const launcher = join(f.bin, 'roadctl');
  const before = statSync(launcher);
  assert.equal(f.plan('--doctor').profile, false);
  assert.equal(f.plan('tools', '--apply').roadctl, 'reuse');
  assert.equal(f.plan('assistant', '--apply').roadctl, 'reuse');
  assert.equal(statSync(launcher).ino, before.ino);
});

test('one project can serve a client before any role exists and keeps its binding afterwards', t => {
  const f = fixture(t);
  if (!f) return;
  const fail = (...args) => assert.notEqual(f.atlas(...args).status, 0);
  const ok = (...args) => {
    const result = f.atlas(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  fail('mcp', '--root', f.root, '--apply');
  ok('tools', '--apply');
  fail('mcp', '--root', f.root, '--project', 'demo');
  fail('mcp', '--root', f.bin);
  const plan = ok('mcp', '--root', '.');
  assert.equal(plan.standalone, true);
  assert.equal(plan.project, 'demo');
  assert(!existsSync(plan.directory));
  writeFileSync(join(f.bin, 'npm'), `#!/bin/sh
sdk=node_modules/@modelcontextprotocol/sdk
mkdir -p "$sdk/dist/esm/server"
touch "$sdk/dist/esm/server/index.js" "$sdk/dist/esm/server/stdio.js" "$sdk/dist/esm/types.js"
echo '{"version":"1.32.2"}' > "$sdk/package.json"
`, { mode: 0o700 });
  const apply = () => ok('mcp', '--root', '.', '--apply');
  assert.equal(apply().installation, 'install');
  assert.equal(apply().installation, 'reuse');
  assert.equal(ok('doctor').mcp, true);
  assert.equal(ok('doctor').profile, false);
  assert.equal(ok('connect', 'mcp').mcpServers['atlas-rmj'].command, plan.launcher);
  assert.deepEqual(ok('remove').paths, [plan.launcher, plan.directory]);
  const receipt = ok('connect', 'codex', '--apply').backup;
  assert.equal(dirname(receipt), join(f.home, '.local/share/atlas/connections'));
  assert.deepEqual(ok('clients').clients.find(v=>v.id==='codex').entries, ['atlas-rmj']);
  assert(!existsSync(f.dir));
  assert.equal(ok('doctor').ok, true);
  fail('remove');
  assert.equal(ok('assistant', '--root', '.', '--apply').source, 'off');
  assert.equal(ok('doctor').profile, true);
  assert.equal(ok('connect', 'codex')['action'], 'unchanged');
  assert.equal(ok('connect', 'codex', '--undo', '--apply').backup, receipt);
  assert.equal(existsSync(receipt), false);
  assert.equal(ok('clients').clients.find(v=>v.id==='codex').entries, undefined);
  assert.equal(apply().installation, 'reuse');
  assert.equal(ok('remove').paths.length, 3);
  const browser = join(f.home, '.local/share/atlas/browser');
  mkdirSync(browser, {recursive:true, mode:0o700});
  const file=join(browser,'node_modules/@modelcontextprotocol/sdk/package.json');
  writeFileSync(receipt, JSON.stringify({entries:{'atlas-browser':{}}}), {mode:0o600});
  const removal=ok('remove');
  assert.equal(removal.move.to,join(browser,'node_modules'));
  assert(!existsSync(file));
  assert(existsSync(removal.move.from));
  assert.deepEqual(ok('remove','--apply').move,removal.move);
  assert(!existsSync(removal.move.from));
  assert.equal(JSON.parse(readFileSync(file,'utf8')).version,'1.32.2');
  assert(existsSync(receipt));
});

test('assistant previews without writes, bootstraps roadctl only and preserves custom settings', t => {
  const f = fixture(t);
  if (!f) return;
  assert.equal(f.plan().source, 'off');
  assert.equal(existsSync(f.dir), false);
  assert.equal(existsSync(join(f.bin, 'roadctl')), false);
  const pointer = join(f.home, '.local/share/road-map-journal/workspace');
  mkdirSync(dirname(pointer), { recursive: true });
  writeFileSync(pointer, f.workspace);
  assert.equal(f.plan('--apply').roadctl, 'install');
  assert.equal(readFileSync(pointer, 'utf8'), f.workspace);
  assert.deepEqual(readdirSync(f.dir).sort(), ['local.json', 'profile.md']);
  assert.equal(statSync(f.dir).mode & 0o077, 0);
  assert.equal(f.plan('--apply').roadctl, 'reuse');
  const settings = join(f.dir, 'local.json');
  writeFileSync(settings, '{"custom":true}');
  assert.match(f.setup('--apply').stderr, /Existing Atlas/);
  assert.equal(readFileSync(settings, 'utf8'), '{"custom":true}');
});

test('CLI employee prepares a single user timer and runs the installed helper on an idle board', t => {
  const f = fixture(t);
  if (!f) return;
  const plan = f.plan('employee', '--machine', 'test', '--host', 'cli', '--apply');
  assert.equal(plan.config.projects.demo.wake, 'timer');
  assert.equal(plan.config.machine, 'test');
  assert.match(plan.warnings[0], /requires.*0\.6\.0/);
  assert.equal(existsSync(join(f.dir, 'openclaw.plugin.json')), false);
  assert.equal(existsSync(join(f.home, '.config/systemd')), false);
  assert.match(readFileSync(join(f.dir, 'rmj-routines.service'), 'utf8'), /ExecStart=.*atlas\/rmj\.mjs/);
  const check = f.run(join(f.dir, 'rmj.mjs'));
  assert.equal(check.status, 0, check.stderr);
});

test('OpenClaw prepares just one wake service without tools or an automatic fallback', async t => {
  const f = fixture(t);
  if (!f) return;
  writeFileSync(join(f.bin, 'openclaw'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  assert.equal(f.plan('employee', '--host', 'cli').source, 'timer');
  const units = join(f.home, '.config/systemd/user');
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, 'rmj-routines.timer'), 'existing');
  const plan = f.plan('employee', '--apply');
  assert.deepEqual(plan.existingTimers, ['rmj-routines.timer']);
  assert.equal(readFileSync(join(units, 'rmj-routines.timer'), 'utf8'), 'existing');
  assert.equal(plan.source, 'native');
  assert.equal(existsSync(join(f.dir, 'rmj-routines.timer')), false);
  const plugin = (await import(pathToFileURL(join(f.dir, 'index.mjs')))).default;
  assert.equal(plugin.id, JSON.parse(readFileSync(join(f.dir, 'openclaw.plugin.json'))).id);
  const jobs = [];
  plugin.register({ registerService(service) {
    assert.throws(() => service.start({}), /Native scheduling unavailable/);
    service.start({ scheduler: { schedule(job) { jobs.push(job); } } });
  } });
  assert.deepEqual(jobs.map(j => j.id), ['rmj-due']);
  assert.match(f.setup('employee', '--host', 'cli', '--apply').stderr, /Existing Atlas/);
});

test('coordinator only prepares a turn with a private conductor scoped to selected projects', t => {
  const f = fixture(t);
  if (!f) return;
  const file = join(dirname(f.dir), 'conductor.json');
  assert.match(f.setup('coordinator', '--apply').stderr, /conductor/);
  mkdirSync(dirname(file), { recursive: true });
  const configure = (projects, profile) => writeFileSync(file, JSON.stringify({
    service: { workspace: f.workspace, projects, profile },
    profiles: { worker: { agent: 'fake@test', model: 'fake', attempt: { timeout: '1m' } } },
    templates: { 'fake@test': { argv: ['true'] } },
  }), { mode: 0o600 });
  configure(['demo', 'unknown']);
  assert.match(f.setup('coordinator', '--apply').stderr, /scope/);
  assert.equal(existsSync(f.dir), false);
  configure(['demo']);
  assert.match(f.setup('coordinator', '--apply').stderr, /service.profile/);
  configure(['demo'], 'worker');
  const plan = f.plan('coordinator', '--host', 'cli', '--apply');
  assert.equal(plan.config.initiative, 'timer');
  assert.deepEqual(Object.keys(plan.config.projects.demo), ['root']);
});

test('invalid flags, unresolved boards and foreign launchers do not start an install', t => {
  const f = fixture(t);
  if (!f) return;
  assert.equal(f.setup('employee', '--root', f.home, '--apply').status, 1);
  assert.equal(f.setup('employee', '--machine', '../bad', '--apply').status, 1);
  assert.equal(f.setup('assistant', '--host', 'fake', '--apply').status, 1);
  const file = join(f.bin, 'roadctl');
  writeFileSync(file, 'foreign');
  assert.match(f.setup('--apply').stderr, /launcher differs/);
  assert.equal(readFileSync(file, 'utf8'), 'foreign');
  assert.equal(existsSync(f.dir), false);
});

test('guide discovers projects, accepts one goal and writes only on confirmation', t => {
  const f = fixture(t);
  if (!f) return;
  const projects = join(f.workspace, 'projects');
  cpSync(join(projects, 'demo'), join(projects, 'absent'), { recursive: true });
  const found = f.plan('--discover');
  assert.deepEqual(found.projects, [{ project: 'demo', root: f.root, board: join(projects, 'demo/board') }]);
  assert.equal(found.readerFiles, false);
  assert.equal(found.installed, false);
  assert.equal(f.setup('--discover', '--apply').status, 1);
  assert.equal(f.guide('1\n1\n').status, 1);
  assert.equal(f.guide('1\n9\n').status, 1);
  const input = '1\n1\n\nСводка решений раз в неделю\n';
  assert.equal(JSON.parse(f.guide(input + 'нет\n').stdout).mode, 'preview');
  assert.equal(existsSync(f.dir), false);
  const setup = f.guide(input + 'да\n');
  assert.equal(setup.status, 0, setup.stderr);
  const result = JSON.parse(setup.stdout);
  assert.equal(result.mode, 'prepared');
  assert.deepEqual(result.config.projects.demo, { root: f.root });
  assert.equal(result.source, 'off');
  assert.match(readFileSync(join(f.dir, 'profile.md'), 'utf8'), /Сводка решений раз в неделю/);
  assert.equal(f.plan('--discover').installed, true);
  assert.equal(JSON.parse(f.guide('').stdout).mode, 'existing');
  assert.doesNotMatch(f.setup('--discover').stdout, /Сводка решений/);
});

test('profile goals stay short, single-line and outside execution settings', t => {
  const f = fixture(t);
  if (!f) return;
  for (const goal of ['too\nlong', 'a'.repeat(241), 'a\u2028b'])
    assert.equal(f.setup('--goal', goal, '--apply').status, 1);
  assert.equal(existsSync(f.dir), false);
  const result = f.plan('employee', '--goal', 'Check releases', '--host', 'cli', '--apply');
  assert.doesNotMatch(JSON.stringify(result.config), /Check releases/);
  assert.match(readFileSync(join(f.dir, 'profile.md'), 'utf8'), /Check releases/);
});

test('reader is explicit and never falls back to general Hub access', t => {
  const f = fixture(t);
  if (!f) return;
  const config = join(f.home, '.config/social-mcp-hub');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(f.bin, 'social-mcp-hub-bridge'), '#!/usr/bin/env node\n', { mode: 0o700 });
  const key = join(config, 'reader-token');
  const secret = 'fixture-reader-'.repeat(3);
  writeFileSync(join(config, 'hub-token'), 'not-for-atlas'.repeat(4), { mode: 0o600 });
  const rejected = () => assert.equal(f.setup('--hub-reader', '--apply').status, 1);
  rejected();
  symlinkSync(join(config, 'hub-token'), key);
  rejected();
  rmSync(key);
  writeFileSync(key, secret, { mode: 0o600 });
  chmodSync(key, 0o644);
  rejected();
  chmodSync(key, 0o600);
  for (const port of ['0', '65536', '1@other', '80/mcp'])
    assert.equal(f.setup('--hub-reader', '--hub-port', port, '--apply').status, 1);
  assert.equal(f.setup('--hub-port', '18880', '--apply').status, 1);
  assert.equal(f.plan('--discover').readerFiles, true);
  assert.equal(f.plan().files.includes('hub-reader.json'), false);
  assert.equal(existsSync(f.dir), false);
  const setup = f.guide('1\n\n\n\ny\ny\n');
  assert.equal(setup.status, 0, setup.stderr);
  assert.ok(!(setup.stdout + setup.stderr).includes(secret));
  const file = join(f.dir, 'hub-reader.json');
  assert.equal(statSync(file).mode & 0o077, 0);
  const text = readFileSync(file, 'utf8');
  assert.ok(!text.includes(secret));
  assert.deepEqual(JSON.parse(text).args, [join(f.bin, 'social-mcp-hub-bridge'), '--reader']);
  assert.deepEqual(JSON.parse(text).env, { SOCIAL_MCP_TOKEN_FILE: key, SOCIAL_MCP_URL: 'http://127.0.0.1:18880/profiles/reader/mcp' });
  assert.equal(f.plan('--hub-reader', '--apply').mode, 'prepared');
  assert.equal(f.setup('--hub-reader', '--hub-port', '18881', '--apply').status, 1);
  assert.equal(readFileSync(file, 'utf8'), text);
});

test('named readers are opt-in, bound to separate keys and included in maintenance', t => {
  const f = fixture(t);
  if (!f) return;
  const config = join(f.home, '.config/social-mcp-hub');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(f.bin, 'social-mcp-hub-bridge'), '#!/usr/bin/env node\n', { mode: 0o700 });
  const key = join(config, 'reader-sales-token');
  writeFileSync(key, 's'.repeat(40), { mode: 0o600 });
  symlinkSync(key, join(config, 'reader-other-token'));
  assert.deepEqual(f.plan('--discover').readerNames, ['sales']);
  assert.equal(f.setup('--reader-name', 'sales', '--apply').status, 1);
  assert.equal(f.setup('--hub-reader', '--reader-name', '../sales', '--apply').status, 1);
  const setup = f.guide('1\n\n\n\nreader-sales\ny\n');
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(existsSync(join(f.dir, 'hub-reader.json')), false);
  assert.deepEqual(f.plan('--doctor').readers, ['reader-sales']);
  assert.equal(f.plan('--doctor').reader, false);
  const file = join(f.dir, 'hub-reader-sales.json');
  chmodSync(file, 0o644);
  assert.equal(f.setup('--hub-reader', '--reader-name', 'sales', '--apply').status, 1);
  chmodSync(file, 0o600);
  assert.equal(f.plan('--hub-reader', '--reader-name', 'sales', '--apply').mode, 'prepared');
  const prepared = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(prepared.env.SOCIAL_MCP_TOKEN_FILE, key);
  assert.equal(prepared.env.SOCIAL_MCP_URL, 'http://127.0.0.1:18880/profiles/reader-sales/mcp');
  assert.equal(f.setup('--hub-reader', '--reader-name', 'other', '--apply').status, 1);
  assert.equal(f.plan('--remove').action, 'remove');
  prepared.env.SOCIAL_MCP_URL = 'http://127.0.0.1:18880/profiles/reader/mcp';
  writeFileSync(file, JSON.stringify(prepared));
  assert.equal(f.setup('--doctor').status, 1);
  assert.equal(f.setup('--hub-reader', '--reader-name', 'sales', '--apply').status, 1);
});

test('adding a reader later preserves a personalized employee profile and its wake source', t => {
  const f = fixture(t);
  if (!f) return;
  f.plan('employee', '--host', 'cli', '--goal', 'Daily checks', '--apply');
  const current = () => ['local.json', 'profile.md'].map(name => readFileSync(join(f.dir, name), 'utf8'));
  const before = current();
  const config = join(f.home, '.config/social-mcp-hub');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(f.bin, 'social-mcp-hub-bridge'), '#!/usr/bin/env node\n');
  writeFileSync(join(config, 'reader-token'), 'r'.repeat(40), { mode: 0o600 });
  assert.equal(f.plan('--hub-reader').mode, 'preview');
  assert.equal(existsSync(join(f.dir, 'hub-reader.json')), false);
  assert.equal(f.plan('--hub-reader', '--apply').mode, 'prepared');
  assert.deepEqual(current(), before);
  assert.equal(JSON.parse(f.guide('').stdout).reader, true);
});

test('a same-name checkout board cannot silently replace the central board selected in the guide', t => {
  const f = fixture(t);
  if (!f) return;
  cpSync(join(f.workspace, 'projects/demo/board'), join(f.root, 'board'), { recursive: true });
  assert.match(f.guide('1\n1\n\n\ny\n').stderr, /conflicts with roadctl where/);
  assert.equal(existsSync(f.dir), false);
});

test('portable behavior carries no local goal, machine, project or trigger and rejects extra grants', t => {
  const from = fixture(t);
  if (!from) return;
  const to = fixture(t);
  const preset = join(to.home, 'employee.json');
  const hours = 'mon-fri 09:00-18:00 tz=Europe/Moscow';
  const quiet = 'daily 22:00-08:00 tz=Europe/Moscow';
  writeFileSync(join(from.bin, 'openclaw'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const result = from.guide(['2', '1', 'да', '3', 'openclaw', 'office', hours, quiet, 'Private goal', 'да', ''].join('\n'));
  assert.equal(result.status, 0, result.stderr);
  const exported = from.plan('--export-preset');
  assert.deepEqual(exported, { version: 1, role: 'employee', level: 'authorized', workHours: hours, quietHours: quiet });
  for (const bad of [{ version: 2 }, { allowEdits: true }, { role: 'assistant' }, { level: 'autonomous' },
    { workHours: 'daily 09:00-09:00' }, { quietHours: 'daily 20:00-08:00 tz=Nowhere' }]) {
    writeFileSync(preset, JSON.stringify({ ...exported, ...bad }));
    assert.equal(to.setup('--preset', preset, '--apply').status, 1);
  }
  assert.equal(existsSync(to.dir), false);
  writeFileSync(preset, JSON.stringify(exported));
  const passive = to.plan('--preset', preset, '--level', 'suggest');
  assert.equal(passive.source, 'off');
  assert.deepEqual(passive.config.projects, {});
  const local = to.plan('--preset', preset, '--machine', 'local', '--host', 'cli', '--apply');
  assert.equal(local.config.machine, 'local');
  assert.equal(local.config.projects.demo.root, to.root);
  assert.deepEqual(local.config.behavior, exported);
  assert.doesNotMatch(readFileSync(join(to.dir, 'profile.md'), 'utf8'), /Private goal/);
  const check = to.run(join(to.dir, 'rmj.mjs'));
  assert.equal(check.status, 0, check.stderr);
});

test('an installer can prepare a portable role without setting up Atlas or accessing projects', t => {
  const f = fixture(t);
  if (!f) return;
  rmSync(f.workspace, { recursive: true });
  assert.deepEqual(f.plan('assistant', '--export-preset'), { version: 1, role: 'assistant', level: 'suggest' });
  assert.equal(f.plan('coordinator', '--export-preset', '--level', 'manual').level, 'manual');
  for (const flags of [['--apply'], ['--root', f.root], ['--goal', 'Private'], ['--hub-reader'], ['--level', 'authorized'],
    ['--work-hours', 'invalid'], ['--guide']]) {
    const result = f.setup('assistant', '--export-preset', ...flags);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
  assert.equal(existsSync(f.dir), false);
  assert.equal(existsSync(join(f.bin, 'roadctl')), false);
});

test('guided handoff uses the local board and wake source only after confirmation', t => {
  const f = fixture(t);
  if (!f) return;
  const file = join(f.home, 'employee.json');
  const hours = 'mon-fri 09:00-17:00';
  const preset = f.plan('employee', '--export-preset', '--work-hours', hours, '--quiet-hours', 'daily 22:00-07:00');
  writeFileSync(file, JSON.stringify({ ...preset, grants: ['admin'] }));
  assert.match(f.guide('', '--preset', file).stderr, /Invalid Atlas behavior preset/);
  writeFileSync(file, JSON.stringify(preset));
  writeFileSync(join(f.bin, 'openclaw'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const guide = (...lines) => f.guide([...lines, ''].join('\n'), '--preset', file);
  const preview = guide('1', '', '', 'client', 'Daily check', 'нет');
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout).config.behavior, preset);
  assert.doesNotMatch(preview.stderr, /Роль \[/);
  assert.equal(existsSync(f.dir), false);
  assert.equal(existsSync(join(f.bin, 'roadctl')), false);
  const result = guide('1', 'да', '', 'cli', 'client', '', '-', 'Daily check', 'да');
  assert.equal(result.status, 0, result.stderr);
  const { config, source } = JSON.parse(result.stdout);
  assert.equal(source, 'timer');
  assert.equal(config.machine, 'client');
  assert.equal(config.projects.demo.root, f.root);
  assert.deepEqual(config.behavior, { version: 1, role: 'employee', level: 'authorized', workHours: hours });
  assert.match(guide().stderr, /already configured/);
  assert.deepEqual(f.plan('--export-preset'), config.behavior);
});

test('an assistant preset works without a board and the owner can reduce initiative', t => {
  const f = fixture(t);
  if (!f) return;
  rmSync(f.workspace, { recursive: true });
  const file = join(f.home, 'assistant.json');
  writeFileSync(file, JSON.stringify(f.plan('assistant', '--export-preset')));
  const result = f.guide('\nда\n1\nPlan my week\nда\n', '--preset', file);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.source, 'off');
  assert.deepEqual(plan.config.projects, {});
  assert.equal(plan.config.behavior.level, 'manual');
  assert.deepEqual(plan.files, ['local.json', 'profile.md']);
});

test('manual coordinator needs no service and cannot start scheduled work', t => {
  const f = fixture(t);
  if (!f) return;
  const plan = f.plan('coordinator', '--level', 'manual', '--apply');
  assert.equal(plan.source, 'off');
  assert.deepEqual(plan.files, ['local.json', 'profile.md']);
  assert.equal(plan.config.initiative, undefined);
  assert.match(readFileSync(join(f.dir, 'profile.md'), 'utf8'), /only when asked/);
});

test('one selected host prepares one trigger and never runs discovery candidates', t => {
  const f = fixture(t);
  if (!f) return;
  const hosts = ['openclaw', 'hermes', 'codex', 'dsh', 'claude'];
  const marker = join(f.home, 'invoked');
  assert.match(f.setup('employee', '--host', 'hermes').stderr, /not found/);
  for (const host of hosts)
    writeFileSync(join(f.bin, host), '#!/bin/sh\ntouch "$HOME/invoked"\n', { mode: 0o700 });
  const inventory = f.plan('--discover');
  assert.deepEqual(inventory.wakeSources, { openclaw: 'native', hermes: 'hermes', codex: 'timer', dsh: 'timer', claude: 'timer', cli: 'timer' });
  for (const host of hosts) {
    assert.ok(inventory.available.includes(host));
    const plan = f.plan('employee', '--host', host);
    const source = host === 'openclaw' ? 'native' : host === 'hermes' ? 'hermes' : 'timer';
    assert.equal(plan.host, host);
    assert.equal(plan.source, source);
    assert.equal(plan.config.projects.demo.wake, source);
    assert.equal(plan.files.includes('atlas-rmj.sh'), source === 'hermes');
    assert.equal(plan.files.includes('rmj-routines.timer'), source === 'timer');
    assert.equal(plan.files.includes('openclaw.plugin.json'), source === 'native');
    assert.equal(f.plan('employee', '--host', host, '--level', 'manual').source, 'off');
  }
  const guided = f.guide('2\n1\n\nhermes\nlaptop\n\nда\n');
  assert.equal(guided.status, 0, guided.stderr);
  assert.equal(JSON.parse(guided.stdout).source, 'hermes');
  assert.equal(existsSync(join(f.home, '.hermes')), false);
  assert.equal(existsSync(marker), false);
});

test('after a long outage, native and timer checks run one due script and preserve the result across restart', t => {
  for (const host of ['cli', 'openclaw', 'hermes']) {
    const f = fixture(t);
    if (!f) return;
    if (host !== 'cli') writeFileSync(join(f.bin, host), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    f.plan('employee', '--machine', 'test', '--host', host, '--work-hours', 'daily 00:00-24:00 tz=UTC', '--apply');
    const helper = join(f.home, '.local/share/road-map-journal/roadctl.mjs');
    const agent = 'cron:watch@test';
    const board = join(f.workspace, 'projects/demo/board');
    const cfg = join(board, 'config.json');
    writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg)), requires: '0.6.0' }));
    const script = join(f.home, 'check.cjs');
    const log = join(f.home, 'calls');
    mkdirSync(join(f.workspace, 'agents'));
    writeFileSync(join(f.workspace, 'agents/registry.json'), JSON.stringify({
      version: 1, roles: {}, agents: { [agent]: { host: 'script', roles: [] } },
    }));
    writeFileSync(join(dirname(f.dir), 'conductor.json'), JSON.stringify({
      templates: { [agent]: { argv: [process.execPath, script] } },
    }), { mode: 0o600 });
    const done = [helper, 'routine', 'done', 'watch', '--as', agent, '--result', 'ok', 'checked', '--board', board];
    writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'x');
      require('node:child_process').execFileSync(process.execPath, ${JSON.stringify(done)});`);
    const check = (...args) => {
      const result = f.run(...args);
      assert.equal(result.status, 0, result.stderr + result.stdout);
    };
    check(helper, 'routine', 'new', 'watch', 'Watch', '--agent', agent, '--model', 'none', '--env', 'test', '--every', '2h');
    const file = join(board, 'routines/watch.md');
    writeFileSync(file, readFileSync(file, 'utf8').replace('every: 2h', 'every: 2h\nlast_run: 2020-01-01T00:00:00Z\nlast_result: ok'));
    check(helper, 'routine', 'on', 'watch', '--by', 'Owner', '--source', 'fixture');
    check(helper, 'autonomy', 'routines', 'on', '--by', 'Owner');
    const entry = pathToFileURL(join(f.dir, 'index.mjs')).href;
    const tick = () => {
      if (host === 'cli') return check(join(f.dir, 'rmj.mjs'));
      if (host === 'hermes') {
        const r = spawnSync('/bin/sh', [join(f.dir, 'atlas-rmj.sh')], { env: { HOME: f.home }, encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.stdout, '');
        return;
      }
      check('--input-type=module', '-e', `import { registerWake } from '${entry}';
        let job; registerWake({schedule(j) { job = j; }}); await job.run();`);
    };
    if (host === 'hermes') {
      check(join(f.dir, 'rmj.mjs'));
      assert.equal(existsSync(log), false);
    }
    tick();
    tick();
    assert.equal(readFileSync(log, 'utf8'), 'x');
    assert.doesNotMatch(readFileSync(file, 'utf8'), /last_run: 2020/);
  }
});

test('one entry point checks and repairs only missing files without disclosing the profile', t => {
  const f = fixture(t);
  if (!f) return;
  assert.equal(f.atlas('doctor').status, 1);
  assert.equal(f.atlas('doctor', '--apply').status, 1);
  assert.equal(f.atlas('hub', f.root, '--apply').status, 1);
  assert.equal(existsSync(f.dir), false);
  const setup = f.atlas('employee', '--host', 'cli', '--machine', 'test', '--apply');
  assert.equal(setup.status, 0, setup.stderr);
  const profile = join(f.dir, 'profile.md');
  writeFileSync(profile, 'personal goal');
  const files = [join(f.bin, 'roadctl'), join(f.dir, 'rmj.mjs'), join(f.home, '.local/share/road-map-journal/roadctl/assignment.mjs')];
  const originals = files.map(file => readFileSync(file));
  for (const file of files) rmSync(file);
  assert.equal(f.atlas('doctor').status, 1);
  assert.equal(JSON.parse(f.atlas().stdout).mode, 'incomplete');
  const preview = f.atlas('repair');
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.equal(JSON.parse(preview.stdout).missing.length, files.length);
  assert.ok(files.every(file => !existsSync(file)));
  const repair = f.atlas('repair', '--apply');
  assert.equal(repair.status, 0, repair.stdout + repair.stderr);
  assert.doesNotMatch(repair.stdout, /personal goal/);
  assert.deepEqual(files.map(file => readFileSync(file)), originals);
  assert.equal(readFileSync(profile, 'utf8'), 'personal goal');
  assert.equal(f.atlas('doctor').status, 0);
  assert.deepEqual(JSON.parse(f.atlas('repair', '--apply').stdout).missing, []);
  writeFileSync(join(f.dir, 'atlas-rmj.sh'), 'old trigger');
  rmSync(files[0]);
  assert.match(f.atlas('repair', '--apply').stdout, /another wake source/);
  assert.equal(existsSync(files[0]), false);
});

test('repair refuses to mix modified and missing files', t => {
  const f = fixture(t);
  if (!f) return;
  f.plan('employee', '--host', 'cli', '--machine', 'test', '--apply');
  const lib = join(f.home, '.local/share/road-map-journal');
  const helper = join(lib, 'roadctl.mjs');
  rmSync(helper);
  const module = join(lib, 'roadctl/assignment.mjs');
  writeFileSync(module, 'modified');
  const result = f.atlas('repair', '--apply');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Modified roadctl/);
  assert.equal(readFileSync(module, 'utf8'), 'modified');
  assert.equal(existsSync(helper), false);
});

test('update checks the old source, preserves local data and retires only an unplugged profile', async t => {
  const f = fixture(t);
  if (!f) return;
  f.plan('employee', '--host', 'cli', '--machine', 'test', '--apply');
  const profile = join(f.dir, 'profile.md'), script = join(f.dir, 'rmj.mjs');
  writeFileSync(profile, 'custom goal');
  const wanted = readFileSync(script, 'utf8');
  const from = join(f.home, 'previous');
  mkdirSync(join(from, 'examples/observe'), { recursive: true });
  const old = wanted + '\n// previous release\n';
  writeFileSync(join(from, 'examples/observe/rmj.mjs'), old);
  writeFileSync(script, 'custom code');
  const update = (...args) => f.atlas('update', '--from', from, ...args);
  assert.equal(update('--apply').status, 1);
  assert.equal(readFileSync(script, 'utf8'), 'custom code');
  writeFileSync(script, old);
  const lib = join(f.home, '.local/share/road-map-journal');
  const helper = join(lib, 'roadctl.mjs'), original = readFileSync(helper, 'utf8');
  writeFileSync(helper, original + '\n// earlier\n');
  assert.equal(update('--apply').status, 1);
  const { writeInstalledJson } = await import('./roadctl/fingerprint.mjs');
  writeInstalledJson(lib);
  const plan = JSON.parse(update().stdout);
  assert.equal(plan.files.length, 1);
  assert.deepEqual(plan.roadctl.changes, [{ rel: 'roadctl.mjs', action: 'update' }]);
  assert.equal(readFileSync(script, 'utf8'), old);
  const applied = update('--apply');
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(readFileSync(helper, 'utf8'), original);
  assert.equal(readFileSync(script, 'utf8'), wanted);
  assert.equal(readFileSync(join(JSON.parse(applied.stdout).backup, '0'), 'utf8'), old);
  assert.deepEqual(JSON.parse(update().stdout).files, []);
  const connection = join(f.dir, 'codex.bak-atlas-rmj');
  writeFileSync(connection, 'keep');
  assert.equal(f.atlas('remove', '--apply').status, 1);
  rmSync(connection);
  const own = join(f.dir, 'notes.txt');
  writeFileSync(own, 'mine');
  assert.equal(f.atlas('remove', '--apply').status, 1);
  assert.equal(readFileSync(own, 'utf8'), 'mine');
  rmSync(own);
  assert.equal(f.atlas('remove').status, 0);
  assert.equal(readFileSync(profile, 'utf8'), 'custom goal');
  const result = JSON.parse(f.atlas('remove', '--apply').stdout);
  assert.equal(readFileSync(join(result.archives[0], 'profile.md'), 'utf8'), 'custom goal');
  assert.ok(!existsSync(f.dir) && existsSync(helper));
});

test('release paths reach the first local board result without model calls or host activation', t => {
  for (const role of ['employee', 'assistant', 'coordinator']) {
    const f = fixture(t);
    if (!f) return;
    if (role === 'coordinator') {
      mkdirSync(dirname(f.dir), { recursive: true });
      writeFileSync(join(dirname(f.dir), 'conductor.json'), JSON.stringify({
        service: { workspace: f.workspace, projects: ['demo'], profile: 'worker' },
        profiles: { worker: { agent: 'fake@test', model: 'fake', attempt: { timeout: '1m' } } },
        templates: { 'fake@test': { argv: ['false'] } },
      }), { mode: 0o600 });
    }
    const start = performance.now();
    const preset = join(import.meta.dirname, '../examples/observe/presets', role + '.json');
    const installed = role === 'assistant'
      ? f.launch('1\n1\n\nReview the current work\ny\n')
      : f.atlas('--preset', preset, '--host', 'cli', '--root', f.root, '--apply');
    assert.equal(installed.status, 0, installed.stderr);
    const plan = JSON.parse(installed.stdout);
    assert.equal(plan.role, role);
    assert.equal(plan.mode, 'prepared');
    assert.equal(plan.source, role === 'assistant' ? 'off' : 'timer');
    const first = spawnSync(join(f.bin, 'roadctl'), ['show', 'W-3', '--json'],
      { cwd: f.root, env: f.env, encoding: 'utf8', timeout: 10000 });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).header.id, 'W-3');
    t.diagnostic(role + ' setup to first fixture card (ms): ' + Math.round(performance.now() - start));
    assert.equal(f.atlas('doctor').status, 0);
    assert.equal(JSON.parse(f.atlas().stdout).mode, 'existing');
    assert.equal(existsSync(join(f.home, '.config/systemd')), false);
    assert.equal(existsSync(join(f.bin, 'atlas-rmj-mcp')), false);
  }
});

test('control stages one existing project privately without enabling a scheduler or changing the old plugin', async t => {
  const f = fixture(t);
  if (!f) return;
  const dir = join(f.home, 'control');
  mkdirSync(dir);
  writeFileSync(join(dir, 'openclaw.plugin.json'), '{"id":"atlas-control"}');
  const file = join(dir, 'local.json');
  const config = { workspace: f.workspace, projects: {
    demo: { root: f.root, allowEdits: true, allowDevelop: true }, other: { root: dir }
  }, profileWorkspace: 'private-marker' };
  const save = () => writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const run = (...args) => f.atlas('control', dir, 'demo', 'worker', ...args);
  save();
  const preview = run();
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).profileFound, false);
  assert.doesNotMatch(preview.stdout, /private-marker/);
  assert.equal(readdirSync(f.home).some(name => name.startsWith('.atlas-candidate-')), false);
  assert.equal(JSON.parse(preview.stdout).helperMatches, false);
  assert.equal(JSON.parse(preview.stdout).worker, null);
  const registry = join(f.workspace, 'agents');
  mkdirSync(registry);
  writeFileSync(join(registry, 'registry.json'), JSON.stringify({
    agents: { 'fixture@local': { host: 'runner', provider: 'local' } },
    providers: { local: { probe: 'command', command: 'check-test-budget private-value' } }
  }));
  const settings = join(f.home, '.config/road-map-journal');
  mkdirSync(settings, { recursive: true });
  const conductor = {
    templates: { runner: { argv: ['fixture-executor', '{model}'] } },
    profiles: { worker: { agent: 'fixture@local', model: 'private-value', attempt: { timeout: '10m' } } }
  };
  writeFileSync(join(settings, 'conductor.json'), JSON.stringify(conductor), { mode: 0o600 });
  const extra = join(f.home, 'interactive');
  mkdirSync(extra);
  f.env.PATH += ':' + extra;
  const command = '#!/bin/sh\ntouch "$HOME/should-not-run"\n';
  writeFileSync(join(extra, 'fixture-executor'), command, { mode: 0o700 });
  assert.deepEqual(JSON.parse(run().stdout).worker, { executor: 'missing', limits: 'missing' });
  for (const name of ['fixture-executor', 'check-test-budget'])
    writeFileSync(join(f.bin, name), command, { mode: 0o700 });
  const staged = run('--stage');
  assert.equal(staged.status, 0, staged.stderr);
  assert.deepEqual(JSON.parse(staged.stdout).worker, { executor: 'found', limits: 'found' });
  assert.doesNotMatch(staged.stdout, /private-value/);
  assert.equal(existsSync(join(f.home, 'should-not-run')), false);
  const { candidate, activated } = JSON.parse(staged.stdout);
  assert.equal(activated, false);
  assert.equal(statSync(candidate).mode & 0o077, 0);
  assert.equal(statSync(join(candidate, 'local.json')).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file)), config);
  const manifest = JSON.parse(readFileSync(join(candidate, 'package.json')));
  assert.deepEqual(manifest.openclaw.extensions, ['./index.mjs']);
  assert.equal(manifest.name, 'atlas-control');
  const updated = JSON.parse(readFileSync(join(candidate, 'local.json')));
  assert.equal(updated.projects.demo.rmjProfile, 'worker');
  delete updated.projects.demo.rmjProfile;
  assert.deepEqual(updated, config);
  const { default: plugin } = await import(pathToFileURL(join(candidate, 'index.mjs')));
  const schedules = [], controller = new AbortController();
  t.after(() => controller.abort());
  plugin.register({ registerTool() {}, registerCommand() {}, registerService(s) {
    s.start({ scheduler: { signal: controller.signal, schedule: job => schedules.push(job.id) } });
  } });
  // The Gateway maintains authorized work and notifications. Staging alone
  // must not register the separate RMJ schedule or authorize any work.
  assert.deepEqual(schedules, ['authorized-work', 'notify']);
  // A lost receipt must not launch a second writer or a legacy fallback.
  const marker = join(f.home, 'attempts');
  writeFileSync(join(f.bin, 'roadctl'), '#!/bin/sh\necho "$@" >> "$HOME/attempts"\nexit 1\n', { mode: 0o700 });
  const id = 'a-' + '1'.repeat(32);
  const result = f.run('--input-type=module', '-e', `
    import plugin from ${JSON.stringify(pathToFileURL(join(candidate, 'index.mjs')).href)};
    const config = { channels: { telegram: { dmPolicy: 'allowlist', groupPolicy: 'disabled', allowFrom: ['7'] } },
      commands: { ownerAllowFrom: ['telegram:7'] } };
    let command;
    plugin.register({ runtime: { config: { current: () => config } },
      registerTool() {}, registerCommand(c) { command = c; } });
    const {text} = await command.handler({ channel: 'telegram', senderId: '7', isAuthorizedSender: true,
      args: 'start demo ${id}', config });
    console.log(text);
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Успех не подтверждён/);
  assert.equal(readFileSync(marker, 'utf8'), `assignment start ${id} --profile worker --json --board ${f.workspace}/projects/demo/board\n`);
  config.projects.other.wake = 'native';
  save();
  assert.match(run('--stage').stderr, /wake sources/);
  delete config.projects.other.wake;
  const { openJobs } = await import('../examples/observe/jobs.mjs');
  const db = openJobs(join(f.home, '.local/state/rmj-atlas'));
  db.prepare("INSERT INTO jobs (project, edit, state) VALUES ('demo','{}','review')").run();
  db.close();
  save();
  assert.match(run('--stage').stderr, /unfinished Atlas edits/);
  config.projects.demo.allowDevelop = false;
  save();
  assert.match(run('--stage').stderr, /development project/);
});

test('OpenClaw task list shares saved work across owner interfaces and isolates confirmations', async t => {
  const f = fixture(t);
  if (!f) return;
  writeFileSync(join(f.bin, 'openclaw'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const flags = ['employee', '--host', 'openclaw', '--level', 'manual', '--root', f.root, '--tasks-project'];
  assert.equal(f.setup(...flags, 'other').status, 1);
  assert.equal(f.plan(...flags, 'demo', '--apply').source, 'off');
  assert.equal(f.plan('--doctor').tasksProject, 'demo');
  const board = join(f.workspace, 'projects/demo/board');
  mkdirSync(join(board, 'routines'));
  cpSync(join(import.meta.dirname, '../examples/routines/server-watch.md'), join(board, 'routines/watch.md'));
  const settings = { channels: { telegram: { allowFrom: ['7', '8'], dmPolicy: 'allowlist', groupPolicy: 'disabled' } },
    commands: { ownerAllowFrom: ['telegram:7', 'telegram:8'] } };
  const ctx = { channel: 'telegram', senderId: '7', from: 'telegram:7', isAuthorizedSender: true, config: settings };
  const old = process.env.HOME;
  process.env.HOME = f.home;
  t.after(() => { process.env.HOME = old; });
  const plugin = (await import(pathToFileURL(join(f.dir, 'index.mjs')))).default;
  let command, current = settings;
  plugin.register({ registerCommand: c => command = c, runtime: { config: { current: () => current } } });
  assert.equal(command.name, 'tasks');
  assert.deepEqual(command.requiredScopes, ['operator.admin']);
  const gateway = { channel: 'webchat', senderId: undefined, from: undefined, sessionKey: 'owner:web',
    gatewayClientScopes: ['operator.admin'], senderIsOwner: true, assertOwnerCurrent() {} };
  const tui = { ...gateway, channel: 'tui', sessionKey: 'owner:tui' };
  const run = async (args, patch) => (await command.handler({ ...ctx, args, ...patch })).text;
  const code = text => text.match(/\/tasks (да [a-f0-9]{10})/)[1];
  for (const patch of [{ channel: 'vk' }, { from: 'telegram:group:-1' }, { senderIsOwner: false },
      { senderId: '9', from: 'telegram:9' }, { isAuthorizedSender: false }])
    assert.doesNotMatch(await run('', patch), /Открытые дела/);
  for (const patch of [{ gatewayClientScopes: ['operator.read'] }, { senderIsOwner: false }, { assertOwnerCurrent: undefined },
      { channel: 'vk', channelId: 'webchat' }, { sessionKey: undefined }])
    assert.doesNotMatch(await run('', { ...gateway, ...patch }), /Открытые дела/);
  assert.match(await run('расписание'), /server-watch.*выключено.*30m/);
  const schedule = await run('расписание');
  assert.match(schedule, /`\/tasks график ID`/);
  assert.equal(await run('расписание', tui), schedule.replaceAll('`',''));
  const changeTime = await command.handler({ ...ctx, args: 'время server-watch 1h' });
  const confirmTime = changeTime.channelData.telegram.buttons[0][0].callback_data.slice(7);
  assert.match(await run(confirmTime, tui), /недействительно/);
  assert.match(await run(confirmTime), /выключенным/);
  assert.match(await run('график server-watch', gateway), /интервал 1h/);
  assert.match(f.launch('график server-watch\n', 'tasks').stdout, /интервал 1h/);
  const proposal = await command.handler({ ...ctx, ...gateway, args: 'добавить Уточнить остатки' });
  assert.equal(proposal.channelData, undefined);
  const proof = code(proposal.text);
  for (const other of [tui, {}, { ...gateway, sessionKey: 'other' }])
    assert.match(await run(proof, other), /недействительно/);
  let checks = 0;
  assert.doesNotMatch(await run(proof, { ...gateway, assertOwnerCurrent() { if (++checks === 3) throw Error(); } }), /Сохранено/);
  assert.doesNotMatch(await run('', tui), /Уточнить остатки/);
  const title = 'Сверить остатки до пятницы';
  assert.match(await run('добавить ' + 'x'.repeat(121)), /120/);
  const preview = await command.handler({ ...ctx, args: 'добавить ' + title });
  const add = code(preview.text);
  const buttons = preview.channelData.telegram.buttons[0];
  assert.equal(buttons[0].callback_data, '/tasks ' + add);
  assert.equal(buttons[1].callback_data, '/tasks отмена ' + add.slice(3));
  assert.doesNotMatch(await run(''), /до пятницы/);
  assert.match(await run(add, { senderId: '8', from: 'telegram:8' }), /недействительно/);
  current = {};
  assert.doesNotMatch(await run(add), /Сохранено/);
  current = settings;
  const results = await Promise.all([run(add), run(add)]);
  assert.equal(results.filter(s => s.includes('Сохранено')).length, 1, results.join('\n'));
  const synced = f.run(join(f.home, '.local/share/road-map-journal/roadctl.mjs'), 'sync', '--check', '--board', board);
  assert.equal(synced.status, 0, synced.stderr + synced.stdout);
  const id = results.join('').match(/T-[a-f0-9]{6}/)[0];
  assert.match(await run(''), /черновик · Сверить остатки до пятницы/);
  assert.match(await run('добавить ' + title), /уже есть/);
  const edit = 'изменить ' + id + ' Сверить остатки до четверга';
  const cancel = code(await run(edit));
  await run('отмена');
  assert.match(await run(cancel), /недействительно/);
  assert.match(await run('', gateway), /до пятницы/);
  assert.match(await run(code(await run(edit, tui)), tui), /Сохранено/);
  assert.match(f.launch('', 'tasks').stdout, /до четверга/);
  assert.match(await run(''), /до четверга/);
  const stale = code(await run(edit + ' утром'));
  assert.match(await run(buttons[1].callback_data.slice(7)), /устарел/);
  const dir = join(board, 'cards');
  const file = join(dir, readdirSync(dir).find(n => n.startsWith(id)));
  const text = readFileSync(file, 'utf8');
  assert.match(text, /status: idea/);
  assert.doesNotMatch(text, /approved:|delegate:/);
  writeFileSync(file, text + '\n## Log\n');
  assert.doesNotMatch(await run(stale), /Сохранено/);
  assert.equal(readFileSync(file, 'utf8'), text + '\n## Log\n');
  const assigns = join(board, 'assignments');
  const input = join(f.home, 'assignment.json');
  writeFileSync(input, JSON.stringify({ outcome: 'Report', cards: [id], executor: 'worker@home', completion: 'Send to review' }));
  const saved = f.run(join(f.home, '.local/share/road-map-journal/roadctl.mjs'), 'assignment', 'save', input, '--by', 'Owner', '--board', board);
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(await run(edit + ' утром'), /только свободный/);
  rmSync(assigns, { recursive: true });
  writeFileSync(file, text.replace('status: idea', 'status: doing'));
  assert.match(await run(edit + ' утром'), /только свободный/);
  assert.equal(f.plan('--remove').action, 'remove');
});

test('local employee tasks need no OpenClaw plugin, timer or model', t => {
  const f = fixture(t);
  if (!f) return;
  const plan = f.plan('employee', '--host', 'cli', '--root', f.root, '--level', 'manual', '--tasks-project', 'demo', '--apply');
  assert.equal(plan.source, 'off');
  assert.deepEqual(readdirSync(f.dir).sort(), ['local.json', 'profile.md']);
  assert.equal(f.plan('--doctor').tasksLocal, true);
  assert.equal(f.plan('--remove').action, 'remove');
  assert.match(f.launch('добавить Сверка\nотмена\n', 'tasks').stdout, /Добавить · Сверка[\s\S]*сброшен/);
  const chat = spawnSync('python3', ['-B', join(import.meta.dirname, '../examples/chat/client.py'),
    '--db', join(f.home, 'chat.db'), '--project', f.root, '--tasks', 'tui'],
    { input: '/tasks\n/tasks добавить Сверка\n/tasks отмена\n', env: f.env, timeout: 10000, encoding: 'utf8' });
  assert.equal(chat.status, 0, chat.stderr);
  assert.match(chat.stdout, /Открытые дела[\s\S]*Добавить · Сверка[\s\S]*сброшен/);
  assert.doesNotMatch(f.launch('"/tasks"\n', 'tasks', '--chat', f.home).stdout, /Открытые дела/);
});

test('employee schedules share RMJ timing, approvals and holds across owner channels', async t => {
  const f = fixture(t);
  if (!f) return;
  const board = join(f.workspace, 'projects/demo/board');
  const file = join(board, 'config.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), requires: '0.12.0', autonomy: { routines: true } }));
  const { config } = f.plan('employee', '--host', 'cli', '--root', f.root, '--machine', 'lab', '--level', 'authorized', '--tasks-project', 'demo', '--apply');
  for (const [k, v] of Object.entries({ HOME: f.home, RMJ_ROUTINE_PROFILE: 'worker model lab' })) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
  }
  const { taskDialog } = await import('../examples/observe/rmj.mjs');
  const dialog = taskDialog(() => config);
  const run = async (input, owner = 'terminal') => (await dialog(input, owner, () => {})).text;
  const code = text => {
    const match = /\/tasks (да [a-f0-9]{10})/.exec(text);
    assert.ok(match, text);
    return match[1];
  };
  const save = async input => run(code(await run(input)));
  const create = 'регулярно будни 20:00 Europe/Moscow | Сверить остатки';
  for (const bad of ['будни 20:00', 'daily 25:00 UTC', 'daily 09:00 Bad/Zone', '3m'])
    assert.match(await run('регулярно ' + bad + ' | Проверка'), /Проверьте время/);
  assert.match(await run(create), /requires 0.19.0/);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), requires: '0.19.0' }));
  const preview = await run(create);
  assert.match(preview, /20:00 и .*20:00 · Europe\/Moscow/);
  assert.match(preview, /возможна сразу/);
  const id = preview.match(/r-[a-f0-9]{8}/)[0];
  const path = join(board, 'routines', id + '.md');
  const raw = () => readFileSync(path, 'utf8');
  assert.equal(existsSync(path), false);
  assert.match(await run(code(preview), 'telegram'), /недействительно/);
  assert.match(await run(code(preview)), /Сохранено выключенным/);
  assert.match(await run(create), /уже есть/);
  assert.match(await run('график ' + id, 'webchat'), /mon-fri 20:00 tz=Europe\/Moscow/);
  assert.doesNotMatch(raw(), /^approved|^enabled: true/m);
  const enable = 'включить ' + id;
  const revoked = code(await run(enable));
  let checks = 0;
  const denied = await dialog(revoked, 'terminal', () => { if (++checks === 3) throw Error(); });
  assert.match(denied.text, /Не сохранено/);
  assert.doesNotMatch(raw(), /^approved|^enabled: true/m);
  const attempt = code(await run(enable));
  config.behavior.level = 'manual';
  assert.match(await run(attempt), /Не сохранено/);
  assert.match(await run(enable), /разрешение/);
  config.behavior.level = 'authorized';
  assert.match(await save(enable), /Включено/);
  assert.match(raw(), /scope=read\+board,/);
  assert.match(raw(), /^approved_hash: sha256-v1:/m);
  const edit = 'время ' + id + ' ежедневно 19:30 Europe/Moscow';
  const stale = code(await run(edit));
  writeFileSync(path, raw() + '- 2026-12-01 [worker] RUN ok: private result\n');
  assert.match(await run(stale), /Не сохранено/);
  assert.match(raw(), /^enabled: true/m);
  assert.match(await save(edit), /выключенным/);
  assert.match(raw(), /^calendar: daily 19:30 tz=Europe\/Moscow/m);
  assert.doesNotMatch(raw(), /^approved|^enabled: true/m);
  const view = await run('график ' + id);
  assert.match(view, /2026-12-01 · ok/);
  assert.doesNotMatch(view, /private result/);
  assert.match(await save('окно ' + id + ' будни 09:00-21:00 Europe/Moscow'), /выключенным/);
  assert.match(await save(enable), /Включено/);
  assert.match(await save('пауза ' + id), /выключенным/);
  assert.match(await save(enable), /Включено/);
  await save('пауза ' + id);
  const paused = raw();
  for (const change of ['hold: unknown outcome', 'fallback_override: temporary', 'notify: always']) {
    writeFileSync(path, paused.replace('enabled: false', 'enabled: false\n' + change));
    assert.doesNotMatch(await run(enable), /\/tasks да/);
  }
  writeFileSync(path, paused.replace('No external writes.', 'Other instructions.'));
  assert.doesNotMatch(await run(enable), /\/tasks да/);
  writeFileSync(path, paused);
  const noProfile = f.launch('регулярно 2h | Проверить доску\n', 'tasks');
  assert.match(noProfile.stdout, /RMJ_ROUTINE_PROFILE/);
  f.env.RMJ_ROUTINE_PROFILE = 'worker model lab';
  f.env.ROADCTL_UNATTENDED = '1';
  assert.doesNotMatch(f.launch('регулярно 2h | Проверить доску\n', 'tasks').stdout, /\/tasks да/);
  delete f.env.ROADCTL_UNATTENDED;
  const interval = await save('регулярно 2h | Проверить доску');
  assert.match(interval, /выключенным/);
  const other = interval.split(' ')[0];
  assert.match(await save('время ' + other + ' 30m'), /выключенным/);
  assert.match(await run('график ' + other), /интервал 30m/);
  const synced = f.run(join(f.home, '.local/share/road-map-journal/roadctl.mjs'), 'sync', '--check', '--board', board);
  assert.equal(synced.status, 0, synced.stderr + synced.stdout);
  assert.doesNotMatch(await run('время ' + other + ' daily 09:00 UTC'), /\/tasks да/);
});

test('OpenClaw employee conversation binds native approval to the owner, operation and call', async t => {
  const f = fixture(t);
  if (!f) return;
  writeFileSync(join(f.bin, 'openclaw'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const board = join(f.workspace, 'projects/demo/board');
  const file = join(board, 'config.json');
  f.plan('employee', '--host', 'openclaw', '--level', 'manual', '--root', f.root, '--tasks-project', 'demo', '--apply');
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'openclaw.plugin.json'))).contracts.tools, ['atlas_employee']);
  for (const [k, v] of Object.entries({ HOME: f.home, RMJ_ROUTINE_PROFILE: 'worker model lab' })) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
  }
  const plugin = (await import(pathToFileURL(join(f.dir, 'index.mjs')))).default;
  const settings = { channels: { telegram: { allowFrom: ['7'], dmPolicy: 'allowlist', groupPolicy: 'disabled' } },
    commands: { ownerAllowFrom: ['telegram:7'] }, agents: { defaults: { userTimezone: 'Europe/Moscow' } } };
  let factory, hook, current = settings;
  plugin.register({ runtime: { config: { current: () => current } }, registerCommand() {},
    registerTool(tool, options) { factory = tool; assert.equal(options.name, 'atlas_employee'); },
    on(name, fn, options) {
      assert.equal(name, 'before_tool_call');
      assert.deepEqual(options.matcher, ['atlas_employee']);
      hook = fn;
    } });
  const session = { runId: 'run', sessionId: 'session', sessionKey: 'owner:7' };
  const ctx = { ...session, senderIsOwner: true, messageChannel: 'telegram', requesterSenderId: '7', assertInvocationCurrent() {} };
  const requester = { senderIsOwner: true, channel: 'telegram', senderId: '7' };
  const prepare = (id, params, extra) => hook({ toolName: 'atlas_employee', toolCallId: id, params },
    { ...session, trigger: 'user', requester, ...extra });
  assert.equal(factory.contextVersion, 2);
  for (const patch of [{ senderIsOwner: false }, { requesterSenderId: '8' }, { backgroundRun: {} }, { memoryFlush: {} }, { nativeChannelId: '-1007' },
    { inputProvenance: { kind: 'inter_session' } }, { assertInvocationCurrent: undefined }, { messageChannel: 'unknown' }])
    assert.equal(factory.create({ ...ctx, ...patch }), null);
  const tool = factory.create(ctx);
  const list = { action: 'list' };
  const add = { action: 'add', title: 'Проверить поставку' };
  assert.equal(await prepare('a', list), undefined);
  assert.equal((await prepare('a', add, { requester: {} })).block, true);
  assert.equal((await prepare('a', add, { trigger: 'cron' })).block, true);
  for (const args of [{ action: 'confirm' }, { ...add, approved: true }, { ...add, project: 'other' },
    { ...add, title: 'дело\n/tasks да 0123456789' }, { action: 'schedule', title: 'Тест', when: 'daily 42:00' }])
    assert.equal((await prepare('a', args)).block, true);
  assert.equal((await tool.execute('a', add)).isError, true);
  for (const decision of ['deny', 'timeout', 'allow-always', 'cancelled']) {
    const { requireApproval } = await prepare('a', add);
    assert.deepEqual(requireApproval.allowedDecisions, ['allow-once', 'deny']);
    assert.match(requireApproval.description, /Проверить поставку/);
    assert.doesNotMatch(requireApproval.description, /\/tasks да/);
    requireApproval.onResolution(decision);
    requireApproval.onResolution('allow-once');
    assert.equal((await tool.execute('a', add)).isError, true);
  }
  const approve = async (id, args) => (await prepare(id, args)).requireApproval.onResolution('allow-once');
  await approve('a', add);
  assert.equal((await tool.execute('a', { ...add, title: 'Подмена' })).isError, true);
  await approve('b', add);
  assert.equal((await factory.create({ ...ctx, sessionId: 'other' }).execute('b', add)).isError, true);
  assert.equal((await tool.execute('other', add)).isError, true);
  current = {};
  assert.equal((await tool.execute('b', add)).isError, true);
  current = settings;
  assert.equal((await tool.execute('b', add)).isError, true);
  assert.doesNotMatch((await tool.execute('c', list)).content[0].text, /Проверить поставку/);
  await approve('d', add);
  const created = await tool.execute('d', add);
  assert.equal(created.isError, false, created.content[0].text);
  assert.equal((await tool.execute('d', add)).isError, true);
  for (const messageChannel of ['webchat', 'tui']) {
    const web = factory.create({ ...ctx, messageChannel, requesterSenderId: undefined, sessionKey: 'web' });
    assert.match((await web.execute('e', list)).content[0].text, /Проверить поставку/);
  }
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), requires: '0.19.0' }));
  assert.match((await prepare('missing', { ...add, title: 'Отчёт' })).blockReason, /курс проекта/);
  const inbox = { ...JSON.parse(readFileSync(file)), requires: '0.21.0', personal_inbox: true, autonomy: { enabled: false, routines: false } };
  writeFileSync(file, JSON.stringify(inbox));
  const idea = { ...add, title: 'Личное дело' };
  await approve('personal', idea);
  assert.equal((await tool.execute('personal', idea)).isError, false);
  assert.match((await tool.execute('read', list)).content[0].text, /черновик · Личное дело/);
  const personalId = (await tool.execute('list', list)).content[0].text.match(/(T-[0-9a-f]+) · черновик · Личное дело/)[1];
  assert.match((await tool.execute('detail', { action: 'show', id: personalId })).content[0].text, /без автоматического запуска/);
  const archive = { action: 'archive', id: personalId };
  assert.equal((await tool.execute('archive', archive)).isError, true);
  await approve('archive', archive);
  assert.match((await tool.execute('archive', archive)).content[0].text, /Убрано/);
  assert.doesNotMatch((await tool.execute('list', list)).content[0].text, /Личное дело/);
  assert.equal((await prepare('again', archive)).block, true);
  await approve('stale', { ...add, title: 'Отчёт' });
  writeFileSync(file, JSON.stringify({ ...inbox, autonomy: { enabled: true, routines: false } }));
  assert.equal((await tool.execute('stale', { ...add, title: 'Отчёт' })).isError, true);
  writeFileSync(file, JSON.stringify(inbox));
  writeFileSync(join(board, 'course.json'), '{}');
  assert.match((await prepare('invalid', { ...add, title: 'Отчёт' })).blockReason, /курс проекта/);
  rmSync(join(board, 'course.json'));
  const schedule = { action: 'schedule', when: 'mon-fri 20:00', title: 'Сверить остатки' };
  current = { ...settings, agents: {} };
  assert.match((await prepare('zone', schedule)).blockReason, /часовой пояс/);
  current = settings;
  const { requireApproval } = await prepare('f', schedule);
  assert.match(requireApproval.description, /mon-fri 20:00 tz=Europe\/Moscow/);
  assert.equal(existsSync(join(board, 'routines')), false);
  requireApproval.onResolution('allow-once');
  const saved = await tool.execute('f', schedule);
  assert.equal(saved.isError, false, saved.content[0].text);
  assert.match(saved.content[0].text, /выключенным/);
  assert.match(f.launch('расписание\n', 'tasks').stdout, /выключено.*Сверить остатки/);
  assert.match(readFileSync(join(board, 'BOARD.md'), 'utf8'), /mon-fri 20:00 tz=Europe\/Moscow/);
  const id = saved.content[0].text.split(' ')[0];
  const view = await tool.execute('g', { action: 'show', id });
  assert.match(view.content[0].text, /20:00/);
  assert.doesNotMatch(view.content[0].text, /19:30|\/tasks/);
  const move = { action: 'reschedule', id, when: 'mon-fri 19:30' };
  await approve('h', move);
  const routine = join(board, 'routines', id + '.md');
  writeFileSync(routine, readFileSync(routine, 'utf8').replace('20:00', '18:00'));
  const stale = await tool.execute('h', move);
  assert.equal(stale.isError, true);
  assert.match(readFileSync(routine, 'utf8'), /18:00/);
});

test('employee plugin upgrade recognizes only the generated legacy manifest', t => {
  const f = fixture(t);
  if (!f) return;
  writeFileSync(join(f.bin, 'openclaw'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  f.plan('employee', '--host', 'openclaw', '--level', 'manual', '--root', f.root, '--tasks-project', 'demo', '--apply');
  const manifest = join(f.dir, 'openclaw.plugin.json');
  const expected = readFileSync(manifest, 'utf8');
  const old = JSON.parse(expected);
  delete old.contracts;
  const from = join(f.home, 'previous');
  mkdirSync(join(from, 'examples/observe'), { recursive: true });
  const entry = join(f.dir, 'index.mjs');
  const previous = readFileSync(entry, 'utf8') + '\n// previous release\n';
  writeFileSync(entry, previous);
  writeFileSync(join(from, 'examples/observe/rmj.mjs'), previous);
  const update = () => f.atlas('update', '--from', from, '--apply');
  writeFileSync(manifest, JSON.stringify({ ...old, name: 'Custom' }, null, 2) + '\n');
  assert.equal(update().status, 1);
  assert.equal(readFileSync(entry, 'utf8'), previous);
  writeFileSync(manifest, JSON.stringify(old, null, 2) + '\n');
  const result = update();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(manifest, 'utf8'), expected);
  assert.equal(f.plan('--doctor').ok, true);
});
