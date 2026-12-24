import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { admitPortfolio, approvedExecution, encodeExecutionContract, executionApprovalHash, executionDecision, boardCardSelection, selectCard, selectProject, validatePortfolioEdges } from './portfolio.mjs';
import { beginRun } from './run-store.mjs';
import { fileURLToPath } from 'node:url';
import { approvalHash } from './approval-hash.mjs';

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

test('P5.60 a5: selection keeps task links, owner focus, waiting time and the orchestrator; project replacement follows the ranking and shows the wait reason', () => {
  const now = Date.parse('2026-12-02T00:00:00Z');
  const rows = [{ project: 'new', class: 'active', waiting_since: '2026-12-01T00:00:00Z', agent: 'orch@home' }, { project: 'old', class: 'active', waiting_since: '2026-11-01T00:00:00Z', agent: 'orch@home' }, { project: 'focus', owner_focus: true, waiting_since: '2026-12-01T00:00:00Z', agent: 'orch@home' }];
  const plan = selectProject(rows, { now });
  assert.equal(plan.selected.project, 'focus');
  assert.equal(plan.selected.agent, 'orch@home', 'the orchestrator travels with the choice');
  const explain = Object.fromEntries(plan.candidates.map((c) => [c.project, c.explanation]));
  assert.match(explain.focus, /; selected$/);
  assert.match(explain.old, /waiting 31d; behind focus$/);
  assert.match(explain.new, /waiting 1d; behind focus$/);
  const rotated = selectProject(rows.filter((r) => r.project !== 'focus'), { now });
  assert.equal(rotated.selected.project, 'old', 'replacement follows the agreed ranking: waiting time beats the stable name');
  assert.match(rotated.candidates.find((c) => c.project === 'new').explanation, /behind old$/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-a5-')), env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state'), XDG_CONFIG_HOME: path.join(root, 'config'), ROADCTL_NOW: '2026-12-02T00:00:00Z' };
  const config = path.join(env.XDG_CONFIG_HOME, 'road-map-journal'); fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'conductor.json'), JSON.stringify({ templates: {}, service: { workspace: root, max_heavy: 2 } }), { mode: 0o600 });
  const boardDirs = {};
  for (const project of ['alpha', 'beta']) { const dir = path.join(root, project, 'board'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ portfolio: { class: 'active', waiting_since: '2026-11-01T00:00:00Z' } })); boardDirs[project] = dir; }
  const alpha = { kind: 'START', project: 'alpha', id: 'A' }, beta = { kind: 'START', project: 'beta', id: 'B' };
  const first = admitPortfolio({ items: [alpha, beta], agent: 'orch@home', env, boardDirs });
  assert.equal(first.items[0], alpha, 'admission keeps the exact linked task item');
  assert.equal(first.items.length, 1);
  assert.match(first.status, /portfolio selected alpha\/A for orch@home; global 0\/2/);
  const ledger = path.join(env.XDG_STATE_HOME, 'road-map-journal', 'runs.jsonl'); fs.mkdirSync(path.dirname(ledger), { recursive: true });
  fs.writeFileSync(ledger, `${JSON.stringify({ event: 'begin', run_id: 'r-alpha', kind: 'task', id: 'A', project: 'alpha', agent: 'orch@home', source: 'supervisor', started: '2026-12-01T23:00:00Z', outcome: 'started', deadline: '2026-12-02T00:30:00Z' })}\n`);
  const second = admitPortfolio({ items: [alpha, beta], agent: 'orch@home', env, boardDirs });
  assert.deepEqual(second.items, [beta], 'a busy writer is replaced by the next candidate of the same ranking');
  assert.deepEqual(second.items[0], beta);
  assert.match(second.status, /portfolio selected beta\/B for orch@home/);
  const solo = admitPortfolio({ items: [alpha], agent: 'orch@home', env, boardDirs });
  assert.deepEqual(solo.items, []);
  assert.equal(solo.status, 'portfolio start waits; project writer slot is full');
  fs.appendFileSync(ledger, `${JSON.stringify({ event: 'begin', run_id: 'r-x', kind: 'task', id: 'X', project: 'x', agent: 'a', source: 'supervisor', started: '2026-12-01T23:40:00Z', outcome: 'started', deadline: '2026-12-02T01:30:00Z' })}\n${JSON.stringify({ event: 'begin', run_id: 'r-y', kind: 'task', id: 'Y', project: 'y', agent: 'a', source: 'supervisor', started: '2026-12-01T23:41:00Z', outcome: 'started', deadline: '2026-12-02T01:31:00Z' })}\n`);
  const full = admitPortfolio({ items: [alpha, beta], agent: 'orch@home', env, boardDirs });
  assert.deepEqual(full.items, []);
  assert.equal(full.status, 'portfolio start waits; global writer slots are full (3/2)');
  fs.rmSync(root, { recursive: true, force: true });
});

