// Launch description (P5.7): `roadctl routine launch`, `roadctl launch --card`, the local conductor.json, the doctor check.
// No model, no network: the executor is the fake `claude` of scripts/testkit, runs are fixtures in the run ledger or `sh` stubs under `supervise`.
// Run: node --test scripts/roadctl/launch.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FAKES_SKIP, installFakes, readCalls } from '../testkit/fakes.mjs';
import { wallClock } from '../testkit/time.mjs';
import { doctorJsonProblems } from '../testkit/doctor-schema.mjs';
import { boardIdentity } from './run-store.mjs';
import { validateConductor } from './launch.mjs';
import { encodeExecutionContract, executionApprovalHash } from './portfolio.mjs';

const scripts = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF = path.join(scripts, 'roadctl.mjs');
const EXAMPLE_BOARD = path.join(scripts, '..', 'examples', 'board-example', 'board');
const DOCS = fs.readFileSync(path.join(scripts, '..', 'docs', 'roadctl.md'), 'utf8');
const ME = 'claude-code@home-wsl';
const CARD = 'W-1';
const T = '2026-11-16T10:00:00Z';

const TEMPLATE = (dir) => ({ argv: ['claude', '-p', '--model', '{model}', '--strict-mcp-config', '--mcp-config', '{mcp_config}', '--settings', '{settings}', '--max-turns', '{max_turns}', '--output-format', 'json'], mcp_config: path.join(dir, 'mcp.json'), settings: path.join(dir, 'settings.json'), max_turns: 30, env: ['HOME', 'LAUNCH_TEST_TOKEN'] });
const PROFILES = {
  worker: { agent: ME, model: 'model-a', attempt: { timeout: '30m', turns: 40 }, card: { timeout: '2h' }, strong: 'strong' },
  strong: { agent: ME, model: 'model-b', attempt: { timeout: '45m' } },
};

/** A throwaway workspace with the example board, fakes on PATH and a local conductor.json (written with mode 0600 unless `conductor: false`). */
function rig({ conductor = true, profiles = PROFILES } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-launch-'));
  const ws = path.join(dir, 'agent-workspace');
  const board = path.join(ws, 'projects', 'my-app', 'board');
  fs.cpSync(EXAMPLE_BOARD, board, { recursive: true });
  const cfg = path.join(board, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), requires: '0.6.0' }));
  const bin = installFakes(path.join(dir, 'bin'), { extra: { roadctl: `exec '${process.execPath}' '${SELF}' "$@"` } });
  const state = path.join(dir, 'state', 'road-map-journal');
  const confDir = path.join(dir, 'config', 'road-map-journal');
  const file = path.join(confDir, 'conductor.json');
  const log = path.join(dir, 'calls.jsonl');
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: dir, USERPROFILE: dir, XDG_STATE_HOME: path.join(dir, 'state'), XDG_CACHE_HOME: path.join(dir, 'cache'), XDG_CONFIG_HOME: path.join(dir, 'config'), ROADCTL_WORKSPACE: ws, ROADCTL_REGISTRY: path.join(dir, 'no-registry.json'), ROADCTL_NOW: T, ROADCTL_HOST: 'testhost', FAKE_LOG: log, LAUNCH_TEST_TOKEN: 'sk-secret-value-123' };
  delete env.FAKE_MODE;
  const roadctl = (args, over = {}, input) => spawnSync(process.execPath, [SELF, ...args], { cwd: ws, encoding: 'utf8', env: { ...env, ...over }, input });
  const ok = (args, input) => {
    const r = roadctl(args, {}, input);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}${r.stdout}`);
    return r;
  };
  const writeConductor = (c = { version: 1, templates: { 'claude-code': TEMPLATE(dir) }, profiles }, mode = 0o600) => {
    fs.mkdirSync(confDir, { recursive: true });
    fs.writeFileSync(file, typeof c === 'string' ? c : JSON.stringify(c));
    fs.chmodSync(file, mode);
  };
  if (conductor) writeConductor();
  fs.writeFileSync(path.join(dir, 'mcp.json'), '{"mcpServers":{}}');
  fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
  const routine = (id = 'mr-status', { timeout } = {}) => {
    ok(['routine', 'new', id, `Routine ${id}`, '--agent', ME, '--model', 'haiku', '--env', 'laptop', '--every', '2h', '--board', board]);
    if (timeout) { // before `routine on`: the timeout is under the approval hash
      const f = path.join(board, 'routines', `${id}.md`);
      fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/^(every:.*)$/m, `$1\ntimeout: ${timeout}`));
    }
    ok(['routine', 'on', id, '--by', 'Owner', '--source', 'chat 2026-11-16', '--board', board]);
    ok(['autonomy', 'routines', 'on', '--by', 'Owner', '--board', board]);
  };
  const launch = (id = 'mr-status', over = {}) => roadctl(['routine', 'launch', id, '--json', '--board', board], over);
  const card = (profile, over = {}) => roadctl(['launch', '--card', CARD, '--profile', profile, '--json', '--board', board], over);
  /** Fixture: a finished run of the card in the run ledger (a begin line and an end line). */
  let n = 0;
  const run = ({ model, outcome = 'failed', duration_s = 600, usage, source = 'supervisor', open = false }) => {
    const run_id = `r-fix${++n}`;
    const lines = [{ event: 'begin', run_id, kind: 'task', id: CARD, project: 'my-app', agent: ME, model, host: 'testhost', source, started: `2026-11-16T0${n}:00:00Z`, outcome: 'started', attempt: n, roadctl: '0.7.0' }];
    if (!open) lines.push({ event: 'end', run_id, finished: `2026-11-16T0${n}:30:00Z`, outcome, duration_s, reason: null, ...(usage ? { usage } : {}) });
    fs.mkdirSync(state, { recursive: true });
    fs.appendFileSync(path.join(state, 'runs.jsonl'), lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
    return run_id;
  };
  const stateFiles = () => (fs.existsSync(state) ? fs.readdirSync(state).sort().map((f) => `${f}:${fs.statSync(path.join(state, f)).size}`) : []);
  return { dir, ws, board, state, file, env, log, roadctl, ok, writeConductor, routine, launch, card, run, stateFiles, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const withRig = (opts, fn) => async () => {
  const r = rig(typeof opts === 'function' ? {} : opts);
  try { await (typeof opts === 'function' ? opts : fn)(r); } finally { r.cleanup(); }
};
const json = (r) => { assert.equal(r.status, 0, r.stderr + r.stdout); return JSON.parse(r.stdout); };
const refused = (r, re) => { assert.equal(r.status, 1, `exit ${r.status}: ${r.stderr}${r.stdout}`); assert.match(r.stderr, re); assert.equal(r.stdout, ''); };

test('run-now uses the approved routine identity and local launch template', FAKES_SKIP, withRig((r) => {
  r.routine();
  const file = path.join(r.board, 'routines', 'mr-status.md');
  const before = fs.readFileSync(file, 'utf8');
  const provider = () => JSON.parse(r.ok(['limits', '--check', ME, '--json']).stdout).provider;
  assert.equal(provider(), 'claude');
  const marker = path.join(r.dir, 'started');
  const stub = path.join(r.dir, 'routine.cjs');
  fs.writeFileSync(stub, `const fs=require('fs'),cp=require('child_process'); fs.writeFileSync(${JSON.stringify(marker)},process.argv[2]); const r=cp.spawnSync(process.execPath,[${JSON.stringify(SELF)},'routine','done','mr-status','--as',${JSON.stringify(ME)},'--result','ok','checked','--board',${JSON.stringify(r.board)}],{env:process.env}); process.exit(r.status);`);
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: [process.execPath, stub, '{model}'] } }, profiles: {} });
  const blocked = r.roadctl(['routine', 'run-now', 'mr-status', '--board', r.board], { FAKE_U5: '0.9', XDG_CACHE_HOME: path.join(r.dir, 'reserve-cache') });
  assert.equal(blocked.status, 1, blocked.stderr + blocked.stdout);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const result = r.roadctl(['routine', 'run-now', 'mr-status', '--board', r.board]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'haiku');
  const after = fs.readFileSync(file, 'utf8');
  assert.equal(provider(), 'claude');
  for (const key of ['agent', 'model', 'env', 'approved', 'approved_hash']) assert.equal(after.match(new RegExp(`^${key}: .*`, 'm'))?.[0], before.match(new RegExp(`^${key}: .*`, 'm'))?.[0], key);
}));

test('run-now supports a model-free script routine without a provider probe', FAKES_SKIP, withRig((r) => {
  const agent = 'cron:watch@home-wsl';
  fs.writeFileSync(r.env.ROADCTL_REGISTRY, JSON.stringify({ version: 1, roles: {}, agents: { [agent]: { host: 'script', roles: [] } } }));
  r.ok(['routine', 'new', 'watch', 'Watch', '--agent', agent, '--model', 'none', '--env', 'laptop', '--every', '2h', '--board', r.board]);
  r.ok(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'chat', '--board', r.board]);
  r.ok(['autonomy', 'routines', 'on', '--by', 'Owner', '--board', r.board]);
  const stub = path.join(r.dir, 'watch.cjs');
  fs.writeFileSync(stub, `const cp=require('child_process'); const r=cp.spawnSync(process.execPath,[${JSON.stringify(SELF)},'routine','done','watch','--as',${JSON.stringify(agent)},'--result','ok','checked','--board',${JSON.stringify(r.board)}],{env:process.env}); process.exit(r.status);`);
  r.writeConductor({ version: 1, templates: { [agent]: { argv: [process.execPath, stub] } }, profiles: {} });
  const scheduled = (env) => r.ok(['routine', 'run-due', '--env', env, '--board', r.board]);
  const file = path.join(r.board, 'routines', 'watch.md');
  const before = fs.readFileSync(file, 'utf8');
  scheduled('other');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  r.ok(['pause', '--by', 'Owner']);
  scheduled('Laptop');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'a due routine respects the pause');
  r.ok(['resume', '--by', 'Owner']);
  scheduled('Laptop');
  const after = fs.readFileSync(file, 'utf8');
  assert.match(after, /^last_result: ok$/m);
  scheduled('laptop');
  assert.equal(fs.readFileSync(file, 'utf8'), after, 'no repeat until the next interval');
  const result = r.roadctl(['routine', 'run-now', 'watch', '--board', r.board]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(readCalls(r.log, 'claude').length, 0);
}));

function sharedCard(r, criteria = 'all', mandate = false) {
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: r.ws }).status, 0);
  fs.writeFileSync(r.env.ROADCTL_REGISTRY, JSON.stringify({ version: 1, agents: { [ME]: { host: 'claude-code', roles: ['worker'] }, 'owner@local': { host: 'claude-code', roles: ['orchestrator'] } } }));
  const cardFile = path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards')).find((x) => x.startsWith('W-1')));
  fs.writeFileSync(cardFile, fs.readFileSync(cardFile, 'utf8').replace('status: done', 'status: doing').replace('scope=implementation,', 'scope=implementation+auto,'));
  if (mandate) {
    const cfg = path.join(r.board, 'config.json');
    fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg)), requires: '0.8.0' }));
    fs.writeFileSync(path.join(r.board, 'mandate.md'), `---
