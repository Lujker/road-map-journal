// Run ledger module (P5.1): every run of a routine, a delegated task or an orchestrator leaves a record in the machine's state directory
// (runs.jsonl, see run-store.mjs), not only the decision of `tick`. Commands: `run begin|note` (hidden, for agents and schedulers),
// `runs` (the owner's view). Hooks (registry.mjs HOOK_NAMES): tick-before (crashed by time threshold, attempt of a RUN item), tick-ledger
// (folded ticks.jsonl, rotation, skipped: busy), `tick` observer (skipped: limits, not-due), routine-done-before/after (the Log line with
// run_id, duration and host; the end record), claim-after and report-after (a delegated task is a run).
// Ledger hooks degrade quietly for routine done, claim and report; tick separately requires its lock and pause state.
import {
  badAttempts, beginRun, clearSkips, DEFAULT_TIMEOUT_MS, finishRun, hostName, isOverdue, ledgerPaths, locateRun, noteRun, nowMs, readRuns, readState,
  reconcileCrashed, recordSkip, recordTick, RUNS_ROTATE_BYTES, rotateIfLarge, runIdFor, runKey, cleanText, usable, isoAt,
} from './run-store.mjs';
import fs from 'node:fs';
import { routineAnswerIds } from './owner-questions.mjs';
import { collectFields, formatLogText, renderSummary } from './run-summary.mjs';

const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const RUN_USAGE = 'usage: roadctl run begin <routine|card> --as AGENT [--run ID]   |   roadctl run note [RUN_ID] "what was done" [--as AGENT]   |   roadctl run done --as AGENT --result ok|escalated|failed --did "what was done" [--decision T] [--problem "transient|permanent|unknown: key: text"] [--ask T] [--not-checked T]';
const RUN_RESULTS = ['ok', 'escalated', 'failed'];
/** P5.4 a4: only a skip that refused a run that was due and could not go (the limits gate, an unreachable environment) starts the term again. Not `not-due` (a frequent tick would postpone a RUN for ever), not `busy` (a live run writes its own last_run), not `paused` (the owner's decision: after resume the routine is due at once). */
export const SHIFTING_SKIPS = ['limits', 'unreachable'];
/** P5.4 a4: the last shifting skip per routine key, folded from the ledger; remembered by the size and mtime of the files, because `routineRows` runs several times in one command. */
let skipCache = { sig: null, last: new Map() };
export function lastSkips(env) {
  const p = ledgerPaths(env);
  const sig = [p.runs, p.runsPrev, p.state].map((f) => { try { const st = fs.statSync(f); return `${st.size}:${st.mtimeMs}`; } catch { return '-'; } }).join('|') + `|${p.dir}`;
  if (skipCache.sig === sig) return skipCache.last;
  const last = new Map();
  for (const r of readRuns(env).values()) {
    if (r.outcome !== 'skipped' || !SHIFTING_SKIPS.includes(r.reason) || r.kind !== 'routine') continue;
    const t = Date.parse(r.finished ?? r.started ?? '');
    const key = runKey(r);
    if (Number.isFinite(t) && t > (last.get(key) ?? -Infinity)) last.set(key, t);
  }
  skipCache = { sig, last };
  return last;
}
const projectOf = (board) => String(board.project).split(/[\\/]/).filter(Boolean).pop();

// ---------------------------------------------------------------- the line `routine done` leaves in the routine's Log

/** ` [run=ID dur=NNs host=H]`: the last part of the Log line of a run. The other machine sees only git, so this is how it reads the run back. */
export const formatRunTrailer = ({ run_id, duration_s = null, host, src = null }) => `[run=${run_id}${Number.isInteger(duration_s) ? ` dur=${duration_s}s` : ''} host=${host}${src === 'supervisor' ? ' src=supervisor' : ''}]`; // src=supervisor (P5.2): the supervisor wrote this line, not the agent
const TRAILER_RE = / ?\[run=([A-Za-z0-9._:-]+)(?: dur=(\d+)s)? host=([A-Za-z0-9._-]+)( src=supervisor)?\]$/;
/** The inverse: { text (without the trailer), run_id, duration_s (null when the run had no begin), host }, or null when the text has no trailer. */
export function parseRunTrailer(text) {
  const m = TRAILER_RE.exec(String(text ?? ''));
  return m ? { text: String(text).slice(0, m.index), run_id: m[1], duration_s: m[2] === undefined ? null : Number(m[2]), host: m[3], ...(m[4] ? { src: 'supervisor' } : {}) } : null;
}

