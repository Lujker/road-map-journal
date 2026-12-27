import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { approvalHash } from './approval-hash.mjs';
import { recordSkip, beginRun, noteRun } from './run-store.mjs';
import { projectSnapshotProblems } from '../testkit/project-schema.mjs';
import { installFakes, isProbe, readCalls } from '../testkit/fakes.mjs';

const cli = fileURLToPath(new URL('../roadctl.mjs', import.meta.url));
const mandate = '---\nmandate: 1\nlevel: L3\nkinds: fix\nmax_size: M\nbudget: cards_per_day=2, runs_per_week=2\n---\n\n## Goals\n- G1 (priority 1): work\n';
const card = (id, status, extra = '', log = '') => `---\nid: ${id}\ntitle: ${id} title\nstatus: ${status}\nas_of: 2026-11-01\n${extra}---\n\n## Goal\nResult\n\n## Acceptance\n- [ ] a1: works\n${log ? `\n## Log\n${log}\n` : ''}`;

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-snapshot-')), board = path.join(dir, 'project', 'board');
  fs.mkdirSync(path.join(board, 'cards'), { recursive: true });
  fs.writeFileSync(path.join(board, 'config.json'), JSON.stringify({ board_version: 1, title: 'Test', requires: '0.18.0', status_map: {}, autonomy: { enabled: true } }));
  fs.writeFileSync(path.join(board, 'mandate.md'), mandate.replace('\n---\n\n', `\napproved: Owner, 2026-11-01\napproved_hash: ${approvalHash(mandate)}\n---\n\n`));
  fs.writeFileSync(path.join(board, 'cards', 'A.md'), card('A', 'doing', '', '- 2026-01-01 [worker] REPORT: did: checked | problem: unknown: old-risk: still open [run=r-123456789abc host=test]'));
  fs.writeFileSync(path.join(board, 'cards', 'B.md'), card('B', 'ready', 'depends_on: C\n'));
  fs.writeFileSync(path.join(board, 'cards', 'C.md'), card('C', 'done'));
  fs.writeFileSync(path.join(board, 'cards', 'D.md'), card('D', 'review'));
  const env = { ...process.env, HOME: dir, XDG_STATE_HOME: path.join(dir, 'state'), XDG_CONFIG_HOME: path.join(dir, 'config'), ROADCTL_NOW: String(Date.parse('2026-12-02T08:00:00Z')), ROADCTL_REGISTRY: path.join(dir, 'none') };
  const run = (args) => spawnSync(process.execPath, [cli, ...args, '--board', board], { cwd: dir, env, encoding: 'utf8' });
  const good = (args) => { const result = run(args); assert.equal(result.status, 0, result.stderr + result.stdout); return result; };
  const file = path.join(dir, 'input.json');
  fs.writeFileSync(file, JSON.stringify({ course: 1, objective: 'Ship', added: ['Release'], deferred: [] }));
  const preview = JSON.parse(good(['course', 'preview', file, '--json']).stdout);
  good(['course', 'confirm', file, '--hash', preview.confirmation_hash, '--by', 'Owner']);
  return { dir, board, env, file, run, good, json: (args) => JSON.parse(good(args).stdout) };
}

const bytes = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((x) => x.isFile()).map((x) => { const file = path.join(x.parentPath ?? x.path, x.name); return [path.relative(dir, file), fs.readFileSync(file, 'utf8')]; }).sort();

