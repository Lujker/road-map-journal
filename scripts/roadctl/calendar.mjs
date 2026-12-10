// P5.11 a5: calendar trigger signals for routines (obligations): the slots, the coalescing of missed slots, and DST.
//
// A routine header may carry a `calendar` key next to `every`:
//
//   calendar: <days> <HH:MM>[,<HH:MM>...][ tz=<IANA zone>]
//
// `<days>` uses the grammar of `hours` (`daily`, `mon`..`sun`, ranges like `mon-fri` that wrap over the weekend, comma lists); the times
// are local moments when the obligation becomes due, on the days named, in `tz` or the local time of the machine that runs roadctl.
// `hours` keeps its own meaning and stays a gate on top: a signal makes the obligation due, every gate (enabled, approval, HOLD, pause,
// hours, limits) still has to pass before a run.
//
// Chosen behaviour, documented and tested (the plan line of the card: "Calendar slots explicitly define DST/non-existent/repeated local
// time; missed slots coalesce by a documented rule"):
// - A slot fires once at the earliest instant whose local wall time equals it. When the wall time repeats (autumn, the clock is set back),
//   the first occurrence counts and the slot is one signal, not two (`kind: 'repeated-first'`).
// - A wall time that does not exist (spring, the clock jumps over it) fires at the first instant whose local clock has reached or passed
//   it — the moment the gap ends (`kind: 'gap-end'`); on the neighbouring days the same slot is exact again (`kind: 'exact'`).
// - Missed slots coalesce: every slot instant in `(last_run, now]` makes the obligation due once. The signal reports the count, the first
//   and the last missed instant (`missed`, `first_missed_at`, `last_missed_at`); `next_due_at` is the first slot after `now`. After a run,
//   `last_run` is the recorded completion time, so a slot that passed during the run is consumed — the rule of the missed intervals
//   (docs/roadctl.md): offer the routine once, never queue a run per missed slot.
// - A routine without `last_run` is due at once, like `every` (`reason: 'never run'`, nothing was missed).
// - A window wider than CALENDAR_MAX_DAYS days counts only its last CALENDAR_MAX_DAYS days and says so (`capped: true`): the obligation
//   is due either way, only the count and the first missed instant are about that window.
//
// Node standard library only, no side effects at import, no clock of the machine: `now` and `lastRun` are arguments (ms, or an ISO-8601
// UTC time in the shape of `last_run`); the default `now` is nowMs() of the shared store (ROADCTL_NOW fixes it, as everywhere).
// Modules do not import roadctl.mjs. Run: node --test scripts/roadctl/calendar.test.mjs
import { nowMs } from './run-store.mjs';

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/; // the shape of a routine `last_run`
export const CALENDAR_KEY = 'calendar'; // the routine header key this module declares (routineKeys of the default export)
export const CALENDAR_MAX_DAYS = 370; // the coalescing window: count and first missed instant look at most this many days back
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const CALENDAR_USAGE = 'calendar must be like "daily 09:00", "mon-fri 09:00,14:00" or "sat,sun 10:00 tz=Europe/Moscow"';
const clean = (s, n = 40) => String(s ?? '').replace(/[\u0000-\u001f\u007f`<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n); // like roadctl's sanitize

export function parseCalendar(s) {
  const m = String(s ?? '').trim().replace(/\s+/g, ' ').match(/^(\S+) ((?:\d{2}:\d{2})(?:,\d{2}:\d{2})*)(?: tz=(\S+))?$/);
  if (!m) return { error: CALENDAR_USAGE };
  const days = new Set();
  const spec = m[1].toLowerCase();
  if (spec === 'daily') WEEKDAYS.forEach((_, i) => days.add(i));
  else {
    for (const part of spec.split(',')) {
      const r = part.match(/^([a-z]{3})(?:-([a-z]{3}))?$/);
      const a = r ? WEEKDAYS.indexOf(r[1]) : -1;
      const b = r ? (r[2] ? WEEKDAYS.indexOf(r[2]) : a) : -1;
      if (a < 0 || b < 0) return { error: `bad days ${clean(m[1])}; use daily, mon..sun, ranges like mon-fri, or a comma list` };
      for (let d = a; ; d = (d + 1) % 7) {
        days.add(d);
        if (d === b) break;
      }
    }
  }
  const slots = [...new Set(m[2].split(',').map((t) => {
    const p = t.match(/^(\d{2}):(\d{2})$/);
    return p && Number(p[1]) <= 23 && Number(p[2]) <= 59 ? Number(p[1]) * 60 + Number(p[2]) : null;
  }))].sort((x, y) => x - y);
  if (slots.some((x) => x === null) || !slots.length) return { error: 'calendar: times are 00:00 to 23:59 (24:00 is 00:00 of the next day)' };
  const tz = m[3] ?? null;
  if (tz) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
    } catch {
      return { error: `calendar: unknown time zone ${clean(tz)} (an IANA name like Europe/Moscow)` };
    }
  }
  return { days, slots, tz };
}

/** Local wall time at `t` in the zone (the machine's local time without one): { y, m, d, min }. */
function wallAt(tz, t) {
  if (!tz) {
    const d = new Date(t);
    return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate(), min: d.getHours() * 60 + d.getMinutes() };
  }
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), min: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

/** Offset of the zone at `t` in minutes east of UTC. */
function zoneOffset(tz, t) {
  if (!tz) return -new Date(t).getTimezoneOffset();
  const w = wallAt(tz, t);
  return Math.round((Date.UTC(w.y, w.m - 1, w.d, Math.floor(w.min / 60), w.min % 60) - t) / 60000);
}

/** `spec` as parseCalendar gives it, when a caller passes an already parsed spec (a string is parsed again). */
const asParsed = (spec) => (spec && typeof spec === 'object' && spec.days ? spec : parseCalendar(spec));

/** The instant one slot fires at on the local date `y-m-d`, with the DST reason. The rule of the header comment: the earliest instant
 *  whose wall time equals the slot; a wall time that does not exist fires at the first instant whose clock has reached it (the gap end). */
export function calendarSlotOn(spec, y, m, d, min) {
  const p = asParsed(spec);
  if (p.error) return { error: p.error };
  const t0 = Date.UTC(y, m - 1, d, Math.floor(min / 60), min % 60); // the wall time read as if it were UTC
  const offs = [...new Set([-48, -24, 0, 24, 48].map((h) => zoneOffset(p.tz, t0 + h * 3600000)))]; // the offsets of the days around it: one transition at most
  const sameWall = (t) => {
    const w = wallAt(p.tz, t);
    return w.y === y && w.m === m && w.d === d && w.min === min;
  };
  const hits = offs.map((o) => t0 - o * 60000).filter(sameWall).sort((a, b) => a - b);
  if (hits.length) return { t: hits[0], kind: hits.length > 1 ? 'repeated-first' : 'exact' };
  const after = (t) => {
    const w = wallAt(p.tz, t);
    return Date.UTC(w.y, w.m - 1, w.d) > Date.UTC(y, m - 1, d) || (Date.UTC(w.y, w.m - 1, w.d) === Date.UTC(y, m - 1, d) && w.min >= min);
  };
  let a = t0 - (Math.max(...offs) + 360) * 60000; // after(a) is false: before the gap or on the day before
  let b = t0 - (Math.min(...offs) - 360) * 60000; // after(b) is true: the gap is over
  while (b - a > 1) {
    const mid = Math.floor((a + b) / 2);
    if (after(mid)) b = mid; else a = mid;
  }
  return { t: b, kind: 'gap-end' };
}

/** Local day of week (0 = Monday) of the calendar date `y-m-d`; the weekday of a slot belongs to its local date. */
const weekdayOf = (y, m, d) => (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;

/** Slot instants of `spec` in `(fromMs, toMs]`, ascending, one per slot and day (a repeated wall time is one signal).
 *  A window wider than CALENDAR_MAX_DAYS days looks only at its last CALENDAR_MAX_DAYS days (`calendarSignal` reports that as `capped`). */
export function calendarSlotsIn(spec, fromMs, toMs) {
  const p = asParsed(spec);
  if (p.error) return [];
  const startOf = (t) => {
    const w = wallAt(p.tz, t);
    return Date.UTC(w.y, w.m - 1, w.d);
  };
  let day = startOf(fromMs);
  const lastDay = startOf(toMs);
  const minDay = Math.max(day, lastDay - (CALENDAR_MAX_DAYS - 1) * 86400000); // at most CALENDAR_MAX_DAYS local dates are scanned
  const out = [];
  for (; day <= lastDay; day += 86400000) {
    if (day < minDay) continue;
    const dt = new Date(day);
    const [y, m, d] = [dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()];
    if (!p.days.has(weekdayOf(y, m, d))) continue;
    for (const min of p.slots) {
      const s = calendarSlotOn(p, y, m, d, min);
      if (!s.error && s.t > fromMs && s.t <= toMs) out.push(s.t);
    }
  }
  return out.sort((a, b) => a - b);
}

/** The first slot instant strictly after `fromMs`; null for a spec that does not parse. The next slot is at most nine days ahead
 *  (six is the widest gap between two named days, and a gap or a repeated wall time shifts a slot by an hour at most). */
export function calendarNext(spec, fromMs) {
  const p = asParsed(spec);
  if (p.error) return null;
  const to = fromMs + 9 * 86400000;
  const slots = calendarSlotsIn(p, fromMs, to);
  return slots.length ? slots[0] : null;
}

const toMs = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && ISO_RE.test(v) && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
const isoAt = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** The calendar signal of one routine: does a slot make the obligation due now, and what would `routine next` say about it.
 *  `lastRun` is the routine's `last_run` (the recorded completion time; null or '' when it never ran), `now` defaults to the shared clock.
 *  The answer is JSON-ready: { due, reason, missed, first_missed_at, last_missed_at, next_due_at, capped? } or { error, due: false }. */
export function calendarSignal(spec, { lastRun = null, now = nowMs() } = {}) {
  const p = parseCalendar(spec);
  if (p.error) return { error: p.error, due: false };
  const nowT = toMs(now);
  if (nowT === null) return { error: 'now must be a ms number or an ISO-8601 UTC time', due: false };
  const last = lastRun === null || lastRun === undefined || lastRun === '' ? null : toMs(lastRun);
  if (last === null && lastRun !== null && lastRun !== undefined && lastRun !== '') return { error: 'last_run must be an ISO-8601 UTC time like 2026-11-11T09:30:00Z', due: false };
  if (last === null) return { due: true, reason: 'never run', missed: 0, first_missed_at: null, last_missed_at: null, next_due_at: isoAt(calendarNext(p, nowT)) };
  const slots = calendarSlotsIn(p, last, nowT);
  if (!slots.length) return { due: false, reason: null, missed: 0, first_missed_at: null, last_missed_at: null, next_due_at: isoAt(calendarNext(p, nowT)) };
  const capped = nowT - last > CALENDAR_MAX_DAYS * 86400000;
  return { due: true, reason: `missed ${slots.length} calendar slot${slots.length === 1 ? '' : 's'}`, missed: slots.length, first_missed_at: capped ? null : isoAt(slots[0]), last_missed_at: isoAt(slots[slots.length - 1]), next_due_at: isoAt(calendarNext(p, nowT)), ...(capped ? { capped: true } : {}) };
}

export default { name: 'calendar', routineKeys: [CALENDAR_KEY] }; // register in index.mjs: lint then knows the `calendar` key of a routine header
