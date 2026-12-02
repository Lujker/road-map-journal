// Local shift pacing for unattended card work (P5.39).
import fs from 'node:fs';
import path from 'node:path';
import { readRuns, nowMs } from './run-store.mjs';
import { readConductor } from './launch.mjs';
import { acquireLock, stateDir } from './state.mjs';

const CARD_KINDS = new Set(['TAKE', 'ACCEPT', 'START', 'STALE', 'RESUME']);
const UNIT = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
const span = (s) => { const m = /^(\d+)([smhd])$/.exec(String(s)); return m ? Number(m[1]) * UNIT[m[2]] : null; };
const fileOf = (env) => path.join(stateDir(env), 'pacing.json');
const read = (env) => { try { const x = JSON.parse(fs.readFileSync(fileOf(env), 'utf8')); return x?.version === 1 ? x : { version: 1, shifts: {} }; } catch { return { version: 1, shifts: {} }; } };
const write = (env, x) => { const f = fileOf(env); fs.mkdirSync(path.dirname(f), { recursive: true }); const t = `${f}.${process.pid}.tmp`; try { fs.writeFileSync(t, `${JSON.stringify(x, null, 2)}\n`, { mode: 0o600 }); fs.renameSync(t, f); } finally { fs.rmSync(t, { force: true }); } };
const iso = (ms) => new Date(ms).toISOString();

export function pacingConfig(env = process.env) {
  const c = readConductor(env);
  const s = c.state === 'ok' ? c.conductor.service : null;
  return s?.shift_every ? { every: span(s.shift_every), max: span(s.shift_max ?? '45m'), every_text: s.shift_every, max_text: s.shift_max ?? '45m', conductor: c.conductor } : null;
}

export function shiftAt(now, cfg) {
  const start = Math.floor(now / cfg.every) * cfg.every;
  return { start, end: start + cfg.every, open_until: start + cfg.max, open: now < start + cfg.max };
}

const ceilingOf = (w, start, cfg) => {
  const reset = Date.parse(w.resets_at ?? '');
  const hard = 100 - w.reserve;
  if (!Number.isFinite(reset) || reset <= start + cfg.every) return hard;
  return Math.round((w.used_percent + (hard - w.used_percent) / Math.max(1, Math.ceil((reset - start) / cfg.every))) * 100) / 100;
};

export function admitPacing({ items, limits, env = process.env, record = true }) {
  const now = env.ROADCTL_NOW ? Date.parse(env.ROADCTL_NOW) : Date.now();
  const cfg = pacingConfig(env);
  const l3 = items.filter((i) => i.kind === 'START' && i.basis === 'mandate');
  if (!cfg) return { items: items.filter((i) => !l3.includes(i)), shift: null, status: l3.length ? 'shift pacing is not configured; mandate starts require service.shift_every' : null };
  if (!items.some((i) => CARD_KINDS.has(i.kind))) return { items, shift: null, status: null };
  const s = shiftAt(now, cfg);
  const shift = { start: iso(s.start), open_until: iso(s.open_until), end: iso(s.end), state: s.open ? 'open' : 'closed', reason: s.open ? null : 'outside shift start window', ceilings: [] };
  const close = (reason) => ({ items: items.filter((i) => !CARD_KINDS.has(i.kind)), shift: { ...shift, state: 'closed', reason }, status: `shift ${shift.start} closed: ${reason}` });
  if (!s.open) return close(shift.reason);
  if (limits.state === 'not-applicable' || !limits.evaluation?.windows?.length) return { items, shift, status: `shift ${shift.start} open (no subscription windows)` };
  if (limits.state !== 'allowed') return { items, shift, status: null };
  const lock = acquireLock(`${fileOf(env)}.lock`, { staleMs: 30000, waitMs: 2000, strict: true });
  if (!lock.ok) return close('pacing state busy');
  try {
    const state = read(env);
    const key = `${limits.provider}/${shift.start}`;
    const rec = state.shifts[key] ?? { provider: limits.provider, start: shift.start, open_until: shift.open_until, pace_stops: 0, windows: Object.fromEntries(limits.evaluation.windows.map((w) => [w.name, { start_used: w.used_percent, last_used: w.used_percent, resets_at: w.resets_at, reserve: w.reserve, ceiling: ceilingOf(w, s.start, cfg) }])) };
    for (const w of limits.evaluation.windows) if (rec.windows[w.name]) rec.windows[w.name].last_used = w.used_percent;
    const paced = limits.evaluation.windows.filter((w) => rec.windows[w.name] && w.used_percent >= rec.windows[w.name].ceiling);
    shift.ceilings = Object.entries(rec.windows).map(([name, w]) => ({ name, used_percent: w.last_used, ceiling_percent: w.ceiling, reserve: w.reserve, resets_at: w.resets_at }));
    if (paced.length) { if (record && !rec.pace_stops) rec.pace_stops = 1; shift.state = 'closed'; shift.reason = `pace ceiling reached: ${paced.map((w) => w.name).join(',')}`; }
    state.shifts[key] = rec;
    for (const k of Object.keys(state.shifts)) if (Date.parse(state.shifts[k].start) < now - 8 * 86400000) delete state.shifts[k];
    if (record) write(env, state);
    return shift.state === 'closed' ? { ...close(shift.reason), shift } : { items, shift, status: `shift ${shift.start} open` };
  } finally { lock.release(); }
}

export function pacingDaily(env = process.env, since = Date.now() - 86400000) {
  const rows = Object.values(read(env).shifts).filter((r) => Date.parse(r.start) >= since);
  const now = nowMs(env);
  const worked = new Set();
  let elapsed = 0;
  for (const run of readRuns(env, { includeCardShift: true }).values()) {
    if (!run.card_shift) continue;
    const start = Math.max(since, Date.parse(run.started));
    const end = Math.min(now, run.finished ? Date.parse(run.finished) : Date.parse(run.deadline));
    if (!Number.isFinite(end) || !(end >= start)) continue;
    worked.add(run.card_shift);
    elapsed += end - start;
  }
  if (!rows.length && !worked.size) return null;
  const deltas = {};
  for (const r of rows) for (const [name, w] of Object.entries(r.windows)) deltas[name] = Math.round(((deltas[name] ?? 0) + w.last_used - w.start_used) * 100) / 100;
  return { shifts: worked.size, seconds: Math.round(elapsed / 1000), deltas, pace_stops: rows.reduce((n, r) => n + r.pace_stops, 0) };
}

export default { name: 'pacing', hooks: { 'tick-admit': admitPacing } };
