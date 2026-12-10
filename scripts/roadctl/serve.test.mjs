import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { installFakes, isProbe, readCalls } from '../testkit/fakes.mjs';
import { clock, shift, T0 } from '../testkit/time.mjs';
import * as serve from './serve.mjs?p525';

const { acquireServeLock, routeSnapshot, serveLockPath, servicePrompt } = serve;

const scripts = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROADCTL = path.join(scripts, 'roadctl.mjs');
const EXAMPLE = path.join(scripts, '..', 'examples', 'board-example', 'board');

test('P5.60 a3: clearing global pause keeps project routine paused after restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-pause-layers-'));
  try {
    const workspace = path.join(dir, 'workspace'), board = path.join(workspace, 'projects', 'one', 'board'), config = path.join(dir, 'config', 'road-map-journal');
    fs.cpSync(EXAMPLE, board, { recursive: true }); fs.mkdirSync(config, { recursive: true });
    const cfg = path.join(board, 'config.json'), data = JSON.parse(fs.readFileSync(cfg, 'utf8'));
    data.portfolio = { class: 'paused' }; data.autonomy = { enabled: false, routines: true, queue: [] }; fs.writeFileSync(cfg, JSON.stringify(data));
    fs.mkdirSync(path.join(board, 'routines')); fs.writeFileSync(path.join(board, 'routines', 'due.md'), '---\nid: due\ntitle: Due\nagent: worker@test\nmodel: fake\nenv: test\nevery: 1h\nenabled: true\napproved: Owner, 2026-11-10, scope=implementation\n---\n\n## Goal\nCheck.\n');
    fs.writeFileSync(path.join(config, 'conductor.json'), JSON.stringify({ templates: { 'worker@test': { argv: ['false'] } }, profiles: { service: { agent: 'worker@test', model: 'fake', attempt: { timeout: '1m' } } }, service: { workspace, profile: 'service', global_pause_file: path.join(dir, 'global-pause.json') } }), { mode: 0o600 });
    const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_STATE_HOME: path.join(dir, 'state'), XDG_CACHE_HOME: path.join(dir, 'cache'), ROADCTL_REGISTRY: path.join(dir, 'missing'), ROADCTL_UNATTENDED: '0' };
    const cli = (...args) => spawnSync(process.execPath, [ROADCTL, ...args], { cwd: dir, env, encoding: 'utf8' });
    let r = cli('machine', 'pause'); assert.equal(r.status, 0, r.stderr);
    r = cli('pause', '--reason', 'local'); assert.equal(r.status, 0, r.stderr);
    r = cli('machine', 'preview', '--json'); assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).pauses.global.paused, true);
    r = cli('machine', 'resume'); assert.equal(r.status, 0, r.stderr);
    r = cli('machine', 'preview', '--json'); assert.equal(r.status, 0, r.stderr);
    const preview = JSON.parse(r.stdout); assert.equal(preview.pauses.global.paused, false); assert.equal(preview.pauses.local.paused, true); assert.equal(preview.projects[0].pause.paused, true);
    r = cli('serve', '--once'); assert.equal(r.status, 6, r.stderr + r.stdout);
    const marker = path.join(dir, 'manual');
    const manual = `require('fs').writeFileSync(${JSON.stringify(marker)}, 'done'); require('child_process').spawnSync(process.execPath, [${JSON.stringify(ROADCTL)}, 'run', 'done', '--as', 'worker@test', '--result', 'ok', '--did', 'manual'], {env:process.env})`;
    r = cli('supervise', '--orchestrator', '--as', 'worker@test', '--while-paused', '--', process.execPath, '-e', manual);
    assert.equal(r.status, 0, r.stderr + r.stdout); assert.equal(fs.readFileSync(marker, 'utf8'), 'done');
    r = spawnSync(process.execPath, [ROADCTL, 'supervise', '--orchestrator', '--as', 'worker@test', '--while-paused', '--', 'true'], { cwd: dir, env: { ...env, ROADCTL_UNATTENDED: '1' }, encoding: 'utf8' }); assert.notEqual(r.status, 0); assert.match(r.stderr, /unattended/);
    r = cli('pause', 'status', '--json'); assert.equal(JSON.parse(r.stdout).paused, true);
    r = cli('serve', '--once'); assert.equal(r.status, 6);
    r = cli('resume'); assert.equal(r.status, 0, r.stderr);
    r = cli('serve', '--once', '--json'); assert.equal(r.status, 0, r.stderr + r.stdout); assert.deepEqual(JSON.parse(r.stdout).started, []);
    r = cli('serve', '--once', '--json'); assert.equal(r.status, 0, r.stderr + r.stdout); assert.deepEqual(JSON.parse(r.stdout).started, []);
    const configFile = path.join(config, 'conductor.json'), conductor = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    conductor.service.global_pause_file = path.join(dir, 'unavailable', 'pause.json'); fs.writeFileSync(configFile, JSON.stringify(conductor));
    r = cli('machine', 'preview', '--json'); assert.equal(JSON.parse(r.stdout).pauses.global.paused, true);
    r = cli('serve', '--once'); assert.equal(r.status, 6);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P5.60 a2: required mains power is checked by preview and serve', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-power-'));
  try {
    const workspace = path.join(dir, 'workspace'), config = path.join(dir, 'config', 'road-map-journal'), supply = path.join(dir, 'power'), ac = path.join(supply, 'AC');
    fs.cpSync(EXAMPLE, path.join(workspace, 'projects', 'one', 'board'), { recursive: true }); fs.mkdirSync(config, { recursive: true }); fs.mkdirSync(ac, { recursive: true });
    fs.writeFileSync(path.join(ac, 'type'), 'Mains\n');
    const file = path.join(config, 'conductor.json');
    const settings = { templates: { 'worker@test': { argv: ['true'] } }, profiles: { service: { agent: 'worker@test', model: 'fake', attempt: { timeout: '1m' } } }, service: { workspace, profile: 'service', require_ac: true } };
    fs.writeFileSync(file, JSON.stringify(settings), { mode: 0o600 });
    const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_STATE_HOME: path.join(dir, 'state'), ROADCTL_REGISTRY: path.join(dir, 'missing'), ROADCTL_POWER_SUPPLY_DIR: supply };
    const cli = (...args) => spawnSync(process.execPath, [ROADCTL, ...args], { cwd: dir, env, encoding: 'utf8' });
    const preview = () => { const r = cli('machine', 'preview', '--json'); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout).power; };
    assert.equal(preview().state, 'unknown'); assert.equal(cli('serve', '--once').status, 6);
    fs.writeFileSync(path.join(ac, 'online'), '0\n'); assert.equal(preview().state, 'offline'); assert.equal(cli('serve', '--once').status, 6);
    fs.writeFileSync(path.join(ac, 'online'), '1\n'); assert.equal(preview().state, 'online'); assert.equal(cli('serve', '--once').status, 0);
    settings.service.require_ac = false; fs.writeFileSync(file, JSON.stringify(settings)); fs.rmSync(supply, { recursive: true });
    assert.equal(preview().state, 'not-checked'); assert.equal(cli('serve', '--once').status, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P5.60 a2: machine window crosses midnight and a wake after closing waits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-window-'));
  try {
    const workspace = path.join(dir, 'workspace'), config = path.join(dir, 'config', 'road-map-journal');
    fs.cpSync(EXAMPLE, path.join(workspace, 'projects', 'one', 'board'), { recursive: true });
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'conductor.json'), JSON.stringify({ templates: { 'worker@test': { argv: ['true'] } }, profiles: { service: { agent: 'worker@test', model: 'fake', attempt: { timeout: '1m' } } }, service: { workspace, profile: 'service', hours: 'mon 22:00-02:00 tz=UTC' } }), { mode: 0o600 });
    const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_STATE_HOME: path.join(dir, 'state'), ROADCTL_REGISTRY: path.join(dir, 'missing') };
    const cli = (at, ...args) => spawnSync(process.execPath, [ROADCTL, ...args], { cwd: dir, env: { ...env, ROADCTL_NOW: at }, encoding: 'utf8' });
    for (const [at, open] of [['2026-11-09T21:59:00Z', false], ['2026-11-09T22:00:00Z', true], ['2026-11-10T01:59:00Z', true], ['2026-11-10T02:00:00Z', false], ['2026-11-11T01:00:00Z', false]]) {
      const r = cli(at, 'machine', 'preview', '--json'); assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).window.open, open, at);
    }
    const wake = cli('2026-11-10T03:00:00Z', 'serve', '--once');
    assert.equal(wake.status, 6); assert.match(wake.stderr, /outside machine hours/);
    let open = true; const started = [];
    const result = await routeSnapshot({ boardDirs: { one: '/board' }, items: [{ kind: 'RUN', project: 'one', id: 'first' }, { kind: 'RUN', project: 'one', id: 'second' }] }, {
      paused: () => !open, describeRoutine: (item) => item, supervise: (item) => { started.push(item.id); open = false; },
    });
    assert.deepEqual(started, ['first']); assert.equal(result.paused, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P5.60: machine preview reads two project queues and routines from isolated configuration', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-machine-'));
  try {
    const workspace = path.join(dir, 'workspace'), config = path.join(dir, 'config', 'road-map-journal');
    fs.mkdirSync(config, { recursive: true });
    for (const name of ['one', 'two']) {
      const board = path.join(workspace, 'projects', name, 'board');
      fs.cpSync(EXAMPLE, board, { recursive: true });
      const file = path.join(board, 'config.json'), data = JSON.parse(fs.readFileSync(file, 'utf8'));
      data.autonomy = { enabled: true, routines: true, queue: ['W-1'] };
      fs.writeFileSync(file, JSON.stringify(data));
      fs.mkdirSync(path.join(board, 'routines'));
      fs.writeFileSync(path.join(board, 'routines', 'check.md'), '---\nid: check\ntitle: Check\nagent: worker@test\nmodel: fake\nenv: test\nevery: 1h\nenabled: true\napproved: Owner, 2026-11-10, scope=implementation\n---\n\n## Goal\nCheck.\n');
    }
    fs.writeFileSync(path.join(config, 'conductor.json'), JSON.stringify({ templates: { 'worker@test': { argv: ['true'] } }, profiles: { service: { agent: 'worker@test', model: 'fake', attempt: { timeout: '1m' } } }, service: { workspace, profile: 'service' } }), { mode: 0o600 });
    const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_STATE_HOME: path.join(dir, 'state'), ROADCTL_REGISTRY: path.join(dir, 'missing') };
    const run = spawnSync(process.execPath, [ROADCTL, 'machine', 'preview', '--json'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.agent, 'worker@test'); assert.equal(result.model, 'fake');
    assert.deepEqual(result.projects.map((p) => p.project), ['one', 'two']);
    for (const project of result.projects) { assert.equal(project.cards[0].id, 'W-1'); assert.equal(project.routines[0].id, 'check'); }
    assert.equal(fs.existsSync(path.join(dir, 'state')), false);
    const cli = (...args) => spawnSync(process.execPath, [ROADCTL, ...args], { cwd: dir, env: { ...env, ROADCTL_UNATTENDED: '0' }, encoding: 'utf8' });
    const board = path.join(workspace, 'projects', 'two', 'board');
    const saved = fs.readFileSync(path.join(board, 'config.json'), 'utf8');
    const routine = fs.readFileSync(path.join(board, 'routines', 'check.md'), 'utf8');
    const card = path.join(board, 'cards', 'W-5-filtr-sklad.md');
    fs.appendFileSync(card, '\n## Handoff\nPartial result: draft survives exclusion.\n');
    const partial = fs.readFileSync(card, 'utf8');
    assert.equal(cli('machine', 'projects', 'one', 'two').status, 0);
    assert.equal(cli('machine', 'projects', 'one').status, 0);
    assert.deepEqual(JSON.parse(cli('machine', 'preview', '--json').stdout).projects.map((p) => p.selected), [true, false]);
    const firstConfig = path.join(workspace, 'projects', 'one', 'board', 'config.json');
    const first = JSON.parse(fs.readFileSync(firstConfig, 'utf8')); first.autonomy = { enabled: false, routines: false, queue: [] }; fs.writeFileSync(firstConfig, JSON.stringify(first));
    fs.writeFileSync(path.join(board, 'config.json'), '{invalid');
    const serve = cli('serve', '--once', '--json');
    assert.equal(serve.status, 0, serve.stderr + serve.stdout);
    fs.writeFileSync(path.join(board, 'config.json'), saved);
    assert.equal(cli('machine', 'projects', 'one', 'two').status, 0);
    const restored = JSON.parse(cli('machine', 'preview', '--json').stdout);
    assert.deepEqual(restored.projects.map((p) => p.selected), [true, true]);
    assert.equal(fs.readFileSync(path.join(board, 'config.json'), 'utf8'), saved);
    assert.equal(fs.readFileSync(path.join(board, 'routines', 'check.md'), 'utf8'), routine);
    assert.equal(fs.readFileSync(card, 'utf8'), partial);
    assert.equal(restored.projects[1].cards[0].id, 'W-1');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P5.25 a1: every RUN is separate and up to three non-RUN decisions share one supervised prompt', async () => {
  const calls = [];
  const snapshot = { prompt: 'real tick prompt', boardDirs: { one: '/boards/one', two: '/boards/two' }, items: [
    { kind: 'RUN', project: 'one', id: 'r1' }, { kind: 'TAKE', project: 'one', id: 'c1' },
    { kind: 'RUN', project: 'two', id: 'r2' }, { kind: 'ACCEPT', project: 'two', id: 'c2' },
    { kind: 'START', project: 'one', id: 'c3' }, { kind: 'STALE', project: 'one', id: 'c4' },
  ] };
  const result = await routeSnapshot(snapshot, {
    profile: { agent: 'conductor@host' }, paused: () => false,
    describeRoutine: (item, board) => ({ kind: 'routine', item, board }),
    describeService: (_profile, stdin, board) => ({ kind: 'orchestrator', stdin, board }),
    supervise: (d, board) => calls.push({ d, board }),
  });
  assert.deepEqual(calls.map((c) => c.d.kind), ['routine', 'routine', 'orchestrator']);
  assert.deepEqual(calls.slice(0, 2).map((c) => c.d.item.id), ['r1', 'r2']);
  assert.equal(calls[2].d.stdin, 'real tick prompt');
  assert.match(servicePrompt(calls[2].d.stdin, 'conductor@host'), /roadctl run done --as conductor@host --result ok\|escalated\|failed/);
  assert.deepEqual(result.started.map((x) => x[2]), ['r1', 'r2', 'c1', 'c2', 'c3']);
});

