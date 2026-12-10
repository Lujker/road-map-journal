// `roadctl digest` (P5.13): the text the owner gets about unattended runs, printed by a command that needs no model, so a scheduler can forward it
// (a Hermes `no_agent` job, cron, anything that sends the output to a chat). roadctl itself sends nothing. Empty output means silence.
//
//   roadctl digest [--since-state NAME] [--dry-run] [--all] [--json]   what is new since the last digest of this state name: problems and questions
//   roadctl digest --daily [--all] [--json]                             the overview: a line per routine (overdue ones included), this machine's
//                                                                       crashed and skipped runs, the owner's commands of the last 24 hours
//
// Sources: the Log lines of the routines and the REPORT lines of the cards of the boards (git, so a run on another machine arrives after `pull`),
// and the local run ledger for what never reaches a board (crashed, timeout, aborted, skipped, the duty orchestrator's `run done`).
// Delivery state (what was already shown, which problem keys are open) is local: `digest.state.json` in the state directory, moved only after the text
// was printed (a delivery that fails afterwards loses the message: the daily overview is the safety net). Policy per routine: header `notify`.
import crypto from 'node:crypto';
import { ownerItems } from './owner-questions.mjs';
import fs from 'node:fs';
import { serveLiveness } from './serve.mjs';
import path from 'node:path';
import { changedAfterApproval, readMandate } from './mandate.mjs';
import { bridgeSetting } from './owner-gate.mjs';
import { readPause, pauseLine } from './pause.mjs';
import { pacingDaily } from './pacing.mjs';
import { parseRunTrailer } from './run-ledger.mjs';
import { LOCK_STALE_MS, acquireLock } from './state.mjs';
import { cleanText, hostName, isoAt, nowMs, readJsonl, readRuns, stateDir } from './run-store.mjs';
import { parseLogText, renderSummary, wordsFor } from './run-summary.mjs';

export const NOTIFY = ['problems', 'always', 'never'];
export const DEFAULT_STATE_NAME = 'default';
const FIRST_USE_MS = 2 * 864e5; // a state name used for the first time reports only what happened in the last two days; older lines are marked seen
const OLD_MS = 30 * 864e5; // a run older than this is never reported (the same 30 days as the local details)
const SEEN_KEEP_MS = 60 * 864e5;
const DAY_MS = 864e5;
const MAX_CHARS = 3500; // one message must fit a chat (the smallest common limit is 4096 characters)
const NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;
const BAD = new Set(['crashed', 'timeout', 'aborted']); // outcomes that only the local ledger knows

const stateFile = (env) => path.join(stateDir(env), 'digest.state.json');
export const digestStateFile = stateFile; // seam (P5.28): the state-directory test compares it with the other modules
export const ownerCommandsFile = (env) => path.join(stateDir(env), 'owner-commands.jsonl');

// ---------------------------------------------------------------- the delivery state

function readState(env) {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(env), 'utf8'));
    if (s && typeof s === 'object' && s.names && typeof s.names === 'object') return { v: 1, names: s.names };
  } catch {
    /* missing or broken: a state name then starts again (first use) */
  }
  return { v: 1, names: {} };
}

// A digest receipt records printed output, not external channel acknowledgement.
export function pendingDelivery(events, env, consumer) {
  const seen = readState(env).names[consumer]?.seen ?? {};
  return events.filter(event => seen[event.sig] === undefined).map(event => ({ id: event.sig, target: event.id, kind: event.kind, at: new Date(event.time).toISOString() }));
}

