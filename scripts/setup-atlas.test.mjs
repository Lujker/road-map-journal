import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  return { home, dir, workspace, bin, run, setup, plan };
}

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
