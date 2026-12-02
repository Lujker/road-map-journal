// Deterministic portfolio policy (P5.56). Selection is model-free; starts remain
// subject to the existing approval, dependency, limits and supervisor gates.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readRuns } from './run-store.mjs';

const DAY = 86400000;
const liveTask = (r, now) => r.kind === 'task' && r.outcome === 'started' && (!r.deadline || Date.parse(r.deadline) > now);
const clean = (x) => String(x ?? '').replace(/[^A-Za-z0-9._:@/-]/g, '').slice(0, 100);
const hash = (x) => `sha256-v1:${crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex')}`;

/** Owner focus, recovery and commitments are strict tiers. Aging only rotates ordinary work. */
export function selectProject(rows, { now = Date.now(), history = {} } = {}) {
  const eligible = rows.filter((r) => r.eligible !== false && r.class !== 'paused');
  const tier = (r) => r.owner_focus ? 0 : r.recovery ? 1 : r.commitment ? 2 : r.class === 'focus' ? 3 : r.class === 'active' ? 4 : 5;
  const age = (r) => Math.max(0, Math.floor((now - Date.parse(history[r.project] ?? r.waiting_since ?? new Date(now).toISOString())) / DAY));
  const ranked = eligible.map((r) => ({ ...r, tier: tier(r), age_days: age(r) })).sort((a, b) => a.tier - b.tier || (a.tier >= 3 ? b.age_days - a.age_days : 0) || a.project.localeCompare(b.project, 'en'));
  const selected = ranked[0] ?? null;
  return { selected, candidates: ranked.map((r) => ({ project: r.project, tier: r.tier, age_days: r.age_days, explanation: `tier ${r.tier}; waiting ${r.age_days}d${r === selected ? '; selected' : ''}` })) };
}

/** Current milestone only, then downstream-unblocking/risk and stable id. */
export function selectCard(cards, milestoneCards) {
  const current = new Set(milestoneCards ?? []), done = new Set(cards.filter((c) => c.status === 'done').map((c) => c.id));
  const rows = cards.filter((c) => c.status === 'ready' && current.has(c.id) && (c.depends_on ?? []).every((d) => done.has(d)))
    .sort((a, b) => Number(b.unblocks ?? 0) - Number(a.unblocks ?? 0) || Number(b.risk ?? 0) - Number(a.risk ?? 0) || a.id.localeCompare(b.id, 'en'));
  return { selected: rows[0] ?? null, candidates: rows };
}

export function validatePortfolioEdges(edges = []) {
  return edges.flatMap((e, i) => ['outcome', 'milestone'].includes(e?.from?.kind) && ['outcome', 'milestone'].includes(e?.to?.kind) ? [] : [`portfolio_edges[${i}] must connect outcome or milestone nodes, not cards`]);
}

/** Suitability is already represented by eligible; reliability, reserve, then cost are explicit tie-breaks. */
export function selectExecutor(rows) {
  const eligible = rows.filter((r) => r.eligible && r.reserve !== false && Number(r.remaining_budget ?? 1) > 0);
  return eligible.sort((a, b) => Number(b.reliability ?? 0) - Number(a.reliability ?? 0) || Number(b.reserve ?? 0) - Number(a.reserve ?? 0) || Number(a.cost ?? Infinity) - Number(b.cost ?? Infinity) || a.agent.localeCompare(b.agent, 'en'))[0] ?? null;
}

export function executionFingerprint(x) {
  const canonical = { agent: clean(x.agent), profile: clean(x.profile), provider: clean(x.provider), model: clean(x.model), environment: clean(x.environment), access: [...(x.access ?? [])].sort(), effort: clean(x.effort), timeout_s: Number(x.timeout_s) };
  return { canonical, fingerprint: hash(canonical) };
}

export function executionDecision(expected, actual, fallbacks = []) {
  const e = executionFingerprint(expected), a = executionFingerprint(actual);
  if (e.fingerprint === a.fingerprint) return { allowed: true, expected: e, actual: a, reason: 'primary' };
  const fallback = fallbacks.find((x) => executionFingerprint(x.contract).fingerprint === a.fingerprint);
  return fallback ? { allowed: true, expected: e, actual: a, reason: fallback.reason, fallback: true } : { allowed: false, expected: e, actual: a, reason: 'execution fingerprint changed; owner confirmation required' };
}

export function admitPortfolio({ items, env = process.env, boardDirs = {} }) {
  const starts = items.filter((i) => i.kind === 'START');
  if (starts.length < 2) return { items };
  const now = env.ROADCTL_NOW ? Date.parse(env.ROADCTL_NOW) : Date.now();
  const active = [...readRuns(env).values()].filter((r) => liveTask(r, now));
  const rows = starts.map((i) => {
    let p = {};
    try { p = JSON.parse(fs.readFileSync(path.join(boardDirs[i.project], 'config.json'), 'utf8')).portfolio ?? {}; } catch { /* old boards keep stable project-name order */ }
    return { project: i.project, eligible: !active.some((r) => r.project === i.project), class: p.class, owner_focus: p.owner_focus, recovery: p.recovery, commitment: p.commitment, waiting_since: p.waiting_since };
  });
  const choice = selectProject(rows, { now }).selected;
  const available = Math.max(0, 2 - active.length);
  const admitted = available && choice ? starts.find((i) => i.project === choice.project) : null;
  return { items: items.filter((i) => i.kind !== 'START' || i === admitted), status: admitted ? `portfolio selected ${admitted.project}/${admitted.id}; global ${active.length}/2, writer ${admitted.project} 0/1` : `portfolio start refused; global ${active.length}/2 or project writer busy` };
}

export function boardLint({ board }) {
  return { findings: validatePortfolioEdges(board.config.portfolio_edges).map((text) => ({ level: 'error', text })) };
}

export function admitCurrentMilestone({ board, card }) {
  const dir = path.join(board.dir, 'milestones');
  if (!fs.existsSync(dir)) return {};
  const current = fs.readdirSync(dir).filter((x) => x.endsWith('.md')).sort().map((name) => {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    const header = text.split('---')[1] ?? '';
    const value = (key) => new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(header)?.[1]?.trim();
    return { done: value('milestone_done') === 'true', cards: String(value('cards') ?? '').split(',').map((x) => x.trim()).filter(Boolean) };
  }).find((x) => !x.done);
  if (!current) return { admit: false, reason: 'no current unfinished milestone' };
  const cards = board.cards.map((c) => ({ id: c.header.id, status: board.config.status_map?.[c.header.status] ?? c.header.status, depends_on: String(c.header.depends_on ?? '').split(',').map((x) => x.trim()).filter(Boolean), risk: Number(c.header.risk ?? 0), unblocks: board.cards.filter((x) => String(x.header.depends_on ?? '').split(',').map((v) => v.trim()).includes(c.header.id)).length }));
  const selected = selectCard(cards, current.cards).selected;
  return selected?.id === card.header.id ? {} : { admit: false, reason: selected ? `current milestone selects ${selected.id} before this card` : 'no ready card in the current milestone' };
}

export default { name: 'portfolio', hooks: { 'tick-admit': admitPortfolio, 'start-admit': admitCurrentMilestone, 'board-lint': boardLint } };