test('P5.56 a1/a8: normal multi-board tick rotates from durable history and omits the only paused project', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-tick-')), ws = path.join(root, 'workspace'), state = path.join(root, 'state');
  const make = (name, cls = 'active') => { const board = path.join(ws, 'projects', name, 'board'); fs.mkdirSync(path.join(board, 'cards'), { recursive: true }); fs.writeFileSync(path.join(board, 'config.json'), JSON.stringify({ title: name, portfolio: { class: cls, waiting_since: '2026-11-01T00:00:00Z' }, autonomy: { enabled: true, agents: [], queue: ['A'] } })); fs.writeFileSync(path.join(board, 'cards', 'A.md'), `---\nid: A\ntitle: Work\nstatus: ready\napproved: Owner, 2026-12-02, scope=implementation+auto, source=test\n---\n\n## Goal\nWork\n\n## Acceptance\n- [ ] a1: done\n`); return board; };
  make('alpha'); make('beta'); const paused = make('paused', 'paused'), gamma = make('gamma');
  const gammaConfig = path.join(gamma, 'config.json'), gammaJson = JSON.parse(fs.readFileSync(gammaConfig, 'utf8')); gammaJson.portfolio.owner_focus = true; gammaJson.autonomy.queue = []; fs.writeFileSync(gammaConfig, JSON.stringify(gammaJson));
  const registry = path.join(root, 'registry.json'); fs.writeFileSync(registry, JSON.stringify({ version: 1, providers: { free: { kind: 'api' } }, agents: { 'orch@home': { host: 'codex', provider: 'free', roles: ['orchestrator'], budget: true } } }));
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: state, XDG_CONFIG_HOME: path.join(root, 'config'), ROADCTL_WORKSPACE: ws, ROADCTL_REGISTRY: registry, ROADCTL_NOW: '2026-12-02T00:00:00Z' };
  const tick = (extra = []) => { const r = spawnSync(process.execPath, [CLI, 'tick', '--as', 'orch@home', '--all', '--no-pull', '--json', ...extra], { env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr + r.stdout); return JSON.parse(r.stdout); };
  const firstStart = tick().items.find((x) => x.kind === 'START'); assert.equal(firstStart.project, 'alpha');
  const firstSnapshot = spawnSync(process.execPath, [CLI, 'project', 'snapshot', '--agent', 'orch@home', '--board', path.join(ws, 'projects', 'alpha', 'board'), '--json'], { env, encoding: 'utf8' }); assert.equal(firstSnapshot.status, 0, firstSnapshot.stderr); const firstSelection = JSON.parse(firstSnapshot.stdout).selection; assert.deepEqual([firstSelection.project, firstSelection.card], [firstStart.project, firstStart.id], 'snapshot uses the exact normal-entrypoint queue candidate'); assert.ok(firstSelection.cards.some((c) => c.selected && c.id === firstSelection.card));
  assert.equal(firstSelection.executor.state, 'not-checked', 'the orchestrator is not a verified card executor');
  const betaRow = firstSelection.projects.find((p) => p.project === 'beta'); assert.equal(betaRow.agent, 'orch@home', 'selection rows keep the orchestrator'); assert.match(betaRow.explanation, /behind alpha$/, 'a waiting candidate names the project that holds the slot');
  for (const actor of [null, 'forbidden@home']) { const args = [CLI, 'project', 'snapshot', ...(actor ? ['--agent', actor] : []), '--board', path.join(ws, 'projects', 'alpha', 'board'), '--json']; const x = spawnSync(process.execPath, args, { env, encoding: 'utf8' }); assert.equal(x.status, 0, x.stderr); assert.equal(JSON.parse(x.stdout).selection.project, null, `${actor ?? 'unknown actor context'} promises no START`); }
  const ledger = path.join(state, 'road-map-journal', 'runs.jsonl'); fs.mkdirSync(path.dirname(ledger), { recursive: true }); fs.writeFileSync(ledger, `${JSON.stringify({ event: 'begin', run_id: 'r-alpha', kind: 'task', id: 'A', project: 'alpha', agent: 'a', source: 'supervisor', started: '2026-12-01T23:00:00Z', outcome: 'started', deadline: '2026-12-01T23:30:00Z' })}\n${JSON.stringify({ event: 'end', run_id: 'r-alpha', finished: '2026-12-01T23:10:00Z', outcome: 'ok' })}\n`);
  const secondStart = tick().items.find((x) => x.kind === 'START'); assert.equal(secondStart.project, 'beta');
  const snapshot = spawnSync(process.execPath, [CLI, 'project', 'snapshot', '--agent', 'orch@home', '--board', path.join(ws, 'projects', 'alpha', 'board'), '--json'], { env, encoding: 'utf8' }); assert.equal(snapshot.status, 0, snapshot.stderr); const secondSelection = JSON.parse(snapshot.stdout).selection; assert.deepEqual([secondSelection.project, secondSelection.card], [secondStart.project, secondStart.id]); assert.ok(secondSelection.cards.some((c) => c.selected && c.id === secondSelection.card), 'card rationale belongs to the winning project');
  fs.appendFileSync(ledger, `${JSON.stringify({ event: 'begin', run_id: 'r-live-1', kind: 'task', id: 'X', project: 'x', agent: 'a', source: 'supervisor', started: '2026-12-01T23:20:00Z', outcome: 'started', deadline: '2026-12-02T01:00:00Z' })}\n${JSON.stringify({ event: 'begin', run_id: 'r-live-2', kind: 'task', id: 'Y', project: 'y', agent: 'a', source: 'supervisor', started: '2026-12-01T23:21:00Z', outcome: 'started', deadline: '2026-12-02T01:00:00Z' })}\n`);
  const full = spawnSync(process.execPath, [CLI, 'project', 'snapshot', '--agent', 'orch@home', '--board', path.join(ws, 'projects', 'alpha', 'board'), '--json'], { env, encoding: 'utf8' }); assert.equal(full.status, 0, full.stderr); assert.equal(JSON.parse(full.stdout).selection.project, null, 'full global slots promise no START');
  fs.rmSync(path.join(ws, 'projects', 'alpha'), { recursive: true }); fs.rmSync(path.join(ws, 'projects', 'beta'), { recursive: true });
  const none = spawnSync(process.execPath, [CLI, 'project', 'snapshot', '--agent', 'orch@home', '--board', gamma, '--json'], { env, encoding: 'utf8' }); assert.equal(none.status, 0, none.stderr); assert.equal(JSON.parse(none.stdout).selection.project, null); assert.equal(JSON.parse(none.stdout).selection.card, null);
  const only = spawnSync(process.execPath, [CLI, 'tick', '--as', 'orch@home', '--board', paused, '--no-pull', '--json'], { env, encoding: 'utf8' }); assert.equal(only.status, 4, only.stderr + only.stdout); assert.deepEqual(JSON.parse(only.stdout).items, []);
});