function writeState(env, state) {
  const file = stateFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`);
  fs.renameSync(tmp, file);
}

/** One digest at a time per machine: two schedulers must not both print (and so both deliver) the same event. { ok, release }. seam (P5.28): the lock is state.mjs `acquireLock` (stale after 60 s, no waiting). */
function lockDigest(env) {
  const l = acquireLock(`${stateFile(env)}.lock`, { staleMs: LOCK_STALE_MS.digest, strict: true, content: String(process.pid) });
  if (l.ok) return { ok: true, release: () => l.release() };
  return { ok: false, reason: l.reason === 'held' ? 'another digest is running' : `the state directory cannot be used (${l.reason})` };
}

// ---------------------------------------------------------------- events

const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 10);
const projectOf = (board) => String(board.project).split(/[\\/]/).filter(Boolean).pop();
const dayMs = (d) => Date.parse(`${d}T12:00:00Z`); // the Log has a date only: noon is the best guess

/** All finished runs and reports the boards tell about, as events: { sig, kind, project, id, outcome, agent, run_id, host, duration_s, fields, time, policy, language }. */
export function boardEvents(board, env) {
  const project = projectOf(board);
  const language = board.config?.language;
  const events = [];
  for (const r of board.routines ?? []) {
    const id = r.header.id;
    if (!id) continue;
    const policy = NOTIFY.includes(r.header.notify) ? r.header.notify : 'problems';
    const last = Date.parse(r.header.last_run ?? '');
    const runs = r.log.map((l) => ({ l, m: /^RUN (ok|escalated|failed): (.*)$/s.exec(l.text) })).filter((x) => x.m);
    runs.forEach(({ l, m }, i) => {
      const tr = parseRunTrailer(m[2]);
      const parsed = parseLogText(tr ? tr.text : m[2]);
      const lastOne = i === runs.length - 1 && Number.isFinite(last) && l.date === isoAt(last).slice(0, 10);
      events.push({ sig: `${project}/${id}|${tr?.run_id ?? `h-${hash(`${l.date}|${l.author}|${m[2]}`)}`}`, kind: 'routine', project, id, outcome: m[1], agent: l.author, run_id: tr?.run_id ?? null, host: tr?.host ?? null, duration_s: tr?.duration_s ?? null, fields: parsed.fields, time: lastOne ? last : dayMs(l.date), date: l.date, policy, language });
    });
  }
  for (const c of board.cards ?? []) {
    const id = c.header?.id;
    if (!id) continue;
    for (const l of c.log ?? []) {
      const m = /^REPORT: (.*)$/s.exec(l.text);
      if (!m) continue;
      const tr = parseRunTrailer(m[1]);
      const parsed = parseLogText(tr ? tr.text : m[1]);
      events.push({ sig: `${project}/${id}|${tr?.run_id ?? `h-${hash(`${l.date}|${l.author}|${m[1]}`)}`}`, kind: 'task', project, id, outcome: 'ok', agent: l.author, run_id: tr?.run_id ?? null, host: tr?.host ?? null, duration_s: tr?.duration_s ?? null, fields: parsed.fields, time: dayMs(l.date), date: l.date, policy: 'problems', language });
    }
  }
  return events;
}

/**
 * Reasons a module marked `immediate` (P5.15: a routine changed after approval), per routine: Map id -> { row, policy, language, problems: [{ module, text, episode }] }.
 * The episode tells a new problem from the one already told: the reason, the approval line, the hash and `approval_id` (new with every `routine on`, not taken from the
 * Log, which is trimmed), so an approval that changed nothing visible still starts a new episode. A routine approved before `approval_id` existed has none: the rest is used.
 * P5.44 a3: the exception is a HOLD of outcome-policy — its episode is the hold itself (`hold_id`), so a new `routine on` on a held routine says nothing new.
 */
function moduleProblems(board, api, now) {
  const out = new Map();
  for (const row of api.routineRows(board, now)) {
    if (!row.id) continue;
    const r = (board.routines ?? []).find((x) => x.header.id === row.id);
    const episode = (m) => m.module === 'outcome-policy'
      ? hash(`outcome-policy|${r?.header.hold_id ?? r?.header.hold ?? ''}|${m.text}`)
      : hash(`${m.text}|${r?.header.approved ?? ''}|${r?.header.approved_hash ?? ''}|${r?.header.approval_id ?? ''}|${r?.header.hold_id ?? ''}`);
    const problems = (row.module_reasons ?? []).filter((m) => m.immediate).map((m) => ({ module: m.module, text: m.text, episode: episode(m) }));
    out.set(row.id, { row, policy: NOTIFY.includes(r?.header.notify) ? r.header.notify : 'problems', language: board.config?.language, problems });
  }
  return out;
}

/** The runs only this machine knows (crashed, timeout, aborted; the orchestrator's own summaries; skipped streaks). */
function localEvents(env, policies, languages) {
  const out = [];
  for (const r of readRuns(env).values()) {
    const time = Date.parse(r.finished ?? r.started ?? '');
    if (!Number.isFinite(time) || r.outcome === 'started') continue;
    const target = `${r.project ?? '-'}/${r.id}`;
    const skipped = r.outcome === 'skipped';
    if (!skipped && !BAD.has(r.outcome) && r.kind !== 'orchestrator') continue; // the board's Log line tells these
    out.push({ sig: `local|${r.run_id}`, kind: r.kind, project: r.project, id: r.id, outcome: r.outcome, reason: r.reason, count: r.count, agent: r.agent, run_id: r.run_id, host: r.host, duration_s: r.duration_s, fields: { did: r.did, decisions: r.decisions, problems: r.problems, needs_owner: r.needs_owner, not_checked: r.not_checked }, time, local: true, policy: r.kind === 'routine' ? policies.get(target) ?? 'problems' : 'problems', language: languages.get(r.project) });
  }
  return out;
}

const keyOf = (s) => `${hash(String(s).toLowerCase())}`;

/** The open-problem keys of an event: the agent's problems, the outcome when it is not ok, a question for the owner. Map key -> { kind, text }. */
function keysOf(ev) {
  const m = new Map();
  if (ev.outcome === 'skipped') return m;
  for (const p of ev.fields.problems ?? []) m.set(p.key, { kind: p.kind, text: p.text });
  if (ev.outcome !== 'ok') m.set(ev.outcome, { kind: 'outcome', text: ev.outcome });
  if (ev.fields.needs_owner) m.set(`ask:${keyOf(ev.fields.needs_owner)}`, { kind: 'ask', text: ev.fields.needs_owner });
  return m;
}

// ---------------------------------------------------------------- the owner's commands (written by the audit of P5.3; read here)

/** Lines of owner-commands.jsonl: { time (ISO), command, target, by, outcome }. A missing file is no commands. */
export function readOwnerCommands(env, sinceMs, untilMs) {
  return readJsonl(ownerCommandsFile(env)).filter((r) => typeof r.command === 'string' && Number.isFinite(Date.parse(r.time)) && Date.parse(r.time) >= sinceMs && Date.parse(r.time) <= untilMs);
}

/** What owner commands left in git, which every machine shares: approve and auto (the card's `approved`), done (`accepted`), routine on and off (its Log), mandate approve. Dated, no time: from `sinceDay` on. */
function gitOwnerCommands(boards, api, sinceDay) {
  const out = [];
  const dated = (s) => { const [by, date] = String(s ?? '').split(',').map((x) => x.trim()); return /^\d{4}-\d\d-\d\d$/.test(date ?? '') && date >= sinceDay ? by : null; };
  for (const b of boards) {
    for (const c of b.cards ?? []) {
      for (const [key, command] of [['approved', 'approve'], ['accepted', 'done']]) {
        const by = dated(c.header[key]);
        if (by !== null && c.header.id) out.push({ command, target: c.header.id, by, outcome: 'ok' });
      }
    }
    for (const r of b.routines ?? []) for (const l of r.log ?? []) if (/^(ON|OFF)\b/.test(l.text) && l.date >= sinceDay && r.header.id) out.push({ command: `routine ${l.text.slice(0, 3).trim().toLowerCase()}`, target: r.header.id, by: l.author, outcome: 'ok' });
    const milestones = path.join(b.dir, 'milestones');
    if (fs.existsSync(milestones)) for (const file of fs.readdirSync(milestones).filter((f) => f.endsWith('.md'))) {
      const milestone = api.parseCard(path.join(milestones, file));
      for (const l of milestone.log ?? []) if (/^MILESTONE (CONTINUE|MOVE|DONE|RETURN)\b/.test(l.text) && l.date >= sinceDay) out.push({ command: `milestone ${l.text.split(' ')[1].toLowerCase()}`, target: file.slice(0, -3), by: l.author, outcome: 'ok' });
    }
    const m = readMandate(b, api);
    if (m?.approved && dated(`${m.approved.by}, ${m.approved.date}`) !== null) out.push({ command: 'mandate approve', target: projectOf(b), by: m.approved.by, outcome: 'ok' });
  }
  return out;
}

const DAILY = {
  en: { head: 'roadctl daily overview', ago: 'ago', every: 'every', overdue: 'OVERDUE', last: 'last run', never: 'never run', blocked: 'not running', off: 'routines are switched off (board switch)', machine: 'this machine, last 24h', crashed: 'crashed', skipped: 'skipped', owner: 'owner commands, last 24h', more: 'more', tasks: 'tasks reported, last 24h', none: 'no enabled routines', orch: 'orchestrator', by: 'by' },
  ru: { head: 'суточная сводка roadctl', ago: 'назад', every: 'каждые', overdue: 'ПРОСРОЧЕНА', last: 'последний запуск', never: 'ещё не запускалась', blocked: 'не запускается', off: 'рутины выключены (переключатель доски)', machine: 'эта машина, 24 ч', crashed: 'оборвано', skipped: 'пропущено', owner: 'команды владельца за 24 ч', more: 'ещё', tasks: 'отчёты по поручениям за 24 ч', none: 'нет включённых рутин', orch: 'оркестратор', by: 'от' },
};
const dailyWords = (language) => (String(language ?? '').toLowerCase().startsWith('ru') ? DAILY.ru : DAILY.en);
const ageText = (ms) => (ms < 90 * 60e3 ? `${Math.max(0, Math.round(ms / 60e3))}m` : ms < 48 * 3600e3 ? `${Math.round(ms / 3600e3)}h` : `${Math.round(ms / DAY_MS)}d`);
const everyMs = (every) => {
  const m = /^(\d+)(m|h|d)$/.exec(String(every ?? ''));
  return m ? Number(m[1]) * { m: 60e3, h: 3600e3, d: DAY_MS }[m[2]] : NaN;
};
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// ---------------------------------------------------------------- the command

export function loadBoards(flags, env, api, warn) {
  const dirs = flags.all ? api.knownBoards(env).map((b) => b.dir) : [api.findBoard(process.cwd(), typeof flags.board === 'string' ? flags.board : undefined, env)];
  if (!flags.all && !dirs[0]) throw new Error('no board found; run inside the project or use --board DIR / --project NAME / --all');
  if (flags.all && !api.hasBoardSources(env)) throw new Error('no workspace found; set ROADCTL_WORKSPACE, use --workspace DIR or add a board with roadctl boards add');
  const out = [];
  for (const dir of dirs) {
    try {
      out.push(api.loadBoard(dir));
    } catch (e) {
      warn(`roadctl digest: warning: board ${cleanText(dir, 80)} not read: ${cleanText(e.message, 120)}`);
    }
  }
  return out;
}

const DIGEST_USAGE = 'usage: roadctl digest [--since-state NAME] [--dry-run] [--all] [--json]   |   roadctl digest --daily [--all] [--json]';

function digestCommand({ flags, args, out, env, api }) {
  if (args.length > 1) throw new Error(DIGEST_USAGE);
  const name = flags['since-state'] === undefined ? DEFAULT_STATE_NAME : flags['since-state'];
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`${DIGEST_USAGE}; the state name is letters, digits and . _ - (up to 40)`);
  const warn = (s) => process.stderr.write(`${s}\n`);
  const now = nowMs(env);
  const boards = loadBoards(flags, env, api, warn);
  const language = boards[0]?.config?.language;
  const refused = new Map(boards.map((b) => [projectOf(b), api.boardRequires(b.config)]).filter(([, why]) => why));
  const usable = boards.filter((b) => !refused.has(projectOf(b)));
  const result = flags.daily ? daily({ boards: usable, refused, env, api, now, language, name }) : immediate({ boards: usable, refused, env, api, now, name, dry: Boolean(flags['dry-run']), warn });
  if (flags.json) out(JSON.stringify({ mode: flags.daily ? 'daily' : 'immediate', state: flags.daily ? null : name, ...result.json, text: result.lines.join('\n') }, null, 2));
  else for (const l of result.lines) out(l);
  result.commit?.(); // the delivery state moves after the text is printed
}

// ---------------------------------------------------------------- immediate: problems and questions, each told once

function immediate({ boards, refused, env, api, now, name, dry, warn }) {
  const lock = dry ? { ok: true, release() {} } : lockDigest(env);
  if (!lock.ok) {
    warn(`roadctl digest: ${lock.reason}; nothing printed, nothing marked`);
    return { lines: [], json: { events: [], resolved: [] }, commit() {} };
  }
  try {
    const state = readState(env);
    const mine = state.names[name] ?? { seen: {}, active: {}, started: null };
    const first = !state.names[name];
    const policies = new Map();
    const languages = new Map();
    const unpublished = new Map();
    for (const b of boards) {
      languages.set(projectOf(b), b.config?.language);
      for (const r of b.routines ?? []) if (r.header.id) policies.set(`${projectOf(b)}/${r.header.id}`, NOTIFY.includes(r.header.notify) ? r.header.notify : 'problems');
    }
    const host = hostName(env);
    const events = [...boards.flatMap((b) => boardEvents(b, env)), ...localEvents(env, policies, languages)].sort((a, b) => a.time - b.time);
    const known = new Set(events.filter((e) => e.run_id && !e.local).map((e) => e.run_id));
    const blocks = [];
    const shown = [];
    const resolvedAll = [];
    const marks = [];
    const active = structuredClone(mine.active);
    let size = 0;
    let cut = 0;
    const push = (lines, sig) => {
      const text = lines.join('\n');
      if (size + text.length + 1 > MAX_CHARS && blocks.length) return false;
      blocks.push(text);
      size += text.length + 1;
      marks.push(sig);
      return true;
    };
    // a board that needs a newer roadctl: its line, once; forgotten when it no longer does
    for (const [project, why] of refused) {
      const slot = (active[`@requires/${project}`] ??= {});
      if (!slot.requires) {
        slot.requires = { kind: 'requires', text: why, since: now };
        blocks.push(`requires: ${project}: ${why}`);
        size += blocks.at(-1).length + 1;
      }
    }
    for (const key of Object.keys(active)) if (key.startsWith('@requires/') && !refused.has(key.slice(10))) delete active[key];
    // P5.33: an approved mandate edited after approval is a problem at once, told once per episode, forgotten when it is approved again
    for (const b of boards) {
      const key = `@mandate/${projectOf(b)}`;
      const why = changedAfterApproval(b, api);
      if (!why) delete active[key];
      else if (!active[key]?.changed) {
        active[key] = { changed: { kind: 'mandate', text: why, since: now } };
        blocks.push(`mandate: ${projectOf(b)}: ${why}`);
        size += blocks.at(-1).length + 1;
      }
    }
    // A reviewed closure is a board decision. Keep its receipt even when run-event receipts expire.
    for (const board of boards) {
      for (const card of board.cards) {
        const counts = new Map();
        for (const closure of card.log) {
          const match = /^CLOSED after review: reviewer=([A-Za-z0-9@._:-]+) revision=([0-9a-f]{40,64})$/.exec(closure.text);
          if (!match) continue;
          const [, reviewer, revision] = match;
          const target = `${projectOf(board)}/${card.header.id}`;
          const sig = hash(`${closure.date}|${closure.author}|${closure.text}`);
          const occurrence = (counts.get(sig) ?? 0) + 1;
          counts.set(sig, occurrence);
          const key = `@closed/${target}/${sig}`;
          if ((active[key] ?? 0) >= occurrence) continue;
          const agent = cleanText(closure.author, 80);
          const text = String(board.config.language).startsWith('ru')
            ? `${target}: закрыл ${agent}, ревью ${reviewer}, коммит ${revision}`
            : `${target}: closed by ${agent}, reviewed by ${reviewer}, commit ${revision}`;
          if (!push([text], key)) { cut++; continue; }
          active[key] = occurrence;
          shown.push({ sig: `${key}/${occurrence}`, kind: 'reviewed-closure', target, outcome: 'done', agent, reviewer, revision });
        }
      }
    }
    // P5.3: an owner command refused in an unattended run, and (a local setting, a bridge is connected) one that did not come through the bridge: at once, once each
    const bridge = bridgeSetting(env);
    for (const r of readOwnerCommands(env, 0, now)) {
      const why = r.outcome === 'refused' && r.unattended === true ? 'refused in an unattended run' : bridge && r.via !== bridge ? `not through the bridge ${bridge} (via ${r.via ?? 'unknown'})` : null;
      const sig = `owner|${r.time}|${r.command}|${r.target}`;
      if (!why || mine.seen[sig] !== undefined || now - Date.parse(r.time) > OLD_MS || (first && now - Date.parse(r.time) > FIRST_USE_MS)) continue;
      const text = `owner command ${cleanText(r.command, 30)}${r.target ? ` ${cleanText(r.target, 30)}` : ''}${r.by ? ` by ${cleanText(r.by, 40)}` : ''}: ${why}${r.run_id ? `, run ${cleanText(r.run_id, 40)}` : ''}${r.reason && !/^an unattended run/.test(r.reason) ? ` (${cleanText(r.reason, 120)})` : ''}`;
      if (!push([text], sig)) { cut++; continue; }
      shown.push({ sig, kind: 'owner', target: r.target ?? '-', outcome: r.outcome, agent: r.by ?? null, run_id: r.run_id ?? null, host: null, fields: { did: [], decisions: [], problems: [{ key: 'owner-command', kind: 'permanent', text }], needs_owner: null, not_checked: null } });
    }
    const tooOld = (ev) => now - ev.time > OLD_MS || (first && now - ev.time > FIRST_USE_MS);
    for (const ev of events) {
      if (mine.seen[ev.sig] !== undefined) continue;
      if (ev.local && ev.run_id && known.has(ev.run_id)) continue;
      const old = tooOld(ev);
      if (old) continue; // never told, so it opens no problem either (a failure of the same kind later is news); commit() marks it seen
      const target = `${ev.project ?? '-'}/${ev.id}`;
      const policy = ev.policy;
      const words = wordsFor(ev.language);
      const keys = keysOf(ev);
      const prev = active[target] ?? {};
      const fresh = [...keys.keys()].filter((k) => !prev[k]);
      const gone = ev.outcome === 'skipped' ? [] : Object.keys(prev).filter((k) => !keys.has(k) && prev[k].kind !== 'ask');
      const speaks = !old && policy !== 'never';
      let lines = null;
      if (speaks && ev.outcome === 'skipped') {
        if (policy === 'always' && ev.local) lines = [`${ev.kind} ${target}: ${words.skipped} ${ev.reason}${ev.count > 1 ? ` x${ev.count}` : ''}`];
      } else if (speaks && (policy === 'always' || fresh.length)) {
        let fields = ev.fields;
        if (policy !== 'always') {
          const told = new Set([...keys.keys()].filter((k) => prev[k]));
          fields = { ...ev.fields, problems: ev.fields.problems.filter((p) => !told.has(p.key)), needs_owner: ev.fields.needs_owner && told.has(`ask:${keyOf(ev.fields.needs_owner)}`) ? null : ev.fields.needs_owner };
        }
        lines = renderSummary({ ...ev, fields, unpublished: unpublishedOf(api, boards, ev, unpublished, host, now) }, ev.language);
      }
      const resolved = speaks ? gone.map((k) => `${words.resolved}: ${target}: ${k}`) : [];
      const all = lines ? [...lines, ...resolved].slice(0, 6) : resolved;
      if (all.length) {
        if (!push(all, ev.sig)) {
          cut++;
          continue; // does not fit this message: it stays unseen (its state change waits too) and comes next time
        }
        if (lines) shown.push({ sig: ev.sig, kind: ev.kind, target, outcome: ev.outcome, agent: ev.agent, run_id: ev.run_id, host: ev.host, fields: ev.fields });
        resolvedAll.push(...resolved);
      } else marks.push(ev.sig);
      if (ev.outcome !== 'skipped') {
        const next = {};
        for (const [k, v] of keys) next[k] = prev[k] ?? { kind: v.kind, text: v.text, since: now };
        if (Object.keys(next).length) active[target] = next;
        else delete active[target];
      }
    }
    // module problems (P5.15) have their own state, `@module/<project>/<id>`: a run of the routine never closes them and they never close a problem of a run.
    // Told when new (or a new episode), reported once as resolved when the reason is gone, nothing for the owner's `notify: never` (the state still follows).
    for (const b of boards) {
      const project = projectOf(b);
      const now_ = moduleProblems(b, api, now);
      for (const key of Object.keys(active)) if (key.startsWith(`@module/${project}/`) && !now_.has(key.slice(`@module/${project}/`.length))) delete active[key]; // the routine is gone
      for (const [id, { row, policy, language, problems }] of now_) {
        const slotKey = `@module/${project}/${id}`;
        if (!row.enabled) { // switched off: the text is still not approved, so this is not a recovery; the state goes quietly (`routine on` starts it afresh)
          delete active[slotKey];
          continue;
        }
        const target = `${project}/${id}`;
        const words = wordsFor(language);
        const slot = active[slotKey] ?? {};
        const next = {};
        for (const m of problems) next[m.module] = slot[m.module]?.episode === m.episode ? slot[m.module] : { text: m.text, episode: m.episode, since: now };
        const fresh = problems.filter((m) => slot[m.module]?.episode !== m.episode);
        const gone = Object.keys(slot).filter((k) => !next[k]);
        if (policy !== 'never' && (fresh.length || gone.length)) {
          const lines = [];
          if (fresh.length) {
            const fields = { did: [], decisions: [], problems: fresh.map((m) => ({ key: m.module, kind: 'permanent', text: m.text })), needs_owner: null, not_checked: null };
            lines.push(...renderSummary({ kind: 'routine', project, id, outcome: 'blocked', agent: row.agent, fields }, language));
          }
          const resolved = gone.map((k) => `${words.resolved}: ${target}: ${k}`);
          lines.push(...resolved);
          if (!push(lines.slice(0, 6), `@module/${target}`)) {
            cut++;
            continue; // does not fit this message: the state stays as it was and the next digest tells it
          }
          if (fresh.length) shown.push({ sig: `@module/${target}`, kind: 'routine', target, outcome: 'blocked', agent: row.agent, run_id: null, host: null, fields: { did: [], decisions: [], problems: fresh.map((m) => ({ key: m.module, kind: 'permanent', text: m.text })), needs_owner: null, not_checked: null } });
          resolvedAll.push(...resolved);
        }
        if (Object.keys(next).length) active[slotKey] = next;
        else delete active[slotKey];
      }
    }
    if (cut) blocks.push(`${cut} ${DAILY.en.more}: roadctl digest`);
    const lines = blocks.flatMap((b, i) => (i ? ['', ...b.split('\n')] : b.split('\n')));
    // the mark moves after the text was printed (the caller prints `lines`, then calls commit)
    const commit = () => {
      try {
        if (!dry) {
          mine.active = active;
          mine.started ??= now;
          for (const sig of marks) mine.seen[sig] = now;
          for (const ev of events) if (tooOld(ev) && mine.seen[ev.sig] === undefined) mine.seen[ev.sig] = now; // too old to ever report: not looked at again
          for (const [k, t] of Object.entries(mine.seen)) if (now - t > SEEN_KEEP_MS) delete mine.seen[k];
          state.names[name] = mine;
          writeState(env, state);
        }
      } catch (e) {
        warn(`roadctl digest: warning: the delivery state could not be written (${e.code ?? 'error'}); the same text may come again`);
      } finally {
        lock.release();
      }
    };
    return { lines, json: { events: shown, resolved: resolvedAll }, commit };
  } catch (e) {
    lock.release();
    throw e;
  }
}

/** True when the event is a run of this machine whose Log line is not in git yet (commit ahead of the server or an uncommitted board change). */
function unpublishedOf(api, boards, ev, cache, host, now) {
  if (ev.local || (ev.host && ev.host !== host) || now - ev.time > 2 * DAY_MS) return false;
  const board = boards.find((b) => projectOf(b) === ev.project);
  if (!board) return false;
  if (!cache.has(ev.project)) {
    let st = null;
    try {
      st = api.syncState(board);
    } catch {
      /* no sync information: no mark */
    }
    cache.set(ev.project, Boolean(st && ['ok', 'offline', 'no-upstream'].includes(st.state) && (st.ahead > 0 || st.pending > 0 || st.state === 'no-upstream')));
  }
  return cache.get(ev.project);
}

// ---------------------------------------------------------------- daily: one line per routine, overdue ones included

function daily({ boards, refused, env, api, now, language, name }) {
  const w = dailyWords(language);
  const lines = [];
  const live = serveLiveness(env, now);
  const overdue = boards.flatMap(b => api.routineRows(b, now, env).filter(r => r.enabled && r.due).map(r => `${projectOf(b)}/${r.id}`));
  const pending = pendingDelivery(boards.flatMap(b => boardEvents(b, env)), env, name);
  lines.push(`conductor: last turn ${live.last ?? 'unknown'}, turns in 24h ${live.turns_24h}; due obligations ${overdue.length}${overdue.length ? ` (${overdue.slice(0, 4).map(x => short(x, 80)).join(', ')}${overdue.length > 4 ? ', …' : ''})` : ''}; unprinted events for ${name} ${pending.length}`);
  const rowsJson = [];
  for (const [project, why] of refused) lines.push(`requires: ${project}: ${why}`);
  const pause = readPause(stateDir(env), now); // P5.5: a paused machine starts nothing, so every routine is "late" for a reason the owner set himself
  if (pause?.state === 'paused') lines.push(short(pauseLine(pause), 200));
  const events = boards.flatMap((b) => boardEvents(b, env));
  for (const b of boards) {
    const project = projectOf(b);
    const bw = dailyWords(b.config?.language);
    const milestoneSummary = api.milestoneSummary(b);
    if (milestoneSummary) lines.push(`${project}: milestones: ${api.milestoneLine(milestoneSummary)}`);
    if ((api.compareVersions(b.config.requires, '0.13.0') ?? -1) >= 0) {
      // P5.44 a1: an unreadable Questions section refuses its own card (a line of its own, from ownerItems), so one broken card
      // does not hide the decisions of the others or the rest of the overview
      for (const item of ownerItems(b, now, api)) {
        if (item.type === 'refused') lines.push(`${project}/${item.target}: ${short(item.confirmation, 180)}`);
        else if (['decision', 'proposed', 'milestone'].includes(item.type)) lines.push(`${project}/${item.target}: ${short(item.confirmation, 180)}${item.undoable ? ' (undo available)' : ''}`);
      }
    }
    const rows = api.routineRows(b, now);
    if (rows.length && rows.every((r) => r.reasons.includes('board switch off')) && rows.some((r) => r.enabled)) {
      lines.push(`${project}: ${bw.off}`);
      continue;
    }
    for (const r of rows) {
      if (!r.enabled) continue;
      const target = `${project}/${r.id}`;
      const last = Date.parse(r.last_run ?? '');
      const age = Number.isFinite(last) ? now - last : null;
      const every = everyMs(r.every);
      const reasons = r.reasons.filter((x) => x !== 'outside hours');
      const mine = events.filter((e) => e.kind === 'routine' && e.project === project && e.id === r.id).at(-1);
      let line;
      let state;
      if (reasons.length) {
        state = 'blocked';
        line = `${target}: ${bw.blocked} (${short(reasons.join('; '), 80)})`;
      } else if (age === null) {
        state = 'never';
        line = `${target}: ${bw.never}`;
      } else if (!r.reasons.includes('outside hours') && Number.isFinite(every) && age > 2 * every) {
        state = 'overdue';
        line = `${target}: ${bw.overdue}, ${bw.last} ${ageText(age)} ${bw.ago} (${bw.every} ${r.every})`;
      } else {
        state = r.last_result ?? 'ok';
        const f = mine?.fields;
        const extra = f ? [f.problems?.length ? `${wordsFor(b.config?.language).problem} ${f.problems.map((p) => p.key).join(', ')}` : '', f.needs_owner ? `${wordsFor(b.config?.language).ask}: ${short(f.needs_owner, 60)}` : '', !f.problems?.length && !f.needs_owner && f.did?.[0] ? short(f.did[0], 70) : ''].filter(Boolean) : [];
        line = `${target}: ${wordsFor(b.config?.language)[state] ?? state} ${ageText(age)} ${bw.ago}${extra.length ? ` - ${extra.join('; ')}` : ''}`;
      }
      lines.push(line);
      rowsJson.push({ routine: target, state, last_run: r.last_run, last_result: r.last_result });
    }
  }
  // orchestrator runs, crashed and skipped runs of this machine in the last 24 hours
  const since = now - DAY_MS;
  const runs = [...readRuns(env).values()].filter((r) => Date.parse(r.finished ?? r.started ?? '') >= since);
  const pace = pacingDaily(env, since);
  if (pace) lines.push(`shifts: worked ${pace.shifts}, time ${pace.seconds}s, provider-window delta ${Object.entries(pace.deltas).map(([k, v]) => `${k} ${v >= 0 ? '+' : ''}${v}%`).join(', ') || '-'}, pace stops ${pace.pace_stops}`);
  const orch = new Map();
  for (const r of runs.filter((x) => x.kind === 'orchestrator' && x.outcome !== 'skipped' && x.outcome !== 'started')) orch.set(r.agent, r);
  for (const [agent, r] of orch) lines.push(`${w.orch} ${agent}: ${r.outcome} ${ageText(now - Date.parse(r.finished))} ${w.ago}${r.did?.[0] ? ` - ${short(r.did[0], 70)}` : ''}`);
  const crashed = runs.filter((r) => BAD.has(r.outcome)).length;
  const skips = {};
  for (const r of runs.filter((x) => x.outcome === 'skipped')) skips[r.reason] = (skips[r.reason] ?? 0) + (r.count ?? 1);
  const machine = [crashed ? `${w.crashed} ${crashed}` : '', ...Object.entries(skips).map(([k, n]) => `${w.skipped} ${k} ${n}`)].filter(Boolean);
  if (machine.length) lines.push(`${w.machine}: ${machine.join(', ')}`);
  // tasks reported in the last 24 hours (the Log has a date: yesterday and today count)
  const day = isoAt(since).slice(0, 10);
  const reported = events.filter((e) => e.kind === 'task' && e.date >= day);
  if (reported.length) lines.push(`${w.tasks}: ${reported.length} (${reported.slice(0, 4).map((e) => `${e.project}/${e.id}`).join(', ')}${reported.length > 4 ? ', …' : ''})`);
  // what the owner's commands did (the audit of P5.3 writes owner-commands.jsonl; no file, no line)
  const local = readOwnerCommands(env, since, now);
  const have = new Set(local.map((c) => `${c.command}|${c.target}`));
  const cmds = [...local, ...gitOwnerCommands(boards, api, day).filter((c) => !have.has(`${c.command}|${c.target}`))]; // P5.3: this machine's audit (refusals too) plus every machine's git trace
  if (cmds.length) lines.push(`${w.owner}: ${cmds.length} (${cmds.slice(0, 3).map((c) => `${cleanText(c.command, 30)}${c.target ? ` ${cleanText(c.target, 30)}` : ''}${c.by ? ` ${w.by} ${cleanText(c.by, 40)}` : ''}${c.outcome && c.outcome !== 'ok' ? ` ${cleanText(c.outcome, 20)}` : ''}`).join('; ')}${cmds.length > 3 ? `; +${cmds.length - 3}` : ''})`);
  if (!lines.length) lines.push(`${w.head}: ${w.none}`);
  else lines.unshift(`${w.head} ${isoAt(now).slice(0, 10)}`);
  // one message must fit a chat
  let size = 0;
  const kept = [];
  for (const l of lines) {
    if (size + l.length + 1 > MAX_CHARS) break;
    kept.push(l);
    size += l.length + 1;
  }
  if (kept.length < lines.length) kept.push(`+${lines.length - kept.length} ${w.more}: roadctl routine list`);
  return { lines: kept, json: { liveness: { health: live, overdue_obligations: overdue, delivery: { consumer: name, pending } }, routines: rowsJson, owner_commands: cmds.length } };
}

// ---------------------------------------------------------------- the module

export default {
  name: 'digest',
  commands: {
    digest: {
      group: 'Look', effect: 'write', hidden: true, summary: 'what to tell the owner about unattended runs: problems at once, a daily overview',
      purpose: 'Model-free text for a scheduler to forward to the owner (a chat, mail); roadctl sends nothing itself, and an empty output means silence. Without flags: what is new since the last digest of this state name and needs attention (a routine that escalated or failed, a run that crashed, a problem the agent reported with a new key, a question for the owner), each told once; a card closed after independent review includes its closer, reviewer and commit; a problem that went away is one "resolved" line. Policy per routine: header `notify: problems` (default; only the above), `always` (every run, skipped ones too) or `never`. `--daily`: one line per enabled routine (last result and age; OVERDUE when it has not run for twice its `every` inside its `hours`), the crashed and skipped runs of this machine, tasks reported and the owner\'s commands of the last 24 hours. The runs of another machine arrive through git: run `roadctl pull` first. A run of the duty orchestrator (`roadctl run done`) is local to its machine. What was told is remembered per state name in the state directory and marked only after the text was produced: if the delivery fails afterwards the message is lost and the daily overview is the safety net.',
      usage: ['roadctl digest [--since-state NAME] [--dry-run] [--all] [--json]', 'roadctl digest --daily [--all] [--json]'],
      flags: [['--since-state NAME', 'the delivery state to use (default "default"); one name per recipient or channel'], ['--daily', 'the overview instead of the news; does not change the delivery state'], ['--dry-run', 'print what would be sent without marking it as sent'], ['--all', 'every board of the central workspace, not only this project'], ['--json', 'machine-readable output (text, events)']],
      examples: ['roadctl pull && roadctl digest --all', 'roadctl digest --daily --all', 'roadctl digest --dry-run --since-state telegram'],
      changes: 'The delivery state in the machine state directory (digest.state.json); nothing on the board, nothing in git. With --daily or --dry-run nothing.',
      exits: '0 ok (also when there is nothing to say); 2 usage error or no board found',
      run: digestCommand,
    },
  },
};
