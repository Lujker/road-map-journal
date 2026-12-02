import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { admitCurrentMilestone, admitPortfolio, approvedExecution, encodeExecutionContract, executionApprovalHash, executionDecision, selectCard, selectProject, validatePortfolioEdges } from './portfolio.mjs';
import { beginRun } from './run-store.mjs';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../roadctl.mjs', import.meta.url));

test('P5.56 a1: strict tiers win; aging rotates ordinary work without admitting paused projects', () => {
  const now = Date.parse('2026-12-02T00:00:00Z');
  const rows = [{ project: 'paused', class: 'paused', waiting_since: '2020-01-01' }, { project: 'old', class: 'active', waiting_since: '2026-11-01' }, { project: 'new', class: 'active', waiting_since: '2026-12-01' }];
  assert.equal(selectProject(rows, { now }).selected.project, 'old');
  assert.equal(selectProject([...rows, { project: 'focus', owner_focus: true }], { now }).selected.project, 'focus');
  assert.equal(selectProject([...rows, { project: 'recover', recovery: true }], { now }).selected.project, 'recover');
  assert.equal(selectProject([...rows, { project: 'due', commitment: true }], { now }).selected.project, 'due');
});

test('P5.56 a1: admission reads durable start history across successive runs and excludes one paused START', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-history-')), env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state'), ROADCTL_NOW: '2026-12-02T00:00:00Z' };
  const boardDirs = {};
  for (const project of ['alpha', 'beta', 'paused']) { const dir = path.join(root, project, 'board'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ portfolio: { class: project === 'paused' ? 'paused' : 'active', waiting_since: '2026-11-01T00:00:00Z' } })); boardDirs[project] = dir; }
  const items = ['alpha', 'beta'].map((project) => ({ kind: 'START', project, id: 'A' }));
  assert.equal(admitPortfolio({ items, env, boardDirs }).items[0].project, 'alpha');
  const ledger = path.join(env.XDG_STATE_HOME, 'road-map-journal', 'runs.jsonl'); fs.mkdirSync(path.dirname(ledger), { recursive: true });
  fs.writeFileSync(ledger, `${JSON.stringify({ event: 'begin', run_id: 'r-alpha', kind: 'task', id: 'A', project: 'alpha', agent: 'a', source: 'supervisor', started: '2026-12-01T23:00:00Z', outcome: 'started', deadline: '2026-12-01T23:30:00Z' })}\n${JSON.stringify({ event: 'end', run_id: 'r-alpha', finished: '2026-12-01T23:10:00Z', outcome: 'ok' })}\n`);
  assert.equal(admitPortfolio({ items, env, boardDirs }).items[0].project, 'beta');
  assert.deepEqual(admitPortfolio({ items: [{ kind: 'START', project: 'paused', id: 'A' }], env, boardDirs }).items, []);
});