/** `timeout:` of a routine header (`30m`, `2h`, `1d`; 5 minutes to 30 days) in ms, or the default; invalid values fall back to the default (lint reports them). */
export function timeoutMs(value) {
  const m = String(value ?? '').match(/^(\d+)(m|h|d)$/);
  const ms = m ? Number(m[1]) * { m: 60e3, h: 3600e3, d: 864e5 }[m[2]] : NaN;
  return Number.isFinite(ms) && ms >= 5 * 60e3 && ms <= 30 * 864e5 ? ms : DEFAULT_TIMEOUT_MS;
}

const routineOf = (board, id) => (board.routines ?? []).find((r) => r.header.id === id);
const taskAnchor = (card) => /\bat=(\S+)/.exec(card?.header?.claim ?? '')?.[1] ?? null;
const taskUntil = (card) => Date.parse(/\buntil=(\S+)/.exec(card?.header?.claim ?? '')?.[1] ?? '');

const attempt = (fn) => {
  try {
    return fn();
  } catch {
    return undefined; // a ledger problem is never an error of the command that called the hook
  }
};

// ---------------------------------------------------------------- commands

function runBegin({ flags, args, out, env, api }) {
  const id = args[2];
  const as = typeof flags.as === 'string' ? flags.as : null;
  if (!id || !as) throw new Error(RUN_USAGE);
  if (flags.run !== undefined && !(typeof flags.run === 'string' && RUN_ID_RE.test(flags.run))) throw new Error(`${RUN_USAGE}; --run is an id of letters, digits and . _ : - (up to 64)`);
  const dir = api.findBoard(process.cwd(), typeof flags.board === 'string' ? flags.board : undefined, env);
  if (!dir) throw new Error('no board found; run inside the project or use --board DIR / --project NAME');
  const board = api.loadBoard(dir);
  const now = nowMs(env);
  const explicit = flags.run ?? (RUN_ID_RE.test(env.ROADCTL_RUN_ID ?? '') ? env.ROADCTL_RUN_ID : undefined);
  const r = routineOf(board, id);
  let p;
  let ownerAnswerIds = [];
  if (r) {
    if (r.header.agent !== as) {
      process.stderr.write(`roadctl run begin: refused: only the routine's agent (${cleanText(r.header.agent ?? '-', 60)}) may begin its run, not ${cleanText(as, 60)}\n`);
      return 1;
    }
    ownerAnswerIds = routineAnswerIds(flags['owner-answers'], board, id, api);
    const refusal = api.routineBeginGate?.(board, id, now, env, { answers: ownerAnswerIds.length > 0 });
    if (refusal?.length) {
      process.stderr.write(`roadctl run begin: refused: ${cleanText(refusal.join('; '), 300)} (the gates of tick and routine list decide this; an override or the owner's routine on/resume opens them)\n`);
      return 1;
    }
    p = { kind: 'routine', project: projectOf(board), id, agent: as, model: r.header.model ?? null, anchor: r.header.last_run ?? null, deadlineMs: now + timeoutMs(r.header.timeout) };
  } else {
    if (flags['owner-answers'] !== undefined) throw new Error('--owner-answers is only for routine runs');
    const card = board.cards.find((c) => c.header.id === id);
    if (!card) throw new Error(`no routine or card with id ${cleanText(id, 60)}`);
    const until = taskUntil(card);
    p = { kind: 'task', project: projectOf(board), id, agent: as, model: null, anchor: taskAnchor(card), deadlineMs: Number.isFinite(until) && until > now ? until : now + DEFAULT_TIMEOUT_MS };
  }
  const res = beginRun(env, { ...p, runId: explicit, now, version: api.VERSION, ownerAnswerIds });
  if (res.status === 'unavailable') {
    process.stderr.write(`roadctl run begin: warning: ${res.reason}; this run is not recorded (it can still go on)\n`);
    out(flags.json ? JSON.stringify({ status: 'unavailable', run_id: null }) : 'run not recorded (run ledger unavailable)');
    return 0;
  }
  const run = res.run;
  if (flags.json) out(JSON.stringify({ status: res.status, run }, null, 2));
  else if (res.status === 'already') out(`run ${run.run_id} already begun at ${run.started ?? '?'} by ${run.agent ?? '?'} (${run.outcome}); do not start another`);
  else out(`run ${run.run_id} begun (${run.kind} ${run.project}/${run.id}, attempt ${run.attempt}); counts as crashed if not finished by ${run.deadline}`);
  return res.status === 'already' ? 5 : 0;
}

