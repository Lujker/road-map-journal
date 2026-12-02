import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { admitCurrentMilestone, executionDecision, selectCard, selectExecutor, selectProject, validatePortfolioEdges } from './portfolio.mjs';
import { beginRun } from './run-store.mjs';

test('P5.56 a1: strict tiers win; aging rotates ordinary work without admitting paused projects', () => {
  const now = Date.parse('2026-12-02T00:00:00Z');
  const rows = [{ project: 'paused', class: 'paused', waiting_since: '2020-01-01' }, { project: 'old', class: 'active', waiting_since: '2026-11-01' }, { project: 'new', class: 'active', waiting_since: '2026-12-01' }];
  assert.equal(selectProject(rows, { now }).selected.project, 'old');
  assert.equal(selectProject([...rows, { project: 'focus', owner_focus: true }], { now }).selected.project, 'focus');
  assert.equal(selectProject([...rows, { project: 'recover', recovery: true }], { now }).selected.project, 'recover');
  assert.equal(selectProject([...rows, { project: 'due', commitment: true }], { now }).selected.project, 'due');
});

test('P5.56 a2/a3: current milestone, dependencies, downstream/risk tie-break and graph boundary', () => {
  const cards = [{ id: 'D', status: 'done' }, { id: 'B', status: 'ready', depends_on: ['D'], unblocks: 2, risk: 2 }, { id: 'A', status: 'ready', depends_on: [], unblocks: 2, risk: 1 }, { id: 'Z', status: 'ready', depends_on: [] }];
  assert.equal(selectCard(cards, ['A', 'B']).selected.id, 'B');
  assert.deepEqual(validatePortfolioEdges([{ from: { kind: 'outcome' }, to: { kind: 'milestone' } }]), []);
  assert.match(validatePortfolioEdges([{ from: { kind: 'card' }, to: { kind: 'card' } }])[0], /not cards/);
});

test('P5.56 a2: real start gate admits only the deterministic card of the current milestone', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-milestone-')), dir = path.join(root, 'milestones'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'M1.md'), '---\nid: M1\ncards: A, B\n---\n');
  const wrap = (id, status, depends_on = '') => ({ header: { id, status, depends_on } });
  const board = { dir: root, config: { status_map: {} }, cards: [wrap('D', 'done'), wrap('A', 'ready'), wrap('B', 'ready', 'D'), wrap('Z', 'ready', 'B')] };
  assert.deepEqual(admitCurrentMilestone({ board, card: board.cards[2] }), {});
  assert.match(admitCurrentMilestone({ board, card: board.cards[1] }).reason, /selects B/);
});

test('P5.56 a5/a7: suitability, reliability, reserve and cost; fail closed on budget', () => {
  const rows = [{ agent: 'cheap', eligible: true, reliability: 8, reserve: 1, cost: 1 }, { agent: 'reliable', eligible: true, reliability: 9, reserve: 1, cost: 9 }, { agent: 'unfit', eligible: false, reliability: 10, cost: 0 }];
  assert.equal(selectExecutor(rows).agent, 'reliable');
  assert.equal(selectExecutor(rows.map((x) => ({ ...x, remaining_budget: 0 }))), null);
});

test('P5.56 a6: canonical fingerprint keeps primary, records an approved fallback and rejects drift', () => {
  const primary = { agent: 'a', profile: 'dev', provider: 'p', model: 'canonical/m', environment: 'wsl', access: ['git'], effort: 'high', timeout_s: 60 };
  const fallback = { ...primary, provider: 'q', model: 'canonical/f' };
  assert.equal(executionDecision(primary, primary).reason, 'primary');
  const allowed = executionDecision(primary, fallback, [{ contract: fallback, reason: 'provider p unavailable' }]);
  assert.equal(allowed.allowed, true); assert.equal(allowed.actual.canonical.model, 'canonical/f'); assert.equal(allowed.actual.canonical.provider, 'q');
  assert.equal(executionDecision(primary, { ...primary, environment: 'prod' }).allowed, false);
});

test('P5.56 a4/a7: shared ledger bounds global and per-project writers; non-task work takes no slot', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-slots-'));
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state') }, now = Date.parse('2026-12-02T00:00:00Z');
  const start = (project, id, kind = 'task') => beginRun(env, { kind, project, id, agent: 'a', now, deadlineMs: now + 60000, portfolio: true });
  assert.equal(start('one', 'A').status, 'begun');
  assert.match(start('one', 'B').reason, /writer.*1\/1/);
  assert.equal(start('two', 'A').status, 'begun');
  assert.match(start('three', 'A').reason, /2\/2/);
  assert.equal(start('one', 'review', 'routine').status, 'begun');
});

test('P5.56 a4: concurrent start processes share the writer decision under ledger.lock', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-race-'));
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state') };
  const store = new URL('./run-store.mjs', import.meta.url).href;
  const run = (id) => new Promise((resolve, reject) => {
    const code = `import {beginRun} from ${JSON.stringify(store)}; console.log(JSON.stringify(beginRun(process.env,{kind:'task',project:'same',id:${JSON.stringify(id)},agent:'a',now:Date.parse('2026-12-02T00:00:00Z'),deadlineMs:Date.parse('2026-12-02T01:00:00Z'),portfolio:true})))`;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', code], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = ''; child.stdout.on('data', (x) => { out += x; }); child.stderr.on('data', (x) => { err += x; });
    child.on('error', reject); child.on('close', (status) => status === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
  });
  const results = await Promise.all([run('A'), run('B')]);
  assert.deepEqual(results.map((x) => x.status).sort(), ['begun', 'unavailable']);
  assert.match(results.find((x) => x.status === 'unavailable').reason, /writer.*1\/1/);
});
