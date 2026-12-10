import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { approvalHash } from './approval-hash.mjs';
import { recordSkip } from './run-store.mjs';
import { projectSnapshotProblems } from '../testkit/project-schema.mjs';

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
  const canonical = (value) => { const copy = structuredClone(value); delete copy.projection; delete copy.generated; copy.cursor.consumer = 'consumer'; delete copy.cursor.next; return copy; };
  assert.deepEqual(canonical(views[0]), canonical(views[1]));
  assert.deepEqual(canonical(views[1]), canonical(views[2]));
  assert.ok(views.every((x) => x.projection.sections.join(',') === views[0].projection.sections.join(',')));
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
