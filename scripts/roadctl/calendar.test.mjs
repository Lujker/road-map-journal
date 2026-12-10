// P5.11 a5: calendar trigger signals on fake clocks — the slots, missed slots that coalesce into one due, and DST
// (a wall time that does not exist fires when the gap ends; a repeated wall time is one signal, its first occurrence).
// No clock of the machine: every `now` and `last_run` is an argument, and the machine-local path runs in a child process with TZ set,
// the way the `hours` tests do. Run: node --test scripts/roadctl/calendar.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import calendarModule, { CALENDAR_KEY, CALENDAR_MAX_DAYS, calendarNext, calendarSignal, calendarSlotOn, calendarSlotsIn, parseCalendar } from './calendar.mjs';
import { buildRegistry } from './registry.mjs';

const MOD = fileURLToPath(new URL('./calendar.mjs', import.meta.url));
const T = (iso) => Date.parse(iso);
const T0IS = '2026-11-09T16:00:00Z';
const daysOf = (s) => [...parseCalendar(s).days].sort((a, b) => a - b);

test('P5.11 a5: format (parseCalendar) — the days grammar of hours, several slots a day, a zone; errors name the problem', () => {
  assert.deepEqual(daysOf('daily 09:00'), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(daysOf('mon-fri 09:00'), [0, 1, 2, 3, 4]);
  assert.deepEqual(daysOf('fri-mon 09:00'), [0, 4, 5, 6], 'a range wraps over the weekend, like hours');
  assert.deepEqual(daysOf('sat,sun 10:00'), [5, 6]);
  assert.deepEqual(parseCalendar('mon-fri 09:00,14:00 tz=Europe/Moscow').slots, [540, 840]);
  assert.equal(parseCalendar('mon-fri 09:00,14:00 tz=Europe/Moscow').tz, 'Europe/Moscow');
  assert.equal(parseCalendar('daily 08:00').tz, null);
  assert.deepEqual(parseCalendar('daily 14:00,09:00,09:00').slots, [540, 840], 'sorted and without repeats');
  for (const bad of ['', 'mon-fri', 'mon-fri 9:00', 'mon-fri 09:00,14', 'mon-fri 24:00', 'mon-fri 09:60', 'mon-fri 09:00-17:00', 'mon-fri 09:00,14:00 tz=', 'mon-fri 09:00 tz=Nowhere/Land', 'funday 09:00', 'mon-fun 09:00', 'mon,, 09:00', 'daily']) assert.ok(parseCalendar(bad).error, JSON.stringify(bad));
  assert.match(parseCalendar('funday 09:00').error, /bad days/);
  assert.match(parseCalendar('daily 24:00').error, /00:00 to 23:59/);
  assert.match(parseCalendar('daily 09:00 tz=Nowhere/Land').error, /unknown time zone/);
});

test('P5.11 a5: a slot fires once at its local time, on the days it names; a window is (last_run, now]', () => {
  assert.deepEqual(calendarSlotsIn('daily 09:00 tz=Europe/Moscow', T('2026-11-09T00:00:00Z'), T('2026-11-10T23:59:00Z')), [T('2026-11-09T06:00:00Z'), T('2026-11-10T06:00:00Z')], '09:00 in Moscow is 06:00 UTC');
  assert.deepEqual(calendarSlotsIn('mon 09:00 tz=UTC', T('2026-11-03T00:00:00Z'), T('2026-11-09T09:00:00Z')), [T('2026-11-09T09:00:00Z')], 'only the Monday, and the slot at now counts');
  assert.deepEqual(calendarSlotsIn('daily 09:00 tz=UTC', T('2026-11-09T09:00:00Z'), T('2026-11-10T09:00:00Z')), [T('2026-11-10T09:00:00Z')], 'a slot at last_run is consumed, a slot at now is due');
  assert.deepEqual(calendarSlotsIn('daily 09:00 tz=UTC', T('2026-11-09T09:01:00Z'), T('2026-11-10T08:59:00Z')), [], 'a minute after and a minute before: no signal');
  assert.equal(calendarNext('sun 10:00 tz=UTC', T('2026-11-09T00:00:00Z')), T('2026-11-15T10:00:00Z'), 'the next due is the first slot after now, six empty days ahead at most');
  assert.equal(calendarNext('nonsense', T('2026-11-09T00:00:00Z')), null);
});

test('P5.11 a5: missed slots coalesce into one due — the count, the first, the last, the next; after a run the term starts at the completion', () => {
  const spec = 'daily 09:00,14:00 tz=UTC';
  const s = calendarSignal(spec, { lastRun: '2026-11-09T08:00:00Z', now: '2026-11-09T15:00:00Z' });
  assert.deepEqual(s, { due: true, reason: 'missed 2 calendar slots', missed: 2, first_missed_at: '2026-11-09T09:00:00Z', last_missed_at: '2026-11-09T14:00:00Z', next_due_at: '2026-11-10T09:00:00Z' });
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s, 'the answer is JSON-ready for routine list --json and tick');
  const edge = calendarSignal(spec, { lastRun: '2026-11-09T08:00:00Z', now: '2026-11-09T14:00:00Z' });
  assert.equal(edge.missed, 2, 'a slot at exactly now counts, like ms >= last_run + every');
  const one = calendarSignal(spec, { lastRun: '2026-11-09T08:00:00Z', now: '2026-11-09T13:59:00Z' });
  assert.deepEqual(one, { due: true, reason: 'missed 1 calendar slot', missed: 1, first_missed_at: '2026-11-09T09:00:00Z', last_missed_at: '2026-11-09T09:00:00Z', next_due_at: '2026-11-09T14:00:00Z' });
  const consumed = calendarSignal(spec, { lastRun: '2026-11-09T09:05:00Z', now: '2026-11-09T15:00:00Z' });
  assert.deepEqual([consumed.missed, consumed.first_missed_at, consumed.last_missed_at], [1, '2026-11-09T14:00:00Z', '2026-11-09T14:00:00Z'], 'a run five minutes after the slot consumed it; 14:00 is still its own signal');
  assert.deepEqual(calendarSignal(spec, { lastRun: '2026-11-09T14:05:00Z', now: '2026-11-09T16:00:00Z' }), { due: false, reason: null, missed: 0, first_missed_at: null, last_missed_at: null, next_due_at: '2026-11-10T09:00:00Z' }, 'nothing missed: not due, and the next due is named');
  assert.deepEqual(calendarSignal(spec, { lastRun: null, now: '2026-11-09T08:00:00Z' }), { due: true, reason: 'never run', missed: 0, first_missed_at: null, last_missed_at: null, next_due_at: '2026-11-09T09:00:00Z' }, 'never run: due at once, like every, and nothing was missed');
  const early = calendarSignal(spec, { lastRun: '2026-11-09T08:00:00Z', now: '2026-11-09T10:00:00Z' });
  const late = calendarSignal(spec, { lastRun: '2026-11-09T08:00:00Z', now: '2026-11-09T15:00:00Z' });
  assert.ok(early.due && late.due, 'two ticks without a run see the same one obligation due, not one per slot');
});