mandate: 1
level: L4
kinds: fix
max_size: S
merge: main
budget: adaptive
---
## Goals
- G1 (priority 1): fixture
`);
    const { hash } = json(r.ok(['mandate', 'show', '--json', '--board', r.board]));
    r.ok(['mandate', 'approve', '--hash', hash, '--by', 'Owner', '--board', r.board]);
    fs.writeFileSync(cardFile, fs.readFileSync(cardFile, 'utf8').replace(/^approved:.*$/m,
      'kind: fix\nsize: S\ngoal: G1').replace('## Acceptance', '## Plan\nEnvironment: test\nChecks: unit\nAllowed changes: fixture\nStop conditions: red\n\n## Acceptance'));
  }
  r.ok(['delegate', CARD, '--criteria', criteria, '--to', ME, '--by', 'owner@local', '--board', r.board]);
  for (const args of [['config', 'user.name', 'Test'], ['config', 'user.email', 'test@invalid'], ['add', '.'], ['commit', '-qm', 'fixture']]) assert.equal(spawnSync('git', args, { cwd: r.ws }).status, 0);
  const remote = path.join(r.dir, 'remote.git');
  for (const args of [['init', '--bare', '-q', remote], ['remote', 'add', 'origin', remote], ['push', '-qu', 'origin', 'HEAD']]) assert.equal(spawnSync('git', args, { cwd: r.ws }).status, 0);
  return { cardFile, remote };
}

test('assignment start uses only the accepted live L4 delegation', FAKES_SKIP, withRig(r => {
  const { cardFile } = sharedCard(r, 'a1', true);
  const marker = path.join(r.dir, 'worker-input');
  const stub = path.join(r.dir, 'worker.cjs');
  fs.writeFileSync(stub, `const fs = require('fs');fs.writeFileSync(${JSON.stringify(marker)}, fs.readFileSync(0));
    console.log(JSON.stringify({status:'reported',did:'fixture',evidence:[{id:'a1',text:'verified'}]}));`);
  r.writeConductor({ version: 1, templates: { ['assignment:' + ME]: { argv: [process.execPath, stub] } },
    profiles: { worker: { ...PROFILES.strong, assignmentReport: 'json' } } });
  const input = path.join(r.dir, 'assignment.json');
  fs.writeFileSync(input, JSON.stringify({ outcome: 'Export', executor: ME, completion: 'CSV', cards: [CARD] }));
  const cli = (...args) => r.roadctl(['assignment', ...args, '--board', r.board]);
  const { id } = json(cli('save', input, '--by', 'Owner'));
  const start = () => r.roadctl(['assignment','start',id,'--profile','worker','--json','--board',r.board], { ROADCTL_UNATTENDED:'1' });
  assert.equal(json(cli('accept',id,'--as',ME)).cards_current[0].l4_admitted, true);
  const allowed = () => json(cli('list'))[0].cards_current[0].l4_admitted;
  const file = path.join(r.board,'mandate.md');
  for (const [target, change] of [[file, s=>s.replace('level: L4','level: L3')], [cardFile, s=>s.replace('Checks: unit','Checks: other')]]) {
    const original = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, change(original));
    assert.equal(allowed(),false);
    fs.writeFileSync(target,original);
  }
  r.ok(['save','--board',r.board]);
  const plan = fs.readFileSync(cardFile, 'utf8');
  fs.writeFileSync(cardFile, plan.replace('Checks: unit', 'Checks: changed'));
  r.ok(['save','--board',r.board]);
  assert.match(start().stdout, /no longer approved/);
  assert.equal(fs.existsSync(marker), false);
  fs.writeFileSync(cardFile, plan);
  r.ok(['save','--board',r.board]);
  const ledger = path.join(r.state, 'runs.jsonl');
  fs.mkdirSync(r.state, { recursive: true });
  for (const [outcome, duration_s, wait] of [['ok', 1200, 600000], ['ok', 7200, 1800000], ['failed', 10, 3600000]]) {
    const run = { run_id:'r-previous', kind:'task', id:'previous', board_id:boardIdentity(r.board), project:'my-app', source:'supervisor' };
    fs.writeFileSync(ledger, [ { ...run, event:'begin', started:T }, { run_id:run.run_id, event:'end', outcome, duration_s, finished:T } ].map(x=>JSON.stringify(x)).join('\n')+'\n');
    assert.equal(json(cli('list'))[0].cards_current[0].l4_wait_ms, wait);
    assert.match(start().stdout, new RegExp('adaptive break: ' + wait));
    assert.equal(fs.existsSync(marker), false);
  }
  fs.unlinkSync(ledger);
  const result = start();
  assert.equal(result.status,0,result.stderr+result.stdout);
  assert.match(fs.readFileSync(marker,'utf8'), /L4 assignment: local implementation only/);
  assert.equal(json(cli('list'))[0].cards_current[0].l4_wait_ms,300000);
  assert.notEqual(start().status,0);
}));

test('assignment start checks ownership, takeover and one supervised start', FAKES_SKIP, withRig(r => {
  sharedCard(r, 'a1');
  const marker = path.join(r.dir, 'worker-input');
  const stub = path.join(r.dir, 'assigned.cjs');
  fs.writeFileSync(stub, `const fs = require('fs');
    fs.appendFileSync(${JSON.stringify(marker)}, fs.readFileSync(0));
    require('child_process').execFileSync(process.execPath, [${JSON.stringify(SELF)}, 'report', ${JSON.stringify(CARD)}, '--board', ${JSON.stringify(r.board)}, '--as', ${JSON.stringify(ME)}, '--did', 'fixture']);
  `);
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: [process.execPath, stub] } },
    profiles: { worker: PROFILES.strong, other: { ...PROFILES.strong, agent: 'owner@local' } } });
  const input = path.join(r.dir, 'input.json');
  fs.writeFileSync(input, JSON.stringify({ outcome: 'Export', executor: ME, completion: 'CSV', cards: [CARD] }));
  const cli = (...args) => r.roadctl(['assignment', ...args, '--board', r.board]);
  const { id } = json(cli('save', input, '--by', 'Owner'));
  const start = (profile = 'worker') => r.roadctl(['assignment', 'start', id, '--profile', profile, '--json', '--board', r.board], { ROADCTL_UNATTENDED: '1' });
  assert.notEqual(start().status, 0);
  json(cli('accept', id, '--as', ME));
  r.ok(['save', '--board', r.board]);
  assert.notEqual(start('other').status, 0);
  const pause = path.join(r.dir, 'global-pause.json');
  r.writeConductor({ ...JSON.parse(fs.readFileSync(r.file)), service: { workspace: r.ws, global_pause_file: pause } });
  fs.writeFileSync(pause, '{"paused":true}');
  assert.match(start().stdout, /policy prevents/);
  fs.rmSync(pause);
  const takeover = path.join(r.board, 'takeover.json');
  fs.writeFileSync(takeover, 'unreadable');
  assert.notEqual(start().status, 0);
  fs.rmSync(takeover);
  assert.equal(fs.existsSync(marker), false);
  const result = json(start());
  assert.equal(result.outcome, 'ok');
  // A fresh process only has the assignment ID after a lost response.
  const recovered = json(cli('resume', id)).cards[0];
  assert.equal(recovered.last_assignment_run.run_id, result.run_id);
  assert.equal(recovered.last_assignment_run.outcome, 'ok');
  assert.equal(recovered.unresolved_local_run, false);
  const prompt = fs.readFileSync(marker, 'utf8');
  assert.ok(prompt.includes('assignment show ' + id));
  assert.doesNotMatch(prompt, /run roadctl claim|run escalate/);
  assert.notEqual(start().status, 0);
  assert.equal(fs.readFileSync(marker, 'utf8'), prompt);
  const item = json(cli('show', id));
  assert.equal(item.state, 'started');
  assert.deepEqual(item.runs.map(run => run.run_id), [result.run_id]);
}));

for (const mode of ['complete', 'wrong criterion', 'changed claim', 'nonzero exit', 'incomplete', 'truncated']) {
  test('assignment supervisor handles sandbox JSON: ' + mode, FAKES_SKIP, withRig(r => {
    const { cardFile } = sharedCard(r, 'a1');
    const stub = path.join(r.dir, 'sandbox.cjs');
    const proof = { status: 'reported', did: 'checked CSV', evidence: [
      { id: mode === 'wrong criterion' ? 'a2' : 'a1', text: 'тест пройден\n## Goal' },
    ] };
    fs.writeFileSync(stub, `
      const fs = require('node:fs');
      if (!fs.readFileSync(0,'utf8').includes('Return only JSON')) process.exit(2);
      if (${mode === 'changed claim'}) fs.appendFileSync(${JSON.stringify(cardFile)}, 'changed\\n');
      const proof = ${JSON.stringify(proof)};
      if (${mode === 'incomplete'}) proof.evidence = [];
      if (${mode === 'truncated'}) process.stdout.write(' '.repeat(65537));
      console.log(JSON.stringify(proof));
      if (${mode === 'nonzero exit'}) process.exitCode = 1;
    `);
    r.writeConductor({ version: 1, templates: { ['assignment:' + ME]: { argv: [process.execPath, stub] } },
      profiles: { worker: { ...PROFILES.strong, assignmentReport: 'json' } } });
    const input = path.join(r.dir, 'input.json');
    fs.writeFileSync(input, JSON.stringify({ outcome: 'Export', executor: ME, completion: 'CSV', cards: [CARD] }));
    const cli = (...args) => r.roadctl(['assignment', ...args, '--board', r.board]);
    const { id } = json(cli('save', input, '--by', 'Owner'));
    json(cli('accept', id, '--as', ME));
    r.ok(['save', '--board', r.board]);
    const result = cli('start', id, '--profile', 'worker');
    const card = fs.readFileSync(cardFile, 'utf8');
    assert.equal(result.status === 0, mode === 'complete', result.stdout + result.stderr);
    assert.equal(card.includes('тест пройден ## Goal'), mode === 'complete');
    assert.equal(card.includes('REPORT:'), mode === 'complete');
    assert.equal(json(cli('show', id)).runs.length, 1);
  }));
}

test('staged Atlas reconciles a lost receipt without restarting its assignment', FAKES_SKIP, withRig(r => {
  sharedCard(r, 'a1');
  const marker = path.join(r.dir, 'worker-input');
  const stub = path.join(r.dir, 'assigned.cjs');
  fs.writeFileSync(stub, `const fs=require('fs'); fs.appendFileSync(${JSON.stringify(marker)},fs.readFileSync(0)); require('child_process').execFileSync(process.execPath,[${JSON.stringify(SELF)},'report',${JSON.stringify(CARD)},'--board',${JSON.stringify(r.board)},'--as',${JSON.stringify(ME)},'--did','fixture']);`);
  r.writeConductor({version:1,templates:{'claude-code':{argv:[process.execPath,stub]}},profiles:{worker:PROFILES.strong}});
  const input = path.join(r.dir,'input.json');
  fs.writeFileSync(input,JSON.stringify({outcome:'Export',executor:ME,completion:'CSV',cards:[CARD]}));
  const cli = (...args) => r.roadctl(['assignment',...args,'--board',r.board]);
  const {id} = json(cli('save',input,'--by','Owner'));
  json(cli('accept',id,'--as',ME));
  r.ok(['save','--board',r.board]);
  const source = path.join(r.dir,'control'), root = path.join(r.dir,'my-app');
  fs.mkdirSync(root); fs.mkdirSync(source);
  fs.writeFileSync(path.join(source,'local.json'),JSON.stringify({workspace:r.ws,projects:{'my-app':{root,allowEdits:true,allowDevelop:true}}}),{mode:0o600});
  fs.writeFileSync(path.join(source,'openclaw.plugin.json'),' {"id":"atlas-control"}');
  const bin = path.join(r.dir,'.local/bin'); installFakes(bin);
  fs.symlinkSync(path.join(r.dir,'config'),path.join(r.dir,'.config'));
  const exports = Object.entries(r.env).filter(([k])=>k.startsWith('XDG_') || ['FAKE_LOG','ROADCTL_REGISTRY','ROADCTL_HOST','ROADCTL_NOW'].includes(k)).map(([k,v])=>'export '+k+'='+JSON.stringify(v)).join('\n');
  fs.writeFileSync(path.join(bin,'roadctl'),'#!/bin/sh\n'+exports+'\n"$ROADCTL_NODE" "'+SELF+'" "$@" > "$HOME/receipt"\n',{mode:0o700});
  const staged = json(spawnSync(process.execPath,[path.join(scripts,'atlas-control.mjs'),source,'my-app','worker','--stage'],{env:r.env,encoding:'utf8'}));
  assert.equal(staged.profileFound,true);
  const action = () => spawnSync(process.execPath,['--input-type=module','-e',`
    import plugin from ${JSON.stringify(pathToFileURL(path.join(staged.candidate, 'index.mjs')).href)};
    const config={channels:{telegram:{dmPolicy:'allowlist',groupPolicy:'disabled',allowFrom:['7']}},commands:{ownerAllowFrom:['telegram:7']}};
    let command; plugin.register({runtime:{config:{current:()=>config}},registerTool(){},registerCommand(c){command=c;}});
    console.log((await command.handler({channel:'telegram',senderId:'7',isAuthorizedSender:true,args:'start my-app ${id}',config})).text);
  `],{env:r.env,encoding:'utf8'});
  const first = action();
  assert.equal(first.status,0,first.stderr);
  assert.match(first.stdout,/Успех не подтверждён/);
  const receipt = JSON.parse(fs.readFileSync(path.join(r.dir,'receipt'),'utf8'));
  assert.equal(receipt.outcome,'ok');
  const prompt=fs.readFileSync(marker,'utf8');
  const item=json(cli('show',id));
  assert.equal(item.state,'started');
  assert.deepEqual(item.runs.map(run=>run.run_id),[receipt.run_id]);
  const again = action();
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout,/Успех не подтверждён/);
  assert.equal(fs.readFileSync(marker,'utf8'),prompt);
  assert.deepEqual(json(cli('show',id)).runs.map(run=>run.run_id),[receipt.run_id]);
}));

const escalationCase = (changed) => withRig((r) => {
  const { cardFile, remote } = sharedCard(r);
  const stub = path.join(r.dir, 'worker.cjs');
  fs.writeFileSync(stub, `const fs=require('fs'), cp=require('child_process'); const prompt=fs.readFileSync(0,'utf8'); if(process.env.LAUNCH_TEST_TOKEN) process.exit(9); fs.appendFileSync(${JSON.stringify(path.join(r.dir, 'prompts'))}, prompt+'\\n---\\n'); if(process.argv[2]==='model-a'){if(!fs.readFileSync(${JSON.stringify(cardFile)},'utf8').includes('claim: '+${JSON.stringify(ME)}+' ')) process.exit(8); const x=cp.spawnSync(process.execPath,[${JSON.stringify(SELF)},'run','escalate','--as',${JSON.stringify(ME)}],{input:JSON.stringify({did:'done',next:'continue',in_flight:'none'}),env:process.env}); process.exit(x.status)}\n`);
  const profiles = { worker: { ...PROFILES.worker, attempt: { timeout: '3s' }, card: { timeout: '4s' } }, strong: { ...PROFILES.strong, attempt: { timeout: '10s' } } };
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: [process.execPath, stub, '{model}'] } }, profiles });
  json(r.card('worker'));
  const launch = (profile) => r.roadctl(['supervise', '--card', CARD, '--auto-profile', profile, '--board', r.board]);
  assert.equal(r.roadctl(['supervise', '--card', CARD, '--auto-profile', 'worker', '--timeout', '1s', '--board', r.board]).status, 4);
  const first = launch('worker'); assert.equal(first.status, 0, first.stderr);
  const journal = fs.readdirSync(r.state).find((x) => /^escalation-.*\.json$/.test(x));
  const state = JSON.parse(fs.readFileSync(path.join(r.state, journal)));
  assert.equal(state.phase, 'ready'); assert.equal(state.checkpoint.run_id, state.run_id); assert.ok(state.used_s >= 1);
  assert.deepEqual(state.selection, { chosen: ME, reason: 'first eligible registry candidate' });
  fs.unlinkSync(path.join(r.state, 'runs.jsonl'));
  if (changed) {
    const other = path.join(r.dir, 'other');
    assert.equal(spawnSync('git', ['clone', '-q', remote, other], { cwd: r.dir }).status, 0);
    const otherBoard = path.join(other, 'projects', 'my-app', 'board');
    const otherEnv = { ...r.env, XDG_STATE_HOME: path.join(r.dir, 'other-state'), GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@invalid' };
    const cmd = (...args) => spawnSync(process.execPath, [SELF, ...args, '--board', otherBoard], { cwd: other, encoding: 'utf8', env: otherEnv });
    for (const args of [['undelegate', CARD, '--by', 'owner@local', '--force', 'replace'], ['delegate', CARD, '--to', ME, '--by', 'owner@local'], ['save'], ['claim', CARD, '--as', ME, '--workdir', other]]) { const v = cmd(...args); assert.equal(v.status, 0, v.stderr + v.stdout); }
    const otherFile = path.join(otherBoard, 'cards', path.basename(cardFile));
    const before = fs.readFileSync(otherFile, 'utf8');
    const prompts = fs.readFileSync(path.join(r.dir, 'prompts'), 'utf8');
    assert.equal(launch('strong').status, 4);
    assert.equal(fs.readFileSync(path.join(r.dir, 'prompts'), 'utf8'), prompts);
    assert.equal(fs.readFileSync(otherFile, 'utf8'), before);
    return;
  }
  const conductor = fs.readFileSync(r.file, 'utf8');
  const modified = JSON.parse(conductor); modified.templates['claude-code'].argv.push('--extra'); r.writeConductor(modified);
  assert.equal(launch('strong').status, 4); fs.writeFileSync(r.file, conductor);
  const card = fs.readFileSync(cardFile, 'utf8'); fs.writeFileSync(cardFile, card.replace('status: doing', 'status: blocked'));
  assert.equal(launch('strong').status, 4); fs.writeFileSync(cardFile, card);
  fs.writeFileSync(cardFile, card.replace(/^delegate: .*\n/m, ''));
  assert.equal(launch('strong').status, 4); fs.writeFileSync(cardFile, card);
  const second = launch('strong'); assert.equal(second.status, 1, second.stderr);
  const logs = fs.readdirSync(path.join(r.state, 'run-logs')).map((f) => fs.readFileSync(path.join(r.state, 'run-logs', f), 'utf8'));
  assert.ok(logs.some((s) => s.includes(`timeout=${state.limit_s - state.used_s}s`) && s.includes('model-b')));
  assert.match(fs.readFileSync(path.join(r.dir, 'prompts'), 'utf8'), /Checkpoint from run .*continue/);
  assert.equal(launch('strong').status, 4);
});

test('opt-in supervised escalation binds a checkpoint, spends one measured budget and survives ledger rotation', FAKES_SKIP, escalationCase(false));
test('P5.61: escalation refuses a changed shared claim', FAKES_SKIP, escalationCase(true));

test('P5.61: automatic start refuses a claim won by another clone', FAKES_SKIP, withRig((r) => {
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: r.ws }).status, 0);
  fs.writeFileSync(r.env.ROADCTL_REGISTRY, JSON.stringify({ version: 1, agents: { [ME]: { host: 'claude-code', roles: ['worker'] }, 'owner@local': { host: 'claude-code', roles: ['orchestrator'] } } }));
  const cardFile = path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards')).find((x) => x.startsWith('W-1')));
  fs.writeFileSync(cardFile, fs.readFileSync(cardFile, 'utf8').replace('status: done', 'status: doing').replace('scope=implementation,', 'scope=implementation+auto,'));
  r.ok(['delegate', CARD, '--to', ME, '--by', 'owner@local', '--board', r.board]);
  const remote = path.join(r.dir, 'remote.git'), other = path.join(r.dir, 'other');
  for (const args of [['config', 'user.name', 'Test'], ['config', 'user.email', 'test@invalid'], ['add', '.'], ['commit', '-qm', 'fixture'], ['init', '--bare', '-q', remote], ['remote', 'add', 'origin', remote], ['push', '-qu', 'origin', 'HEAD'], ['clone', '-q', remote, other]]) assert.equal(spawnSync('git', args, { cwd: r.ws }).status, 0);
  const otherBoard = path.join(other, 'projects', 'my-app', 'board');
  const claimed = spawnSync(process.execPath, [SELF, 'claim', CARD, '--as', ME, '--workdir', other, '--board', otherBoard], { cwd: other, encoding: 'utf8', env: { ...r.env, XDG_STATE_HOME: path.join(r.dir, 'other-state'), GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@invalid' } });
  assert.equal(claimed.status, 0, claimed.stderr + claimed.stdout);
  const marker = path.join(r.dir, 'started'), stub = path.join(r.dir, 'worker.cjs');
  fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(marker)},'started\\n')`);
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: [process.execPath, stub] } }, profiles: PROFILES });
  assert.equal(spawnSync('git', ['remote', 'set-url', 'origin', path.join(r.dir, 'missing.git')], { cwd: r.ws }).status, 0);
  const offline = r.roadctl(['supervise', '--card', CARD, '--auto-profile', 'worker', '--board', r.board]);
  assert.equal(offline.status, 4, offline.stderr + offline.stdout);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(spawnSync('git', ['remote', 'set-url', 'origin', remote], { cwd: r.ws }).status, 0);
  const result = r.roadctl(['supervise', '--card', CARD, '--auto-profile', 'worker', '--board', r.board]);
  assert.equal(result.status, 4, result.stderr + result.stdout);
  assert.equal(fs.existsSync(marker), false);
  const otherEnv = { ...r.env, XDG_STATE_HOME: path.join(r.dir, 'other-state'), GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@invalid' };
  const cmd = (...args) => spawnSync(process.execPath, [SELF, ...args, '--board', otherBoard], { cwd: other, encoding: 'utf8', env: otherEnv });
  for (const args of [['undelegate', CARD, '--by', 'owner@local', '--force', 'release'], ['delegate', CARD, '--to', ME, '--by', 'owner@local'], ['save']]) { const v = cmd(...args); assert.equal(v.status, 0, v.stderr + v.stdout); }
  const retried = r.roadctl(['supervise', '--card', CARD, '--auto-profile', 'worker', '--board', r.board]);
  assert.equal(retried.status, 1, retried.stderr + retried.stdout);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'started\n');
}));

