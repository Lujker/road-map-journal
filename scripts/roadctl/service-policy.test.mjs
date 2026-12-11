// P5.57: the operational policy of a routine — service class and freshness SLA, Observe/Prepare/Act gates, expiring overrides,
// approved fallbacks with provenance, typed observations with provenance, and the path observation → problem → plan/card.
// Everything runs on throwaway boards and an isolated state directory (XDG_STATE_HOME), on fake clocks (ROADCTL_NOW);
// the live board and the machine state of this checkout are never touched.
// Run: node --test scripts/roadctl/service-policy.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import * as rc from '../roadctl.mjs';
import policyModule, { fallbackDecision, freshness, policyGates, routineContracts, buildContract } from './service-policy.mjs';
import { executionFingerprint } from './portfolio.mjs';
import { buildRegistry } from './registry.mjs';

const SELF = fileURLToPath(new URL('../roadctl.mjs', import.meta.url));
const HERE = path.dirname(SELF);
const EXAMPLE_BOARD = path.join(HERE, '..', 'examples', 'board-example', 'board');
const ME = 'claude-code@home-wsl';
const RESERVE = 'codex@home-wsl';
const STRANGER = 'hermes@home-wsl';
const T0 = '2026-12-10T12:00:00Z';
const at = (m) => new Date(Date.parse(T0) + m * 60000).toISOString().replace('.000Z', 'Z');

/** A throwaway board that requires 0.20.0, one routine `watch` (model none: no limits gate), an isolated state directory. */
function rig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-pol-'));
  const board = path.join(root, 'projects', 'my-app', 'board');
  fs.cpSync(EXAMPLE_BOARD, board, { recursive: true });
  const cfg = path.join(board, 'config.json');
  const config = { ...JSON.parse(fs.readFileSync(cfg, 'utf8')), requires: '0.20.0', autonomy: { enabled: true, routines: true, agents: ['any'], queue: [] } };
  fs.writeFileSync(cfg, JSON.stringify(config, null, 2));
  const state = path.join(root, 'state');
  const run = (args, { now = T0, stdin } = {}) => spawnSync(process.execPath, [SELF, ...args, '--board', board], { encoding: 'utf8', input: stdin, env: { ...process.env, ROADCTL_NOW: now, XDG_STATE_HOME: state, ROADCTL_HOST: 'test', ROADCTL_REGISTRY: path.join(root, 'registry.json') } });
  const routineFile = path.join(board, 'routines', 'watch.md');
  return {
    root, board, state, run, routineFile,
    setup() {
      const r = run(['routine', 'new', 'watch', 'disk watch', '--agent', ME, '--model', 'none', '--env', 'laptop', '--every', '30m']);
      assert.equal(r.status, 0, r.stderr);
      const on = run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']);
      assert.equal(on.status, 0, on.stderr);
    },
  };
}

const reasonsOf = (r) => {
  const rows = JSON.parse(r.stdout);
  return rows.find((x) => x.id === 'watch')?.reasons ?? [];
};
const observe = (r, key, text, extra = {}) => r.run(['policy', 'observation', 'watch'], { stdin: JSON.stringify({ key, text, ...extra }) });

// ---------------------------------------------------------------- the module is connectable (P5.28 rule)

test('P5.57: the module registers with its routine keys; the keys are lint-known and not clashing', () => {
  assert.equal(policyModule.name, 'service-policy');
  const groups = ['Look', 'Record', 'Synchronize', 'Delegate', 'Owner only', 'Setup'];
  const one = buildRegistry([policyModule], { groups, builtin: {}, knownKeys: new Set(), knownRoutineKeys: new Set(), knownSections: [], knownRoutineSections: [], knownTickKinds: {}, knownTopics: [] });
  assert.deepEqual(one.modules, ['service-policy']);
  for (const k of ['service', 'effect', 'stale_after', 'execution_contract']) assert.ok(one.routineKeys.has(k), k);
  assert.throws(() => buildRegistry([policyModule, policyModule], { groups, builtin: {}, knownKeys: new Set(), knownRoutineKeys: new Set(), knownSections: [], knownRoutineSections: [], knownTickKinds: {}, knownTopics: [] }), /duplicate module name/, 'a second registration stops roadctl instead of changing old behaviour');
});

test('P5.57: freshness — the explicit span wins, then the service default; critical without one is "required"', () => {
  assert.deepEqual(freshness({ stale_after: '1h' }), { ms: 3600e3, source: 'explicit' });
  assert.deepEqual(freshness({ service: 'standard' }), { ms: 864e5, source: 'default' });
  assert.deepEqual(freshness({ service: 'background' }), { ms: 7 * 864e5, source: 'default' });
  assert.deepEqual(freshness({ service: 'critical' }).source, 'required');
  assert.equal(freshness({}).ms, null);
});

// ---------------------------------------------------------------- a1: schema and preview

test('P5.57 a1: preview shows service class, cadence, freshness, night, effect and the execution fingerprint (text and JSON)', () => {
  const r = rig();
  r.setup();
  const s = r.run(['policy', 'set', 'watch', '--service', 'critical', '--stale-after', '1h', '--night', 'defer', '--effect', 'observe', '--by', 'Owner']);
  assert.equal(s.status, 0, s.stderr);
  const p = r.run(['policy', 'preview', 'watch']);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /effect observe \| service critical \| freshness explicit stale after 60m/);
  assert.match(p.stdout, /night defer \| cadence every 30m/);
  const j = JSON.parse(r.run(['policy', 'preview', 'watch', '--json']).stdout);
  assert.equal(j.service, 'critical');
  assert.equal(j.effect, 'observe');
  assert.equal(j.freshness.source, 'explicit');
  assert.equal(j.freshness.ms, 3600e3);
  assert.equal(j.night, 'defer');
  assert.equal(j.cadence.every, '30m');
  assert.equal(j.execution.primary_fingerprint, null, 'no contract yet: the primary is the header itself');
});

test('P5.57 a1: the fingerprint of the approved contract is deterministic and shown; schema errors refuse the set', () => {
  const r = rig();
  r.setup();
  const a = r.run(['policy', 'approve', 'watch', '--by', 'Owner', '--fallback', `${RESERVE},glm-5,Home-wsl`, '--fallback-reason', 'reserve']);
  assert.equal(a.status, 0, a.stderr);
  const j = JSON.parse(r.run(['policy', 'preview', 'watch', '--json']).stdout);
  assert.equal(j.execution.approved, true);
  assert.match(j.execution.primary_fingerprint, /^[0-9a-f]{12}$/);
  assert.equal(j.execution.fallbacks.length, 1);
  assert.equal(j.execution.fallbacks[0].agent, RESERVE);
  assert.equal(j.execution.fallbacks[0].reason, 'reserve');
  const canonical = executionFingerprint(buildContract({ agent: ME, model: 'none', env: 'laptop', timeout_s: 7200 })).fingerprint;
  const h = {};
  for (const line of fs.readFileSync(r.routineFile, 'utf8').split('\n').slice(1)) { const m = line.match(/^([a-z_]+): (.*)$/); if (m) h[m[1]] = m[2]; }
  assert.equal(routineContracts(h).ok, true, 'the approval hash matches the stored content');
  assert.equal(executionFingerprint(routineContracts(h).primary).fingerprint, canonical, 'the stored primary is the canonical contract of the header');
  for (const [flag, bad] of [['--service', 'fast'], ['--effect', 'delete'], ['--night', 'weekly'], ['--stale-after', '4x']]) {
    const s = r.run(['policy', 'set', 'watch', flag, bad, '--by', 'Owner']);
    assert.equal(s.status, 2, `${flag} ${bad}`);
    assert.match(s.stderr, new RegExp(flag.replace('--', '--?').replace('-', '[-?]')));
  }
});

// ---------------------------------------------------------------- a2: only a pre-approved fallback; provenance in the run record

