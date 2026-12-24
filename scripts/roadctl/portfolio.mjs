// Deterministic portfolio policy (P5.56). Selection is model-free; starts remain
// subject to the existing approval, dependency, limits and supervisor gates.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isOverdue, readRuns } from './run-store.mjs';
import { readConductor } from './launch.mjs';

const DAY = 86400000;
const liveTask = (r, now) => r.kind === 'task' && r.outcome === 'started' && !isOverdue(r, now);
const clean = (x) => String(x ?? '').replace(/[^A-Za-z0-9._:@/-]/g, '').slice(0, 100);
const capacity = (env) => { const c = readConductor(env); return c.state === 'ok' ? (c.conductor.service?.max_heavy ?? 1) : 1; };
const hash = (x) => `sha256-v1:${crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex')}`;

/** Owner focus, recovery and commitments are strict tiers. Aging only rotates ordinary work. */
export function selectProject(rows, { now = Date.now(), history = {} } = {}) {
  const eligible = rows.filter((r) => r.eligible !== false && r.class !== 'paused');
  const tier = (r) => r.owner_focus ? 0 : r.recovery ? 1 : r.commitment ? 2 : r.class === 'focus' ? 3 : r.class === 'active' ? 4 : 5;
  const age = (r) => Math.max(0, Math.floor((now - Date.parse(history[r.project] ?? r.waiting_since ?? new Date(now).toISOString())) / DAY));
  const ranked = eligible.map((r) => ({ ...r, tier: tier(r), age_days: age(r) })).sort((a, b) => a.tier - b.tier || (a.tier >= 3 ? b.age_days - a.age_days : 0) || a.project.localeCompare(b.project, 'en'));
  const selected = ranked[0] ?? null;
  return { selected, candidates: ranked.map((r) => ({ ...r, explanation: `tier ${r.tier}; waiting ${r.age_days}d${r === selected ? '; selected' : selected ? `; behind ${selected.project}` : ''}` })) };
}

/** Current milestone only, then downstream-unblocking/risk and stable id. */
// START supplies IDs already checked by core, including project-specific dependency rules.
export function selectCard(cards, milestoneCards, eligibleIds = null) {
  const current = new Set(milestoneCards ?? []), done = new Set(cards.filter((c) => c.status === 'done').map((c) => c.id));
  const rows = cards.filter((c) => c.status === 'ready' && current.has(c.id) && (eligibleIds ? eligibleIds.has(c.id) : (c.depends_on ?? []).every((d) => done.has(d))))
    .sort((a, b) => Number(b.unblocks ?? 0) - Number(a.unblocks ?? 0) || Number(b.risk ?? 0) - Number(a.risk ?? 0) || a.id.localeCompare(b.id, 'en'));
  return { selected: rows[0] ?? null, candidates: rows };
}

export function validatePortfolioEdges(edges = []) {
  return edges.flatMap((e, i) => ['outcome', 'milestone'].includes(e?.from?.kind) && ['outcome', 'milestone'].includes(e?.to?.kind) ? [] : [`portfolio_edges[${i}] must connect outcome or milestone nodes, not cards`]);
}

export function executionFingerprint(x) {
  const canonical = { agent: clean(x.agent), profile: clean(x.profile), provider: clean(x.provider), model: clean(x.model), environment: clean(x.environment), access: [...(x.access ?? [])].sort(), tools: [...(x.tools ?? [])].sort(), effort: clean(x.effort), timeout_s: Number(x.timeout_s), limits: x.limits ?? null };
  return { canonical, fingerprint: hash(canonical) };
}

export function executionDecision(expected, actual, fallbacks = []) {
  const e = executionFingerprint(expected), a = executionFingerprint(actual);
  if (e.fingerprint === a.fingerprint) return { allowed: true, expected: e, actual: a, reason: 'primary' };
  const fallback = fallbacks.find((x) => executionFingerprint(x.contract).fingerprint === a.fingerprint);
  return fallback ? { allowed: true, expected: e, actual: a, reason: fallback.reason, fallback: true } : { allowed: false, expected: e, actual: a, reason: 'execution fingerprint changed; owner confirmation required' };
}