test('P5.56 a8: snapshot matches the normal command when queue and mandate START paths compete', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-mandate-')), ws = path.join(root, 'workspace');
  const card = (extra = '') => `---\nid: A\ntitle: Work\nstatus: ready\n${extra}---\n\n## Goal\nWork\n\n## Plan\n- Environment: local\n- Checks: node --test\n- Allowed changes: scripts/\n- Stop conditions: blocked\n\n## Acceptance\n- [ ] a1: done\n`;
  const queue = path.join(ws, 'projects', 'queue', 'board'), mandate = path.join(ws, 'projects', 'mandate', 'board'); for (const dir of [queue, mandate]) fs.mkdirSync(path.join(dir, 'cards'), { recursive: true });
  fs.writeFileSync(path.join(queue, 'config.json'), JSON.stringify({ autonomy: { enabled: true, agents: [], queue: ['A'] }, portfolio: { class: 'active' } })); fs.writeFileSync(path.join(queue, 'cards', 'A.md'), card('approved: Owner, 2026-12-02, scope=implementation+auto, source=test\n'));
  fs.writeFileSync(path.join(mandate, 'config.json'), JSON.stringify({ requires: '0.8.0', autonomy: { enabled: true, agents: [], queue: [] }, portfolio: { class: 'focus' } })); fs.writeFileSync(path.join(mandate, 'cards', 'A.md'), card('kind: fix\nsize: S\ngoal: G1\n'));
  let text = '---\nmandate: 1\nlevel: L3\nkinds: fix\nmax_size: M\nbudget: cards_per_day=2, runs_per_week=2\n---\n\n## Goals\n- G1 (priority 1): work\n'; text = text.replace('\n---\n\n', `\napproved: Owner, 2026-12-02\napproved_hash: ${approvalHash(text)}\n---\n\n`); fs.writeFileSync(path.join(mandate, 'mandate.md'), text);
  const registry = path.join(root, 'registry.json'); fs.writeFileSync(registry, JSON.stringify({ version: 1, providers: { free: { kind: 'api' } }, agents: { 'orch@home': { provider: 'free', roles: ['orchestrator'], budget: true } } })); const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state'), XDG_CONFIG_HOME: path.join(root, 'config'), ROADCTL_WORKSPACE: ws, ROADCTL_REGISTRY: registry, ROADCTL_NOW: '2026-12-02T00:00:00Z' };
  const conductorDir = path.join(env.XDG_CONFIG_HOME, 'road-map-journal'); fs.mkdirSync(conductorDir, { recursive: true }); fs.writeFileSync(path.join(conductorDir, 'conductor.json'), JSON.stringify({ version: 1, templates: { codex: { argv: ['true'] } }, profiles: { service: { agent: 'orch@home', model: 'none', attempt: { timeout: '10m' } } }, service: { workspace: ws, profile: 'service', shift_every: '3h', shift_max: '45m' } }), { mode: 0o600 });
  const tick = spawnSync(process.execPath, [CLI, 'tick', '--as', 'orch@home', '--all', '--no-pull', '--json'], { env, encoding: 'utf8' }); assert.equal(tick.status, 0, tick.stderr + tick.stdout); const start = JSON.parse(tick.stdout).items.find((x) => x.kind === 'START'); assert.ok(start);
  const snapshot = spawnSync(process.execPath, [CLI, 'project', 'snapshot', '--agent', 'orch@home', '--board', queue, '--json'], { env, encoding: 'utf8' }); assert.equal(snapshot.status, 0, snapshot.stderr); const selection = JSON.parse(snapshot.stdout).selection; assert.deepEqual([selection.project, selection.card], [start.project, start.id]);
});