test('project review saves and shows an empty dated result', () => {
  const r = rig();
  assert.notEqual(r.run(['project', 'review', 'show']).status, 0);
  const review = r.json(['project', 'review', 'run']);
  assert.ok(Number.isFinite(Date.parse(review.generated)));
  assert.equal(review.sources.board, r.board);
  assert.deepEqual(review.findings, []);
  assert.deepEqual(r.json(['project', 'review', 'show']), review);
  fs.appendFileSync(path.join(r.board, 'cards', 'A.md'), '- 2026-12-02 [worker] REPORT: did: checked | problem: unknown: disk: still open [run=r-123456789ab2 host=test]\n');
  const updated = r.json(['project', 'review', 'run']);
  assert.equal(updated.sources.changes.length, 1);
  assert.ok(updated.findings.some((x) => x.key === 'disk'));
  const unchanged = r.json(['project', 'review', 'run']);
  assert.deepEqual(unchanged.sources.changes, []);
  assert.ok(unchanged.findings.some((x) => x.key === 'disk' && x.evidence.length));
  const finding = unchanged.findings.find((x) => x.key === 'disk');
  const stale = r.json(['project', 'review', 'run', '--preview']);
  r.json(['project', 'review', 'decide', finding.id, 'defer', '--by', 'Owner']);
  fs.writeFileSync(r.file, JSON.stringify(stale));
  assert.notEqual(r.run(['project', 'review', 'save', '--file', r.file]).status, 0, 'a stale preview cannot erase a decision');
  assert.equal(r.json(['project', 'review', 'show']).findings.find((x) => x.id === finding.id).decision.action, 'defer');
  const cardResult = r.json(['project', 'review', 'decide', finding.id, 'card', 'R-1', 'Investigate disk', '--by', 'Owner']);
  assert.equal(cardResult.decision.card, 'R-1');
  assert.match(fs.readFileSync(path.join(r.board, 'cards', 'R-1-investigate-disk.md'), 'utf8'), /REVIEW finding/);
  assert.equal(r.json(['project', 'review', 'decide', finding.id, 'card', 'R-1', 'Investigate disk', '--by', 'Owner']).decision.card, 'R-1');
  assert.notEqual(r.run(['project', 'review', 'decide', finding.id, 'card', 'R-2', 'Duplicate', '--by', 'Owner']).status, 0);
  fs.appendFileSync(path.join(r.board, 'cards', 'A.md'), '- 2026-12-02 [worker] continuity {"owner_restatements":1,"repeated_steps":0,"resumed_at":"2026-12-02T08:00:00Z","first_action_at":"2026-12-02T08:01:30Z"}\n');
  const continuity = r.json(['project', 'review', 'run']).continuity;
  assert.equal(continuity.summary.owner_restatements, 1);
  assert.equal(continuity.observations[0].first_action_seconds, 90);
});

test('review settings retain choices and explicit sources detect changes', () => {
  const r = rig();
  r.env.ROADCTL_UNATTENDED = '1';
  assert.notEqual(r.run(['project', 'review', 'on', '--by', 'Owner']).status, 0);
  delete r.env.ROADCTL_UNATTENDED;
  const settings = r.json(['project', 'review', 'on', '--by', 'Owner', '--profile', 'worker', '--model', 'test', '--host', 'home', '--every', '2h']);
  assert.equal(settings.enabled, true);
  r.json(['project', 'review', 'off', '--by', 'Owner']);
  assert.equal(r.json(['project', 'review', 'on', '--by', 'Owner']).model, 'test');
  const plan = path.join(r.dir, 'plan.md'), journal = path.join(r.dir, 'journal.md');
  fs.writeFileSync(plan, 'Plan');
  fs.writeFileSync(journal, 'continuity {"owner_restatements":0,"repeated_steps":1}\n');
  const first = r.json(['project', 'review', 'run', '--roadmap', plan, '--journal', journal]);
  assert.equal(first.continuity.summary.repeated_steps, 1);
  fs.writeFileSync(plan, 'New plan');
  const preview = r.json(['project', 'review', 'run', '--preview']);
  assert.equal(preview.sources.files.plan.changed, true);
  assert.equal(r.json(['project', 'review', 'show']).sources.files.plan.hash, first.sources.files.plan.hash);
  assert.equal(r.json(['project', 'review', 'run']).sources.files.plan.hash, preview.sources.files.plan.hash);
  const next = r.json(['project', 'review', 'run', '--preview']);
  fs.writeFileSync(r.file, JSON.stringify(next));
  assert.equal(r.json(['project', 'review', 'save', '--file', r.file]).sources.cursor.next, next.sources.cursor.next);
  const saved = r.json(['project', 'review', 'show']);
  fs.writeFileSync(r.file, JSON.stringify({ revision: saved.revision, cursor: saved.sources.cursor.next, analysis: 'Review complete' }));
  assert.equal(r.json(['project', 'review', 'result', '--file', r.file]).analysis.text, 'Review complete');
  assert.equal(r.json(['project', 'review', 'run']).analysis.cursor, saved.sources.cursor.next);
  assert.notEqual(r.run(['project', 'review', 'result', '--file', r.file]).status, 0, 'old analysis on the same board cursor is stale');
  fs.writeFileSync(r.file, JSON.stringify({ cursor: 'stale', analysis: 'Old' }));
  assert.notEqual(r.run(['project', 'review', 'result', '--file', r.file]).status, 0);
});