test('P5.57 a2: the decision allows the primary and a pre-approved fallback, refuses a stranger; begin writes expected/actual/reason into the run record and the header', () => {
  const r = rig();
  r.setup();
  const a = r.run(['policy', 'approve', 'watch', '--by', 'Owner', '--fallback', `${RESERVE},glm-5,Home-wsl`, '--fallback-reason', 'primary away']);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(r.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']).status, 0, 'the policy keys are part of the approval hash: the owner approves the routine again');
  assert.equal(r.run(['policy', 'fallback', 'watch', '--agent', ME]).status, 0, 'the primary is allowed');
  const ok = r.run(['policy', 'fallback', 'watch', '--agent', RESERVE]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /allowed \(fallback:1; primary away\)/);
  const stranger = r.run(['policy', 'fallback', 'watch', '--agent', STRANGER]);
  assert.equal(stranger.status, 1);
  assert.match(stranger.stdout, /only a pre-approved fallback/);
  const b = r.run(['policy', 'begin', 'watch', '--as', RESERVE]);
  assert.equal(b.status, 0, b.stderr);
  const runId = b.stdout.match(/run (r-[0-9a-f]+) begun/)?.[1];
  assert.ok(runId, b.stdout);
  const d = r.run(['routine', 'done', 'watch', '--as', RESERVE, '--result', 'ok', '--did', 'checked the disk'], { now: at(3) });
  assert.equal(d.status, 0, d.stderr);
  const runs = JSON.parse(r.run(['runs', '--json', '-n', '5']).stdout);
  const rec = runs.find((x) => x.run_id === runId);
  assert.equal(rec.agent, RESERVE, 'the actual executor is in the run record');
  assert.equal(rec.model, 'glm-5');
  assert.equal(rec.execution_reason, 'primary away');
  assert.match(rec.execution_expected.fingerprint, /^sha256-v1:[0-9a-f]{64}$/);
  assert.match(rec.execution_actual.fingerprint, /^sha256-v1:[0-9a-f]{64}$/);
  assert.notEqual(rec.execution_expected.fingerprint, rec.execution_actual.fingerprint);
  assert.match(fs.readFileSync(r.routineFile, 'utf8'), /last_execution: expected=claude-code@home-wsl\/none\/laptop actual=codex@home-wsl\/glm-5\/Home-wsl via=fallback \(primary away\)/);
  const refused = r.run(['routine', 'done', 'watch', '--as', STRANGER, '--result', 'ok', '--did', 'nope']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /only the routine's agent/);
});

test('P5.57 a2: an unapproved or changed contract refuses; a fallback override may only name a pre-approved fallback', () => {
  const r = rig();
  r.setup();
  const noContract = r.run(['policy', 'override', 'watch', '--kind', 'fallback', '--fallback', `${RESERVE},glm-5,Home-wsl`, '--until', at(30), '--by', 'Owner']);
  assert.equal(noContract.status, 2, 'without an approved contract there is nothing to fall back to');
  assert.match(noContract.stderr, /approved execution contract first/);
  const approve = r.run(['policy', 'approve', 'watch', '--by', 'Owner', '--fallback', `${RESERVE},glm-5,Home-wsl`, '--fallback-reason', 'reserve']);
  assert.equal(approve.status, 0, approve.stderr);
  const raw = fs.readFileSync(r.routineFile, 'utf8');
  fs.writeFileSync(r.routineFile, raw.replace(/execution_approval: .*hash=sha256-v1:([0-9a-f])/, 'execution_approval: Owner at=2026-12-10 hash=sha256-v1:0'), 'utf8');
  const hash = r.run(['policy', 'fallback', 'watch', '--agent', RESERVE]);
  assert.equal(hash.status, 1, 'a contract whose approval hash does not match is refused');
  assert.match(hash.stdout, /not approved for this exact content/);
  fs.writeFileSync(r.routineFile, raw, 'utf8');
  const t = r.run(['policy', 'override', 'watch', '--kind', 'fallback', '--fallback', `${STRANGER},m-1,Home-wsl`, '--until', at(60), '--reason', 'one-off', '--by', 'Owner']);
  assert.equal(t.status, 2, 'a fallback override never adds a contract outside the approved list');
  assert.match(t.stderr, /pre-approved fallback/);
  assert.equal(r.run(['policy', 'fallback', 'watch', '--agent', STRANGER]).status, 1, 'the stranger stays refused, with and without an override');
  const pick = r.run(['policy', 'override', 'watch', '--kind', 'fallback', '--fallback', `${RESERVE},glm-5,Home-wsl`, '--until', at(60), '--reason', 'reserve while the primary is away', '--by', 'Owner']);
  assert.equal(pick.status, 0, pick.stderr);
  assert.equal(r.run(['policy', 'fallback', 'watch', '--agent', RESERVE]).status, 0, 'the approved fallback runs while the override is fresh');
  const later = r.run(['policy', 'fallback', 'watch', '--agent', RESERVE], { now: at(61) });
  assert.equal(later.status, 0, 'after the expiry the approved fallback is the base policy again');
  const lint = r.run(['lint', 'watch'], { now: at(61) });
  assert.match(lint.stdout, /expired fallback override/);
});

// ---------------------------------------------------------------- a3: Observe/Prepare/Act gates

test('P5.57 a3: gate matrix — act needs its own approval, an idempotency key and a fresh state check; external scope is act', () => {
  const r = rig();
  r.setup();
  const s = r.run(['policy', 'set', 'watch', '--effect', 'act', '--by', 'Owner']);
  assert.equal(s.status, 0, s.stderr);
  r.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']);
  const refused = r.run(['routine', 'list', '--json']);
  assert.deepEqual(reasonsOf(refused).filter((x) => x.includes('act needs')), [
    'act needs its own narrow approval: roadctl policy approve ID --act --by NAME --source REF',
    'act needs an idempotency key: roadctl policy approve ID --act --idempotency KEY',
    'act needs a current-state check within 1h: roadctl policy state-check ID --found "..."',
  ]);
  const b0 = r.run(['policy', 'begin', 'watch', '--as', ME]);
  assert.equal(b0.status, 1, 'begin refuses while the gates are closed');
  const ap = r.run(['policy', 'approve', 'watch', '--act', '--by', 'Owner', '--source', 'chat', '--idempotency', 'disk-1']);
  assert.equal(ap.status, 0, ap.stderr);
  r.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']);
  assert.match(reasonsOf(r.run(['routine', 'list', '--json'])).join('; '), /act needs a current-state check within 1h/);
  const b1 = r.run(['policy', 'begin', 'watch', '--as', ME]);
  assert.equal(b1.status, 1);
  const sc = r.run(['policy', 'state-check', 'watch', '--found', 'disk 41%, no writer']);
  assert.equal(sc.status, 0, sc.stderr);
  const b2 = r.run(['policy', 'begin', 'watch', '--as', ME]);
  assert.equal(b2.status, 0, b2.stderr);
  const late = r.run(['policy', 'begin', 'watch', '--as', ME], { now: at(61) });
  assert.equal(late.status, 1, 'the state check went stale (60m > 1h is fresh, 61m is not)');
  // external scope without act is refused
  const r2 = rig();
  r2.setup();
  r2.run(['policy', 'set', 'watch', '--effect', 'observe', '--by', 'Owner']);
  r2.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test', '--scope', 'read+board+external']);
  assert.match(reasonsOf(r2.run(['routine', 'list', '--json'])).join('; '), /external scope is effect act/);
});

// ---------------------------------------------------------------- a4: expiring overrides

test('P5.57 a4: overrides expire and return to the base policy; they cannot widen permissions and never lift a HOLD', () => {
  const r = rig();
  r.setup();
  const o = r.run(['policy', 'override', 'watch', '--kind', 'pause', '--for', '30m', '--by', 'Owner']);
  assert.equal(o.status, 0, o.stderr);
  assert.match(reasonsOf(r.run(['routine', 'list', '--json'])).join('; '), /pause override until/);
  assert.equal(reasonsOf(r.run(['routine', 'list', '--json'], { now: at(31) })).join('; ').includes('pause override'), false, 'expired: the base policy is back');
  const noWiden = r.run(['policy', 'override', 'watch', '--kind', 'night', '--for', '1h', '--agent', 'x@y', '--by', 'Owner']);
  assert.equal(noWiden.status, 2);
  assert.match(noWiden.stderr, /cannot change agent, model, environment or scope/);
  const noUnhold = r.run(['policy', 'override', 'watch', '--kind', 'resume', '--for', '1h', '--by', 'Owner']);
  assert.equal(noUnhold.status, 2);
  assert.match(noUnhold.stderr, /routine resume/);
  const noExpiry = r.run(['policy', 'override', 'watch', '--kind', 'pause', '--by', 'Owner']);
  assert.equal(noExpiry.status, 2, 'an override always has an expiry');
  // a HOLD stands, with or without an override
  for (let i = 0; i < 3; i++) r.run(['routine', 'done', 'watch', '--as', ME, '--result', 'failed', `--problem`, `transient: probe-${i}: down`, '--did', 'probe'], { now: at(i * 5 + 1) });
  assert.match(reasonsOf(r.run(['routine', 'list', '--json'])).join('; '), /held: after 3 failed runs in a row/);
  const n = r.run(['policy', 'override', 'watch', '--kind', 'night', '--for', '1h', '--by', 'Owner']);
  assert.equal(n.status, 0, n.stderr);
  assert.match(reasonsOf(r.run(['routine', 'list', '--json'])).join('; '), /held: after 3 failed runs in a row/, 'an override does not lift the HOLD');
  r.run(['routine', 'due', 'watch']);
  assert.match(reasonsOf(r.run(['routine', 'list', '--json'])).join('; '), /held: after 3 failed runs in a row/, 'a manual due does not lift the HOLD either');
});

test('P5.57 a4: frequency stretches the interval only while active; night waives the hours gate; skip-next skips one due and is consumed', () => {
  const r = rig();
  r.setup();
  r.run(['routine', 'done', 'watch', '--as', ME, '--result', 'ok', '--did', 'run'], { now: at(0) });
  const f = r.run(['policy', 'override', 'watch', '--kind', 'frequency', '--every', '1h', '--for', '2h', '--by', 'Owner']);
  assert.equal(f.status, 0, f.stderr);
  assert.match(reasonsOf(r.run(['routine', 'list', '--json'], { now: at(30) })).join('; '), /frequency override: not before/);
  assert.equal(reasonsOf(r.run(['routine', 'list', '--json'], { now: at(61) })).join('; ').includes('frequency override'), false);
  const r2 = rig();
  r2.setup();
  fs.writeFileSync(r2.routineFile, fs.readFileSync(r2.routineFile, 'utf8').replace('every: 30m', 'every: 30m\nhours: daily 03:00-04:00'), 'utf8');
  r2.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']);
  assert.match(reasonsOf(r2.run(['routine', 'list', '--json'])).join('; '), /outside hours/);
  const n = r2.run(['policy', 'override', 'watch', '--kind', 'night', '--for', '1h', '--by', 'Owner']);
  assert.equal(n.status, 0, n.stderr);
  const row = JSON.parse(r2.run(['routine', 'list', '--json']).stdout).find((x) => x.id === 'watch');
  assert.equal(row.reasons.includes('outside hours'), false, 'night override waives the hours gate only');
  assert.equal(row.run_now, true, 'and the routine would run now');
  const r3 = rig();
  r3.setup();
  const sk = r3.run(['policy', 'override', 'watch', '--kind', 'skip-next', '--for', '1h', '--by', 'Owner']);
  assert.equal(sk.status, 0, sk.stderr);
  assert.match(reasonsOf(r3.run(['routine', 'list', '--json'])).join('; '), /skip-next override/);
  r3.run(['routine', 'due', 'watch']);
  const done = r3.run(['routine', 'done', 'watch', '--as', ME, '--result', 'ok', '--did', 'run anyway'], { now: at(65) });
  assert.equal(done.status, 0, done.stderr);
  assert.equal(reasonsOf(r3.run(['routine', 'list', '--json'], { now: at(66) })).join('; ').includes('skip-next'), false, 'consumed by the recorded run');
});

// ---------------------------------------------------------------- a5: retries and HOLD

test('P5.57 a5: transient counts (two retries), permanent and unknown hold at once; the policy function and the CLI agree', () => {
  const h = { fails: '0', approved: 'Owner, 2026-12-10, scope=read+board' };
  const t1 = rc.outcomePolicy(h, 'failed', { source: 'agent', reason: 'transient' });
  assert.deepEqual([t1.fails, t1.hold], [1, null]);
  const t3 = rc.outcomePolicy({ ...h, fails: '2' }, 'failed', { source: 'agent', reason: 'transient' });
  assert.match(t3.hold, /after 3 failed runs/);
  const p1 = rc.outcomePolicy(h, 'failed', { source: 'agent', reason: 'permanent' });
  assert.equal(p1.hold, 'permanent failure');
  assert.equal(p1.fails, 0, 'a permanent failure is not counted as a retry');
  const u1 = rc.outcomePolicy(h, 'failed', { source: 'agent', reason: 'unknown' });
  assert.equal(u1.hold, 'unknown outcome');
  const r = rig();
  r.setup();
  const one = r.run(['routine', 'done', 'watch', '--as', ME, '--result', 'failed', '--problem', 'permanent: disk: full', '--did', 'check'], { now: at(1) });
  assert.equal(one.status, 0, one.stderr);
  assert.match(fs.readFileSync(r.routineFile, 'utf8'), /hold: permanent failure/);
  assert.match(reasonsOf(r.run(['routine', 'list', '--json'], { now: at(2) })).join('; '), /held: permanent failure/);
  r.run(['routine', 'due', 'watch']);
  assert.match(reasonsOf(r.run(['routine', 'list', '--json'], { now: at(3) })).join('; '), /held: permanent failure/, 'a new trigger does not lift it');
});

// ---------------------------------------------------------------- a6: observations with provenance; confidence is not permission

test('P5.57 a6: deterministic and model-classified observations store provenance; confidence never changes a gate', () => {
  const r = rig();
  r.setup();
  const d = observe(r, 'disk-full', 'disk 95% on srv-3');
  assert.equal(d.status, 0, d.stderr);
  const withConf = observe(r, 'disk-2', 'x', { confidence: 0.9 });
  assert.equal(withConf.status, 2, 'a deterministic observation has no confidence');
  const noModel = observe(r, 'disk-3', 'x', { source: 'model', confidence: 0.9 });
  assert.equal(noModel.status, 2, 'a model observation without agent/model is refused');
  const noCond = observe(r, 'disk-4', 'x', { source: 'model', agent: ME, model: 'glm-5', confidence: 0.9 });
  assert.equal(noCond.status, 2, 'the user first sets the condition for model analysis');
  r.run(['policy', 'set', 'watch', '--model-when', 'when disk use is above 90%', '--by', 'Owner']);
  const m = observe(r, 'disk-5', 'disk 96%', { source: 'model', agent: ME, model: 'glm-5', confidence: 0.9 });
  assert.equal(m.status, 0, m.stderr);
  const obs = path.join(r.state, 'road-map-journal', 'service-policy-observations.jsonl');
  const lines = fs.readFileSync(obs, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const rec = lines.find((l) => l.key === 'disk-5');
  assert.deepEqual([rec.source, rec.agent, rec.model, rec.confidence], ['model', ME, 'glm-5', 0.9]);
  assert.equal(lines.find((l) => l.key === 'disk-full').source, 'deterministic');
  // the condition is really applied the whole way: clearing it closes the model path again (a10, review 3)
  r.run(['policy', 'set', 'watch', '--clear', '--by', 'Owner']);
  const cleared = observe(r, 'disk-6', 'x', { source: 'model', agent: ME, model: 'glm-5', confidence: 0.9 });
  assert.equal(cleared.status, 2, 'no condition, no model analysis, also after a clear');
  assert.match(cleared.stderr, /model-when/);
  // confidence is not permission: the same closed gates with 0.01 and 0.99
  const r2 = rig();
  r2.setup();
  r2.run(['policy', 'set', 'watch', '--effect', 'act', '--model-when', 'always', '--by', 'Owner']);
  r2.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']);
  const gates = (c) => {
    observe(r2, 'same-key', 'disk 97%', { source: 'model', agent: ME, model: 'glm-5', confidence: c });
    return JSON.parse(r2.run(['policy', 'preview', 'watch', '--json']).stdout).gates.reasons;
  };
  assert.deepEqual(gates(0.99), gates(0.01), 'confidence never becomes permission');
});

// ---------------------------------------------------------------- a7: stable key, planner routing, duplicates, out-of-mandate

const MANDATE = `---
mandate: 1
level: L3
kinds: fix,tests
max_size: M
budget: cards_per_day=1,runs_per_week=5
---

## Goals
- G1 (priority 1): keep the machines healthy

## Forbidden
- nothing for this fixture

## Tell the owner
- anything irreversible
`;

test('P5.57 a7: one stable key is one episode; in-mandate goes through the planner, a duplicate creates no card, out-of-mandate stays a proposal', () => {
  const r = rig();
  r.setup();
  fs.writeFileSync(path.join(r.board, 'mandate.md'), MANDATE);
  const ap = r.run(['mandate', 'approve', '--by', 'Owner']);
  assert.equal(ap.status, 0, ap.stderr);
  assert.equal(observe(r, 'disk-full', 'disk 95% on srv-3').status, 0);
  assert.equal(observe(r, 'disk-full', 'disk 96% on srv-3').status, 0);
  const esc = r.run(['policy', 'escalate', 'disk-full', '--title', 'Free disk on srv-3', '--goal', 'G1']);
  assert.equal(esc.status, 0, esc.stderr);
  assert.match(esc.stdout, /in-mandate: the planner may plan it/);
  const file = esc.stdout.match(/proposal (\S+\.json)/)?.[1];
  assert.ok(file && fs.existsSync(file), 'the proposal file exists');
  const again = r.run(['policy', 'escalate', 'disk-full', '--title', 'Free disk on srv-3', '--goal', 'G1']);
  assert.equal(again.status, 2, 'a stable key routes once');
  assert.match(again.stderr, /already routed/);
  // a duplicate title of an existing card: refused, no card is created
  const cards = path.join(r.board, 'cards');
  fs.writeFileSync(path.join(cards, 'Z.md'), `---\nid: Z\ntitle: Free disk on srv-3\nstatus: ready\n---\n\n## Goal\nx\n`);
  assert.equal(observe(r, 'disk-two', 'disk 95% on srv-4').status, 0);
  const dup = r.run(['policy', 'escalate', 'disk-two', '--title', 'Free disk on srv-3', '--goal', 'G1']);
  assert.equal(dup.status, 1);
  assert.match(dup.stdout, /refused \[duplicate\]/);
  assert.match(dup.stdout, /no card is created/);
  // out of mandate: a roadmap link alone stays proposed
  assert.equal(observe(r, 'dns', 'resolver flapping').status, 0);
  const out = r.run(['policy', 'escalate', 'dns', '--title', 'Watch the resolver', '--roadmap', 'P4.12']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /proposed: out of mandate/);
  // resolve needs authority over the episode; the observing routine's own agent has none without its card or the mandate (second review)
  const noAuth = r.run(['policy', 'resolve', 'dns', '--by', STRANGER]);
  assert.equal(noAuth.status, 2);
  assert.match(noAuth.stderr, /no authority/);
  const watcher = r.run(['policy', 'resolve', 'dns', '--by', ME]);
  assert.equal(watcher.status, 2, 'the routine that observed dns routed it to the roadmap, not to a goal: no resolve');
  assert.match(watcher.stderr, /no authority/);
  const yes = r.run(['policy', 'resolve', 'disk-full', '--by', ME, '--mandate', '--note', 'freed space']);
  assert.equal(yes.status, 0, yes.stderr);
  assert.match(yes.stdout, /mandate L3 \(goal G1\)/);
  assert.match(yes.stdout, /development run \S+ is recorded/);
  const runs = JSON.parse(r.run(['runs', '--json', '-n', '5']).stdout);
  assert.ok(runs.some((x) => x.kind === 'task' && x.id === 'policy-disk-full' && x.agent === ME), 'the correction is a recorded development run');
  const twice = r.run(['policy', 'resolve', 'disk-full', '--by', ME, '--mandate']);
  assert.equal(twice.status, 2, 'already resolved');
});

// ---------------------------------------------------------------- a8: guided flow: draft → preview → shadow → propose enable

test('P5.57 a8: the guided flow — a draft previews, a shadow run records without board writes, enable stays the owner CLI', () => {
  const r = rig();
  r.run(['routine', 'new', 'watch', 'disk watch', '--agent', ME, '--model', 'none', '--env', 'laptop', '--every', '30m']);
  const draft = r.run(['policy', 'preview', 'watch']);
  assert.match(draft.stdout, /draft: no shadow run yet/);
  const sh = r.run(['policy', 'shadow', 'watch', '--as', ME, '--did', 'checked the disk read-only']);
  assert.equal(sh.status, 0, sh.stderr);
  const runs = JSON.parse(r.run(['runs', '--json', '-n', '5']).stdout);
  assert.ok(runs.some((x) => x.did.some((d) => d.startsWith('shadow: checked the disk'))), 'the shadow run is in the ledger');
  assert.equal(runs.at(-1).outcome, 'ok');
  const preview = r.run(['policy', 'preview', 'watch']);
  assert.match(preview.stdout, /shadow runs: 1 — ready to propose enable/);
  assert.ok(!fs.existsSync(path.join(r.state, '..', 'nothing')), 'sandbox guard');
  const enabled = r.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']);
  assert.equal(enabled.status, 0, 'the raw CLI stays available: the owner enables it');
  const sh2 = r.run(['policy', 'shadow', 'watch', '--as', ME, '--did', 'again']);
  assert.equal(sh2.status, 2, 'a shadow run is for a draft');
  assert.match(sh2.stderr, /disable it first|real run/);
});

// ---------------------------------------------------------------- a9: one execution machine, separate permissions, freshness

test('P5.57 a9: the freshness warning names the explicit deadline; observation and development stay separate permissions', () => {
  const r = rig();
  r.setup();
  r.run(['policy', 'set', 'watch', '--stale-after', '30m', '--by', 'Owner']);
  r.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']);
  r.run(['routine', 'done', 'watch', '--as', ME, '--result', 'ok', '--did', 'run'], { now: at(0) });
  const okLint = r.run(['lint']);
  assert.doesNotMatch(okLint.stdout, /stale: overdue/);
  const late = r.run(['lint'], { now: at(45) });
  assert.match(late.stdout, /stale: overdue since 2026-12-10T12:30:00Z \(stale after 30m\)/, '30m after the run the 30m SLA is overdue');
  const show = r.run(['routine', 'show', 'watch'], { now: at(45) });
  assert.match(show.stdout, /fresh until 2026-12-10T12:30:00Z \| STALE: overdue/);
  // the overdue warning exists only under an explicit stale_after: the default SLA of a class is shown, it never warns (review 3)
  const r2 = rig();
  r2.setup();
  r2.run(['policy', 'set', 'watch', '--service', 'standard', '--by', 'Owner']); // no stale_after: the one-day class default
  r2.run(['routine', 'done', 'watch', '--as', ME, '--result', 'ok', '--did', 'run'], { now: at(0) });
  const defaultLint = r2.run(['lint'], { now: at(1500) }); // far past the 1d default SLA
  assert.doesNotMatch(defaultLint.stdout, /stale: overdue/, 'the class default never warns overdue');
  const defaultShow = r2.run(['routine', 'show', 'watch'], { now: at(1500) });
  assert.doesNotMatch(defaultShow.stdout, /STALE/);
  assert.match(defaultShow.stdout, /freshness default stale after 1440m/, 'the default SLA is still shown');
  assert.equal(JSON.parse(r2.run(['policy', 'preview', 'watch', '--json'], { now: at(1500) }).stdout).freshness.overdue, false, 'preview does not mark a default SLA overdue');
  r2.run(['policy', 'set', 'watch', '--stale-after', '30m', '--by', 'Owner']);
  assert.match(r2.run(['lint'], { now: at(1500) }).stdout, /stale: overdue since 2026-12-10T12:30:00Z \(stale after 30m\)/, 'with an explicit deadline the same moment warns');
  // observation and development are permitted separately: a watchdog that also writes outside gets the warning
  const file = r.routineFile.replace('watch.md', 'second.md');
  fs.writeFileSync(file, `---\nid: second\ntitle: second\nobserve_from: watch\nevery: 1h\nenabled: false\nagent: ${ME}\nmodel: none\nenv: laptop\napproved: Owner, 2026-12-10, scope=read+board+external, source=test\n---\n\n## Goal\nx\n\n## Log\n`);
  const lint = r.run(['lint']);
  assert.match(lint.stdout, /observation and development are permitted separately/);
});

// ---------------------------------------------------------------- the rollout guard

test('P5.57: a board below 0.20.0 refuses a routine with policy keys (fail closed), and policy set refuses first', () => {
  const r = rig();
  r.setup();
  const cfg = path.join(r.board, 'config.json');
  const config = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  config.requires = '0.19.0';
  fs.writeFileSync(cfg, JSON.stringify(config, null, 2));
  const s = r.run(['policy', 'set', 'watch', '--service', 'critical', '--by', 'Owner']);
  assert.equal(s.status, 2, s.stderr);
  assert.match(s.stderr, /requires/);
  fs.writeFileSync(r.routineFile, `${fs.readFileSync(r.routineFile, 'utf8').replace('enabled: true', 'enabled: true\nservice: critical')}`);
  const rows = r.run(['routine', 'list', '--json']);
  assert.match(reasonsOf(rows).join('; '), /policy keys need requires 0.20.0/, 'fail closed: the keys never silently do nothing');
});

// ---------------------------------------------------------------- review 2026-12-11: the one begin gate on both paths

test('P5.57 review: both begin paths refuse a draft, a HOLD, outside hours and a pause; one ledger, one open run', () => {
  const r = rig();
  r.run(['routine', 'new', 'watch', 'disk watch', '--agent', ME, '--model', 'none', '--env', 'laptop', '--every', '30m']);
  for (const args of [['policy', 'begin', 'watch', '--as', ME], ['run', 'begin', 'watch', '--as', ME]]) {
    const off = r.run(args);
    assert.equal(off.status, 1, `${args.join(' ')}: a draft is refused`);
    assert.match(off.stderr, /disabled/);
    assert.match(off.stderr, /not approved/);
  }
  assert.equal(r.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']).status, 0);
  assert.equal(r.run(['policy', 'begin', 'watch', '--as', ME]).status, 0, 'enabled and approved: the policy path begins');
  assert.equal(r.run(['run', 'begin', 'watch', '--as', ME]).status, 5, 'the run is already open: one machine, one open run');
  for (let i = 0; i < 3; i++) r.run(['routine', 'done', 'watch', '--as', ME, '--result', 'failed', '--problem', `transient: probe-${i}: down`, '--did', 'probe'], { now: at(i * 5 + 1) });
  const heldPolicy = r.run(['policy', 'begin', 'watch', '--as', ME], { now: at(20) });
  assert.equal(heldPolicy.status, 1, 'a HOLD refuses the policy path');
  assert.match(heldPolicy.stderr, /held:/);
  const heldRun = r.run(['run', 'begin', 'watch', '--as', ME], { now: at(20) });
  assert.equal(heldRun.status, 1, 'and the same HOLD refuses the run path');
  assert.match(heldRun.stderr, /held:/);
  assert.equal(r.run(['routine', 'resume', 'watch', '--by', 'Owner']).status, 0);
  fs.writeFileSync(r.routineFile, fs.readFileSync(r.routineFile, 'utf8').replace('every: 30m', 'every: 30m\nhours: daily 03:00-04:00'), 'utf8');
  assert.equal(r.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']).status, 0);
  const hours = r.run(['policy', 'begin', 'watch', '--as', ME]);
  assert.equal(hours.status, 1);
  assert.match(hours.stderr, /outside hours/);
  const hoursRun = r.run(['run', 'begin', 'watch', '--as', ME]);
  assert.equal(hoursRun.status, 1, 'the run path shows the same hours gate');
  assert.match(hoursRun.stderr, /outside hours/);
  assert.equal(r.run(['policy', 'override', 'watch', '--kind', 'night', '--for', '1h', '--by', 'Owner']).status, 0);
  assert.equal(r.run(['policy', 'begin', 'watch', '--as', ME]).status, 0, 'the night override waives exactly the hours gate');
  assert.equal(r.run(['policy', 'override', 'watch', '--kind', 'pause', '--for', '30m', '--by', 'Owner'], { now: at(1) }).status, 0);
  const paused = r.run(['policy', 'begin', 'watch', '--as', ME], { now: at(2) });
  assert.equal(paused.status, 1);
  assert.match(paused.stderr, /pause override/);
  const pausedRun = r.run(['run', 'begin', 'watch', '--as', ME], { now: at(2) });
  assert.equal(pausedRun.status, 1);
  assert.match(pausedRun.stderr, /pause override/);
});

// ---------------------------------------------------------------- review 2026-12-11: the owner gate of set/approve/override

test('P5.57 review: policy set, approve and override are owner commands — refused unattended, audited on every call', () => {
  const r = rig();
  r.setup();
  const unattendedRun = (args, now = T0) => spawnSync(process.execPath, [SELF, ...args, '--board', r.board], { encoding: 'utf8', env: { ...process.env, ROADCTL_NOW: now, XDG_STATE_HOME: r.state, ROADCTL_HOST: 'test', ROADCTL_REGISTRY: path.join(r.root, 'registry.json'), ROADCTL_UNATTENDED: '1' } });
  for (const args of [['policy', 'set', 'watch', '--service', 'critical', '--by', 'Owner'], ['policy', 'approve', 'watch', '--by', 'Owner'], ['policy', 'override', 'watch', '--kind', 'pause', '--for', '30m', '--by', 'Owner']]) {
    const res = unattendedRun(args);
    assert.equal(res.status, 1, `${args.join(' ')} unattended`);
    assert.match(res.stderr, /unattended run/);
  }
  assert.equal(unattendedRun(['policy', 'preview', 'watch']).status, 0, 'reads stay open unattended');
  assert.equal(unattendedRun(['policy', 'fallback', 'watch', '--agent', ME]).status, 0, 'asks stay open unattended');
  assert.equal(r.run(['policy', 'override', 'watch', '--kind', 'pause', '--for', '30m', '--by', 'Owner']).status, 0, 'the owner in person runs it');
  const audit = fs.readFileSync(path.join(r.state, 'road-map-journal', 'owner-commands.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const okLine = audit.find((x) => x.command === 'policy override' && x.outcome === 'ok');
  assert.ok(okLine, 'the owner call is in the audit');
  assert.equal(okLine.by, 'Owner');
  const refusedLine = audit.find((x) => x.command === 'policy set' && x.outcome === 'refused');
  assert.ok(refusedLine && refusedLine.unattended === true, 'the refused unattended call is in the audit too');
});

// ---------------------------------------------------------------- review 2026-12-11: episodes are scoped per board and routine

test('P5.57 review: episodes are scoped per board and routine; a lookup never crosses scopes; a legacy resolution still attaches', () => {
  const r = rig();
  r.setup();
  const otherBoard = path.join(r.root, 'projects', 'other-app', 'board');
  fs.cpSync(EXAMPLE_BOARD, otherBoard, { recursive: true });
  const cfgOther = path.join(otherBoard, 'config.json');
  fs.writeFileSync(cfgOther, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgOther, 'utf8')), requires: '0.20.0', autonomy: { enabled: true, routines: true, agents: ['any'], queue: [] } }, null, 2));
  const runOther = (args, o = {}) => spawnSync(process.execPath, [SELF, ...args, '--board', otherBoard], { encoding: 'utf8', input: o.stdin, env: { ...process.env, ROADCTL_NOW: o.now ?? T0, XDG_STATE_HOME: r.state, ROADCTL_HOST: 'test', ROADCTL_REGISTRY: path.join(r.root, 'registry.json') } });
  assert.equal(runOther(['routine', 'new', 'watch', 'disk watch', '--agent', ME, '--model', 'none', '--env', 'laptop', '--every', '30m']).status, 0);
  assert.equal(runOther(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']).status, 0);
  assert.equal(observe(r, 'dup-key', 'disk 95% on board a').status, 0);
  assert.equal(runOther(['policy', 'observation', 'watch'], { stdin: JSON.stringify({ key: 'dup-key', text: 'disk 95% on board b' }) }).status, 0);
  const escA = r.run(['policy', 'escalate', 'dup-key', '--title', 'Board A disk', '--roadmap', 'P4.12']);
  assert.equal(escA.status, 0, escA.stderr);
  const fileA = escA.stdout.match(/proposal (\S+\.json)/)?.[1];
  assert.ok(fileA && fs.readFileSync(fileA, 'utf8').includes('disk 95% on board a'), 'the routed text is board a\'s observation, not board b\'s');
  fs.writeFileSync(path.join(r.board, 'cards', 'OBSW.md'), `---\nid: obs-watch--dup-key\ntitle: Board A disk\nstatus: doing\nclaim: ${ME} at=${T0} until=${at(600)}\n---\n\n## Goal\nfree the disk\n`);
  assert.equal(r.run(['policy', 'resolve', 'dup-key', '--by', ME, '--note', 'fixed on a']).status, 0, 'the holder of this episode\'s card resolves it');
  const resolvedLine = JSON.parse(fs.readFileSync(path.join(r.state, 'road-map-journal', 'service-policy-observations.jsonl'), 'utf8').trim().split('\n').at(-1));
  assert.equal(resolvedLine.board, fs.realpathSync(r.board), 'the resolution carries the board identity');
  assert.match(resolvedLine.authority, /card obs-watch--dup-key/);
  const other = runOther(['policy', 'resolve', 'dup-key', '--by', STRANGER]);
  assert.equal(other.status, 2, 'board b\'s episode is untouched by board a\'s resolution');
  assert.match(other.stderr, /no authority/);
  assert.equal(runOther(['policy', 'escalate', 'dup-key', '--title', 'Board B disk', '--roadmap', 'P4.12']).status, 0, 'board b still routes its own episode');
  const second = path.join(r.board, 'routines', 'second.md');
  fs.writeFileSync(second, `---\nid: second\ntitle: second\nevery: 1h\nenabled: true\nagent: ${ME}\nmodel: none\nenv: laptop\napproved: Owner, 2026-12-10, scope=read+board, source=test\n---\n\n## Goal\nx\n\n## Log\n`);
  assert.equal(observe(r, 'same-key', 'watch saw it').status, 0);
  assert.equal(r.run(['policy', 'observation', 'second'], { stdin: JSON.stringify({ key: 'same-key', text: 'second saw it' }) }).status, 0);
  const amb = r.run(['policy', 'escalate', 'same-key', '--title', 'Which one']);
  assert.equal(amb.status, 2);
  assert.match(amb.stderr, /--routine/);
  const scoped = r.run(['policy', 'escalate', 'same-key', '--title', 'Second routine issue', '--roadmap', 'P4.12', '--routine', 'second']);
  assert.equal(scoped.status, 0, scoped.stderr);
  const fileS = scoped.stdout.match(/proposal (\S+\.json)/)?.[1];
  assert.ok(fileS && fs.readFileSync(fileS, 'utf8').includes('second saw it'));
  const obs = path.join(r.state, 'road-map-journal', 'service-policy-observations.jsonl');
  assert.equal(observe(r, 'legacy-key', 'an old style key').status, 0);
  fs.appendFileSync(obs, `${JSON.stringify({ event: 'resolution', at: at(1), key: 'legacy-key', by: ME })}\n`); // a record of the first implementation: no project, no routine
  const legacy = r.run(['policy', 'escalate', 'legacy-key', '--title', 'x', '--roadmap', 'P4.12']);
  assert.equal(legacy.status, 2);
  assert.match(legacy.stderr, /is resolved/, 'the legacy resolution attaches to the one episode of its key');
});

// ---------------------------------------------------------------- review 2 (a7): proposal files, card identities and routes are per episode

/** A second board with the SAME basename as the rig's board, on the same machine state. */
function twinBoard(r) {
  const board = path.join(r.root, 'elsewhere', 'projects', 'my-app', 'board');
  fs.cpSync(EXAMPLE_BOARD, board, { recursive: true });
  const cfg = path.join(board, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), requires: '0.20.0', autonomy: { enabled: true, routines: true, agents: ['any'], queue: [] } }, null, 2));
  const run = (args, o = {}) => spawnSync(process.execPath, [SELF, ...args, '--board', board], { encoding: 'utf8', input: o.stdin, env: { ...process.env, ROADCTL_NOW: o.now ?? T0, XDG_STATE_HOME: r.state, ROADCTL_HOST: 'test', ROADCTL_REGISTRY: path.join(r.root, 'registry.json') } });
  return { board, run };
}

test('P5.57 review 2 a7: two routines with one key and two boards with one basename never share a proposal file, a card identity or a route', () => {
  const r = rig();
  r.setup();
  const second = path.join(r.board, 'routines', 'second.md');
  fs.writeFileSync(second, `---\nid: second\ntitle: second\nevery: 1h\nenabled: true\nagent: ${ME}\nmodel: none\nenv: laptop\napproved: Owner, 2026-12-10, scope=read+board, source=test\n---\n\n## Goal\nx\n\n## Log\n`);
  assert.equal(observe(r, 'shared', 'watch saw it').status, 0);
  assert.equal(r.run(['policy', 'observation', 'second'], { stdin: JSON.stringify({ key: 'shared', text: 'second saw it' }) }).status, 0);
  const escW = r.run(['policy', 'escalate', 'shared', '--title', 'Watch issue', '--roadmap', 'P4.12', '--routine', 'watch']);
  assert.equal(escW.status, 0, escW.stderr);
  const escS = r.run(['policy', 'escalate', 'shared', '--title', 'Second issue', '--roadmap', 'P4.12', '--routine', 'second']);
  assert.equal(escS.status, 0, escS.stderr);
  const fileW = escW.stdout.match(/proposal (\S+\.json)/)?.[1];
  const fileS = escS.stdout.match(/proposal (\S+\.json)/)?.[1];
  assert.ok(fileW && fileS && fileW !== fileS, 'two routines with one key write two proposal files, no overwrite');
  assert.ok(fs.existsSync(fileW) && fs.existsSync(fileS), 'both proposals exist');
  assert.match(fs.readFileSync(fileW, 'utf8'), /"key": "obs-watch--shared"/, 'the card identity carries the routine');
  assert.match(fs.readFileSync(fileS, 'utf8'), /"key": "obs-second--shared"/);
  const twin = twinBoard(r);
  assert.equal(path.basename(path.dirname(twin.board)), path.basename(path.dirname(r.board)), 'the two boards share the project basename; only their real paths differ');
  assert.notEqual(fs.realpathSync(twin.board), fs.realpathSync(r.board));
  assert.equal(twin.run(['routine', 'new', 'watch', 'disk watch', '--agent', ME, '--model', 'none', '--env', 'laptop', '--every', '30m']).status, 0);
  assert.equal(twin.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']).status, 0);
  assert.equal(twin.run(['policy', 'observation', 'watch'], { stdin: JSON.stringify({ key: 'shared', text: 'twin saw it' }) }).status, 0);
  const obsLines = fs.readFileSync(path.join(r.state, 'road-map-journal', 'service-policy-observations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const scopes = new Set(obsLines.filter((l) => l.event === 'observation' && l.key === 'shared').map((l) => `${l.board}|${l.routine}`));
  assert.equal(scopes.size, 3, 'the three (board, routine) scopes stay distinct; the two boards carry different board identities');
  assert.equal(new Set([...scopes].map((x) => x.split('|')[0])).size, 2, 'same basename, different real paths');
  const escT = twin.run(['policy', 'escalate', 'shared', '--title', 'Twin issue', '--roadmap', 'P4.12']);
  assert.equal(escT.status, 0, escT.stderr);
  const fileT = escT.stdout.match(/proposal (\S+\.json)/)?.[1];
  assert.ok(fileT && ![fileW, fileS].includes(fileT) && fs.existsSync(fileT), 'the twin board writes its own proposal file');
  assert.match(fs.readFileSync(fileT, 'utf8'), /twin saw it/, 'the twin routes its own observation text');
  assert.match(fs.readFileSync(fileT, 'utf8'), /"key": "obs-watch--shared"/, 'the twin card identity matches its own routine and key');
  const again = twin.run(['policy', 'escalate', 'shared', '--title', 'Twin issue 2', '--roadmap', 'P4.12']);
  assert.equal(again.status, 2, 'the twin episode is routed exactly once, by its own escalation');
  assert.match(again.stderr, /already routed/);
  const boardA = r.run(['policy', 'resolve', 'shared', '--by', ME, '--routine', 'watch']);
  assert.equal(boardA.status, 2, 'board a cannot resolve through the twin board\'s work');
  assert.match(boardA.stderr, /no authority/);
});

test('P5.57 review 2: a legacy event without the board never lands in another board\'s episode; an unscoped legacy line still attaches to the one episode of its key', () => {
  const r = rig();
  r.setup();
  const twin = twinBoard(r);
  assert.equal(twin.run(['routine', 'new', 'watch', 'disk watch', '--agent', ME, '--model', 'none', '--env', 'laptop', '--every', '30m']).status, 0);
  assert.equal(twin.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']).status, 0);
  assert.equal(observe(r, 'ghost', 'board a saw it').status, 0);
  assert.equal(twin.run(['policy', 'observation', 'watch'], { stdin: JSON.stringify({ key: 'ghost', text: 'twin saw it' }) }).status, 0);
  const obs = path.join(r.state, 'road-map-journal', 'service-policy-observations.jsonl');
  fs.appendFileSync(obs, `${JSON.stringify({ event: 'routed', at: at(1), project: 'my-app', routine: 'watch', key: 'ghost', title: 'whose?', result: 'proposed' })}\n`); // the first implementation: no board
  const a = r.run(['policy', 'escalate', 'ghost', '--title', 'A', '--roadmap', 'P4.12']);
  assert.equal(a.status, 0, a.stderr, 'the ambiguous legacy route attaches to nobody: board a still routes its own episode');
  const b = twin.run(['policy', 'escalate', 'ghost', '--title', 'B', '--roadmap', 'P4.12']);
  assert.equal(b.status, 0, b.stderr, 'and so does the twin');
  assert.equal(observe(r, 'solo', 'only one episode of this key').status, 0);
  fs.appendFileSync(obs, `${JSON.stringify({ event: 'resolution', at: at(2), key: 'solo', by: ME })}\n`); // unscoped legacy line
  const solo = r.run(['policy', 'escalate', 'solo', '--title', 'S', '--roadmap', 'P4.12']);
  assert.equal(solo.status, 2);
  assert.match(solo.stderr, /is resolved/, 'the unscoped legacy resolution still attaches to the one episode of its key');
});

// ---------------------------------------------------------------- review 2026-12-11: resolve authority and real development accounting

test('P5.57 review: resolve needs authority over the episode — the holder of its routed card or a mandate with the goal, never the observing routine — and a real development run', () => {
  const r = rig();
  r.setup();
  fs.writeFileSync(path.join(r.board, 'mandate.md'), MANDATE);
  assert.equal(r.run(['mandate', 'approve', '--by', 'Owner']).status, 0);
  assert.equal(observe(r, 'goal-key', 'disk 95%').status, 0);
  assert.equal(r.run(['policy', 'escalate', 'goal-key', '--title', 'Free disk', '--goal', 'G1']).status, 0);
  const watcher = r.run(['policy', 'resolve', 'goal-key', '--by', ME]);
  assert.equal(watcher.status, 2, 'the observing routine\'s agent resolves nothing by itself (second review a10)');
  assert.match(watcher.stderr, /no authority/);
  // the card of another identity (the first implementation's obs-<key>) is not the card of this episode
  fs.writeFileSync(path.join(r.board, 'cards', 'OBSOLD.md'), `---\nid: obs-goal-key\ntitle: Free disk\nstatus: doing\nclaim: ${STRANGER} at=${T0} until=${at(600)}\n---\n\n## Goal\nfree the disk\n`);
  const foreign = r.run(['policy', 'resolve', 'goal-key', '--by', STRANGER]);
  assert.equal(foreign.status, 2, 'a card that is not obs-watch--goal-key gives no authority over this episode');
  assert.match(foreign.stderr, /no authority/);
  const viaMandate = r.run(['policy', 'resolve', 'goal-key', '--by', ME, '--mandate']);
  assert.equal(viaMandate.status, 0, viaMandate.stderr);
  assert.match(viaMandate.stdout, /mandate L3 \(goal G1\)/);
  assert.equal(observe(r, 'mandate-key', 'disk 96%').status, 0);
  assert.equal(r.run(['policy', 'escalate', 'mandate-key', '--title', 'Free disk again', '--goal', 'G1']).status, 0);
  const stranger = r.run(['policy', 'resolve', 'mandate-key', '--by', STRANGER, '--mandate']);
  assert.equal(stranger.status, 0, stranger.stderr);
  assert.equal(observe(r, 'road-key', 'resolver flapping').status, 0);
  assert.equal(r.run(['policy', 'escalate', 'road-key', '--title', 'Watch the resolver', '--roadmap', 'P4.12']).status, 0);
  const road = r.run(['policy', 'resolve', 'road-key', '--by', STRANGER, '--mandate']);
  assert.equal(road.status, 2, 'a mandate that the problem was not routed to resolves nothing');
  assert.match(road.stderr, /no authority/);
  fs.writeFileSync(path.join(r.board, 'cards', 'OBS.md'), `---\nid: obs-watch--road-key\ntitle: Watch the resolver\nstatus: doing\nclaim: ${STRANGER} at=${T0} until=${at(600)}\n---\n\n## Goal\nfix the resolver\n`);
  const holder = r.run(['policy', 'resolve', 'road-key', '--by', STRANGER]);
  assert.equal(holder.status, 0, holder.stderr);
  assert.match(holder.stdout, /card obs-watch--road-key/);
  const repo = path.join(r.root, 'state-repo');
  fs.mkdirSync(repo, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  const repoState = path.join(repo, 'state');
  const runIn = (args, o = {}) => spawnSync(process.execPath, [SELF, ...args, '--board', r.board], { encoding: 'utf8', input: o.stdin, env: { ...process.env, ROADCTL_NOW: T0, XDG_STATE_HOME: repoState, ROADCTL_HOST: 'test', ROADCTL_REGISTRY: path.join(r.root, 'registry.json') } });
  assert.equal(runIn(['policy', 'observation', 'watch'], { stdin: JSON.stringify({ key: 'ledger-key', text: 'disk 97%' }) }).status, 0);
  assert.equal(runIn(['policy', 'escalate', 'ledger-key', '--title', 'Free disk 3', '--goal', 'G1']).status, 0, runIn(['policy', 'escalate', 'ledger-key', '--title', 'x', '--goal', 'G1']).stderr);
  fs.writeFileSync(path.join(r.board, 'cards', 'OBSL.md'), `---\nid: obs-watch--ledger-key\ntitle: Free disk 3\nstatus: doing\nclaim: ${STRANGER} at=${T0} until=${at(600)}\n---\n\n## Goal\nfree the disk\n`);
  const noLedger = runIn(['policy', 'resolve', 'ledger-key', '--by', STRANGER]);
  assert.equal(noLedger.status, 1, 'a correction is written only together with its recorded development run');
  assert.match(noLedger.stderr, /development run cannot be recorded/);
  const lines = fs.readFileSync(path.join(repoState, 'road-map-journal', 'service-policy-observations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(!lines.some((l) => l.event === 'resolution'), 'without the ledger there is no resolution record');
});

// ---------------------------------------------------------------- review 2026-12-11: run-once keeps its expiry

test('P5.57 review: a run-once override stays due only until its expiry; clear removes the manual due', () => {
  const r = rig();
  r.setup();
  assert.equal(r.run(['routine', 'done', 'watch', '--as', ME, '--result', 'ok', '--did', 'run'], { now: at(0) }).status, 0);
  const due = (now) => JSON.parse(r.run(['routine', 'list', '--json'], { now }).stdout).find((x) => x.id === 'watch')?.due;
  assert.equal(due(at(1)), false, 'a 30m interval: not due one minute after the run');
  const o = r.run(['policy', 'override', 'watch', '--kind', 'run-once', '--until', at(10), '--by', 'Owner']);
  assert.equal(o.status, 0, o.stderr);
  assert.match(o.stdout, /until /);
  assert.equal(due(at(1)), true, 'the run-once override makes this machine due');
  assert.equal(due(at(11)), false, 'after the expiry the manual due is gone (the interval is not due yet)');
  assert.match(r.run(['lint', 'watch'], { now: at(11) }).stdout, /expired run-once override/);
  assert.equal(r.run(['policy', 'override', 'watch', '--kind', 'run-once', '--for', '30m', '--by', 'Owner'], { now: at(11) }).status, 0);
  assert.equal(due(at(12)), true);
  assert.equal(r.run(['policy', 'override', 'watch', '--kind', 'run-once', '--clear', '--by', 'Owner'], { now: at(12) }).status, 0);
  assert.equal(due(at(13)), false, 'clear removes the manual due of this machine');
  assert.doesNotMatch(r.run(['lint', 'watch'], { now: at(13) }).stdout, /expired run-once override/);
});

// ---------------------------------------------------------------- review 3: the compositions a-b+c and a+b-c never share an identity

test('P5.57 review: routine a-b with key c and routine a with key b-c stay different episodes — different proposal files, card identities and ledger runs', () => {
  const r = rig();
  r.setup();
  for (const id of ['a-b', 'a']) {
    fs.writeFileSync(path.join(r.board, 'routines', `${id}.md`), `---\nid: ${id}\ntitle: routine ${id}\nevery: 1h\nenabled: true\nagent: ${ME}\nmodel: none\nenv: laptop\napproved: Owner, 2026-12-10, scope=read+board, source=test\n---\n\n## Goal\nx\n\n## Log\n`);
    assert.equal(r.run(['routine', 'on', id, '--by', 'Owner', '--source', 'test']).status, 0);
  }
  assert.equal(r.run(['policy', 'observation', 'a-b'], { stdin: JSON.stringify({ key: 'c', text: 'seen by a-b' }) }).status, 0);
  assert.equal(r.run(['policy', 'observation', 'a'], { stdin: JSON.stringify({ key: 'b-c', text: 'seen by a' }) }).status, 0);
  const dash = r.run(['policy', 'escalate', 'c', '--title', 'From a-b', '--roadmap', 'P4.12', '--routine', 'a-b']);
  assert.equal(dash.status, 0, dash.stderr);
  const plain = r.run(['policy', 'escalate', 'b-c', '--title', 'From a', '--roadmap', 'P4.12', '--routine', 'a']);
  assert.equal(plain.status, 0, plain.stderr);
  const fileDash = dash.stdout.match(/proposal (\S+\.json)/)?.[1];
  const filePlain = plain.stdout.match(/proposal (\S+\.json)/)?.[1];
  assert.ok(fileDash && filePlain && fileDash !== filePlain, 'the two compositions write two proposal files');
  assert.ok(fs.existsSync(fileDash) && fs.existsSync(filePlain), 'the second escalation does not overwrite the first proposal');
  assert.match(fs.readFileSync(fileDash, 'utf8'), /"key": "obs-a-b--c"/, 'the card identity carries the double-dash join');
  assert.match(fs.readFileSync(filePlain, 'utf8'), /"key": "obs-a--b-c"/);
  assert.ok(fs.readFileSync(fileDash, 'utf8').includes('seen by a-b') && fs.readFileSync(filePlain, 'utf8').includes('seen by a'), 'each proposal carries its own episode');
  // the applied cards of the two episodes resolve independently, and the ledger keeps two runs apart
  fs.writeFileSync(path.join(r.board, 'cards', 'AB.md'), `---\nid: obs-a-b--c\ntitle: From a-b\nstatus: doing\nclaim: ${ME} at=${T0} until=${at(600)}\n---\n\n## Goal\nfree it\n`);
  fs.writeFileSync(path.join(r.board, 'cards', 'A.md'), `---\nid: obs-a--b-c\ntitle: From a\nstatus: doing\nclaim: ${RESERVE} at=${T0} until=${at(600)}\n---\n\n## Goal\nfree it\n`);
  const resDash = r.run(['policy', 'resolve', 'c', '--by', ME]);
  assert.equal(resDash.status, 0, resDash.stderr);
  assert.match(resDash.stdout, /card obs-a-b--c/);
  const resPlain = r.run(['policy', 'resolve', 'b-c', '--by', RESERVE]);
  assert.equal(resPlain.status, 0, resPlain.stderr);
  assert.match(resPlain.stdout, /card obs-a--b-c/);
  const runs = JSON.parse(r.run(['runs', '--json', '-n', '10']).stdout).filter((x) => x.kind === 'task' && String(x.id).startsWith('policy-'));
  assert.deepEqual(runs.map((x) => x.id).sort(), ['policy-b-c', 'policy-c'], 'two ledger runs, one per composition');
  // a key that carries the join itself is refused on every path
  const badObs = r.run(['policy', 'observation', 'watch'], { stdin: JSON.stringify({ key: 'a--b', text: 'x' }) });
  assert.equal(badObs.status, 2);
  assert.match(badObs.stderr, /no double dash/);
  const badEsc = r.run(['policy', 'escalate', 'a--b', '--title', 'x', '--roadmap', 'P4.12']);
  assert.equal(badEsc.status, 2);
  assert.match(badEsc.stderr, /no double dash/);
  const badRes = r.run(['policy', 'resolve', 'a--b', '--by', ME]);
  assert.equal(badRes.status, 2);
  assert.match(badRes.stderr, /no double dash/);
});

// ---------------------------------------------------------------- review 3: resolve authority follows the episode's own route

test('P5.57 review: resolve authority follows the route — no route, a refused route, a proposed route, an unfit mandate and an expired claim refuse; the applied card and the live in-mandate route resolve', () => {
  const r = rig();
  r.setup();
  fs.writeFileSync(path.join(r.board, 'mandate.md'), MANDATE); // written, not approved yet: every route below starts proposed
  // no route: even the card of this very identity resolves nothing
  assert.equal(observe(r, 'never-routed', 'disk 91%').status, 0);
  fs.writeFileSync(path.join(r.board, 'cards', 'NR.md'), `---\nid: obs-watch--never-routed\ntitle: Free disk probe\nstatus: doing\nclaim: ${STRANGER} at=${T0} until=${at(600)}\n---\n\n## Goal\nfree the disk\n`);
  const noRoute = r.run(['policy', 'resolve', 'never-routed', '--by', STRANGER]);
  assert.equal(noRoute.status, 2, 'a matching card without a route is not this episode\'s');
  assert.match(noRoute.stderr, /no authority/);
  assert.match(noRoute.stderr, /never routed/);
  // refused route: the pre-existing card that caused the refusal resolves nothing, with or without the mandate
  fs.writeFileSync(path.join(r.board, 'cards', 'DUP.md'), `---\nid: obs-watch--dup-route\ntitle: Dup route probe\nstatus: doing\nclaim: ${STRANGER} at=${T0} until=${at(600)}\n---\n\n## Goal\nfree the disk\n`);
  assert.equal(observe(r, 'dup-route', 'disk 92%').status, 0);
  const dupEsc = r.run(['policy', 'escalate', 'dup-route', '--title', 'Another title entirely', '--goal', 'G1']);
  assert.equal(dupEsc.status, 1, 'the route is refused: the card id already exists');
  assert.match(dupEsc.stdout, /refused \[duplicate\]/);
  const dupRes = r.run(['policy', 'resolve', 'dup-route', '--by', STRANGER, '--mandate']);
  assert.equal(dupRes.status, 2, 'a refused route gives neither card nor mandate authority');
  assert.match(dupRes.stderr, /no authority/);
  assert.match(dupRes.stderr, /routing was refused/);
  // proposed route: the mandate approved afterwards does not take it; the applied proposal's card holder does
  assert.equal(observe(r, 'prop-route', 'disk 93%').status, 0);
  const prop = r.run(['policy', 'escalate', 'prop-route', '--title', 'Free the queue', '--goal', 'G1']);
  assert.equal(prop.status, 0, prop.stderr);
  assert.match(prop.stdout, /proposed: out of mandate/);
  assert.equal(r.run(['mandate', 'approve', '--by', 'Owner']).status, 0, 'the owner approves the mandate afterwards');
  const propMandate = r.run(['policy', 'resolve', 'prop-route', '--by', STRANGER, '--mandate']);
  assert.equal(propMandate.status, 2, 'a proposed route does not fall under the mandate approved after it');
  assert.match(propMandate.stderr, /no authority/);
  assert.match(propMandate.stderr, /proposal/);
  const propFile = prop.stdout.match(/proposal (\S+\.json)/)?.[1];
  const cardKey = propFile && JSON.parse(fs.readFileSync(propFile, 'utf8')).cards[0].key;
  assert.equal(cardKey, 'obs-watch--prop-route', 'the card identity the planner applies');
  const expiredClaim = `---\nid: ${cardKey}\ntitle: Free the queue\nstatus: doing\nclaim: ${STRANGER} at=2026-12-09T00:00:00Z until=2026-12-09T01:00:00Z\n---\n\n## Goal\nfree the queue\n`;
  fs.writeFileSync(path.join(r.board, 'cards', 'PROP.md'), expiredClaim);
  const expired = r.run(['policy', 'resolve', 'prop-route', '--by', STRANGER]);
  assert.equal(expired.status, 2, 'an expired claim is no authority');
  assert.match(expired.stderr, /no authority/);
  fs.writeFileSync(path.join(r.board, 'cards', 'PROP.md'), expiredClaim.replace('until=2026-12-09T01:00:00Z', `until=${at(600)}`).replace('at=2026-12-09T00:00:00Z', `at=${T0}`));
  const holder = r.run(['policy', 'resolve', 'prop-route', '--by', STRANGER]);
  assert.equal(holder.status, 0, holder.stderr);
  assert.match(holder.stdout, /card obs-watch--prop-route/);
  assert.match(holder.stdout, /development run \S+ is recorded/);
  // in-mandate route: the live mandate must still cover the goal at resolve time
  assert.equal(observe(r, 'mand-route', 'disk 94%').status, 0);
  const mand = r.run(['policy', 'escalate', 'mand-route', '--title', 'Free disk now', '--goal', 'G1']);
  assert.equal(mand.status, 0, mand.stderr);
  assert.match(mand.stdout, /in-mandate/);
  fs.writeFileSync(path.join(r.board, 'mandate.md'), MANDATE.replace('- G1 (priority 1): keep the machines healthy', '- G2 (priority 1): something else'));
  assert.equal(r.run(['mandate', 'approve', '--by', 'Owner']).status, 0, 'the owner approves the mandate without G1');
  const moved = r.run(['policy', 'resolve', 'mand-route', '--by', ME, '--mandate']);
  assert.equal(moved.status, 2, 'the mandate no longer covers the goal the episode was routed to');
  assert.match(moved.stderr, /no authority/);
  assert.match(moved.stderr, /does not cover the goal/);
  fs.writeFileSync(path.join(r.board, 'mandate.md'), MANDATE);
  assert.equal(r.run(['mandate', 'approve', '--by', 'Owner']).status, 0, 'the owner restores the mandate with G1');
  const yes = r.run(['policy', 'resolve', 'mand-route', '--by', ME, '--mandate']);
  assert.equal(yes.status, 0, yes.stderr);
  assert.match(yes.stdout, /mandate L3 \(goal G1\)/);
});

// ---------------------------------------------------------------- review 3: legacy records link to their scoped follow-ups, one fix counted once

test('P5.57 review: legacy records link to their scoped follow-ups — file order never decides, a scoped record lands on the legacy episode, one fix is counted once, ambiguous ownership refuses', () => {
  const r = rig();
  r.setup();
  const obs = path.join(r.state, 'road-map-journal', 'service-policy-observations.jsonl');
  const append = (o) => fs.appendFileSync(obs, `${JSON.stringify(o)}\n`);
  const boardId = fs.realpathSync(r.board);
  // a legacy resolution written before its observation still attaches: the file order never decides
  append({ event: 'resolution', at: at(0), project: 'my-app', routine: 'watch', key: 'order-key', by: ME });
  assert.equal(observe(r, 'order-key', 'disk 81%').status, 0);
  const orderEsc = r.run(['policy', 'escalate', 'order-key', '--title', 'x', '--roadmap', 'P4.12']);
  assert.equal(orderEsc.status, 2, 'the earlier resolution attaches to the episode recorded after it');
  assert.match(orderEsc.stderr, /is resolved/);
  // a scoped follow-up lands on the legacy observation when the board has no episode of the key
  append({ event: 'observation', at: at(1), project: 'my-app', routine: 'watch', key: 'legacy-link', text: 'old style record' });
  append({ event: 'resolution', at: at(2), board: boardId, project: 'my-app', routine: 'watch', key: 'legacy-link', by: ME });
  const linkEsc = r.run(['policy', 'escalate', 'legacy-link', '--title', 'x', '--roadmap', 'P4.12']);
  assert.equal(linkEsc.status, 2, 'the scoped resolution attaches to the legacy episode of the same scope');
  assert.match(linkEsc.stderr, /is resolved/);
  const linkRes = r.run(['policy', 'resolve', 'legacy-link', '--by', RESERVE, '--mandate']);
  assert.equal(linkRes.status, 2);
  assert.match(linkRes.stderr, /already resolved/);
  // a fix already counted under the other identity refuses a second charge: board b acts through the legacy record and finds board a's fix
  const twin = twinBoard(r);
  assert.equal(twin.run(['routine', 'new', 'watch', 'disk watch', '--agent', ME, '--model', 'none', '--env', 'laptop', '--every', '30m']).status, 0);
  assert.equal(twin.run(['routine', 'on', 'watch', '--by', 'Owner', '--source', 'test']).status, 0);
  assert.equal(observe(r, 'basename-key', 'disk 82%').status, 0);
  append({ event: 'resolution', at: at(3), board: boardId, project: 'my-app', routine: 'watch', key: 'basename-key', by: ME }); // board a fixes its episode
  append({ event: 'observation', at: at(4), project: 'my-app', routine: 'watch', key: 'basename-key', text: 'legacy record of the same key' }); // the legacy record stays, its owner unprovable between the same-basename boards
  const twinEsc = twin.run(['policy', 'escalate', 'basename-key', '--title', 'x', '--roadmap', 'P4.12']);
  assert.equal(twinEsc.status, 2, 'acting through the legacy record, board b finds board a\'s fix: no second route');
  assert.match(twinEsc.stderr, /already resolved on the record of another identity/);
  assert.match(twinEsc.stderr, /one problem is one fix/);
  const twinRes = twin.run(['policy', 'resolve', 'basename-key', '--by', RESERVE, '--mandate']);
  assert.equal(twinRes.status, 2);
  assert.match(twinRes.stderr, /one fix is counted once/);
  // the twin's own scoped observation is its own episode and still routes: proven identities stay independent
  assert.equal(twin.run(['policy', 'observation', 'watch'], { stdin: JSON.stringify({ key: 'basename-key', text: 'twin saw it itself' }) }).status, 0);
  const ownEsc = twin.run(['policy', 'escalate', 'basename-key', '--title', 'Twin own issue', '--roadmap', 'P4.12']);
  assert.equal(ownEsc.status, 0, ownEsc.stderr);
  const ownFile = ownEsc.stdout.match(/proposal (\S+\.json)/)?.[1];
  assert.ok(ownFile && fs.readFileSync(ownFile, 'utf8').includes('twin saw it itself'), 'the twin routes its own proven episode');
  // a resolution that matches several episodes attaches to nobody and refuses any further work on the key
  assert.equal(observe(r, 'amb-key', 'disk 83%').status, 0);
  assert.equal(twin.run(['policy', 'observation', 'watch'], { stdin: JSON.stringify({ key: 'amb-key', text: 'twin saw it too' }) }).status, 0);
  append({ event: 'resolution', at: at(5), project: 'my-app', routine: 'watch', key: 'amb-key', by: ME }); // whose fix? unprovable
  const ambEsc = r.run(['policy', 'escalate', 'amb-key', '--title', 'x', '--roadmap', 'P4.12']);
  assert.equal(ambEsc.status, 2, 'an ambiguous resolution blocks routing: the fix may already be counted');
  assert.match(ambEsc.stderr, /attached to nobody/);
  assert.match(ambEsc.stderr, /one fix is counted once/);
  const ambRes = twin.run(['policy', 'resolve', 'amb-key', '--by', RESERVE, '--mandate']);
  assert.equal(ambRes.status, 2);
  assert.match(ambRes.stderr, /attached to nobody/);
  // an old-version key with a double dash is still read as an episode, but never routed again
  append({ event: 'observation', at: at(6), board: boardId, project: 'my-app', routine: 'watch', key: 'old--key', text: 'recorded by an older version' });
  const oldEsc = r.run(['policy', 'escalate', 'old--key', '--title', 'x', '--roadmap', 'P4.12']);
  assert.equal(oldEsc.status, 2);
  assert.match(oldEsc.stderr, /no double dash/);
});