function runNote({ flags, args, out, env }) {
  const rest = args.slice(2);
  if (rest.length < 1 || rest.length > 2) throw new Error(RUN_USAGE);
  const text = rest.at(-1);
  if (!String(text).trim()) throw new Error(RUN_USAGE);
  let runId = rest.length === 2 ? rest[0] : env.ROADCTL_RUN_ID?.trim();
  const u = usable(env);
  if (!u.ok) {
    process.stderr.write(`roadctl run note: warning: ${u.reason}; the note is not recorded\n`);
    return 0;
  }
  const runs = readRuns(env);
  if (!runId) {
    const as = typeof flags.as === 'string' ? flags.as : null;
    const open = [...runs.values()].filter((r) => r.outcome === 'started' && r.agent === as);
    if (!as || open.length !== 1) throw new Error(`${RUN_USAGE}; without a run id, ROADCTL_RUN_ID or exactly one open run of --as AGENT is needed (${as ? `${open.length} open` : 'no --as'})`);
    runId = open[0].run_id;
  }
  if (!runs.has(runId)) throw new Error(`no run ${cleanText(runId, 70)} in the run ledger of this machine (roadctl runs --open)`);
  const ok = noteRun(env, runId, text, nowMs(env));
  out(ok ? `noted on run ${runId}` : `run ${runId}: the note could not be written (run ledger unavailable)`);
  return 0;
}

