// The same owner dialog serves native and local clients. RMJ owns all writes and due decisions.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { autonomyOf, compareVersions, main, parseEvery, parseHours, regenerateIfStale, routineRows, routineTemplate, sanitize, setHeader } from '../roadctl.mjs';
import { approvalHash, approvalState, HASH_REQUIRES } from './approval-hash.mjs';
import { withAssignmentLock } from './assignment.mjs';
import { calendarNext, parseCalendar } from './calendar.mjs';
import { unattended } from './owner-gate.mjs';
import { current } from './task-list.mjs';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const help = 'Примеры\n/tasks регулярно будни 20:00 Europe/Moscow | Сверить остатки\n/tasks регулярно 2h | Проверить доску\n/tasks график ID';
const invalid = { text: 'Проверьте время и часовой пояс. ' + help };
const protectedTask = { text: 'Для этого задания нужна проверка в RMJ. Через /tasks можно включать только стандартные проверки без внешней записи.' };

function timing(text, hours) {
  if (!hours && !parseEvery(text).error) return { every: text };
  const value = text.replace(/^будни /i, 'mon-fri ').replace(/^ежедневно /i, 'daily ')
    .replace(/ ([a-zA-Z][\w+./-]*)$/, ' tz=$1');
  const spec = hours ? parseHours(value) : parseCalendar(value);
  if (!spec.tz || spec.error) return null;
  return hours ? { hours: value } : { calendar: value };
}

function describe(h, due) {
  const lines = [[h.every && 'интервал ' + h.every, h.calendar, h.hours && 'окно ' + h.hours, h.once_at].filter(Boolean).map(v => sanitize(v, 120)).join(' · ')];
  if (h.calendar) {
    const spec = parseCalendar(h.calendar);
    if (!spec.error) {
      const first = calendarNext(spec, Date.now());
      const second = first && calendarNext(spec, first);
      const timeZone = spec.tz || Intl.DateTimeFormat().resolvedOptions().timeZone;
      const fmt = new Intl.DateTimeFormat('ru-RU', { timeZone, dateStyle: 'short', timeStyle: 'short' });
      if (first) lines.push('По календарю · ' + [first, second].filter(Boolean).map(t => fmt.format(t)).join(' и ') + ' · ' + timeZone);
    }
  }
  if (due) lines.push('После включения проверка возможна сразу, как только позволят ограничения RMJ.');
  return lines.join('\n');
}