test('review finding uses checked mandate plan and cannot apply a second card', () => {
  const r = rig();
  const review = r.json(['project', 'review', 'run', '--since', '2020-01-01']);
  const finding = review.findings.find((item) => item.key === 'old-risk');
  const course = r.json(['course', 'show']).course.current;
  const key = `review-${finding.id.slice('sha256-v1:'.length, 'sha256-v1:'.length + 24)}`;
  const plan = { plan: 1, source: 'mandate', review_finding: finding.id, basis: { mandate: course.mandate, course: course.revision, generation: course.generation }, cards: [{ key, title: 'Investigate old risk', goal: `Investigate ${finding.id}`, criteria: [{ id: 'a1', text: 'Risk checked', check: 'inspect: risk evidence' }], kind: 'fix', size: 'S', env: 'Local', role: 'worker', effects: 'scripts only', stop_conditions: 'stop on failure', mandate_goal: 'G1' }] };
  fs.writeFileSync(r.file, JSON.stringify({ ...plan, cards: [{ ...plan.cards[0], kind: 'feature' }] }));
  assert.notEqual(r.run(['project', 'review', 'apply', finding.id, '--file', r.file, '--as', 'worker@home']).status, 0);
  const declined = rig();
  try {
    declined.json(['project', 'review', 'run', '--since', '2020-01-01']);
    fs.writeFileSync(declined.file, JSON.stringify(plan));
    for (const decision of ['defer', 'skip']) {
      declined.json(['project', 'review', 'decide', finding.id, decision, '--by', 'Owner']);
      const refused = declined.run(['project', 'review', 'apply', finding.id, '--file', declined.file, '--as', 'worker@home']);
      assert.match(refused.stderr, /owner decision/);
      assert.match(declined.run(['plan', 'apply', declined.file, '--as', 'worker@home']).stderr, /project review apply/);
      const stripped = { ...plan };
      delete stripped.review_finding;
      const directFile = path.join(declined.dir, 'direct.json');
      fs.writeFileSync(directFile, JSON.stringify(stripped));
      assert.match(declined.run(['plan', 'apply', directFile, '--as', 'worker@home']).stderr, /project review apply/);
      const edited = declined.json(['project', 'review', 'run', '--preview']);
      const previewFile = path.join(declined.dir, 'edited.json');
      edited.findings[0].id += '-copy';
      fs.writeFileSync(previewFile, JSON.stringify(edited));
      assert.match(declined.run(['project', 'review', 'save', '--file', previewFile]).stderr, /renamed/);
      edited.findings = [];
      fs.writeFileSync(previewFile, JSON.stringify(edited));
      const saved = declined.json(['project', 'review', 'save', '--file', previewFile]);
      assert.equal(saved.findings.find(row => row.id === finding.id).decision.action, decision);
      assert.equal(fs.readdirSync(path.join(declined.board, 'cards')).some(file => file.startsWith(key)), false);
    }
  } finally { fs.rmSync(declined.dir, { recursive: true, force: true }); }
  fs.writeFileSync(r.file, JSON.stringify(plan));
  assert.equal(r.json(['project', 'review', 'apply', finding.id, '--file', r.file, '--as', 'worker@home']).decision.card, key);
  assert.equal(r.json(['project', 'review', 'apply', finding.id, '--file', r.file, '--as', 'worker@home']).decision.card, key);
  assert.equal(fs.readdirSync(path.join(r.board, 'cards')).filter((name) => name.startsWith(key)).length, 1);
});

