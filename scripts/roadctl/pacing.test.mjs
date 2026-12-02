import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { admitPacing, pacingDaily, shiftAt } from './pacing.mjs';
import { validateConductor } from './launch.mjs';

const SELF = fileURLToPath(new URL('../roadctl.mjs', import.meta.url));
const limits = (used, reset = '2026-11-11T21:00:00.000Z') => ({ provider: 'codex', state: 'allowed', evaluation: { windows: [{ name: 'seven_day', used_percent: used, reserve: 10, resets_at: reset }] } });
const item = (kind = 'START', extra = {}) => ({ kind, project: 'p', id: 'C1', title: 'work', ...extra });

function rig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rmj-pacing-'));
  const config = path.join(root, 'config');
  const state = path.join(root, 'state');
  const cache = path.join(root, 'cache');
  const workspace = path.join(root, 'workspace');
  const board = path.join(workspace, 'projects', 'p', 'board');
  fs.mkdirSync(path.join(board, 'cards'), { recursive: true });
  fs.mkdirSync(path.join(config, 'road-map-journal'), { recursive: true });
  fs.writeFileSync(path.join(board, 'config.json'), JSON.stringify({ project: 'p', autonomy: { enabled: true, agents: ['codex@test'], queue: ['C1'] } }));
  fs.writeFileSync(path.join(board, 'cards', 'C1-work.md'), `---\nid: C1\ntitle: work\nstatus: ready\napproved: owner, 2026-11-01, scope=implementation+auto\nas_of: 2026-11-01\n---\n\n## Goal\nx\n\n## Acceptance\n- [ ] a1: x\n\n## Evidence\n\n## Log\n`);
  const conductor = { version: 1, templates: { codex: { argv: [process.execPath, '-e', 'process.exit(0)'] } }, profiles: { service: { agent: 'codex@test', model: 'fake', attempt: { timeout: '30m' } } }, service: { workspace, profile: 'service', shift_every: '3h', shift_max: '45m' } };
  fs.writeFileSync(path.join(config, 'road-map-journal', 'conductor.json'), JSON.stringify(conductor), { mode: 0o600 });
  const env = { ...process.env, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_CACHE_HOME: cache, ROADCTL_WORKSPACE: workspace, ROADCTL_NOW: '2026-11-11T12:10:00Z' };
  const cacheLimits = (used) => { fs.mkdirSync(path.join(cache, 'road-map-journal'), { recursive: true }); fs.writeFileSync(path.join(cache, 'road-map-journal', 'limits.json'), JSON.stringify({ version: 1, providers: { codex: { provider: 'codex', kind: 'subscription', state: 'known', measured_at: env.ROADCTL_NOW, windows: [{ name: 'seven_day', used_percent: used, resets_at: '2026-11-11T21:00:00.000Z' }], source: 'fixture' } } })); };
  cacheLimits(20);
  const run = (args, over = {}) => spawnSync(process.execPath, [SELF, ...args], { cwd: workspace, encoding: 'utf8', env: { ...env, ...over } });
  return { root, state, env, run, cacheLimits, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('P5.39 a1-a3/a6: stable windows, later ceilings redistribute, API is time-only and restart shares state', () => {
  const r = rig();
  try {
    const cfg = { every: 3 * 3600000, max: 45 * 60000 };
    assert.deepEqual(shiftAt(Date.parse('2026-11-11T12:44:59Z'), cfg), { start: Date.parse('2026-11-11T12:00:00Z'), end: Date.parse('2026-11-11T15:00:00Z'), open_until: Date.parse('2026-11-11T12:45:00Z'), open: true });
    assert.equal(shiftAt(Date.parse('2026-11-11T12:45:00Z'), cfg).open, false);
    let a = admitPacing({ items: [item()], limits: limits(20), env: r.env });
    assert.equal(a.items.length, 1);
    assert.equal(a.shift.ceilings[0].ceiling_percent, 43.33);
    const later = admitPacing({ items: [item()], limits: limits(30), env: { ...r.env, ROADCTL_NOW: '2026-11-11T15:10:00Z' } });
    assert.equal(later.shift.ceilings[0].ceiling_percent, 60, 'unused share is recalculated over the later shifts');
    a = admitPacing({ items: [item()], limits: limits(44), env: r.env });
    assert.equal(a.items.length, 0, 'shared provider usage reaches the saved ceiling');
    assert.equal(admitPacing({ items: [item()], limits: { provider: 'api', state: 'not-applicable' }, env: r.env }).items.length, 1);
    assert.equal(pacingDaily(r.env, Date.parse('2026-11-11T00:00:00Z')).pace_stops, 1);
    const runs = path.join(r.state, 'road-map-journal', 'runs.jsonl');
    fs.writeFileSync(runs, '{"run_id":"active","outcome":"started"}\n');
    admitPacing({ items: [item()], limits: limits(50), env: r.env });
    assert.equal(fs.readFileSync(runs, 'utf8'), '{"run_id":"active","outcome":"started"}\n', 'pacing never cuts or rewrites an active run');
    assert.ok(!JSON.stringify(process.env).includes(r.root), 'local config is not injected globally');
  } finally { r.cleanup(); }
});

test('P5.39 a4-a8: actual tick, serve, daily summary and doctor keep stricter gates and L3 opt-in', () => {
  const r = rig();
  try {
    let x = r.run(['tick', '--as', 'codex@test', '--no-pull', '--json']);
    assert.equal(x.status, 0, x.stderr);
    let j = JSON.parse(x.stdout);
    assert.equal(j.items[0].kind, 'START');
    assert.equal(j.shift.state, 'open');
    r.cacheLimits(50);
    x = r.run(['tick', '--as', 'codex@test', '--no-pull', '--json']);
    assert.equal(x.status, 4, x.stderr);
    j = JSON.parse(x.stdout);
    assert.equal(j.decision, 'idle');
    assert.match(j.status, /pace ceiling/);
    x = r.run(['serve', '--once']);
    assert.equal(x.status, 0, x.stderr); // its real tick is closed, so nothing can bypass through the normal unattended entry point
    x = r.run(['digest', '--daily', '--all']);
    assert.equal(x.status, 0, x.stderr);
    assert.match(x.stdout, /shifts: worked 0, time 0s/);
    const started = '2026-11-11T12:01:00Z', finished = '2026-11-11T12:04:00Z';
    const run = { kind: 'orchestrator', id: 'codex@test', started, finished, outcome: 'ok' };
    const records = [{ ...run, run_id: 'paced', card_shift: '2026-11-11T12:00:00.000Z' }, { ...run, run_id: 'request-only' }];
    fs.writeFileSync(path.join(r.state, 'road-map-journal', 'runs.jsonl'), records.map(record => JSON.stringify(record)).join('\n'));
    x = r.run(['digest', '--daily', '--all']);
    assert.equal(x.status, 0, x.stderr);
    assert.match(x.stdout, /shifts: worked 1, time 180s/);
    assert.match(x.stdout, /provider-window delta/);
    x = r.run(['doctor']);
    assert.equal(x.status, 0, x.stderr);
    assert.match(x.stdout, /shift-pacing/);
    const no = { ...r.env, XDG_CONFIG_HOME: path.join(r.root, 'missing') };
    assert.equal(admitPacing({ items: [item('START', { basis: 'mandate' }), item('RUN')], limits: limits(1), env: no }).items.map((i) => i.kind).join(','), 'RUN');
    assert.throws(() => validateConductor({ templates: {}, service: { workspace: r.root, shift_max: '1h' } }), /needs service.shift_every/);
  } finally { r.cleanup(); }
});