export const encodeExecutionContract = (contract) => Buffer.from(JSON.stringify(contract)).toString('base64url');
export const executionApprovalHash = (primary, fallbacks = []) => hash({ primary, fallbacks });
export function approvedExecution(card) {
  try {
    const primary = JSON.parse(Buffer.from(card.header.execution_contract, 'base64url').toString('utf8'));
    const fallbacks = card.header.execution_fallbacks ? JSON.parse(Buffer.from(card.header.execution_fallbacks, 'base64url').toString('utf8')) : [];
    const digest = executionApprovalHash(primary, fallbacks);
    if (!/^\S+ at=\d{4}-\d{2}-\d{2} hash=sha256-v1:[0-9a-f]{64}$/.test(card.header.execution_approval ?? '') || !String(card.header.execution_approval).endsWith(`hash=${digest}`)) return { ok: false, reason: 'execution contract is not explicitly approved for this exact content' };
    return { ok: true, primary, fallbacks, digest };
  } catch { return { ok: false, reason: 'execution contract is missing or malformed' }; }
}

function assignedExecutor(board, id) {
  if (board?.config?.portfolio?.execution_contracts !== true) return null;
  const approval = approvedExecution(board.cards.find((card) => card.header.id === id));
  return approval.ok && typeof approval.primary.agent === 'string' ? approval.primary.agent : null;
}

export function admitPortfolio({ items, agent = null, env = process.env, boardDirs = {}, api = null }) {
  const starts = items.filter((i) => i.kind === 'START');
  if (!starts.length) return { items };
  const now = env.ROADCTL_NOW ? Date.parse(env.ROADCTL_NOW) : Date.now();
  const runs = [...readRuns(env).values()], active = runs.filter((r) => liveTask(r, now));
  const history = Object.fromEntries(runs.filter((r) => r.kind === 'task' && r.started).sort((a, b) => String(a.started).localeCompare(String(b.started))).map((r) => [r.project, r.started]));
  const managed = starts.flatMap((i) => {
    let p;
    try { p = JSON.parse(fs.readFileSync(path.join(boardDirs[i.project], 'config.json'), 'utf8')).portfolio; } catch { /* an ordinary board keeps legacy tick behavior */ }
    return p && typeof p === 'object' ? [{ item: i, config: p }] : [];
  });
  if (!managed.length) return { items };
  const rows = managed.map(({ item: i, config: p }) => {
    const writer = active.some((r) => r.project === i.project);
    return { project: i.project, agent: i.agent ?? agent, eligible: !writer, reason: writer ? 'project writer slot is full' : null, class: p.class, owner_focus: p.owner_focus, recovery: p.recovery, commitment: p.commitment, waiting_since: p.waiting_since };
  });
  const max = capacity(env), available = Math.max(0, max - active.length);
  const plan = selectProject(rows, { now, history });
  const admitted = available && plan.selected ? managed.find(({ item }) => item.project === plan.selected.project)?.item : null;
  const managedItems = new Set(managed.map(({ item }) => item));
  const who = plan.selected?.agent ? ` for ${plan.selected.agent}` : '';
  let assigned = null;
  try { if (admitted && api) assigned = assignedExecutor(api.loadBoard(boardDirs[admitted.project]), admitted.id); } catch { /* a missing board never invents an executor */ }
  const status = admitted
    ? `portfolio selected ${admitted.project}/${admitted.id}${who}${assigned ? `; assigned executor ${assigned}` : ''}; global ${active.length}/${max}, writer ${admitted.project} 0/1`
    : `portfolio start waits; ${!available ? `global writer slots are full (${active.length}/${max})` : rows[0]?.reason ?? 'no eligible START'}`;
  return { items: items.filter((i) => !managedItems.has(i) || i === admitted), status };
}