test('routine diagnostics agree across next, show, list and project snapshot', () => {
  const r = rig();
  r.env.ROADCTL_NOW = '2026-12-02T08:00:00Z';
  fs.mkdirSync(path.join(r.board, 'routines'));
  fs.writeFileSync(path.join(r.board, 'routines', 'watch.md'), '---\nid: watch\ntitle: Watch\nevery: 2h\ncalendar: daily 08:30 tz=UTC\nonce_at: 2026-12-02T09:00:00Z\nobserve_from: source\nenabled: false\nagent: worker@home\nmodel: none\nenv: local\nlast_run: 2026-12-02T07:00:00Z\n---\n\n## Goal\nWatch\n');
  const list = r.json(['routine', 'list', '--json'])[0];
  const next = r.json(['routine', 'next', '--json'])[0];
  const show = r.json(['routine', 'show', 'watch', '--json']).state;
  const snap = r.json(['project', 'snapshot', '--json']).routines[0];
  assert.deepEqual(list.diagnostic.triggers, ['interval', 'calendar', 'one-shot', 'observation']);
  assert.equal(list.diagnostic.next_due, '2026-12-02T08:30:00.000Z');
  assert.match(list.diagnostic.coalescing, /one check/);
  assert.ok(list.reasons.includes('disabled'));
  for (const row of [next, show, snap]) { assert.deepEqual(row.diagnostic, list.diagnostic); assert.deepEqual(row.reasons, list.reasons); }
  fs.writeFileSync(path.join(r.board, 'routines', 'legacy.md'), '---\nid: legacy\ntitle: Legacy\nevery: 2h\nenabled: false\nagent: worker@home\nmodel: none\nenv: local\nlast_run: 2026-12-02T07:00:00Z\n---\n\n## Goal\nCheck\n');
  assert.equal(r.json(['routine', 'list', '--json']).find((x) => x.id === 'legacy').diagnostic, undefined);
  const legacy = r.json(['routine', 'list', '--diagnostics', '--json']).find((x) => x.id === 'legacy');
  assert.deepEqual(legacy.diagnostic.triggers, ['interval']);
  assert.deepEqual(r.json(['routine', 'show', 'legacy', '--diagnostics', '--json']).state.diagnostic, legacy.diagnostic);
  assert.deepEqual(r.json(['routine', 'next', '--diagnostics', '--json']).find((x) => x.id === 'legacy').diagnostic, legacy.diagnostic);
  assert.deepEqual(r.json(['project', 'snapshot', '--diagnostics', '--json']).routines.find((x) => x.id === 'legacy').diagnostic, legacy.diagnostic);
  r.good(['routine', 'due', 'legacy']);
  const manual = r.json(['routine', 'list', '--json']).find((x) => x.id === 'legacy').diagnostic;
  assert.deepEqual(manual.triggers, ['interval', 'manual']);
  assert.deepEqual(r.json(['routine', 'show', 'legacy', '--json']).state.diagnostic, manual);
  assert.deepEqual(r.json(['routine', 'next', '--json']).find((x) => x.id === 'legacy').diagnostic, manual);
  assert.deepEqual(r.json(['project', 'snapshot', '--json']).routines.find((x) => x.id === 'legacy').diagnostic, manual);
  assert.equal(recordSkip(r.env, { kind: 'routine', project: 'project', id: 'watch', agent: 'worker@home', reason: 'unreachable', now: Date.parse('2026-12-02T07:30:00Z'), version: 'test' }), true);
  r.good(['pause', '--by', 'Owner', '--reason', 'maintenance']);
  for (const row of [r.json(['routine', 'list', '--json']).find((x) => x.id === 'watch'), r.json(['routine', 'next', '--json']).find((x) => x.id === 'watch'), r.json(['routine', 'show', 'watch', '--json']).state, r.json(['project', 'snapshot', '--json']).routines.find((x) => x.id === 'watch')]) {
    assert.ok(row.diagnostic.refusals.includes('paused: maintenance'));
    assert.deepEqual(row.diagnostic.not_checked, ['limits', 'environment']);
    assert.deepEqual(row.diagnostic.last_skip, { reason: 'unreachable', at: '2026-12-02T07:30:00Z' });
  }
});