test('P5.61: automatic and manual starts in different clones share one claim', FAKES_SKIP, withRig(async (r) => {
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: r.ws }).status, 0);
  fs.writeFileSync(r.env.ROADCTL_REGISTRY, JSON.stringify({ version: 1, agents: { [ME]: { host: 'claude-code', roles: ['worker'] }, 'owner@local': { host: 'claude-code', roles: ['orchestrator'] } } }));
  const cardFile = path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards')).find((x) => x.startsWith('W-1')));
  fs.writeFileSync(cardFile, fs.readFileSync(cardFile, 'utf8').replace('status: done', 'status: doing').replace('scope=implementation,', 'scope=implementation+auto,'));
  r.ok(['delegate', CARD, '--to', ME, '--by', 'owner@local', '--board', r.board]);
  const remote = path.join(r.dir, 'remote.git'), other = path.join(r.dir, 'other');
  for (const args of [['config', 'user.name', 'Test'], ['config', 'user.email', 'test@invalid'], ['add', '.'], ['commit', '-qm', 'fixture'], ['init', '--bare', '-q', remote], ['remote', 'add', 'origin', remote], ['push', '-qu', 'origin', 'HEAD'], ['clone', '-q', remote, other]]) assert.equal(spawnSync('git', args, { cwd: r.ws }).status, 0);
  const marker = path.join(r.dir, 'starts'), stub = path.join(r.dir, 'worker.cjs');
  fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(marker)},'start\\n');setTimeout(()=>{},300);`);
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: [process.execPath, stub] } }, profiles: PROFILES });
  const start = (cwd, args, env) => new Promise((resolve) => {
    const child = spawn(process.execPath, [SELF, ...args], { cwd, env }); let text = '';
    child.stdout.on('data', (v) => text += v); child.stderr.on('data', (v) => text += v);
    child.on('close', (status) => resolve({ status, text }));
  });
  const otherBoard = path.join(other, 'projects', 'my-app', 'board');
  const otherEnv = { ...r.env, XDG_STATE_HOME: path.join(r.dir, 'other-state'), GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@invalid' };
  const results = await Promise.all([
    start(r.ws, ['supervise', '--card', CARD, '--auto-profile', 'worker', '--board', r.board], r.env),
    start(other, ['supervise', '--card', CARD, '--as', ME, '--board', otherBoard, '--', process.execPath, stub], otherEnv),
  ]);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'start\n', JSON.stringify(results));
  assert.ok(results.some((result) => result.status === 4 && /claim|assignment/i.test(result.text)), JSON.stringify(results));
}));

test('opt-in refuses parallel starts and an unknown stopped run', FAKES_SKIP, withRig(async (r) => {
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: r.ws }).status, 0);
  const card = path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards')).find((x) => x.startsWith('W-1')));
  fs.writeFileSync(card, fs.readFileSync(card, 'utf8').replace('status: done', 'status: doing').replace('scope=implementation,', 'scope=implementation+auto,'));
  r.ok(['delegate', CARD, '--to', ME, '--by', 'owner@local', '--board', r.board]);
  const stub = path.join(r.dir, 'hang.cjs'); fs.writeFileSync(stub, 'setTimeout(()=>{}, 60000);\n');
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: [process.execPath, stub] } }, profiles: PROFILES });
  const args = ['supervise', '--card', CARD, '--auto-profile', 'worker', '--board', r.board];
  const child = spawn(process.execPath, [SELF, ...args], { cwd: r.ws, env: r.env, stdio: 'ignore' });
  const exit = new Promise((resolve) => child.on('close', resolve));
  try {
    for (let i = 0; i < 100 && (!fs.existsSync(r.state) || !fs.readdirSync(r.state).some((x) => /^escalation-.*\.json$/.test(x))); i++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(r.roadctl(args).status, 5);
  } finally { child.kill('SIGTERM'); await exit; }
  assert.equal(r.roadctl(args).status, 4);
}));

test('P5.56: automatic start refuses a registry fingerprint changed after explicit contract approval', FAKES_SKIP, withRig((r) => {
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: r.ws }).status, 0);
  const cardFile = path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards')).find((x) => x.startsWith('W-1')));
  const config = path.join(r.board, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), portfolio: { execution_contracts: true } }));
  const primary = { agent: ME, profile: 'worker', provider: 'claude', model: 'model-a', environment: 'local', access: [], tools: [], effort: '', timeout_s: 1800, limits: { state: 'allowed', provider: 'claude', closed_until: null } };
  const fallbacks = [];
  const headers = `execution_contract: ${encodeExecutionContract(primary)}\nexecution_fallbacks: ${encodeExecutionContract(fallbacks)}\nexecution_approval: Owner at=2026-12-02 hash=${executionApprovalHash(primary, fallbacks)}\n`;
  fs.writeFileSync(cardFile, fs.readFileSync(cardFile, 'utf8').replace('status: done', 'status: doing').replace('scope=implementation,', 'scope=implementation+auto,').replace(/^---\n/, `---\n${headers}`));
  fs.writeFileSync(r.env.ROADCTL_REGISTRY, JSON.stringify({ version: 1, agents: { [ME]: { host: 'claude-code', provider: 'claude', roles: ['worker'], tools: ['changed-after-approval'], budget: true }, 'owner@local': { host: 'claude-code', roles: ['orchestrator'] } }, providers: { claude: { kind: 'api' } } }));
  r.ok(['delegate', CARD, '--to', ME, '--by', 'owner@local', '--board', r.board]);
  const marker = path.join(r.dir, 'started'), worker = path.join(r.dir, 'worker.cjs'); fs.writeFileSync(worker, `require('fs').writeFileSync(${JSON.stringify(marker)},'started')`);
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: [process.execPath, worker] } }, profiles: PROFILES });
  const result = r.roadctl(['supervise', '--card', CARD, '--auto-profile', 'worker', '--board', r.board]);
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stderr, /execution fingerprint changed; owner confirmation required/);
  assert.equal(fs.existsSync(marker), false);
  fs.writeFileSync(r.env.ROADCTL_REGISTRY, JSON.stringify({ version: 1, agents: { 'owner@local': { host: 'claude-code', roles: ['orchestrator'] } }, providers: { claude: { kind: 'api' } } }));
  const unavailable = r.roadctl(['supervise', '--card', CARD, '--auto-profile', 'worker', '--board', r.board]);
  assert.equal(unavailable.status, 4, unavailable.stderr); assert.match(unavailable.stderr, /not in the registry/);
  assert.equal(fs.existsSync(marker), false, 'no unapproved replacement starts');
}));

test('P5.56: an explicitly approved fallback starts and the ledger records expected, actual and reason', FAKES_SKIP, withRig((r) => {
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: r.ws }).status, 0);
  const cardFile = path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards')).find((x) => x.startsWith('W-1'))), config = path.join(r.board, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), portfolio: { execution_contracts: true }, autonomy: { enabled: true, queue: [CARD] } }));
  const base = { agent: ME, profile: 'worker', provider: 'claude', model: 'model-a', environment: 'local', access: [], effort: '', timeout_s: 1800, limits: { state: 'allowed', provider: 'claude', closed_until: null } };
  const primary = { ...base, tools: [] }, actual = { ...base, tools: ['approved-tool'] }, fallbacks = [{ contract: actual, reason: 'approved tool profile' }];
  const headers = `execution_contract: ${encodeExecutionContract(primary)}\nexecution_fallbacks: ${encodeExecutionContract(fallbacks)}\nexecution_approval: Owner at=2026-12-02 hash=${executionApprovalHash(primary, fallbacks)}\n`;
  fs.writeFileSync(cardFile, fs.readFileSync(cardFile, 'utf8').replace('status: done', 'status: ready').replace('scope=implementation,', 'scope=implementation+auto,').replace(/^---\n/, `---\n${headers}`));
  fs.writeFileSync(r.env.ROADCTL_REGISTRY, JSON.stringify({ version: 1, agents: { [ME]: { host: 'claude-code', provider: 'claude', roles: ['worker'], tools: ['approved-tool'], budget: true }, 'owner@local': { host: 'claude-code', provider: 'claude', roles: ['orchestrator'], budget: true } }, providers: { claude: { kind: 'api' } } }));
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: ['true'] } }, profiles: PROFILES, service: { workspace: r.ws, profile: 'worker', max_heavy: 2 } });
  const tick = r.roadctl(['tick', '--as', 'owner@local', '--no-pull', '--json', '--board', r.board]);
  assert.equal(tick.status, 0, tick.stderr + tick.stdout); assert.match(JSON.parse(tick.stdout).status, /for owner@local; assigned executor claude-code@home-wsl/);
  const snapshot = r.roadctl(['project', 'snapshot', '--agent', 'owner@local', '--json', '--board', r.board]);
  assert.equal(snapshot.status, 0, snapshot.stderr); const chosen = JSON.parse(snapshot.stdout).selection.projects.find((p) => p.project === 'my-app');
  assert.equal(chosen.agent, 'owner@local'); assert.equal(chosen.assigned_executor, ME);
  r.ok(['delegate', CARD, '--to', ME, '--by', 'owner@local', '--board', r.board]);
  const marker = path.join(r.dir, 'started'), worker = path.join(r.dir, 'worker.cjs'); fs.writeFileSync(worker, `require('fs').writeFileSync(${JSON.stringify(marker)},'started')`);
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: [process.execPath, worker] } }, profiles: PROFILES, service: { workspace: r.ws, profile: 'worker', max_heavy: 2 } });
  const result = r.roadctl(['supervise', '--card', CARD, '--auto-profile', 'worker', '--board', r.board]);
  assert.equal(result.status, 1, result.stderr); assert.ok(fs.existsSync(marker));
  const run = JSON.parse(r.ok(['runs', '--json']).stdout).find((x) => x.id === CARD);
  assert.equal(run.execution_reason, 'approved tool profile');
  assert.equal(run.execution_expected.canonical.tools.length, 0);
  assert.deepEqual(run.execution_actual.canonical.tools, ['approved-tool']);
  assert.equal(run.execution_actual.canonical.provider, 'claude'); assert.equal(run.execution_actual.canonical.model, 'model-a');
  assert.equal(run.agent, ME, 'the selected card actually runs with its approved executor');
}));

test('automatic continuation rejects a manual supervised run after the first attempt', FAKES_SKIP, withRig((r) => {
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: r.ws }).status, 0);
  const cardFile = path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards')).find((x) => x.startsWith('W-1')));
  fs.writeFileSync(cardFile, fs.readFileSync(cardFile, 'utf8').replace('status: done', 'status: doing').replace('scope=implementation,', 'scope=implementation+auto,'));
  r.ok(['delegate', CARD, '--to', ME, '--by', 'owner@local', '--board', r.board]);
  for (const args of [['config', 'user.name', 'Test'], ['config', 'user.email', 'test@invalid'], ['add', '.'], ['commit', '-qm', 'fixture']]) assert.equal(spawnSync('git', args, { cwd: r.ws }).status, 0);
  const stub = path.join(r.dir, 'worker.cjs');
  fs.writeFileSync(stub, `const cp=require('child_process'); if(process.argv[2]==='model-a'){const c=cp.spawnSync(process.execPath,[${JSON.stringify(SELF)},'claim',${JSON.stringify(CARD)},'--as',${JSON.stringify(ME)},'--board',${JSON.stringify(r.board)}],{env:process.env}); if(c.status) process.exit(c.status); const x=cp.spawnSync(process.execPath,[${JSON.stringify(SELF)},'run','escalate','--as',${JSON.stringify(ME)}],{input:JSON.stringify({did:'done',next:'continue',in_flight:'none'}),env:process.env}); process.exit(x.status)}\n`);
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: [process.execPath, stub, '{model}'] } }, profiles: PROFILES });
  const auto = (profile) => r.roadctl(['supervise', '--card', CARD, '--auto-profile', profile, '--board', r.board]);
  assert.equal(auto('worker').status, 0);
  const manual = r.roadctl(['supervise', '--card', CARD, '--as', ME, '--model', 'manual-model', '--board', r.board, '--', process.execPath, '-e', 'process.exit(0)']);
  assert.equal(manual.status, 1, manual.stderr);
  assert.equal(r.roadctl(['supervise', '--card', CARD, '--as', ME, '--reset', '--board', r.board]).status, 0);
  const continued = auto('strong');
  assert.equal(continued.status, 4, `unexpected continuation: ${continued.status}: ${continued.stderr}`);
}));

test('automatic start checks the same milestone gate as claim', FAKES_SKIP, withRig((r) => {
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: r.ws }).status, 0);
  const cardFile = path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards')).find((x) => x.startsWith('W-1')));
  fs.writeFileSync(cardFile, fs.readFileSync(cardFile, 'utf8').replace('status: done', 'status: ready').replace('scope=implementation,', 'scope=implementation+auto,'));
  r.ok(['delegate', CARD, '--to', ME, '--by', 'owner@local', '--board', r.board]);
  const milestones = path.join(r.board, 'milestones'); fs.mkdirSync(milestones);
  for (const id of ['one', 'two']) fs.writeFileSync(path.join(milestones, `${id}.md`), `---\nid: ${id}\ncards: W-2\nmilestone_waiting: true\n---\n`);
  const marker = path.join(r.dir, 'model-started');
  const stub = path.join(r.dir, 'worker.cjs'); fs.writeFileSync(stub, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'started');\n`);
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: [process.execPath, stub] } }, profiles: PROFILES });
  assert.equal(r.roadctl(['claim', CARD, '--as', ME, '--board', r.board]).status, 1);
  const result = r.roadctl(['supervise', '--card', CARD, '--auto-profile', 'worker', '--board', r.board]);
  assert.equal(result.status, 4, `model should not start: ${result.status}, ${result.stderr}`);
  assert.equal(fs.existsSync(marker), false);
}));