test('P5.56 a1/a8: normal multi-board tick rotates from durable history and omits the only paused project', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-tick-')), ws = path.join(root, 'workspace'), state = path.join(root, 'state');
  const make = (name, cls = 'active') => { const board = path.join(ws, 'projects', name, 'board'); fs.mkdirSync(path.join(board, 'cards'), { recursive: true }); fs.writeFileSync(path.join(board, 'config.json'), JSON.stringify({ title: name, portfolio: { class: cls, waiting_since: '2026-11-01T00:00:00Z' }, autonomy: { enabled: true, agents: [], queue: ['A'] } })); fs.writeFileSync(path.join(board, 'cards', 'A.md'), `---\nid: A\ntitle: Work\nstatus: ready\napproved: Owner, 2026-12-02, scope=implementation+auto, source=test\n---\n\n## Goal\nWork\n\n## Acceptance\n- [ ] a1: done\n`); return board; };
  make('alpha'); make('beta'); const paused = make('paused', 'paused');
  const registry = path.join(root, 'registry.json'); fs.writeFileSync(registry, JSON.stringify({ version: 1, providers: { free: { kind: 'api' } }, agents: { 'orch@home': { host: 'codex', provider: 'free', roles: ['orchestrator'], budget: true } } }));
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: state, XDG_CONFIG_HOME: path.join(root, 'config'), ROADCTL_WORKSPACE: ws, ROADCTL_REGISTRY: registry, ROADCTL_NOW: '2026-12-02T00:00:00Z' };
  const tick = (extra = []) => { const r = spawnSync(process.execPath, [CLI, 'tick', '--as', 'orch@home', '--all', '--no-pull', '--json', ...extra], { env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr + r.stdout); return JSON.parse(r.stdout); };
  assert.equal(tick().items.find((x) => x.kind === 'START').project, 'alpha');
  const ledger = path.join(state, 'road-map-journal', 'runs.jsonl'); fs.mkdirSync(path.dirname(ledger), { recursive: true }); fs.writeFileSync(ledger, `${JSON.stringify({ event: 'begin', run_id: 'r-alpha', kind: 'task', id: 'A', project: 'alpha', agent: 'a', source: 'supervisor', started: '2026-12-01T23:00:00Z', outcome: 'started', deadline: '2026-12-01T23:30:00Z' })}\n${JSON.stringify({ event: 'end', run_id: 'r-alpha', finished: '2026-12-01T23:10:00Z', outcome: 'ok' })}\n`);
  assert.equal(tick().items.find((x) => x.kind === 'START').project, 'beta');
  const snapshot = spawnSync(process.execPath, [CLI, 'project', 'snapshot', '--board', path.join(ws, 'projects', 'alpha', 'board'), '--json'], { env, encoding: 'utf8' }); assert.equal(snapshot.status, 0, snapshot.stderr); assert.equal(JSON.parse(snapshot.stdout).selection.project, 'beta');
  fs.rmSync(path.join(ws, 'projects', 'alpha'), { recursive: true }); fs.rmSync(path.join(ws, 'projects', 'beta'), { recursive: true });
  const only = spawnSync(process.execPath, [CLI, 'tick', '--as', 'orch@home', '--board', paused, '--no-pull', '--json'], { env, encoding: 'utf8' }); assert.equal(only.status, 4, only.stderr + only.stdout); assert.deepEqual(JSON.parse(only.stdout).items, []);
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

test('P5.56 a6: canonical fingerprint keeps primary, records an approved fallback and rejects drift', () => {
  const primary = { agent: 'a', profile: 'dev', provider: 'p', model: 'canonical/m', environment: 'wsl', access: ['git'], tools: ['roadctl'], effort: 'high', timeout_s: 60, limits: { state: 'allowed', provider: 'p', closed_until: null } };
  const fallback = { ...primary, provider: 'q', model: 'canonical/f' };
  assert.equal(executionDecision(primary, primary).reason, 'primary');
  const allowed = executionDecision(primary, fallback, [{ contract: fallback, reason: 'provider p unavailable' }]);
  assert.equal(allowed.allowed, true); assert.equal(allowed.actual.canonical.model, 'canonical/f'); assert.equal(allowed.actual.canonical.provider, 'q');
  assert.equal(executionDecision(primary, { ...primary, environment: 'prod' }).allowed, false);
  const card = { header: { execution_contract: encodeExecutionContract(primary), execution_fallbacks: encodeExecutionContract([{ contract: fallback, reason: 'provider p unavailable' }]), execution_approval: `Owner at=2026-12-02 hash=${executionApprovalHash(primary, [{ contract: fallback, reason: 'provider p unavailable' }])}` } };
  assert.equal(approvedExecution(card).ok, true);
  card.header.execution_contract = encodeExecutionContract({ ...primary, provider: 'changed' });
  assert.equal(approvedExecution(card).ok, false, 'editing a contract after owner approval fails closed');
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