test('P5.34 a7/a15/a20: coalesced planner triggers make one supervised orchestrator run', async () => {
  const calls = [], item = { kind: 'PLANNER', project: 'one', id: 'rolling-planner', reasons: ['ready-buffer', 'periodic', 'course'] };
  const result = await routeSnapshot({ prompt: 'planner data', boardDirs: { one: '/boards/one' }, items: [item] }, {
    profile: { agent: 'conductor@host' }, paused: () => false, describeRoutine: () => assert.fail(),
    describeService: (_profile, stdin) => ({ kind: 'orchestrator', stdin }), supervise: (d) => calls.push(d),
  });
  assert.equal(calls.length, 1); assert.equal(calls[0].stdin, 'planner data');
  assert.deepEqual(result.started, [['PLANNER', 'one', 'rolling-planner']]);
});

test('P5.39: a late pacing stop drops only card work from a mixed REQUEST batch', async () => {
  const calls = [];
  const request = { kind: 'REQUEST', project: 'one', id: 'owner-request' };
  const card = { kind: 'START', project: 'one', id: 'card' };
  const snapshot = { prompt: 'stale mixed prompt', promptFor: (items) => items.map((i) => i.kind).join(','), boardDirs: { one: '/boards/one' }, items: [request, card] };
  const result = await routeSnapshot(snapshot, {
    profile: { agent: 'conductor@host' }, paused: () => false, describeRoutine: () => assert.fail(),
    checkDecision: (item) => item.kind === 'START' ? { skip: true } : null,
    describeService: (_profile, stdin, _board, items) => ({ kind: 'orchestrator', stdin, items }), supervise: (d) => calls.push(d),
  });
  assert.equal(calls[0].stdin, 'REQUEST');
  assert.deepEqual(calls[0].items, [request]);
  assert.deepEqual(result.started, [['REQUEST', 'one', 'owner-request']]);
});