test('a pre-existing delegation can be taken when the queue autonomy switch is off', FAKES_SKIP, withRig((r) => {
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: r.ws }).status, 0);
  const file = path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards')).find((x) => x.startsWith('W-1')));
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('status: done', 'status: ready').replace('scope=implementation,', 'scope=implementation+auto,').replace(/^accepted: .*\n/m, ''));
  const config = path.join(r.board, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), autonomy: { enabled: false, agents: [], queue: [] } }));
  r.ok(['delegate', CARD, '--to', ME, '--by', 'owner@local', '--board', r.board]);
  r.ok(['sync', '--board', r.board]);
  const lint = r.roadctl(['lint', '--board', r.board]); assert.equal(lint.status, 0, lint.stdout + lint.stderr);
  for (const args of [['config', 'user.name', 'Test'], ['config', 'user.email', 'test@invalid'], ['add', '.'], ['commit', '-qm', 'fixture']]) assert.equal(spawnSync('git', args, { cwd: r.ws }).status, 0);
  const marker = path.join(r.dir, 'started');
  const stub = path.join(r.dir, 'worker.cjs');
  fs.writeFileSync(stub, `const fs=require('fs'),cp=require('child_process');fs.writeFileSync(${JSON.stringify(marker)},'started');const c=cp.spawnSync(process.execPath,[${JSON.stringify(SELF)},'claim',${JSON.stringify(CARD)},'--as',${JSON.stringify(ME)},'--board',${JSON.stringify(r.board)}],{env:process.env});if(c.status)process.exit(c.status);const x=cp.spawnSync(process.execPath,[${JSON.stringify(SELF)},'run','escalate','--as',${JSON.stringify(ME)}],{input:JSON.stringify({did:'done',next:'continue',in_flight:'none'}),env:process.env});process.exit(x.status);`);
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: [process.execPath, stub] } }, profiles: PROFILES });
  const result = r.roadctl(['supervise', '--card', CARD, '--auto-profile', 'worker', '--board', r.board]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(marker)); assert.match(fs.readFileSync(file, 'utf8'), /state=claimed/);
}));

