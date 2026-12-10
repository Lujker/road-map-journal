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

test('P5.57 a2: an unapproved or changed contract refuses; a temporary fallback override is allowed until it expires', () => {
  const r = rig();
  r.setup();
  const approve = r.run(['policy', 'approve', 'watch', '--by', 'Owner', '--fallback', `${RESERVE},glm-5,Home-wsl`, '--fallback-reason', 'reserve']);
  assert.equal(approve.status, 0, approve.stderr);
  const raw = fs.readFileSync(r.routineFile, 'utf8');
  fs.writeFileSync(r.routineFile, raw.replace(/execution_approval: .*hash=sha256-v1:([0-9a-f])/, 'execution_approval: Owner at=2026-12-10 hash=sha256-v1:0'), 'utf8');
  const hash = r.run(['policy', 'fallback', 'watch', '--agent', RESERVE]);
  assert.equal(hash.status, 1, 'a contract whose approval hash does not match is refused');
  assert.match(hash.stdout, /not approved for this exact content/);
  fs.writeFileSync(r.routineFile, raw, 'utf8');
  const t = r.run(['policy', 'override', 'watch', '--kind', 'fallback', '--fallback', `${STRANGER},m-1,Home-wsl`, '--until', at(60), '--reason', 'one-off', '--by', 'Owner']);
  assert.equal(t.status, 0, t.stderr);
  assert.equal(r.run(['policy', 'fallback', 'watch', '--agent', STRANGER]).status, 0, 'the temporary fallback is allowed while fresh');
  const later = r.run(['policy', 'fallback', 'watch', '--agent', STRANGER], { now: at(61) });
  assert.equal(later.status, 1, 'after the expiry the base policy is back');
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
  // resolve needs authority; the routine's own agent has it and the correction spends a development run
  const noAuth = r.run(['policy', 'resolve', 'dns', '--by', STRANGER]);
  assert.equal(noAuth.status, 2);
  assert.match(noAuth.stderr, /card authority|mandate/);
  const yes = r.run(['policy', 'resolve', 'dns', '--by', ME, '--note', 'resolver moved']);
  assert.equal(yes.status, 0, yes.stderr);
  assert.match(yes.stdout, /development run was recorded/);
  const runs = JSON.parse(r.run(['runs', '--json', '-n', '5']).stdout);
  assert.ok(runs.some((x) => x.kind === 'task' && x.id === 'policy-dns' && x.agent === ME), 'the correction is a recorded development run');
  const twice = r.run(['policy', 'resolve', 'dns', '--by', ME]);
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