test('P5.55 a1/a4/a7: strict snapshot is read only and keeps old open items plus requested history', () => {
  const r = rig(), before = bytes(r.dir);
  const value = r.json(['project', 'snapshot', '--agent', 'orchestrator@home', '--consumer', 'session', '--since', '2020-01-01', '--json']);
  assert.deepEqual(projectSnapshotProblems(value), []);
  assert.deepEqual(bytes(r.dir), before, 'status must not write board or consumer state');
  assert.equal(value.course.objective, 'Ship');
  assert.deepEqual(value.active.map((x) => x.id), ['A', 'D']);
  assert.deepEqual(value.next.map((x) => x.id), ['B']);
  assert.equal(value.selection.project, null, 'a ready card outside queue/mandate is not a START candidate');
  assert.equal(value.selection.card, null);
  assert.deepEqual(value.selection.cards, []);
  assert.deepEqual(value.selection.executor, { state: 'not-checked', chosen: null, explanation: 'live suitability, reliability evidence, reserve and cost/budget gates run immediately before start; snapshot does not probe or guess while offline' });
  assert.ok(value.graph.edges >= 1);
  assert.ok(value.changes.some((x) => x.target === 'A'), 'period history includes the old closed/delivered event');
  assert.ok(value.problems.some((x) => x.key === 'old-risk' && x.severity === 'critical'), 'open critical is independent of cursor age');
  assert.ok(value.decisions.some((x) => x.target === 'D'), 'open owner decision is independent of cursor age');
});

test('P5.55 a2/a3: cursors and projections are independent; delivery never resolves source items', () => {
  const r = rig();
  const session = r.json(['project', 'snapshot', '--consumer', 'session', '--since', '2026-12-01', '--view', 'skill', '--json']);
  const telegram = r.json(['project', 'snapshot', '--consumer', 'telegram', '--since', '2020-01-01', '--view', 'telegram', '--json']);
  assert.equal(session.cursor.consumer, 'session'); assert.equal(telegram.cursor.consumer, 'telegram');
  assert.notEqual(session.changes.length, telegram.changes.length);
  assert.ok(session.problems.some((x) => x.key === 'old-risk') && telegram.problems.some((x) => x.key === 'old-risk'));
  assert.ok(session.decisions.some((x) => x.target === 'D') && telegram.decisions.some((x) => x.target === 'D'));
  const tui = r.json(['project', 'snapshot', '--consumer', 'tui', '--view', 'tui', '--json']);
  assert.deepEqual(session.projection.sections, telegram.projection.sections);
  assert.deepEqual(telegram.projection.sections, tui.projection.sections);
  assert.equal(session.projection.snapshot_version, telegram.projection.snapshot_version);
});

test('P5.55 a5/a7: free text only creates typed previews and reuses course and owner gates', () => {
  const r = rig();
  fs.writeFileSync(r.file, JSON.stringify({ project: 1, text: 'Change the goal', action: 'course', payload: { course: 1, objective: 'Next', added: ['Outcome'], deferred: [] } }));
  const before = bytes(r.dir), proposal = r.json(['project', 'propose', r.file, '--json']);
  assert.deepEqual(bytes(r.dir), before);
  assert.equal(proposal.applied, false); assert.match(proposal.confirmation_hash, /^sha256-v1:/); assert.match(proposal.gate, /course confirm/); assert.match(proposal.preview.course_confirmation_hash, /^sha256-v1:/);
  const decision = r.json(['project', 'snapshot', '--json']).decisions.find((x) => x.target === 'D');
  fs.writeFileSync(r.file, JSON.stringify({ project: 1, text: 'Accept it', action: 'owner-action', payload: { type: decision.type, target: decision.target, hash: decision.hash } }));
  const owner = r.json(['project', 'propose', r.file, '--json']);
  assert.equal(owner.applied, false); assert.equal(owner.preview.item_hash, decision.hash); assert.match(owner.gate, /existing owner command/);
  fs.writeFileSync(r.file, JSON.stringify({ project: 1, text: 'Fix the plan', action: 'plan', payload: { plan: 1, cards: [] } }));
  const plan = r.json(['project', 'propose', r.file, '--json']);
  assert.equal(plan.applied, false); assert.match(plan.gate, /plan check.*plan apply/);
});

test('P5.55 a6: one fixture produces skill, Telegram and TUI views without changing the snapshot', () => {
  const r = rig(), views = ['skill', 'telegram', 'tui'].map((view) => r.json(['project', 'snapshot', '--consumer', view, '--since', '2020-01-01', '--view', view, '--json']));
  const canonical = (value) => { const copy = structuredClone(value); delete copy.projection; delete copy.generated; copy.cursor.consumer = 'consumer'; copy.liveness.delivery.consumer = 'consumer'; delete copy.cursor.next; return copy; };
  assert.deepEqual(canonical(views[0]), canonical(views[1]));
  assert.deepEqual(canonical(views[1]), canonical(views[2]));
  assert.ok(views.every((x) => x.projection.sections.join(',') === views[0].projection.sections.join(',')));
});