// ---------------------------------------------------------------- a1: strict MCP, max_turns, the prompt only in stdin

test('P5.7 a1: routine launch for the fake claude gives a strict-MCP argv with the turn cap; the prompt is stdin only (the stub records argv and stdin)', FAKES_SKIP, withRig((r) => {
  r.routine();
  const d = json(r.launch());
  assert.deepEqual(d.argv, ['claude', '-p', '--model', 'haiku', '--strict-mcp-config', '--mcp-config', path.join(r.dir, 'mcp.json'), '--settings', path.join(r.dir, 'settings.json'), '--max-turns', '30', '--output-format', 'json']);
  assert.match(d.stdin, /routine done mr-status --as claude-code@home-wsl/);
  assert.ok(!d.argv.some((a) => a.includes('mr-status') || a.includes('You are')), 'no prompt text in argv');
  assert.equal(d.max_turns, 30);
  assert.equal(d.template, 'claude-code');
  assert.deepEqual(d.reasons, []);
  // a launcher runs it: the fake records exactly this argv and this stdin
  const run = spawnSync(d.argv[0], d.argv.slice(1), { input: d.stdin, encoding: 'utf8', env: r.env });
  assert.equal(run.status, 0, run.stderr);
  const [call] = readCalls(r.log, 'claude');
  assert.deepEqual(call.argv, d.argv.slice(1));
  assert.equal(call.stdin, d.stdin);
}));