function runEscalate({ flags, out, env, api }) {
  const id = env.ROADCTL_RUN_ID;
  const as = flags.as;
  const run = id && readRuns(env).get(id);
  if (!run || run.source !== 'supervisor' || run.kind !== 'task' || run.outcome !== 'started' || run.agent !== as) throw new Error('escalation requires the current supervised task run and its agent');
  let checkpoint;
  try { checkpoint = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { throw new Error('checkpoint must be JSON'); }
  if (!checkpoint || Object.keys(checkpoint).sort().join(',') !== 'did,in_flight,next' || checkpoint.in_flight !== 'none' || ['did', 'next'].some((k) => typeof checkpoint[k] !== 'string' || !checkpoint[k].trim() || checkpoint[k].length > 80 || /[\x00-\x1f\x7f]/.test(checkpoint[k]))) throw new Error('checkpoint requires did, next and in_flight="none"');
  const now = nowMs(env);
  if (!noteRun(env, id, JSON.stringify(checkpoint), now)) throw new Error('checkpoint could not be saved');
  const ended = finishRun(env, { runId: id, plan: { run }, kind: run.kind, project: run.project, id: run.id, agent: as, model: run.model, outcome: 'escalated', fields: { did: [checkpoint.did] }, now, version: api.VERSION });
  if (ended.status !== 'ended') throw new Error('escalation result could not be saved');
  out(`run ${id}: escalated with checkpoint`);
  return 0;
}

/**
 * `roadctl run done` (P5.13): the end of a run of the duty orchestrator, which has no routine or card to write to. The summary goes to the local run
 * ledger (kind orchestrator, id = the agent) and is printed in the form the owner reads; the digest of this machine delivers it. An open run of the
 * agent (a supervisor began it, ROADCTL_RUN_ID or --run) is ended; without one a whole record is written. `--did` is always required.
 */
function runDone({ flags, args, out, env, api }) {
  const as = typeof flags.as === 'string' ? flags.as : null;
  const result = typeof flags.result === 'string' ? flags.result : null;
  if (!as || !result) throw new Error(RUN_USAGE);
  if (!RUN_RESULTS.includes(result)) throw new Error(`${RUN_USAGE}; --result must be one of ${RUN_RESULTS.join('|')}`);
  if (flags.run !== undefined && !(typeof flags.run === 'string' && RUN_ID_RE.test(flags.run))) throw new Error(`${RUN_USAGE}; --run is an id of letters, digits and . _ : - (up to 64)`);
  const sum = collectFields(flags, args[2], { strict: true });
  if (sum.error) throw new Error(`${RUN_USAGE}; ${sum.error}`);
  for (const w of sum.warnings) process.stderr.write(`roadctl run done: warning: ${w}\n`);
  let language;
  try {
    const dir = api.findBoard(process.cwd(), typeof flags.board === 'string' ? flags.board : undefined, env);
    language = dir ? api.loadBoard(dir).config?.language : undefined;
  } catch {
    /* the heading language is a nicety */
  }
  const now = nowMs(env);
  const key = { kind: 'orchestrator', project: null, id: as };
  const explicit = flags.run ?? (RUN_ID_RE.test(env.ROADCTL_RUN_ID ?? '') ? env.ROADCTL_RUN_ID : undefined);
  const u = usable(env);
  let status = 'unavailable';
  let duration_s = null;
  if (u.ok) {
    const plan = attempt(() => locateRun(env, { ...key, runId: explicit, anchor: isoAt(now) }));
    if (plan?.problem) {
      process.stderr.write(`roadctl run done: refused: ${plan.problem}\n`);
      return 1;
    }
    if (plan) {
      const r = attempt(() => finishRun(env, { runId: plan.run_id, plan, ...key, agent: as, model: null, outcome: result, fields: { ...sum.fields, writes: ['orchestrator'] }, anchor: null, now, version: api.VERSION }));
      status = r?.status ?? 'unavailable';
      duration_s = r?.duration_s ?? null;
    }
  }
  if (status === 'unavailable') process.stderr.write(`roadctl run done: warning: ${u.ok ? 'the run could not be written' : u.reason}; this run is not recorded in the local ledger\n`);
  const lines = renderSummary({ kind: 'orchestrator', project: null, id: as, outcome: result, agent: null, duration_s, fields: sum.fields }, language);
  if (flags.json) out(JSON.stringify({ status, fields: sum.fields, text: lines.join('\n') }, null, 2));
  else for (const l of lines) out(l);
  return 0;
}

const stamp = (r) => r.finished ?? r.started ?? '';

function runsCommand({ flags, args, out, env }) {
  let n = 20;
  for (let i = 1; i < args.length; i++) {
    const m = args[i] === '-n' ? args[i + 1] : /^-n(\d+)$/.exec(args[i])?.[1];
    if (m !== undefined) n = Number(m);
  }
  if (!Number.isInteger(n) || n < 1) throw new Error('usage: roadctl runs [--open] [--json] [--as AGENT] [-n 20]');
  let rows = [...readRuns(env).values()];
  if (flags.open) rows = rows.filter((r) => r.outcome === 'started');
  if (typeof flags.as === 'string') rows = rows.filter((r) => r.agent === flags.as);
  rows.sort((a, b) => (stamp(a) < stamp(b) ? -1 : stamp(a) > stamp(b) ? 1 : a.run_id < b.run_id ? -1 : 1));
  rows = rows.slice(-n);
  if (flags.json) out(JSON.stringify(rows, null, 2));
  else if (!rows.length) out(flags.open ? 'no open runs' : 'no runs recorded');
  else {
    const now = nowMs(env);
    for (const r of rows) {
      const late = isOverdue(r, now) ? ' OVERDUE (will be marked crashed by the next tick)' : '';
      out(`${stamp(r)} ${r.outcome}${r.reason && r.outcome === 'skipped' ? `:${r.reason}` : ''} ${r.kind} ${r.project ?? '-'}/${r.id} ${r.agent ?? '-'} run=${r.run_id}${r.duration_s !== null ? ` dur=${r.duration_s}s` : ''}${r.attempt > 1 ? ` attempt=${r.attempt}` : ''}${r.count > 1 ? ` x${r.count}` : ''}${r.outcome === 'crashed' || r.outcome === 'started' ? (r.note ? ` last note: ${cleanText(r.note, 80)}` : '') : ''}${late}`);
    }
  }
  return 0;
}

// ---------------------------------------------------------------- the module

export default {
  name: 'run-ledger',
  commands: {
    run: {
      group: 'Record', effect: 'write', hidden: true, summary: 'begin a run or leave a checkpoint in the local run ledger',
      purpose: '`escalate` ends the current supervised card run with a run-bound JSON checkpoint: did, next and in_flight=none. `begin` records the start of a run of a routine (or of a card) and prints its run id; a second `begin` of the same thing while the first is open answers "already begun" with exit code 5, so two schedulers on one machine do not both run it. `note` leaves a cheap local checkpoint on an open run; the last one stays in the record if the run is broken off. `done` ends a run of the duty orchestrator (which has no routine or card to write to) with a run summary: it is kept in the local ledger and printed in the plain form the owner reads, up to six lines; `--did` is required. The run id can come from ROADCTL_RUN_ID instead of the command line, and `routine done` finds its run by itself. Nothing goes to git; a state directory that cannot be written is a warning, not a failure.',
      usage: ['roadctl run begin <routine|card> --as AGENT [--run ID]', 'roadctl run note [RUN_ID] "what was done" [--as AGENT]', 'roadctl run escalate --as AGENT < checkpoint.json', 'roadctl run done --as AGENT --result ok|escalated|failed --did "what was done" [--decision T] [--problem "transient|permanent|unknown: key: text"] [--ask T] [--not-checked T]'],
      flags: [['--as AGENT', 'the agent that runs it (for a routine: the routine\'s own agent)'], ['--result R', 'run done: ok, escalated or failed'], ['--did T', 'run done: what was done (1 to 3 times, 120 characters each; required)'], ['--decision T', 'run done: a decision taken (up to 3 times, 160)'], ['--problem P', 'run done: "transient|permanent|unknown: key: text" (up to 3 times; the key lets the owner see one problem once)'], ['--ask T', 'run done: what is needed from the owner (200)'], ['--not-checked T', 'run done: what was not checked (160)'], ['--owner-answers IDS', 'comma-separated IDs included in a routine launch prompt'], ['--run ID', 'use this run id instead of the derived one (ROADCTL_RUN_ID does the same)'], ['--json', 'machine-readable output of begin']],
      examples: ['roadctl run begin server-watch --as claude-code@home-wsl', 'roadctl run note "checked 7 of 9 servers"', 'roadctl run done --as claude-code@home-wsl --result ok --did "3 cards taken, 1 accepted" --ask "decide P5.4 scope"'],
      changes: 'Appends to runs.jsonl in the machine state directory (not to the board, not to git).',
      exits: '0 recorded (or not recorded because the ledger is unavailable, with a warning); 5 already begun; 1 refused (not the routine\'s agent, a run of another thing); 2 usage error',
      run(ctx) {
        const sub = ctx.args[1];
        if (sub === 'begin') return runBegin(ctx);
        if (sub === 'note') return runNote(ctx);
        if (sub === 'escalate') return runEscalate(ctx);
        if (sub === 'done') return runDone(ctx);
        throw new Error(RUN_USAGE);
      },
    },
    runs: {
      group: 'Look', effect: 'read', hidden: true, summary: 'runs of routines, tasks and orchestrators on this machine',
      purpose: 'Reads the local run ledger: when each run started and ended, its outcome (started, ok, escalated, failed, timeout, aborted, crashed, skipped with a reason busy, limits or not-due), attempt, duration and the summary fields. A run that has no end after its deadline is marked crashed by the next tick. The ledger is per machine and holds the text of run summaries; it is never inside a git work tree. Writes nothing.',
      usage: ['roadctl runs [--open] [--json] [--as AGENT] [-n 20]'],
      flags: [['--open', 'only runs that have begun and not ended'], ['--as AGENT', 'only runs of this agent'], ['--json', 'an array of run records (fields: docs/roadctl.md, "Run ledger")']],
      examples: ['roadctl runs', 'roadctl runs --open', 'roadctl runs --json -n 50'],
      changes: 'Nothing.', exits: '0 ok; 2 usage error',
      run: runsCommand,
    },
  },

  hooks: {
    /** P5.4 a4: a skipped run that refused a due run (limits, unreachable; not not-due, busy or paused, see SHIFTING_SKIPS) starts the term of `every` again, like a run that did nothing. Only the local journal: skips are never in git. */
    'routine-last-run'({ board, routine, env }) {
      const id = routine.header.id;
      if (!id) return {};
      try {
        const t = lastSkips(env).get(`routine:${projectOf(board)}/${id}`);
        return t === undefined ? {} : { last_run: isoAt(t) };
      } catch {
        return {}; // an unreadable ledger never changes what is due
      }
    },
    /** Before the decision of a tick: mark overdue unsupervised runs crashed (time threshold only), rotate runs.jsonl, tell the RUN items their attempt. */
    'tick-before'({ env, items }) {
      const now = nowMs(env);
      if (!usable(env).ok) return {};
      attempt(() => reconcileCrashed(env, now));
      attempt(() => rotateIfLarge(ledgerPaths(env).runs, RUNS_ROTATE_BYTES));
      const runs = readRuns(env);
      const run = {};
      for (const i of items) {
        if (i.kind !== 'RUN') continue;
        const n = badAttempts(runs, `routine:${i.project}/${i.id}`, i.routine?.last_run);
        if (n > 0) run[`${i.project}/${i.id}`] = { attempt: n + 1 };
      }
      return { run };
    },

    /** The ticks.jsonl line: folded and rotated (inside tick only); a busy or paused tick (it decided nothing: no lock) also leaves a skipped record with that reason. */
    'tick-ledger'({ env, entry, api }) {
      const skip = ['busy', 'paused'].includes(entry.decision) ? entry.decision : null; // paused: P5.5, the owner's local switch
      const handled = recordTick(env, entry, { rotate: !skip });
      const now = Date.parse(entry.time);
      const ours = (s) => s.agent === entry.agent && ['busy', 'paused'].includes(s.reason);
      if (skip) recordSkip(env, { kind: entry.filter?.routine ? 'routine' : 'orchestrator', project: null, id: entry.filter?.routine ?? entry.agent, agent: entry.agent, reason: skip, now, version: api?.VERSION });
      else if (Object.values(readState(env).skips).some(ours)) clearSkips(env, (k, s) => ours(s));
      return { handled };
    },

    /**
     * The Log line of a routine run gets run_id, duration and host; a `--run` that belongs to another routine is refused. With summary fields
     * (`--did` ...; P5.13) the line is the parseable form of run-summary.mjs and always has the trailer; a board with `"summary": "required"` refuses a run without `--did`.
     */
    'routine-done-before'({ board, id, flags, env, text, source }) {
      const r = routineOf(board, id);
      const sum = collectFields(flags, text, { strict: board.config?.summary === 'required' });
      if (sum.error && r) return { refuse: sum.error };
      if (!r || sum.error || (!sum.structured && !cleanText(text, 1500))) return {}; // routineDone refuses these itself
      if (flags.run !== undefined && !(typeof flags.run === 'string' && RUN_ID_RE.test(flags.run))) return { refuse: '--run is an id of letters, digits and . _ : - (up to 64)' };
      const now = nowMs(env);
      const key = { kind: 'routine', project: projectOf(board), id };
      const anchor = r.header.last_run ?? null;
      const explicit = flags.run ?? (RUN_ID_RE.test(env.ROADCTL_RUN_ID ?? '') ? env.ROADCTL_RUN_ID : undefined);
      let plan = { run_id: runIdFor(`${key.kind}:${key.project}/${id}`, anchor, 1), run: null, problem: null };
      if (usable(env).ok) plan = attempt(() => locateRun(env, { ...key, runId: explicit, anchor })) ?? plan;
      else if (explicit) plan.run_id = explicit;
      if (plan.problem) return { refuse: plan.problem };
      if (!explicit && plan.run?.owner_answer_ids.length) return { refuse: 'this run has owner answers; finish with its explicit --run ID' };
      for (const w of sum.warnings) process.stderr.write(`roadctl routine done: warning: ${w}\n`);
      if (!sum.structured && !plan.run && !explicit) return { plan, now, anchor, key }; // no begin, no id, no summary fields: the Log line stays as it always was (old boards and tests); the ledger still gets the run
      const duration_s = plan.run?.started ? Math.max(0, Math.round((now - Date.parse(plan.run.started)) / 1000)) : null;
      const trailer = formatRunTrailer({ run_id: plan.run_id, duration_s, host: hostName(env), src: source === 'supervisor' ? 'supervisor' : null }); // P5.2: the supervisor records a run through this hook (an argument of the call, never the environment)
      const body = sum.structured ? formatLogText(sum.fields, 1500 - trailer.length - 1) : cleanText(text, 1500 - trailer.length - 1);
      return { text: `${body} ${trailer}`, plan, now, anchor, key, fields: sum.fields, duration_s };
    },

    /** After `routine done` recorded the run: the end record (the run found by the before hook, or a whole record when there was no begin); the summary text for the owner when the fields were given. */
    'routine-done-after'({ board, id, as, result, text, done, env, prior, api, source }) {
      if (!prior?.plan || !['recorded', 'recorded-local'].includes(done?.status)) return;
      if (source === 'supervisor') return; // P5.2: the supervisor writes the end of its own run (its outcome may be timeout or aborted, which routine done cannot say)
      const fields = prior.fields ?? { did: [cleanText(text, 120)] };
      attempt(() => finishRun(env, { runId: prior.plan.run_id, plan: prior.plan, ...prior.key, agent: as, model: routineOf(board, id)?.header.model ?? null, outcome: result, fields: { ...fields, writes: [`routine:${id}`] }, anchor: prior.anchor, now: prior.now, version: api.VERSION }));
      if (prior.fields) return { print: renderSummary({ kind: 'routine', project: prior.key.project, id, outcome: result, agent: as, duration_s: prior.duration_s, fields: prior.fields, unpublished: done.status === 'recorded-local' }, board.config?.language) };
    },

    /** A claim starts a run of the task (a claim still open is marked crashed first: the lease ran out and the card was taken over). */
    'claim-after'({ board, id, as, r, env, api }) {
      if (!['claimed', 'claimed-local'].includes(r?.status)) return;
      const current = env.ROADCTL_RUN_ID && readRuns(env).get(env.ROADCTL_RUN_ID);
      if (current?.source === 'supervisor' && current.outcome === 'started' && current.kind === 'task' && current.project === projectOf(board) && current.id === id && current.agent === as) return;
      const now = nowMs(env);
      const until = Date.parse(r.claim?.until ?? '');
      attempt(() => beginRun(env, { kind: 'task', project: projectOf(board), id, agent: as, model: null, anchor: r.claim?.at ?? null, deadlineMs: Number.isFinite(until) && until > now ? until : now + DEFAULT_TIMEOUT_MS, now, version: api.VERSION, supersede: true }));
    },

    /** A report with summary fields (P5.13): the REPORT line of the card is the parseable form, with the trailer; a board with `"summary": "required"` refuses a report without `--did`. */
    'report-before'({ board, id, as, text, flags, env }) {
      const sum = collectFields(flags, text, { strict: board.config?.summary === 'required' });
      if (sum.error) return { refuse: sum.error };
      if (!sum.structured) return {};
      for (const w of sum.warnings) process.stderr.write(`roadctl report: warning: ${w}\n`);
      const key = { kind: 'task', project: projectOf(board), id };
      const now = nowMs(env);
      let plan = { run_id: runIdFor(`task:${key.project}/${id}`, null, 1), run: null, problem: null };
      if (usable(env).ok) plan = attempt(() => locateRun(env, { ...key, anchor: null })) ?? plan;
      const duration_s = plan.run?.started ? Math.max(0, Math.round((now - Date.parse(plan.run.started)) / 1000)) : null;
      const trailer = formatRunTrailer({ run_id: plan.run_id, duration_s, host: hostName(env) });
      return { text: `${formatLogText(sum.fields, 1500 - 'REPORT: '.length - trailer.length - 1)} ${trailer}`, plan, now, key, fields: sum.fields, duration_s };
    },

    /** A report ends the run of the task (the report text is the first summary line when the agent gave no fields). */
    'report-after'({ board, id, as, r, text, env, api, prior }) {
      if (!['reported', 'reported-local'].includes(r?.status)) return;
      const key = { kind: 'task', project: projectOf(board), id };
      const now = prior?.now ?? nowMs(env);
      attempt(() => {
        const plan = prior?.plan ?? locateRun(env, { ...key, anchor: null });
        finishRun(env, { runId: plan.run_id, plan, ...key, agent: as, model: null, outcome: 'ok', fields: { ...(prior?.fields ?? { did: [cleanText(text, 120)] }), writes: [`card:${id}`] }, anchor: null, now, version: api.VERSION });
      });
      if (prior?.fields) return { print: renderSummary({ kind: 'task', project: key.project, id, outcome: 'ok', agent: as, duration_s: prior.duration_s, fields: prior.fields, unpublished: r.status === 'reported-local' }, board.config?.language) };
    },
  },

  /** Observer after the decision: skipped: limits (a closed gate with items) and skipped: not-due (a routine that is allowed but not due), folded. */
  tick({ env, agent, decision, items, routines = [], filter, api }) {
    if (!usable(env).ok) return;
    const now = nowMs(env);
    const version = api?.VERSION;
    const drop = [];
    if (decision === 'blocked-reserve' || decision === 'blocked-unknown') {
      for (const i of items.filter((x) => x.kind === 'RUN')) recordSkip(env, { kind: 'routine', project: i.project, id: i.id, agent, reason: 'limits', now, version });
      if (items.some((x) => x.kind !== 'RUN')) recordSkip(env, { kind: 'orchestrator', project: null, id: agent, agent, reason: 'limits', now, version });
    } else drop.push((k, s) => s.agent === agent && s.reason === 'limits');
    const looksAt = (r) => r.agent === agent && (!filter || (filter.routine ? r.id === filter.routine : !filter.kinds || filter.kinds.includes('run')));
    for (const r of routines.filter(looksAt)) {
      const key = `routine:${r.project}/${r.id}|${agent}`;
      if (!r.reasons.length && !r.due) recordSkip(env, { kind: 'routine', project: r.project, id: r.id, agent, reason: 'not-due', now, version });
      else drop.push((k, s) => k === key && s.reason === 'not-due');
    }
    if (drop.length) clearSkips(env, (k, s) => drop.some((f) => f(k, s)));
  },
};