test('P5.11 a5: DST spring — a wall time that does not exist fires when the gap ends; the days around it are exact', () => {
  const spec = 'daily 02:30 tz=Europe/Berlin';
  assert.deepEqual(calendarSlotOn(spec, 2026, 3, 28, 150), { t: T('2026-03-28T01:30:00Z'), kind: 'exact' });
  assert.deepEqual(calendarSlotOn(spec, 2026, 3, 29, 150), { t: T('2026-03-29T01:00:00Z'), kind: 'gap-end' }, '02:30 does not exist that day: it fires at 03:00 local, the end of the gap');
  assert.deepEqual(calendarSlotOn(spec, 2026, 3, 30, 150), { t: T('2026-03-30T00:30:00Z'), kind: 'exact' }, 'the next day the wall time is exact again');
  assert.deepEqual(calendarSlotOn('daily 04:00 tz=Europe/Berlin', 2026, 3, 29, 240), { t: T('2026-03-29T02:00:00Z'), kind: 'exact' }, 'a slot after the gap is exact on the gap day itself');
  assert.deepEqual(calendarSlotsIn('daily 02:30,04:00 tz=Europe/Berlin', T('2026-03-29T00:00:00Z'), T('2026-03-29T23:00:00Z')), [T('2026-03-29T01:00:00Z'), T('2026-03-29T02:00:00Z')], 'both signals, in the order they fire');
});

test('P5.11 a5: DST autumn — a repeated wall time is one signal at its first occurrence (north and south)', () => {
  const spec = 'daily 02:30 tz=Europe/Berlin';
  assert.deepEqual(calendarSlotOn(spec, 2026, 10, 25, 150), { t: T('2026-10-25T00:30:00Z'), kind: 'repeated-first' });
  assert.deepEqual(calendarSlotsIn(spec, T('2026-10-25T00:00:00Z'), T('2026-10-25T23:00:00Z')), [T('2026-10-25T00:30:00Z')], 'one signal, not two: the second occurrence is not a slot');
  assert.deepEqual(calendarSlotOn('daily 02:30 tz=Australia/Sydney', 2026, 4, 5, 150), { t: T('2026-04-04T15:30:00Z'), kind: 'repeated-first' }, 'southern autumn repeats too: first occurrence wins');
  assert.deepEqual(calendarSlotOn('daily 02:30 tz=Australia/Sydney', 2026, 10, 4, 150), { t: T('2026-10-03T16:00:00Z'), kind: 'gap-end' }, 'southern spring skips 02:30 as well');
});