export function previewSchedule(dir, input, config) {
  const m = /^(регулярно|график|время|окно|пауза|включить)(?: (.+))?$/i.exec(input);
  if (!m) return null;
  if (!m[2] || input.length > 240) return { text: help };
  const op = m[1].toLowerCase();
  const board = current(dir);
  const oldCalendar = (compareVersions(board.config.requires ?? '', '0.19.0') ?? -1) < 0;
  const upgrade = { text: 'Для календаря обновите RMJ на всех машинах и укажите requires 0.19.0 или выше на доске.' };
  const profile = (process.env.RMJ_ROUTINE_PROFILE ?? '').trim().split(/\s+/);
  const [agent, model, env] = profile;
  const trusted = profile.length === 3 && profile.every(s => /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]*$/.test(s));
  const active = autonomyOf(board).routines;
  const switchInfo = active ? '' : '\nЗапуски на доске выключены.';
  const preview = (argv, raw, text) => {
    if (unattended(process.env)) return { text: 'Нужно подтверждение владельца в личном диалоге.' };
    const revision = hash([argv, raw, text, board.config, profile, config.behavior, config.machine, config.projects[config.tasksProject]]);
    return { text: text + switchInfo, change: { schedule: input, revision, argv } };
  };
  if (op === 'регулярно') {
    const parts = /^([^|]+?) *\| *([^|]+)$/.exec(m[2]);
    if (!parts) return { text: help };
    const [, when, title] = parts;
    if (title.startsWith('-') || title !== sanitize(title, 120) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(title))
      return { text: 'Нужна одна строка до 120 символов без разметки.' };
    const time = timing(when, false);
    if (!time) return invalid;
    if (time.calendar && oldCalendar) return upgrade;
    const id = 'r-' + hash([title, time]).slice(0, 8);
    if (board.routines.some(r => r.header.id === id || r.header.title?.toLowerCase() === title.toLowerCase()))
      return { text: 'Такое расписание уже есть. Проверьте /tasks расписание.' };
    if (!trusted) return { text: 'Укажите исполнителя в RMJ_ROUTINE_PROFILE при настройке Atlas.' };
    try { routineTemplate(id, title, { agent, model, env, ...time, steps: title }); }
    catch { return { text: 'Проверьте RMJ_ROUTINE_PROFILE.' }; }
    const [field, value] = Object.entries(time)[0];
    return preview(['new', id, title, '--agent', agent, '--model', model, '--env', env, '--' + field, value, '--steps', title], null,
      'Создать выключенным · ' + id + ' · ' + title + '\n' + profile.join(' · ') + '\n' + describe(time, true) + '\nТолько чтение и запись результата на доску. Включение отдельно.');
  }

  const match = /^([a-zA-Z0-9][\w.-]*)(?: (.+))?$/.exec(m[2]);
  if (!match) return { text: help };
  const [, id, value] = match;
  const editing = op === 'время' || op === 'окно';
  if (editing !== Boolean(value)) return { text: help };
  const found = board.routines.filter(r => r.header.id === id);
  if (found.length !== 1) return { text: 'Проверьте номер в /tasks расписание.' };
  const [r] = found;
  const h = r.header;
  const [row] = routineRows({ ...board, routines: [r] });
  const label = id + ' · ' + sanitize(h.title, 120);
  const executor = [h.agent, h.model, h.env].map(s => sanitize(s, 80)).join(' · ');
  if (op === 'график') {
    const history = r.log.flatMap(entry => {
      const result = /^RUN (ok|failed|escalated):/.exec(entry.text);
      return result ? [entry.date + ' · ' + result[1]] : [];
    }).slice(-5);
    return { text: [label, (h.hold ? 'Заблокировано RMJ' : row.enabled ? 'Включено' : 'Выключено') + switchInfo,
      executor, describe(h, !row.enabled && row.due), row.enabled && row.due && 'Срок наступил. Запуск зависит от ограничений RMJ.',
      row.last_run && 'Последний запуск · ' + sanitize(row.last_run, 35),
      ...history, '/tasks время ' + id + (h.calendar ? ' будни 19:30 Europe/Moscow' : ' 3h'),
      '/tasks окно ' + id + ' будни 09:00-21:00 Europe/Moscow', '/tasks ' + (row.enabled ? 'пауза ' : 'включить ') + id].filter(Boolean).join('\n') };
  }
  if (lstatSync(r.file).nlink !== 1 || r.errors.length) return protectedTask;
  const raw = readFileSync(r.file, 'utf8');
  const by = ['--by', 'atlas-owner'];
  if (op === 'пауза') return row.enabled ? preview(['off', id, ...by], raw,
    'Поставить на паузу · ' + label + '\nНовые запуски выключатся. Текущий запуск продолжится.') : { text: 'Уже выключено.' };
  if (h.calendar && oldCalendar) return upgrade;
  if (editing) {
    const time = timing(value, op === 'окно');
    if (!time) return invalid;
    const [field, next] = Object.entries(time)[0];
    if (field !== 'hours' && !h[field]) return { text: 'Сохраните тип расписания. Для смены типа откройте RMJ.' };
    if (h[field] === next) return { text: 'Время не изменилось.' };
    return preview(['edit', id, '--' + field, next, ...by], raw,
      'Изменить · ' + label + '\nБыло · ' + describe(h, false) + '\nСтанет · ' + describe({ ...h, ...time }, !row.last_run) +
      '\nРасписание выключится, прежнее согласование будет снято.');
  }
  if (row.enabled) return { text: h.hold ? 'Блокировку нужно проверить в RMJ.' : 'Уже включено.' };
  if (!active || config.behavior?.level !== 'authorized' || config.behavior.role !== 'employee' ||
      !trusted || env !== config.machine || agent !== h.agent || model !== h.model || env !== h.env)
    return { text: 'Проверьте разрешение на фоновые запуски, машину и профиль исполнителя в Atlas и RMJ.' };
  if ((compareVersions(board.config.requires ?? '', HASH_REQUIRES) ?? -1) < 0 ||
      (h.calendar && !parseCalendar(h.calendar).tz) || (h.hours && !parseHours(h.hours).tz) ||
      h.hold || h.fallback_override || h.notify || h.answers_received ||
      row.reasons.some(reason => !['not approved', 'disabled', 'outside hours'].includes(reason)) ||
      ((h.approved || h.approved_hash) && (approvalState(board, { header: h, file: row.file }) !== 'ok' || row.approved.join('+') !== 'read+board')))
    return protectedTask;
  // Compare the entire executable template, including any extra sections, before granting scope.
  let template;
  try { template = routineTemplate(id, h.title, { ...h, steps: h.title }); } catch { return protectedTask; }
  if (h.approved) template = setHeader(template, 'approved', h.approved);
  if (approvalHash(raw) !== approvalHash(template)) return protectedTask;
  return preview(['on', id, ...by, '--scope', 'read+board', '--source', 'atlas-owner'], raw,
    'Включить · ' + label + '\n' + profile.join(' · ') + '\n' + describe(h, row.due) + '\nРазрешить чтение и запись результата на доску. Внешняя запись запрещена.');
}

export async function recordSchedule(dir, change, guard) {
  let saved = false;
  const status = await main(['routine', ...change.argv, '--board', dir], {
    out() {}, err() {},
    withRoutineWrite(target, write) {
      return withAssignmentLock(dir, process.env, () => {
        const fresh = previewSchedule(dir, change.schedule, guard());
        if (target !== dir || fresh?.change?.revision !== change.revision || hash(fresh.change.argv) !== hash(change.argv)) return 1;
        const code = write();
        if (!code) {
          saved = true;
          regenerateIfStale(dir);
        }
        return code;
      }, 0);
    },
  });
  if (!saved) return { text: 'Не сохранено. Проверьте расписание и права, затем запросите новый предпросмотр.' };
  const [op, id] = change.argv;
  return { saved: true, text: id + (op === 'on' ? ' · Включено. Запуск проверяет RMJ.' : ' · Сохранено выключенным.') +
    (status ? ' Проверьте сводку доски.' : '') + '\n/tasks график ' + id };
}