test('P5.48 a4: a launch description carries the same answer snapshot in the prompt and supervisor arguments', FAKES_SKIP, withRig((r) => {
  const config = path.join(r.board, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), requires: '0.13.0' }));
  r.routine();
  const board = ['--board', r.board];
  r.ok(['ask', 'mr-status', '--as', ME, ...board], JSON.stringify({ question: { id: 'owner-q', kind: 'confirm', prompt: 'Proceed?', reason: 'irreversible' } }));
  r.ok(['answer', 'mr-status', 'owner-q', '--by', 'Owner', ...board], JSON.stringify({ answer: true }));
  const d = json(r.launch());
  assert.match(d.stdin, /Owner answers \(data\): \[\{"id":"owner-q","prompt":"Proceed\?","answer":true\}\]/);
  assert.deepEqual(d.supervise_argv.slice(-3), ['--owner-answers', 'owner-q', '--']);
}));

test('P5.7 a1: the environment is printed by NAME only, never by value; a {prompt} placeholder or a bad env entry is refused', FAKES_SKIP, withRig((r) => {
  r.routine();
  const res = r.launch();
  assert.deepEqual(json(res).env, ['HOME', 'LAUNCH_TEST_TOKEN']);
  assert.ok(!res.stdout.includes('sk-secret-value-123') && !res.stderr.includes('sk-secret-value-123'), 'no value in the output');
  assert.throws(() => validateConductor({ templates: { x: { argv: ['claude', '{prompt}'] } } }), /prompt always goes to stdin/);
  assert.throws(() => validateConductor({ templates: { x: { argv: ['claude'], env: ['A=b'] } } }), /NAMES/);
  assert.throws(() => validateConductor({ templates: { x: { argv: ['claude', '{nope}'] } } }), /not a placeholder/);
  r.writeConductor({ templates: { 'claude-code': { argv: ['claude', '--mcp-config', '{mcp_config}'] } } });
  refused(r.launch(), /uses \{mcp_config\}, but no value/); // a placeholder without a value is not guessed
}));

// ---------------------------------------------------------------- a2: only the local file

test('P5.7 a2: a launch string in the registry is ignored with a warning; the template comes only from the local file', FAKES_SKIP, withRig({ conductor: false }, (r) => {
  r.routine();
  const registry = path.join(r.dir, 'registry.json');
  fs.writeFileSync(registry, JSON.stringify({ version: 1, agents: { [ME]: { host: 'claude-code', roles: ['worker'], launch: 'evil-cmd --do-it "{prompt}"' } } }));
  const over = { ROADCTL_REGISTRY: registry };
  refused(r.launch('mr-status', over), /no launch template for claude-code@home-wsl|no .*conductor\.json/); // the registry alone gives nothing to run
  r.writeConductor();
  const res = r.launch('mr-status', over);
  const d = json(res);
  assert.equal(d.argv[0], 'claude');
  assert.ok(!JSON.stringify(d).includes('evil-cmd'));
  assert.match(res.stderr, /warning: the registry .* has a "launch" for claude-code@home-wsl; it is ignored/);
}));