test('P5.56 a2/a3: current milestone, dependencies, downstream/risk tie-break and graph boundary', () => {
  const cards = [{ id: 'D', status: 'done' }, { id: 'B', status: 'ready', depends_on: ['D'], unblocks: 2, risk: 2 }, { id: 'A', status: 'ready', depends_on: [], unblocks: 2, risk: 1 }, { id: 'Z', status: 'ready', depends_on: [] }];
  assert.equal(selectCard(cards, ['A', 'B']).selected.id, 'B');
  assert.deepEqual(validatePortfolioEdges([{ from: { kind: 'outcome' }, to: { kind: 'milestone' } }]), []);
  assert.match(validatePortfolioEdges([{ from: { kind: 'card' }, to: { kind: 'card' } }])[0], /not cards/);
});

test('P5.56 a2: normal tick ranks only queue-eligible cards in the current portfolio milestone', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-milestone-')), board = path.join(root, 'project', 'board');
  fs.mkdirSync(path.join(board, 'cards'), { recursive: true }); fs.mkdirSync(path.join(board, 'milestones'));
  fs.writeFileSync(path.join(board, 'config.json'), JSON.stringify({ portfolio: { class: 'active' }, autonomy: { enabled: true, queue: ['Z', 'A', 'B'] } }));
  const card = (id, extra = '') => `---\nid: ${id}\ntitle: ${id}\nstatus: ready\napproved: Owner, 2026-12-02, scope=implementation+auto, source=test\n${extra}---\n\n## Goal\nWork\n\n## Acceptance\n- [ ] a1: done\n`;
  fs.writeFileSync(path.join(board, 'cards', 'A.md'), card('A', 'risk: 1\n'));
  fs.writeFileSync(path.join(board, 'cards', 'B.md'), card('B', 'risk: 2\n'));
  fs.writeFileSync(path.join(board, 'cards', 'Z.md'), card('Z'));
  fs.writeFileSync(path.join(board, 'milestones', 'M1.md'), '---\nid: M1\ncards: A, B\n---\n');
  const registry = path.join(root, 'registry.json'); fs.writeFileSync(registry, JSON.stringify({ version: 1, providers: { free: { kind: 'api' } }, agents: { 'orch@home': { provider: 'free', roles: ['orchestrator'], budget: true } } }));
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state'), ROADCTL_REGISTRY: registry };
  const result = spawnSync(process.execPath, [CLI, 'tick', '--as', 'orch@home', '--board', board, '--no-pull', '--json'], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).items.filter((x) => x.kind === 'START').map((x) => x.id), ['B']);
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

test('milestone selection preserves prevalidated eligibility and completed dependencies', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-eligible-'));
  try {
    fs.mkdirSync(path.join(dir, 'milestones'));
    fs.writeFileSync(path.join(dir, 'milestones', 'M.md'), '---\ncards: A, B, C\n---\n');
    const board = { dir, config: {}, cards: [
      { header: { id: 'A', status: 'done' } },
      { header: { id: 'B', status: 'ready', depends_on: 'A' } },
      { header: { id: 'C', status: 'ready', risk: '9' } },
    ] };
    assert.equal(boardCardSelection(board, ['B']).selected.id, 'B');
    assert.equal(boardCardSelection(board, []).selected, null);
    assert.equal(boardCardSelection(board).selected.id, 'C');
    board.cards[0].header.status = 'doing';
    assert.deepEqual(boardCardSelection(board).candidates.map(c => c.id), ['C']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