test('P5.30: due obligations and consumer receipts do not change conductor health or open problems', () => {
  const r = rig(); r.env.ROADCTL_NOW = '2026-12-02T18:00:00Z';
  fs.mkdirSync(path.join(r.board, 'routines'));
  fs.writeFileSync(path.join(r.board, 'routines', 'watch.md'), '---\nid: watch\ntitle: Watch\nevery: 1h\nenabled: true\nagent: worker@home\nmodel: fake\nenv: local\nlast_run: 2026-12-02T10:00:00Z\n---\n\n## Goal\nWatch\n');
  fs.writeFileSync(path.join(r.board, 'cards', 'A.md'), card('A', 'doing', '', '- 2026-12-02 [worker] REPORT: did: checked | problem: unknown: disk: still open [run=r-123456789abc host=test]'));
  const before = r.json(['project', 'snapshot', '--consumer', 'session']);
  assert.ok(before.liveness.overdue_obligations.some(x => x.id === 'watch'));
  assert.equal(before.liveness.delivery.pending.length, 1);
  r.good(['digest', '--since-state', 'session']);
  const after = r.json(['project', 'snapshot', '--consumer', 'session']);
  const other = r.json(['project', 'snapshot', '--consumer', 'telegram']);
  assert.equal(after.liveness.delivery.pending.length, 0);
  assert.equal(other.liveness.delivery.pending.length, 1);
  assert.deepEqual(after.liveness.health, before.liveness.health);
  assert.deepEqual(after.problems, before.problems);
  assert.match(r.good(['digest', '--daily', '--since-state', 'telegram']).stdout, /due obligations 1.*unprinted events for telegram 1/);
});

test('P5.30: an empty journal without a bridge still has a liveness line', () => {
  const r = rig(); r.env.ROADCTL_NOW = '2026-12-02T18:00:00Z';
  fs.writeFileSync(path.join(r.board, 'cards', 'A.md'), card('A', 'doing'));
  const snapshot = r.json(['project', 'snapshot', '--consumer', 'session']);
  assert.deepEqual(snapshot.liveness.health, { first: null, last: null, turns_24h: 0 });
  assert.deepEqual(snapshot.liveness.delivery.pending, []);
  assert.match(r.good(['digest', '--daily']).stdout, /conductor: last turn unknown, turns in 24h 0/);
});

test('P5.30: status identifies an active run and its last recorded contact', () => {
  const r = rig(); r.env.ROADCTL_NOW = '2026-12-02T18:00:00Z';
  const start = Date.parse('2026-12-02T17:00:00Z');
  const run = beginRun(r.env, { kind: 'task', project: 'project', id: 'A', agent: 'worker@home', model: 'test-model', source: 'supervisor', now: start, version: 'test', execution: { expected: { model: 'assigned-model' }, actual: { model: 'test-model' }, reason: 'assigned work' } });
  assert.equal(run.status, 'begun');
  assert.equal(noteRun(r.env, run.run.run_id, 'still working', start + 30 * 60000), true);
  const snapshot = r.json(['project', 'snapshot']);
  assert.ok(snapshot.active.some(x => x.id === 'A'));
  assert.equal(snapshot.execution.action, 'task:A');
  assert.equal(snapshot.execution.reason, 'assigned work');
  assert.equal(snapshot.execution.assigned.model, 'assigned-model');
  assert.equal(snapshot.execution.actual.model, 'test-model');
  assert.equal(snapshot.execution.last_contact, '2026-12-02T17:30:00Z');
  assert.equal(snapshot.execution.age_seconds, 1800);
  assert.equal(snapshot.execution.source, 'local run ledger');
});