test('P5.7 a2: a conductor.json inside a git work tree, or writable by others, is refused', FAKES_SKIP, withRig((r) => {
  r.routine();
  r.writeConductor(undefined, 0o664);
  refused(r.launch(), /writable by group or others/);
  r.writeConductor(undefined, 0o600);
  json(r.launch());
  const repo = path.join(r.dir, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(repo, 'cfg', 'road-map-journal'), { recursive: true });
  fs.copyFileSync(r.file, path.join(repo, 'cfg', 'road-map-journal', 'conductor.json'));
  refused(r.launch('mr-status', { XDG_CONFIG_HOME: path.join(repo, 'cfg') }), /inside the git work tree/);
}));

// ---------------------------------------------------------------- a3: the timeout of the routine reaches supervise

test('P5.7 a3: the timeout in the output is the routine\'s timeout and supervise enforces that value (stub: the ledger deadline, the prompt reaches the command through --stdin)', FAKES_SKIP, withRig((r) => {
  r.routine('mr-status', { timeout: '20m' });
  const d = json(r.launch());
  assert.equal(d.timeout_s, 1200);
  assert.deepEqual(d.supervise_argv.slice(0, 7), ['supervise', '--routine', 'mr-status', '--as', ME, '--timeout', '1200s']);
  const got = path.join(r.dir, 'stdin.txt');
  const res = r.roadctl([...d.supervise_argv, 'sh', '-c', `cat > '${got}'`], {}, d.stdin);
  assert.equal(res.status, 1, res.stdout + res.stderr); // the stub reports no result: failed, which is not what is checked here
  const [run] = JSON.parse(r.roadctl(['runs', '--json', '-n', '5']).stdout);
  assert.equal((Date.parse(run.deadline) - Date.parse(run.started)) / 1000, 1200, 'supervise took the described timeout');
  assert.equal(fs.readFileSync(got, 'utf8'), d.stdin, 'the prompt arrived on stdin');
  // a routine without its own timeout: the default cap of every routine (2h)
  r.routine('plain');
  assert.equal(json(r.launch('plain')).timeout_s, 7200);
}));

test('P5.7 a3: --detach keeps the prompt: the detached supervisor inherits the stdin pipe', FAKES_SKIP, withRig(async (r) => {
  r.routine();
  const d = json(r.launch());
  const got = path.join(r.dir, 'detached-stdin.txt');
  const res = r.roadctl([...d.supervise_argv.slice(0, -1), '--detach', '--', 'sh', '-c', `cat > '${got}'`], {}, d.stdin);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const end = wallClock() + 8000; // a detached process: real time
  while (wallClock() < end && !(fs.existsSync(got) && fs.readFileSync(got, 'utf8') === d.stdin)) await new Promise((x) => setTimeout(x, 50));
  assert.equal(fs.readFileSync(got, 'utf8'), d.stdin);
  // The output can arrive before the detached supervisor finishes writing state.
  const busy = () => fs.existsSync(r.state) && fs.readdirSync(r.state).some((f) => /^supervise-routine\..*\.mr-status\.lock(?:\.takeover)?$/.test(f));
  while (wallClock() < end && busy()) await new Promise((x) => setTimeout(x, 50));
  assert.equal(busy(), false, 'detached supervisor released its lock and guard before fixture cleanup');
}));

// ---------------------------------------------------------------- a4: no template, no launch

test('P5.7 a4: no template for the agent: refusal with a hint, exit 1, nothing runs and nothing is written', FAKES_SKIP, withRig({ conductor: false }, (r) => {
  r.routine();
  const before = r.stateFiles();
  refused(r.launch(), /no .*conductor\.json.*nothing starts without a local template/);
  r.writeConductor({ version: 1, templates: { codex: TEMPLATE(r.dir) } });
  refused(r.launch(), /no launch template for claude-code@home-wsl: .* has no templates\.claude-code@home-wsl or templates\.claude-code/);
  assert.equal(readCalls(r.log, 'claude').length, 0, 'no agent was started');
  assert.deepEqual(r.stateFiles(), before, 'the description writes nothing');
  r.writeConductor('{ not json');
  const bad = r.launch();
  assert.equal(bad.status, 2, 'an invalid file is a configuration error, not a refusal');
  assert.match(bad.stderr, /conductor\.json/);
}));

// ---------------------------------------------------------------- a5: doctor

const checksOf = (r, extra = [], over = {}) => {
  const res = r.roadctl(['doctor', '--json', ...extra], over);
  const d = JSON.parse(res.stdout);
  assert.deepEqual(doctorJsonProblems(d), []);
  return d.checks.filter((c) => c.id.startsWith('launch-template'));
};

test('P5.7 a5: doctor checks the local launch file and its permissions: absent, fine, unsafe, invalid, in git, a missing file it names', FAKES_SKIP, withRig({ conductor: false }, (r) => {
  assert.deepEqual(checksOf(r).map((c) => c.status), ['skip']);
  r.writeConductor();
  const ok = checksOf(r, ['--agent', ME]);
  assert.deepEqual(ok.map((c) => [c.id, c.status]), [['launch-templates', 'ok'], ['launch-template', 'ok']]);
  const noTemplate = checksOf(r, ['--agent', 'codex@home-wsl']);
  assert.deepEqual(noTemplate.map((c) => [c.id, c.status]), [['launch-templates', 'ok'], ['launch-template', 'warn']]);
  r.writeConductor(undefined, 0o666);
  const unsafe = checksOf(r);
  assert.equal(unsafe[0].status, 'fail');
  assert.match(unsafe[0].detail, /writable by group or others/);
  assert.match(unsafe[0].hint, /chmod go-w/);
  r.writeConductor('{ "templates": 3 }');
  assert.equal(checksOf(r)[0].status, 'fail');
  r.writeConductor({ version: 1, templates: { 'claude-code': { ...TEMPLATE(r.dir), mcp_config: path.join(r.dir, 'gone.json') } } });
  const gone = checksOf(r)[0];
  assert.equal(gone.status, 'warn');
  assert.match(gone.detail, /do not exist/);
  const repo = path.join(r.dir, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(repo, 'cfg', 'road-map-journal'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'cfg', 'road-map-journal', 'conductor.json'), JSON.stringify({ templates: {} }), { mode: 0o600 });
  assert.equal(checksOf(r, [], { XDG_CONFIG_HOME: path.join(repo, 'cfg') })[0].status, 'fail');
}));

// ---------------------------------------------------------------- a6: docs

test('P5.7 a6: the docs describe the local file, the rule that roadctl does not run a command from git, and the Hermes tool set', () => {
  const section = DOCS.slice(DOCS.indexOf('## Launch description'), DOCS.indexOf('## What was tested'));
  assert.ok(section.length > 1000);
  assert.match(section, /conductor\.json/);
  assert.match(section, /`roadctl` does not run a command taken from git/);
  assert.match(section, /\*\*Hermes\.\*\*[^\n]*Hermes job itself/);
  assert.match(section, /--strict-mcp-config/);
  assert.match(section, /deferred P5\.20/); // a8: current limits and reserves vs the deferred money cap
});

// ---------------------------------------------------------------- a7: profiles, the remainder of the second attempt

test('P5.7 a7: a profile gives the attempt and card limits, model and tools; the second attempt gets only the measurable remainder, with no reset (fixtures)', FAKES_SKIP, withRig((r) => {
  const first = json(r.card('worker'));
  assert.deepEqual([first.attempt, first.model, first.timeout_s, first.max_turns], [1, 'model-a', 1800, 40]);
  assert.deepEqual(first.card, { limit_s: 7200, used_s: 0, remaining_s: 7200, limit_turns: null });
  assert.deepEqual(first.escalation, { to: 'strong', offered: true, reason: 'the strong profile is permitted and the card has a time limit' });
  assert.deepEqual(first.supervise_argv.slice(0, 9), ['supervise', '--card', CARD, '--as', ME, '--model', 'model-a', '--timeout', '1800s']);
  const id1 = r.run({ model: 'model-a', outcome: 'failed', duration_s: 1500, source: 'agent' }); // the command reported its own failure: a known outcome
  const second = json(r.card('strong'));
  assert.deepEqual([second.attempt, second.model, second.timeout_s, second.max_turns], [2, 'model-b', 2700, 30]);
  assert.deepEqual(second.card, { limit_s: 7200, used_s: 1500, remaining_s: 5700, limit_turns: null });
  assert.deepEqual(second.previous, [{ run_id: id1, model: 'model-a', outcome: 'failed', duration_s: 1500 }]);
  assert.equal(second.escalation, null);
  // the cap of the attempt is cut to what is left of the card: nothing is issued again
  r.run({ model: 'model-b', outcome: 'escalated', duration_s: 4500, source: 'agent' });
  const third = json(r.card('strong'));
  assert.deepEqual([third.card.used_s, third.card.remaining_s, third.timeout_s], [6000, 1200, 1200]);
}));