test('P5.25 a2 CLI: a project symlink cannot escape the service clone before tick', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-serve-symlink-'));
  const workspace = path.join(dir, 'service');
  const outside = path.join(dir, 'owner-project');
  fs.mkdirSync(path.join(workspace, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(outside, 'board'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'board', 'config.json'), '{}');
  fs.symlinkSync(outside, path.join(workspace, 'projects', 'escaped'));
  const config = path.join(dir, 'config', 'road-map-journal');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'conductor.json'), JSON.stringify({ templates: { 'orchestrator@test': { argv: [process.execPath, '-e', ''] } }, profiles: { service: { agent: 'orchestrator@test', model: 'fake', attempt: { timeout: '1m' } } }, service: { workspace, profile: 'service' } }), { mode: 0o600 });
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_STATE_HOME: path.join(dir, 'state'), ROADCTL_WORKSPACE: workspace, ROADCTL_REGISTRY: path.join(dir, 'missing.json') };
  const r = spawnSync(process.execPath, [ROADCTL, 'serve', '--once'], { cwd: workspace, env, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stderr, /project escaped escapes service\.workspace/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P5.25 a2: the machine lock excludes a second turn and pause stops later starts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-serve-'));
  const env = { XDG_STATE_HOME: dir, ROADCTL_HOST: 'test' };
  const first = acquireServeLock(env);
  assert.ok(first);
  assert.equal(acquireServeLock(env), null);
  first.release();
  const again = acquireServeLock(env); assert.ok(again); again.release();

  let checks = 0;
  const calls = [];
  const result = await routeSnapshot({ boardDirs: { p: '/board' }, items: [{ kind: 'RUN', project: 'p', id: 'one' }, { kind: 'RUN', project: 'p', id: 'two' }, { kind: 'TAKE', project: 'p', id: 'c' }] }, {
    profile: { agent: 'a' }, paused: () => ++checks === 2,
    describeRoutine: (item) => item, describeService: () => assert.fail('orchestrator must not start'), supervise: (d) => calls.push(d.id),
  });
  assert.deepEqual(calls, ['one']);
  assert.deepEqual(result, { started: [['RUN', 'p', 'one']], paused: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P5.25 a1/a2 CLI: an idle real tick is a successful serve turn and leaves no lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-serve-cli-'));
  const workspace = path.join(dir, 'workspace');
  const board = path.join(workspace, 'projects', 'idle', 'board');
  const config = path.join(dir, 'config', 'road-map-journal');
  fs.mkdirSync(path.dirname(board), { recursive: true });
  fs.cpSync(EXAMPLE, board, { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'conductor.json'), JSON.stringify({
    version: 1,
    templates: { 'orchestrator@test': { argv: [process.execPath, '-e', 'process.exit(99)'] } },
    profiles: { service: { agent: 'orchestrator@test', model: 'fake', attempt: { timeout: '1m' } } },
    service: { workspace, profile: 'service' },
  }), { mode: 0o600 });
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_STATE_HOME: path.join(dir, 'state'), XDG_CACHE_HOME: path.join(dir, 'cache'), ROADCTL_WORKSPACE: workspace, ROADCTL_REGISTRY: path.join(dir, 'missing-registry.json'), ROADCTL_NOW: '2026-11-26T10:00:00Z' };
  const r = spawnSync(process.execPath, [ROADCTL, 'serve', '--once', '--json'], { cwd: workspace, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(JSON.parse(r.stdout), { started: [], paused: false });
  const runAt = (at) => spawnSync(process.execPath, [ROADCTL, 'serve', '--once'], { cwd: workspace, env: { ...env, ...clock(at) }, encoding: 'utf8' });
  assert.equal(runAt('2026-11-27T09:59:00Z').status, 0);
  assert.equal(runAt('2026-11-27T10:01:00Z').status, 0);
  assert.deepEqual(serve.serveLiveness({ ...env, ...clock('2026-11-27T10:01:00Z') }), { first: '2026-11-26T10:00:00.000Z', last: '2026-11-27T10:01:00.000Z', turns_24h: 2 });
  const doctorAt = (at) => {
    const result = spawnSync(process.execPath, [ROADCTL, 'doctor', '--json', '--liveness-max-age', '2h'], { cwd: workspace, env: { ...env, ...clock(at) }, encoding: 'utf8' });
    return JSON.parse(result.stdout).checks.find(c => c.id === 'conductor-liveness');
  };
  const fresh = doctorAt('2026-11-27T11:00:00Z');
  assert.equal(fresh.status, 'ok', fresh.detail);
  assert.equal(doctorAt('2026-11-27T13:00:00Z').status, 'warn');
  assert.equal(fs.existsSync(serveLockPath(env)), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P5.25 a3 CLI: cached reserve skips the provider past normal TTL and probes after its reset', { skip: process.platform === 'win32' && 'fake executables are shell scripts' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-serve-reserve-'));
  const workspace = path.join(dir, 'workspace');
  const board = path.join(workspace, 'projects', 'queued', 'board');
  const config = path.join(dir, 'config', 'road-map-journal');
  const cache = path.join(dir, 'cache', 'road-map-journal');
  const log = path.join(dir, 'calls.jsonl');
  const agent = 'codex@test';
  fs.mkdirSync(path.dirname(board), { recursive: true });
  fs.cpSync(EXAMPLE, board, { recursive: true });
  const boardConfig = path.join(board, 'config.json');
  fs.writeFileSync(boardConfig, JSON.stringify({ ...JSON.parse(fs.readFileSync(boardConfig, 'utf8')), requires: '0.6.0' }));
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'conductor.json'), JSON.stringify({
    version: 1,
    templates: { codex: { argv: [process.execPath, '-e', ''] } },
    profiles: { service: { agent, model: 'fake', attempt: { timeout: '1m' } } },
    service: { workspace, profile: 'service' },
  }), { mode: 0o600 });
  const registry = path.join(dir, 'registry.json');
  fs.writeFileSync(registry, JSON.stringify({ version: 1, roles: {}, agents: { [agent]: { host: 'codex', roles: ['worker'] } } }));
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'limits.json'), JSON.stringify({ version: 1, providers: { codex: {
    provider: 'codex', kind: 'subscription', state: 'known', measured_at: T0, source: 'synthetic',
    windows: [{ name: 'five_hour', used_percent: 95, resets_at: shift(120) }, { name: 'seven_day', used_percent: 20, resets_at: shift(1440) }],
    reserve: { five_hour: 10, seven_day: 10 }, closed_until: shift(120),
  } } }));
  const bin = installFakes(path.join(dir, 'bin'));
  const env = { ...process.env, ...clock(shift(30)), HOME: dir, PATH: `${bin}${path.delimiter}${process.env.PATH}`, XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_STATE_HOME: path.join(dir, 'state'), XDG_CACHE_HOME: path.join(dir, 'cache'), ROADCTL_WORKSPACE: workspace, ROADCTL_REGISTRY: registry, FAKE_LOG: log, FAKE_5H: '20' };
  const setup = (args) => spawnSync(process.execPath, [ROADCTL, ...args, '--board', board], { cwd: workspace, env, encoding: 'utf8' });
  assert.equal(setup(['routine', 'new', 'due', 'Due', '--agent', agent, '--model', 'fake', '--env', 'test', '--every', '30m']).status, 0);
  assert.equal(setup(['routine', 'on', 'due', '--by', 'Owner', '--source', 'test']).status, 0);
  assert.equal(setup(['autonomy', 'routines', 'on', '--by', 'Owner']).status, 0);
  const run = (at) => spawnSync(process.execPath, [ROADCTL, 'serve', '--once', '--json'], { cwd: workspace, env: { ...env, ...clock(at) }, encoding: 'utf8' });
  try {
    const before = run(shift(30));
    assert.equal(before.status, 1, before.stderr + before.stdout);
    assert.equal(run(shift(90)).status, 1, 'closed_until outlives the normal ten-minute cache TTL');
    assert.equal(readCalls(log).filter(isProbe).length, 0, 'no provider call before reset');
    assert.equal(setup(['routine', 'new', 'watch', 'Watch', '--agent', agent, '--model', 'none', '--env', 'test', '--every', '30m']).status, 0);
    assert.equal(setup(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']).status, 0);
    const tick = spawnSync(process.execPath, [ROADCTL, 'tick', '--as', agent, '--no-pull', '--json', '--board', board], { cwd: workspace, env: { ...env, XDG_STATE_HOME: path.join(dir, 'fresh-state') }, encoding: 'utf8' }); assert.equal(tick.status, 0, tick.stderr);
    assert.match(JSON.parse(tick.stdout).status, /model work waiting: limits reserve/);
    const configFile = path.join(config, 'conductor.json'), initial = fs.readFileSync(configFile, 'utf8'), conductor = JSON.parse(initial);
    const done = `require('child_process').spawnSync(process.execPath, [${JSON.stringify(ROADCTL)}, 'routine', 'done', 'watch', '--as', ${JSON.stringify(agent)}, '--result', 'ok', '--board', ${JSON.stringify(board)}, 'observed'])`;
    conductor.templates.codex.argv = [process.execPath, '-e', done]; fs.writeFileSync(configFile, JSON.stringify(conductor));
    const watch = run(shift(90)); assert.equal(watch.status, 0, watch.stderr + watch.stdout);
    assert.deepEqual(JSON.parse(watch.stdout).started, [['RUN', 'queued', 'watch']]);
    assert.equal(readCalls(log).filter(isProbe).length, 0, 'observation does not spend the reserved quota');
    fs.writeFileSync(configFile, initial);
    const after = run(shift(121));
    assert.equal(readCalls(log).filter(isProbe).length, 1, 'the first turn after reset rechecks the provider once');
    assert.equal(after.status, 1);
    assert.match(after.stderr, /supervise: .* failed: no result/, 'the allowed fresh reading reaches the supervisor');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P5.25 a5: TAKE checks the remote path before starting; local needs no ssh', async () => {
  const { environmentGate, accessOf } = await import('./environment.mjs');
  const reg = { agents: { 'a@home': { machine: 'home' } }, environments: { remote: { machine: 'work', placement: 'remote-access', access: [{ from: 'home', ssh: 'work-host' }] }, local: { machine: 'home', placement: 'remote-access' } } };
  const api = { loadRegistry: () => reg };
  const board = { cards: [{ header: { id: 'c', env: 'remote' } }] };
  const calls = [];
  const gate = (status) => environmentGate(api, {}, board, { kind: 'task', id: 'c' }, 'a@home', { spawn: (cmd, argv) => { calls.push([cmd, argv]); return { status }; } });
  const snapshot = { prompt: 'work', boardDirs: { p: '/board' }, items: [{ kind: 'TAKE', project: 'p', id: 'c' }] };
  let started = 0;
  const options = { profile: {}, paused: () => false, describeService: () => ({}), supervise: () => { started++; }, checkDecision: () => gate(1) };
  await assert.rejects(routeSnapshot(snapshot, options), /unreachable/);
  assert.equal(started, 0);
  options.checkDecision = () => gate(0);
  await routeSnapshot(snapshot, options);
  assert.equal(started, 1);
  assert.deepEqual(calls[0], ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', 'work-host', 'true']]);
  assert.equal(accessOf(reg, 'a@home', 'remote').ssh, 'work-host');
  board.cards[0].header.env = 'local';
  const before = calls.length;
  assert.equal(gate(0), null);
  assert.equal(calls.length, before);
});

test('P5.25 a5 CLI: executor uses the route from its actual prompt', { skip: process.platform !== 'linux' && 'deferred ancestry requires Linux /proc' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-route-cli-'));
  try {
    const workspace = path.join(dir, 'workspace');
    const board = path.join(workspace, 'projects', 'my-app', 'board');
    fs.cpSync(EXAMPLE, board, { recursive: true });
    const cfg = path.join(board, 'config.json');
    fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg)), requires: '0.6.0' }));
    const card = path.join(board, 'cards', 'W-3-export.md');
    const cardPath = fs.existsSync(card) ? card : fs.readdirSync(path.join(board, 'cards')).map(x => path.join(board, 'cards', x)).find(x => fs.readFileSync(x, 'utf8').includes('id: W-3\n'));
    const initial = fs.readFileSync(cardPath, 'utf8').replace('status: doing', 'status: doing\nenv: remote\ndelegate: to=claude-code@home-wsl host=any criteria=all by=other accept=by state=open at=2026-11-20T09:00:00Z');
    fs.writeFileSync(cardPath, initial.replace(/\ndelegate: [^\n]+/, ''));
    const log = path.join(dir, 'ssh.log');
    const bin = installFakes(path.join(dir, 'bin'), { extra: { ssh: `printf '%s\\n' "$*" >> '${log}'\n[ ! -f '${dir}/unreachable' ]` } });
    const registry = path.join(dir, 'registry.json');
    fs.writeFileSync(registry, JSON.stringify({ version: 1, roles: {}, agents: { other: {}, 'claude-code@home-wsl': { machine: 'home-wsl', roles: ['worker', 'orchestrator'] } }, environments: { remote: { machine: 'work', placement: 'remote-access', access: [{ from: 'home-wsl', ssh: 'work-host' }] }, local: { machine: 'home-wsl', placement: 'remote-access' } } }));
    const worker = path.join(dir, 'worker.cjs');
    fs.writeFileSync(worker, `const fs=require('fs'), cp=require('child_process');\nfs.writeFileSync(${JSON.stringify(path.join(dir, 'worker-env.json'))}, JSON.stringify(process.env));\nconst s=fs.readFileSync(0,'utf8'); const m=s.match(/Environment access paths \\(data\\): (.*)/); if(!m) process.exit(7); const p=JSON.parse(m[1])[0]; if(p.access.via==='ssh') { if(cp.spawnSync('ssh',[p.access.ssh,'echo','safe-action']).status!==0) process.exit(8); } else if(p.access.via!=='local') process.exit(9); cp.spawnSync(process.execPath,[${JSON.stringify(ROADCTL)},'run','done','--as','claude-code@home-wsl','--result','ok','--did','fixture','--board',${JSON.stringify(board)}],{stdio:'inherit',env:process.env});`);
    const config = path.join(dir, 'config', 'road-map-journal'); fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'conductor.json'), JSON.stringify({ version: 1, templates: { 'claude-code@home-wsl': { argv: [process.execPath, worker], env: ['ALLOWED_FIXTURE'] } }, profiles: { service: { agent: 'claude-code@home-wsl', model: 'fake', attempt: { timeout: '1m' } } }, service: { workspace, profile: 'service', fixture_secret: 'config-only-sentinel' } }), { mode: 0o600 });
    const env = { ...process.env, ALLOWED_FIXTURE: 'allowed-value', PRIVATE_FIXTURE: 'private-sentinel', ...clock(), HOME: dir, PATH: `${bin}${path.delimiter}${process.env.PATH}`, XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_STATE_HOME: path.join(dir, 'state'), XDG_CACHE_HOME: path.join(dir, 'cache'), ROADCTL_WORKSPACE: workspace, ROADCTL_REGISTRY: registry, FAKE_LOG: path.join(dir, 'calls') };
    const delegated = spawnSync(process.execPath, [ROADCTL, 'delegate', 'W-3', '--to', 'claude-code@home-wsl', '--by', 'other', '--board', board], { cwd: workspace, env, encoding: 'utf8' });
    assert.equal(delegated.status, 0, delegated.stderr);
    const delegatedCard = fs.readFileSync(cardPath, 'utf8');
    const run = () => spawnSync(process.execPath, [ROADCTL, 'serve', '--once', '--json'], { cwd: workspace, env, encoding: 'utf8' });
    const remote = run(); assert.equal(remote.status, 0, remote.stderr + remote.stdout); assert.deepEqual(JSON.parse(remote.stdout).started, [['TAKE', 'my-app', 'W-3']]);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['-o BatchMode=yes -o ConnectTimeout=5 -- work-host true', 'work-host echo safe-action']);
    const workerEnv = JSON.parse(fs.readFileSync(path.join(dir, 'worker-env.json'), 'utf8'));
    assert.equal(workerEnv.ALLOWED_FIXTURE, 'allowed-value');
    assert.equal(workerEnv.HOME, dir);
    assert.equal(workerEnv.PRIVATE_FIXTURE, undefined);
    assert.ok(!Object.values(workerEnv).some(value => value.includes('config-only-sentinel')));
    assert.ok(!Object.values(workerEnv).includes(fs.readFileSync(path.join(config, 'conductor.json'), 'utf8')));
    const originalWorker = fs.readFileSync(worker, 'utf8'), marker = path.join(dir, 'card-started'), childResult = path.join(dir, 'child-result.json');
    fs.writeFileSync(cardPath, delegatedCard.replace('env: remote', 'env: local'));
    const cardProgram = `require('fs').writeFileSync(${JSON.stringify(marker)},'started')`;
    fs.writeFileSync(worker, `const fs=require('fs'),cp=require('child_process'); const child=cp.spawnSync(process.execPath,[${JSON.stringify(ROADCTL)},'supervise','--card','W-3','--as','claude-code@home-wsl','--board',${JSON.stringify(board)},'--',process.execPath,'-e',${JSON.stringify(cardProgram)}],{env:process.env,encoding:'utf8'}); fs.writeFileSync(${JSON.stringify(childResult)},JSON.stringify({status:child.status,stderr:child.stderr})); cp.spawnSync(process.execPath,[${JSON.stringify(ROADCTL)},'run','done','--as','claude-code@home-wsl','--result','ok','--did','fixture'],{env:process.env});`);
    const nested = run(); assert.equal(nested.status, 1, nested.stderr + nested.stdout); assert.match(nested.stderr, /deferred card W-3 failed/);
    assert.ok(fs.existsSync(marker), `card executor did not start: ${fs.readFileSync(childResult, 'utf8')}`);
    fs.writeFileSync(worker, originalWorker);
    fs.unlinkSync(log); fs.writeFileSync(cardPath, delegatedCard.replace('env: remote', 'env: local'));
    const local = run(); assert.equal(local.status, 0, local.stderr + local.stdout); assert.deepEqual(JSON.parse(local.stdout).started, [['TAKE', 'my-app', 'W-3']]); assert.equal(fs.existsSync(log), false);
    fs.writeFileSync(cardPath, delegatedCard); fs.writeFileSync(path.join(dir, 'unreachable'), '');
    const unavailable = run(); assert.equal(unavailable.status, 1); assert.match(unavailable.stderr, /unreachable/);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['-o BatchMode=yes -o ConnectTimeout=5 -- work-host true']);
    fs.rmSync(path.join(dir, 'unreachable')); fs.writeFileSync(cardPath, delegatedCard.replace('env: remote', 'env: local'));
    const configFile = path.join(config, 'conductor.json');
    const limited = JSON.parse(fs.readFileSync(configFile)); limited.service.max_starts_per_hour = { 'claude-code@home-wsl': 1 };
    fs.writeFileSync(configFile, JSON.stringify(limited));
    assert.equal(run().status, 0);
    const blocked = run(); assert.equal(blocked.status, 1); assert.match(blocked.stderr, /hourly start limit reached/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P5.25 a8: hourly starts persist across turns and agents have independent rolling limits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-hourly-'));
  const env = { XDG_STATE_HOME: dir };
  try {
    const reserve = serve.reserveHourlyStart;
    assert.equal(reserve(env, 'a', 2, 10000000), true);
    assert.equal(reserve(env, 'a', 2, 10001000), true);
    assert.equal(reserve(env, 'a', 2, 10002000), false);
    assert.equal(reserve(env, 'b', 1, 10002000), true);
    assert.equal(reserve(env, 'b', 1, 10003000), false);
    assert.equal(reserve(env, 'a', 2, 13600000), true);
    assert.equal(reserve(env, 'a', 2, 13600001), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P5.25 a8: asynchronous actions never overlap', async () => {
  let active = 0; let max = 0;
  await routeSnapshot({ boardDirs: { p: '/board' }, items: [{ kind: 'RUN', project: 'p', id: 'a' }, { kind: 'RUN', project: 'p', id: 'b' }, { kind: 'TAKE', project: 'p', id: 'c' }] }, {
    profile: { agent: 'a' }, paused: () => false,
    describeRoutine: i => i, describeService: () => ({}),
    supervise: async () => { active++; max = Math.max(max, active); await new Promise(resolve => setImmediate(resolve)); active--; },
  });
  assert.equal(max, 1);
});

for (const multiple of [false, true]) test(`P5.25 a11: offline result delivered without rerunning (${multiple ? 'two boards' : 'one board'})`, { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-serve-offline-'));
  try {
    const workspace = path.join(dir, 'workspace'), origin = path.join(dir, 'origin.git');
    const board = path.join(workspace, 'projects', multiple ? 'z-app' : 'my-app', 'board');
    fs.cpSync(EXAMPLE, board, { recursive: true });
    if (multiple) fs.cpSync(EXAMPLE, path.join(workspace, 'projects', 'a-app', 'board'), { recursive: true });
    const cfg = path.join(board, 'config.json');
    fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg)), requires: '0.6.0' }));
    const git = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
    git(dir, 'init', '--bare', '-b', 'main', origin);
    git(workspace, 'init', '-b', 'main');
    git(workspace, 'config', 'user.name', 'Test'); git(workspace, 'config', 'user.email', 'test@example.com');
    const agent = 'claude-code@home-wsl';
    const registry = path.join(dir, 'registry.json');
    fs.writeFileSync(registry, JSON.stringify({ version: 1, roles: {}, agents: { other: {}, [agent]: { machine: 'home-wsl', roles: ['worker', 'orchestrator'] } } }));
    const log = path.join(dir, 'worker.log'), result = path.join(dir, 'result.log'), worker = path.join(dir, 'worker.cjs');
    fs.writeFileSync(worker, `const fs=require('fs'),cp=require('child_process'); fs.appendFileSync(${JSON.stringify(log)},'run\\n'); const r=cp.spawnSync(process.execPath,[${JSON.stringify(ROADCTL)},'routine','done','due','--as',${JSON.stringify(agent)},'--result','ok','offline fixture','--board',${JSON.stringify(board)}],{encoding:'utf8',env:process.env}); fs.writeFileSync(${JSON.stringify(result)},r.stdout+r.stderr); process.exit(r.status);`);
    const config = path.join(dir, 'config', 'road-map-journal'); fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'conductor.json'), JSON.stringify({ version: 1, templates: { [agent]: { argv: [process.execPath, worker] } }, profiles: { service: { agent, model: 'fake', attempt: { timeout: '1m' } } }, service: { workspace, profile: 'service' } }), { mode: 0o600 });
    const bin = installFakes(path.join(dir, 'bin'));
    const env = { ...process.env, ...clock(), HOME: dir, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: path.join(dir, 'calls'), XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_STATE_HOME: path.join(dir, 'state'), XDG_CACHE_HOME: path.join(dir, 'cache'), ROADCTL_WORKSPACE: workspace, ROADCTL_REGISTRY: registry };
    const cli = (...args) => spawnSync(process.execPath, [ROADCTL, ...args], { cwd: workspace, env, encoding: 'utf8' });
    for (const args of [['routine', 'new', 'due', 'Due', '--agent', agent, '--model', 'fake', '--env', 'test', '--every', '30m'], ['routine', 'on', 'due', '--by', 'Owner', '--source', 'test'], ['autonomy', 'routines', 'on', '--by', 'Owner']]) { const r = cli(...args, '--board', board); assert.equal(r.status, 0, r.stderr); }
    git(workspace, 'add', '.'); git(workspace, 'commit', '-m', 'fixture'); git(workspace, 'remote', 'add', 'origin', origin); git(workspace, 'push', '-u', 'origin', 'main');
    fs.renameSync(origin, `${origin}.offline`);
    const offline = cli('serve', '--once', '--json'); assert.equal(offline.status, 0, offline.stderr + offline.stdout);
    assert.match(fs.readFileSync(result, 'utf8'), /recorded-local/);
    fs.renameSync(`${origin}.offline`, origin);
    const unsaved = path.join(board, 'unsaved.txt');
    fs.writeFileSync(unsaved, 'keep local');
    const dirty = cli('serve', '--once', '--json'); assert.equal(dirty.status, 0, dirty.stderr + dirty.stdout);
    assert.equal(git(workspace, 'rev-list', '--count', '@{u}..HEAD').trim(), '1');
    assert.equal(fs.readFileSync(unsaved, 'utf8'), 'keep local');
    fs.rmSync(unsaved);
    const online = cli('serve', '--once', '--json'); assert.equal(online.status, 0, online.stderr + online.stdout);
    assert.deepEqual(JSON.parse(online.stdout).started, []);
    assert.equal(fs.readFileSync(log, 'utf8'), 'run\n');
    const files = git(dir, '--git-dir', origin, 'ls-tree', '-r', '--name-only', 'main').trim().split('\n');
    const routine = files.find(f => f.includes('routine') && f.endsWith('due.md')); assert.ok(routine, files.join('\n'));
    const remote = git(dir, '--git-dir', origin, 'show', `main:${routine}`);
    assert.equal((remote.match(/offline fixture/g) || []).length, 1);
    if (multiple) {
      const other = path.join(workspace, 'projects', 'a-app', 'board');
      fs.renameSync(origin, `${origin}.offline`);
      for (const [dir, marker] of [[board, 'first-result'], [other, 'second-result']]) {
        fs.writeFileSync(path.join(dir, 'offline-result.txt'), marker);
        git(workspace, 'add', path.relative(workspace, dir));
        git(workspace, 'commit', '-m', marker);
      }
      fs.renameSync(`${origin}.offline`, origin);
      const both = cli('serve', '--once', '--json');
      assert.equal(both.status, 0, both.stderr + both.stdout);
      assert.equal(git(workspace, 'rev-list', '--count', '@{u}..HEAD').trim(), '0');
      for (const [dir, marker] of [[board, 'first-result'], [other, 'second-result']]) {
        assert.equal(git(dir, '--git-dir', origin, 'show', `main:${path.relative(workspace, path.join(dir, 'offline-result.txt'))}`).trim(), marker);
      }
      fs.writeFileSync(path.join(workspace, 'foreign.txt'), 'private');
      git(workspace, 'add', 'foreign.txt'); git(workspace, 'commit', '-m', 'foreign');
      fs.writeFileSync(path.join(board, 'offline-result.txt'), 'third-result');
      git(workspace, 'add', path.relative(workspace, board)); git(workspace, 'commit', '-m', 'board result');
      const refused = cli('serve', '--once', '--json');
      assert.notEqual(refused.status, 0); assert.match(refused.stderr, /foreign-commits/);
      assert.ok(!git(dir, '--git-dir', origin, 'ls-tree', '-r', '--name-only', 'main').includes('foreign.txt'));
      assert.equal(git(dir, '--git-dir', origin, 'show', `main:${path.relative(workspace, path.join(board, 'offline-result.txt'))}`).trim(), 'first-result');
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