test('P5.30: all projects read cached status; explicit check probes without starting a task', { skip: process.platform === 'win32' }, () => {
  const r = rig(); r.env.ROADCTL_NOW = '2026-12-02T18:00:00Z';
  const workspace = path.join(r.dir, 'workspace');
  for (const name of ['one', 'two']) fs.cpSync(r.board, path.join(workspace, 'projects', name, 'board'), { recursive: true });
  const registry = path.join(r.dir, 'registry.json');
  fs.writeFileSync(registry, JSON.stringify({ version: 1, roles: {}, agents: { 'codex@test': { host: 'codex', roles: ['worker'] } } }));
  const bin = installFakes(path.join(r.dir, 'bin')), log = path.join(r.dir, 'calls');
  Object.assign(r.env, { ROADCTL_WORKSPACE: workspace, ROADCTL_REGISTRY: registry, XDG_CACHE_HOME: path.join(r.dir, 'cache'), PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: log, FAKE_5H: '20' });
  const before = r.json(['project', 'snapshot', '--all', '--agent', 'codex@test']);
  assert.deepEqual(before.map(x => x.project).sort(), ['one', 'two']);
  assert.equal(readCalls(log).length, 0);
  const checked = r.json(['project', 'snapshot', '--all', '--agent', 'codex@test', '--check']);
  assert.equal(checked[0].check.code, 0);
  const calls = readCalls(log);
  assert.equal(calls.filter(isProbe).length, 1);
  assert.ok(calls.every(c => c.event || isProbe(c)), 'only the limits probe may run');
  assert.ok(checked[0].execution.limits.codex);
  r.json(['project', 'snapshot', '--all', '--agent', 'codex@test']);
  assert.equal(readCalls(log).filter(isProbe).length, 1, 'ordinary status does not probe');
});


test('snapshot cursors retain new same-day events and isolate consumers without writes', () => {
  const r = rig(); r.env.ROADCTL_NOW = '2026-12-02T18:00:00Z';
  const file = path.join(r.board, 'cards', 'A.md');
  const first = '- 2026-12-02 [worker] REPORT: did: first [run=r-123456789ab1 host=test]';
  fs.writeFileSync(file, card('A', 'doing', '', first));
  const one = r.json(['project', 'snapshot', '--consumer', 'session']);
  assert.equal(one.changes.length, 1);
  fs.appendFileSync(file, '- 2026-12-02 [worker] REPORT: did: second [run=r-123456789ab2 host=test]\n');
  const before = bytes(r.dir);
  const two = r.json(['project', 'snapshot', '--consumer', 'session', '--since', one.cursor.next]);
  assert.equal(two.changes.length, 1);
  assert.notEqual(two.changes[0].id, one.changes[0].id);
  assert.equal(r.json(['project', 'snapshot', '--consumer', 'session', '--since', two.cursor.next]).changes.length, 0);
  assert.equal(r.json(['project', 'snapshot', '--consumer', 'telegram']).changes.length, 2);
  assert.notEqual(r.run(['project', 'snapshot', '--consumer', 'telegram', '--since', one.cursor.next]).status, 0);
  assert.notEqual(r.run(['project', 'snapshot', '--since', 'events-v1:invalid']).status, 0);
  assert.deepEqual(bytes(r.dir), before);
});

test('review batch retains distinct problems and their matching report evidence', t => {
  const r = rig();
  t.after(() => fs.rmSync(r.dir, { recursive: true, force: true }));
  r.json(['project', 'review', 'run']);
  const target = path.join(r.board, 'cards', 'A.md');
  fs.appendFileSync(target, '\n- 2026-12-02 [worker] REPORT: did: first | problem: unknown: disk: space [run=r-123456789ab2 host=test]\n- 2026-12-02 [worker] REPORT: did: second | problem: unknown: network: connection [run=r-123456789ab3 host=test]\n');
  const review = r.json(['project', 'review', 'run']);
  assert.deepEqual(review.findings.map(row => [row.key, row.evidence.map(event => event.id.split('|').at(-1))]), [
    ['disk', ['r-123456789ab2']], ['network', ['r-123456789ab3']],
  ]);
});

test('a project snapshot counts one edge per prerequisite without rewriting the card', (t) => {
  const r = rig();
  t.after(() => fs.rmSync(r.dir, { recursive: true, force: true }));
  const file = path.join(r.board, 'cards', 'B.md');
  const body = card('B', 'ready', 'depends_on: C, C\n');
  fs.writeFileSync(file, body);
  const snapshot = r.json(['project', 'snapshot', '--consumer', 'session', '--json']);
  assert.equal(snapshot.graph.edges, 1);
  assert.deepEqual(snapshot.next.find(c => c.id === 'B').depends_on, ['C']);
  assert.equal(fs.readFileSync(file, 'utf8'), body);
});