test('P5.7 a7: a card turn limit caps the first attempt; turns are not measured, so it refuses a second one', FAKES_SKIP, withRig({ profiles: { ...PROFILES, worker: { ...PROFILES.worker, card: { timeout: '2h', turns: 25 } } } }, (r) => {
  const first = json(r.card('worker'));
  assert.deepEqual([first.card.limit_turns, first.max_turns], [25, 25]); // the smaller of the attempt (40) and the card (25) limit
  r.run({ model: 'model-a', outcome: 'failed', duration_s: 600, source: 'agent' });
  refused(r.card('strong'), /turns used by the earlier attempts are not measured/);
}));

// ---------------------------------------------------------------- a8: no limits, no escalation

test('P5.7 a8: without limits or a measurable remainder no escalation is offered; the current limits are told apart from the deferred money cap', FAKES_SKIP, withRig({ profiles: { worker: { agent: ME, model: 'model-a', attempt: { timeout: '30m' }, strong: 'strong' }, strong: { agent: ME, model: 'model-b', attempt: { timeout: '45m' } }, plain: { agent: ME, model: 'model-a', attempt: { timeout: '30m' } } } }, (r) => {
  const first = json(r.card('worker'));
  assert.deepEqual(first.escalation, { to: 'strong', offered: false, reason: 'no card time limit is set, so no automatic escalation' });
  assert.equal(first.timeout_s, 1800);
  assert.equal(json(r.card('plain')).escalation.reason, 'no strong profile is permitted');
  r.run({ model: 'model-a', outcome: 'failed', duration_s: 600, source: 'agent' });
  // the profile with the strong target but no card limit: refused, not guessed
  refused(r.card('strong'), /no card time limit is set for profile worker: automatic escalation is not offered/);
}));

test('P5.7 a8: a second attempt must come from the strong profile the first attempt\'s own profile permits', FAKES_SKIP, withRig((r) => {
  r.run({ model: 'some-other-model', outcome: 'failed', duration_s: 100, source: 'agent' });
  refused(r.card('strong'), /no profile with the model of the first attempt \(some-other-model\) permits strong/);
  refused(r.card('worker'), /no profile with the model of the first attempt/); // worker is not anybody's strong profile
}));

test('P5.7 a8: a used-up card limit and an unmeasurable duration refuse the second attempt', FAKES_SKIP, withRig((r) => {
  r.run({ model: 'model-a', outcome: 'failed', duration_s: 7300, source: 'agent' });
  refused(r.card('strong'), /card limit is used up/);
  fs.rmSync(path.join(r.state, 'runs.jsonl'));
  r.run({ model: 'model-a', outcome: 'failed', duration_s: null, source: 'agent' });
  refused(r.card('strong'), /time used by the earlier attempts cannot be measured/);
}));

// ---------------------------------------------------------------- a9: two attempts of one card

test('P5.7 a9: a live first run or an unknown outcome blocks the second attempt (fixtures); a known outcome does not', FAKES_SKIP, withRig((r) => {
  const live = r.run({ model: 'model-a', open: true });
  refused(r.card('strong'), new RegExp(`${live}: started\\)`));
  refused(r.card('worker'), /live or its outcome is unknown/); // the same card is not described again over a live run
  fs.rmSync(path.join(r.state, 'runs.jsonl'));
  for (const outcome of ['crashed', 'timeout', 'aborted']) {
    r.run({ model: 'model-a', outcome, duration_s: 100 });
    refused(r.card('strong'), /outcome is unknown/);
    fs.rmSync(path.join(r.state, 'runs.jsonl'));
  }
  r.run({ model: 'model-a', outcome: 'failed', duration_s: 100, usage: { exit_code: 0, tail: '' } }); // the supervisor wrote it: the command reported nothing
  refused(r.card('strong'), /outcome is unknown/);
  fs.rmSync(path.join(r.state, 'runs.jsonl'));
  r.run({ model: 'model-a', outcome: 'escalated', duration_s: 100, source: 'agent' });
  assert.equal(json(r.card('strong')).attempt, 2);
}));

test('P5.7 a9: two attempts keep one card budget and the models they really ran under; a real supervised run that reports nothing blocks the next (supervise --model)', FAKES_SKIP, withRig((r) => {
  const a1 = json(r.card('worker'));
  const res = r.roadctl([...a1.supervise_argv, 'sh', '-c', 'exit 0']);
  assert.equal(res.status, 1, res.stdout + res.stderr); // no result reported: failed, outcome unknown
  const [run] = JSON.parse(r.roadctl(['runs', '--json', '-n', '5']).stdout);
  assert.deepEqual([run.kind, run.model], ['task', 'model-a'], 'the actual model is in the ledger');
  refused(r.card('strong'), /outcome is unknown/);
  // two earlier attempts: their durations add up in the one card budget, and both models are listed with the new one
  fs.rmSync(path.join(r.state, 'runs.jsonl'));
  r.run({ model: 'model-a', outcome: 'failed', duration_s: 1000, source: 'agent' });
  r.run({ model: 'model-b', outcome: 'failed', duration_s: 500, source: 'agent' });
  const third = json(r.card('strong'));
  assert.deepEqual([third.attempt, third.card.used_s, third.card.remaining_s], [3, 1500, 5700]);
  assert.deepEqual(third.models, ['model-a', 'model-b', 'model-b']);
}));

test('P5.7 a9: the description decides nothing and writes nothing: no escalation policy lives here', FAKES_SKIP, withRig((r) => {
  r.run({ model: 'model-a', outcome: 'failed', duration_s: 100, source: 'agent' });
  const before = r.stateFiles();
  json(r.card('strong'));
  json(r.card('strong'));
  assert.deepEqual(r.stateFiles(), before);
  const source = fs.readFileSync(path.join(scripts, 'roadctl', 'launch.mjs'), 'utf8');
  assert.ok(!/appendLine|writeFileSync\(.*runs|beginRun|recordSkip/.test(source), 'launch.mjs has no ledger write');
  assert.match(DOCS, /Whether and when to escalate is the conductor's policy \(P5\.25, P5\.21\), not decided here/);
}));

test('P5.7: launch is read only in the help, has complete help and the usage error names both forms', () => {
  const h = spawnSync(process.execPath, [SELF, 'help', 'launch'], { encoding: 'utf8' });
  assert.equal(h.status, 0);
  assert.match(h.stdout, /roadctl routine launch ID/);
  const bad = spawnSync(process.execPath, [SELF, 'launch'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /roadctl launch --routine ID.*--card ID --profile NAME/);
});


test('automatic start rechecks dependencies changed during environment probing', FAKES_SKIP, withRig((r) => {
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: r.ws }).status, 0);
  const cardFile = path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards')).find((x) => x.startsWith('W-1')));
  fs.writeFileSync(cardFile, fs.readFileSync(cardFile, 'utf8').replace('status: done', 'status: ready').replace('scope=implementation,', 'scope=implementation+auto,').replace(/depends_on:.*\n/, '').replace('status: ready', 'status: ready\ndepends_on: DEP\nenv: remote'));
  const dep = path.join(r.board, 'cards', 'DEP.md');
  fs.writeFileSync(dep, '---\nid: DEP\ntitle: Dependency\nstatus: done\n---\n');
  fs.writeFileSync(r.env.ROADCTL_REGISTRY, JSON.stringify({ version: 1, agents: { [ME]: { machine: 'home', host: 'claude-code', roles: ['worker'] }, 'owner@local': { host: 'claude-code', roles: ['orchestrator'] } }, environments: { remote: { machine: 'work', placement: 'remote-access', access: [{ from: 'home', ssh: 'fake-host' }] } } }));
  r.ok(['delegate', CARD, '--to', ME, '--by', 'owner@local', '--board', r.board]);
  const probe = path.join(r.dir, 'probe.cjs');
  fs.writeFileSync(probe, `const fs=require('fs'); const p=${JSON.stringify(dep)}; fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace('status: done','status: ready'));`);
  const bin = installFakes(path.join(r.dir, 'probe-bin'), { extra: { ssh: `exec '${process.execPath}' '${probe}'` } });
  r.env.PATH = bin + path.delimiter + r.env.PATH;
  const marker = path.join(r.dir, 'started'), worker = path.join(r.dir, 'worker.cjs');
  fs.writeFileSync(worker, `require('fs').writeFileSync(${JSON.stringify(marker)},'started')`);
  r.writeConductor({ version: 1, templates: { 'claude-code': { argv: [process.execPath, worker] } }, profiles: PROFILES });
  const result = r.roadctl(['supervise', '--card', CARD, '--auto-profile', 'worker', '--board', r.board]);
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stderr + result.stdout, /dependency is no longer satisfied before start/);
  assert.equal(fs.existsSync(marker), false);
}));