export function boardLint({ board }) {
  return { findings: validatePortfolioEdges(board.config.portfolio_edges).map((text) => ({ level: 'error', text })) };
}

export function boardCardSelection(board, eligibleIds = null) {
  const eligible = eligibleIds ? new Set(eligibleIds) : null;
  const dir = path.join(board.dir, 'milestones');
  if (!fs.existsSync(dir)) return selectCard(board.cards.map((c) => ({ id: c.header.id, status: board.config.status_map?.[c.header.status] ?? c.header.status, depends_on: String(c.header.depends_on ?? '').split(',').map((x) => x.trim()).filter(Boolean), risk: Number(c.header.risk ?? 0), unblocks: board.cards.filter((x) => String(x.header.depends_on ?? '').split(',').map((v) => v.trim()).includes(c.header.id)).length })), board.cards.map((c) => c.header.id), eligible);
  const current = fs.readdirSync(dir).filter((x) => x.endsWith('.md')).sort().map((name) => {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    const header = text.split('---')[1] ?? '';
    const value = (key) => new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(header)?.[1]?.trim();
    return { done: value('milestone_done') === 'true', cards: String(value('cards') ?? '').split(',').map((x) => x.trim()).filter(Boolean) };
  }).find((x) => !x.done);
  if (!current) return { selected: null, candidates: [] };
  const cards = board.cards.map((c) => ({ id: c.header.id, status: board.config.status_map?.[c.header.status] ?? c.header.status, depends_on: String(c.header.depends_on ?? '').split(',').map((x) => x.trim()).filter(Boolean), risk: Number(c.header.risk ?? 0), unblocks: board.cards.filter((x) => String(x.header.depends_on ?? '').split(',').map((v) => v.trim()).includes(c.header.id)).length }));
  return selectCard(cards, current.cards, eligible);
}

export function portfolioSelection(api, env = process.env, agent = null, currentBoard = null) {
  const now = api.nowMs(env), runs = [...readRuns(env).values()], active = runs.filter((r) => liveTask(r, now));
  const history = Object.fromEntries(runs.filter((r) => r.kind === 'task' && r.started).sort((a, b) => String(a.started).localeCompare(String(b.started))).map((r) => [r.project, r.started]));
  let reg = null; try { reg = api.loadRegistry(env); } catch { /* offline snapshots remain read-only and fail closed */ }
  const known = api.knownBoards(env), boards = currentBoard && !known.some((b) => path.resolve(b.dir) === path.resolve(currentBoard.dir)) ? [...known, { name: path.basename(currentBoard.project), dir: currentBoard.dir, board: currentBoard }] : known;
  const rows = boards.flatMap((b) => {
    try {
      const board = b.board ?? api.loadBoard(b.dir), start = api.startCandidate(board, agent, reg), cards = boardCardSelection(board).candidates, p = board.config.portfolio ?? {}, writer = active.some((r) => r.project === b.name), slots = active.length < capacity(env);
      return [{ project: b.name, agent: agent ?? null, assigned_executor: start ? assignedExecutor(board, start.id) : null, card: start?.id ?? null, cards, eligible: Boolean(start) && slots && !writer, reason: !agent ? 'agent is required to evaluate START permissions' : !start ? 'no eligible queued or mandate START' : !slots ? 'global writer slots are full' : writer ? 'project writer slot is full' : `eligible ${start.basis} START`, class: p.class, owner_focus: p.owner_focus, recovery: p.recovery, commitment: p.commitment, waiting_since: p.waiting_since }];
    } catch { return []; }
  });
  return selectProject(rows, { now, history });
}

export default { name: 'portfolio', headerKeys: ['execution_contract', 'execution_fallbacks', 'execution_approval'], hooks: { 'tick-admit': admitPortfolio, 'board-lint': boardLint } };