test('P5.11 a5: a missed gap slot coalesces with the exact slots around it into one due', () => {
  const s = calendarSignal('daily 02:30 tz=Europe/Berlin', { lastRun: '2026-03-27T01:30:00Z', now: '2026-03-30T10:00:00Z' });
  assert.deepEqual([s.due, s.missed, s.reason], [true, 3, 'missed 3 calendar slots'], 'Saturday exact, the gap day at the gap end, Monday exact: one obligation');
  assert.deepEqual([s.first_missed_at, s.last_missed_at, s.next_due_at], ['2026-03-28T01:30:00Z', '2026-03-30T00:30:00Z', '2026-03-31T00:30:00Z']);
});

test('P5.11 a5: a window wider than the coalescing cap says so; the obligation is due either way', () => {
  const day = 86400000;
  const now = T('2026-12-10T09:00:00Z');
  const exact = calendarSignal('daily 09:00 tz=UTC', { lastRun: now - CALENDAR_MAX_DAYS * day, now });
  assert.deepEqual([exact.capped, exact.missed], [undefined, CALENDAR_MAX_DAYS], 'a window of exactly the cap: counted whole, not marked');
  assert.equal(exact.first_missed_at, '2025-12-06T09:00:00Z');
  const wide = calendarSignal('daily 09:00 tz=UTC', { lastRun: now - (CALENDAR_MAX_DAYS + 1) * day, now });
  assert.deepEqual([wide.due, wide.capped, wide.missed], [true, true, CALENDAR_MAX_DAYS], 'one day more: the count is of the last cap days only');
  assert.equal(wide.first_missed_at, null, 'the true first missed slot is older than the window: not claimed');
  assert.equal(wide.last_missed_at, '2026-12-10T09:00:00Z');
});

test('P5.11 a5: inputs that cannot be read give { error, due: false } — lint and the caller can name them', () => {
  assert.ok(calendarSignal('nonsense', { lastRun: null, now: T0IS }).error && calendarSignal('nonsense', { lastRun: null, now: T0IS }).due === false);
  assert.match(calendarSignal('daily 09:00', { lastRun: '2026-11-09', now: T0IS }).error, /last_run/);
  assert.match(calendarSignal('daily 09:00', { lastRun: '2026-99-99T09:00:00Z', now: T0IS }).error, /last_run/);
  assert.match(calendarSignal('daily 09:00', { lastRun: null, now: 'soon' }).error, /now/);
  assert.deepEqual(calendarSignal('daily 09:00', { lastRun: '2026-11-09T09:00Z', now: T0IS }).missed, 0, 'the shape of last_run, with and without seconds');
});

test('P5.11 a5: without tz the local time of the machine counts — TZ drives a child process, like the hours tests', () => {
  const child = `
    const { pathToFileURL } = await import('node:url');
    const mod = await import(pathToFileURL(process.argv[1]).href);
    process.stdout.write(JSON.stringify(mod.calendarSignal(process.argv[2], { lastRun: process.argv[3], now: process.argv[4] })));
  `;
  const run = (TZ) => spawnSync(process.execPath, ['--input-type=module', '-e', child, MOD, 'daily 09:00', '2026-11-09T09:00:00Z', '2026-11-10T08:30:00Z'], { encoding: 'utf8', env: { TZ, PATH: process.env.PATH ?? '' } });
  assert.deepEqual(JSON.parse(run('UTC').stdout), { due: false, reason: null, missed: 0, first_missed_at: null, last_missed_at: null, next_due_at: '2026-11-10T09:00:00Z' }, '09:00 UTC has not come round again');
  assert.deepEqual(JSON.parse(run('Asia/Tokyo').stdout), { due: true, reason: 'missed 1 calendar slot', missed: 1, first_missed_at: '2026-11-10T00:00:00Z', last_missed_at: '2026-11-10T00:00:00Z', next_due_at: '2026-11-11T00:00:00Z' }, '09:00 in Tokyo is 00:00 UTC: it passed while last_run stood');
});

test('P5.11 a5: the module is connectable — the registry takes it as a roadctl module that declares the routine key', () => {
  assert.equal(calendarModule.name, 'calendar');
  assert.deepEqual(calendarModule.routineKeys, [CALENDAR_KEY]);
  const one = buildRegistry([calendarModule], {});
  assert.deepEqual(one.modules, ['calendar']);
  assert.ok(one.routineKeys.has('calendar'), 'index.mjs adds the module and lint knows the calendar key of a routine header');
  assert.throws(() => buildRegistry([calendarModule, calendarModule], {}), /duplicate module name/, 'a second registration stops roadctl instead of changing old behaviour');
});
