// P5.57: the operational policy of a routine obligation, on top of the trigger algebra of P5.11. A routine keeps every gate
// it already had (enabled, approval, HOLD, pause, hours, limits); this module adds the policy layer the owner decisions of
// 2026-11-26 describe: a service class with a freshness SLA, the effect classes Observe/Prepare/Act with different gates,
// expiring temporary overrides that never widen permissions, pre-approved execution fallbacks with provenance, and the
// typed path observation → problem → plan/card.
//
// Routine header keys this module declares (routineKeys): service (critical|standard|background), stale_after (a span, the
// explicit freshness deadline), night (defer|run: the behaviour outside `hours`), effect (observe|prepare|act), model_when
// (the user's condition under which a model may classify observations of this routine), execution_contract and
// execution_fallbacks (base64url JSON, the exact contracts) with execution_approval (`who at=DATE hash=sha256-v1:...`,
// the same shape as the card contracts of P5.56), act_approval and act_idempotency (the narrow Act approval), and
// last_execution (run state: the provenance line of the last fallback run). All of them but last_execution are covered by
// the routine approval hash (P5.15): changing the policy needs a fresh `routine on`.
//
// Everything a routine declares is fail closed: a policy gate that cannot be evaluated refuses the run with the reason that
// names the way out. Overrides live in the machine state (service-policy.json next to runs.jsonl), always carry an expiry
// and can never change agent, model, environment, scope or approvals, and never lift a HOLD (`routine resume` stays the
// owner's only way out). Observations live in service-policy-observations.jsonl: a stable key is one episode within its board
// (the real path of the board directory, so two boards that share a basename stay distinct), its routine and its key, and a
// lookup never crosses scopes; repeats update it; confidence is recorded and never read by any gate. The proposal file and the
// routed card of an episode carry an identity hashed over the serialized (routine, key) pair (policy-<board tag>-<pair hash>.json,
// obs-<pair hash>, the plan_key of the card), so routine `a-` with key `b` and routine `a` with key `-b` — any composition —
// never mixes files, card identities or routes. Every record first attaches to its episode by scope (the exact board, else the
// one legacy episode the named scope fits, else the one episode of the key that matches the scope a boardless record names);
// then each episode replays its records in the order of their `at`, whatever the order of the file: an observation after a fix
// reopens the problem, a resolution closes it again, and the route stays — one fix is counted once. A record that matches zero
// or several episodes stays unattached, and an unattached resolution refuses further routing or correction of that key.
// Routing a recorded problem goes through the model-free planner check (P5.34): in-mandate is planned, a duplicate creates no
// card, out-of-mandate stays a proposal for the owner. The proposal is apply-ready: it carries the current plan basis and a
// planner question, so `plan check` and `plan apply` work on it without editing the JSON. Resolving an episode needs a route of
// its own: the holder of the card it was routed to (a proposed route once the owner applies the proposal), or a live mandate
// whose goal the route named in-mandate — and, when the owner's registry exists, an executor it lists, the same admission a
// claim applies; a refused route and a matching card without a route give no authority, and the observing routine itself,
// whatever its scope, resolves nothing.
//
// Node standard library only, no side effects at import, no machine clock: `now` is an argument everywhere it matters.
// Run: node --test scripts/roadctl/service-policy.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appendLine, beginRun, finishRun, isoAt, nowMs, stateDir } from './run-store.mjs';
import { timeoutMs } from './run-ledger.mjs';
import { executionApprovalHash, executionFingerprint } from './portfolio.mjs';
import { changeHeader, log as insertLog } from './owner-questions.mjs';
import { checkPlan, currentBasis, registryView } from './plan.mjs';
import { readMandate } from './mandate.mjs';

export const SERVICE_REQUIRES = '0.20.0'; // the first roadctl that knows the policy keys: a board raises `requires` to it before the keys are written
export const POLICY_KEYS = ['service', 'stale_after', 'night', 'effect', 'model_when', 'execution_contract', 'execution_fallbacks', 'execution_approval', 'act_approval', 'act_idempotency', 'fallback_override', 'last_execution'];
export const SERVICE_CLASSES = ['critical', 'standard', 'background'];
export const EFFECT_CLASSES = ['observe', 'prepare', 'act'];
export const NIGHT_MODES = ['defer', 'run'];
export const OVERRIDE_KINDS = ['pause', 'snooze', 'skip-next', 'run-once', 'frequency', 'night', 'fallback'];
const DEFAULT_SLA_MS = { critical: null, standard: 864e5, background: 7 * 864e5 }; // critical needs an explicit stale_after
const STATE_CHECK_FRESH_MS = 3600e3; // the pre-action current-state check of an Act run: fresh within stale_after, else one hour
const KEY_RE = /^[A-Za-z0-9._-]{1,40}$/; // the stable problem key, the same shape `routine observe` accepts: every key the grammar ever allowed stays routable
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/;
const ACT_APPROVAL_RE = /^\S+ at=\d{4}-\d{2}-\d{2} source=\S/;
const FRESH_FALLBACK_MS = 3600e3;
const lc = (s) => String(s ?? '').toLowerCase();
const clean = (s, n = 100) => String(s ?? '').replace(/[\u0000-\u001f\u007f`<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString('base64url');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s ?? ''), 'base64url').toString('utf8')); } catch { return null; } };
const shortFp = (x) => executionFingerprint(x).fingerprint.slice('sha256-v1:'.length, 'sha256-v1:'.length + 12);
const stateKey = (project, id) => `${path.basename(String(project ?? ''))}/${id}`;
/** The machine-wide identity of a board is the real path of its directory: two boards that share a basename stay distinct (P5.57 review). */
const boardIdOf = (board) => fs.realpathSync(board.dir);
const boardTagOf = (board) => crypto.createHash('sha256').update(boardIdOf(board)).digest('hex').slice(0, 8);
/** The unambiguous identity of one episode: a short hash over the serialized (routine, key) pair. Routine `a-` with key `b` and routine `a` with key `-b` — any composition the key grammar ever allowed — can never produce the same identity (P5.57 review). */
export const episodeHash = (routine, key) => crypto.createHash('sha256').update(JSON.stringify([String(routine ?? ''), String(key ?? '')])).digest('hex').slice(0, 16);
/** The card identity of one episode doubles as the plan_key of the routed card: short and inside the card-id grammar. */
export const episodeCardId = (routine, key) => `obs-${episodeHash(routine, key)}`;
/** The proposal file of one episode: the board tag scopes the board, the pair hash scopes the episode. */
const episodeProposalName = (board, routine, key) => `policy-${boardTagOf(board)}-${episodeHash(routine, key)}.json`;

/** `30m`, `2h`, `1d`: 5 minutes to 30 days, the grammar of `every` and `timeout`. */
export function parseSpan(s) {
  const m = String(s ?? '').trim().match(/^(\d+)(m|h|d)$/);
  if (!m) return { error: 'must be a span like 30m, 2h or 1d' };
  const ms = Number(m[1]) * { m: 60e3, h: 3600e3, d: 864e5 }[m[2]];
  if (ms < 5 * 60e3) return { error: 'is at least 5m' };
  if (ms > 30 * 864e5) return { error: 'is at most 30d' };
  return { ms };
}

// ---------------------------------------------------------------- the policy of one routine (pure functions of the header)

/** The freshness SLA of a routine: { ms, source } — the explicit `stale_after`, else the service class default, else none. */
export function freshness(header) {
  const span = parseSpan(header.stale_after);
  if (!span.error) return { ms: span.ms, source: 'explicit' };
  const svc = lc(header.service);
  if (svc in DEFAULT_SLA_MS && DEFAULT_SLA_MS[svc] !== null) return { ms: DEFAULT_SLA_MS[svc], source: 'default' };
  return { ms: null, source: svc === 'critical' ? 'required' : 'none' };
}

export function buildContract({ agent, model, env, timeout_s }) {
  return { agent: String(agent ?? ''), profile: '', provider: '', model: String(model ?? ''), environment: String(env ?? ''), access: [], tools: [], effort: '', timeout_s: Number(timeout_s) || null, limits: null };
}

export const contractOf = (header) => buildContract({ agent: header.agent, model: header.model, env: header.env, timeout_s: timeoutMs(header.timeout) / 1000 });

/** The approved execution contracts of a routine: { ok, primary, fallbacks, digest } or { ok: false, reason }; null without `execution_contract`. The same rule as the card contracts of P5.56. */
export function routineContracts(header) {
  if (header.execution_contract === undefined) return null;
  const primary = unb64(header.execution_contract);
  if (!primary || typeof primary !== 'object' || Array.isArray(primary)) return { ok: false, primary: null, fallbacks: [], reason: 'execution contract is missing or malformed' };
  const fallbacks = header.execution_fallbacks === undefined ? [] : unb64(header.execution_fallbacks);
  if (!Array.isArray(fallbacks) || fallbacks.some((f) => !f || typeof f.contract !== 'object')) return { ok: false, primary, fallbacks: [], reason: 'execution fallbacks are malformed' };
  const digest = executionApprovalHash(primary, fallbacks);
  const approval = String(header.execution_approval ?? '');
  if (!/^\S+ at=\d{4}-\d{2}-\d{2} hash=sha256-v1:[0-9a-f]{64}$/.test(approval) || !approval.endsWith(`hash=${digest}`)) return { ok: false, primary, fallbacks, digest, reason: 'execution contract is not approved for this exact content: roadctl policy approve ID --by NAME' };
  return { ok: true, primary, fallbacks, digest };
}

/** The deterministic choice of an executor for one run: only the primary fingerprint or the fingerprint of a pre-approved fallback (or an unexpired temporary one) is allowed. */
export function fallbackDecision(header, want, temp = null) {
  const c = routineContracts(header);
  if (!c) {
    if (String(want.agent ?? '') === String(header.agent ?? '')) return { allowed: true, matched: 'primary', reason: 'primary' };
    return { allowed: false, reason: `no approved fallback: only the routine's agent (${clean(header.agent ?? '-', 60)}) runs it` };
  }
  if (!c.ok) return { allowed: false, reason: c.reason };
  const e = executionFingerprint(c.primary);
  const a = executionFingerprint(want);
  if (e.fingerprint === a.fingerprint) return { allowed: true, matched: 'primary', expected: c.primary, actual: want, reason: 'primary' };
  const i = c.fallbacks.findIndex((f) => executionFingerprint(f.contract).fingerprint === a.fingerprint);
  if (i >= 0) return { allowed: true, matched: `fallback:${i + 1}`, expected: c.primary, actual: c.fallbacks[i].contract, reason: clean(c.fallbacks[i].reason ?? 'approved fallback', 80), fallback: true };
  const approvedFps = new Set(c.fallbacks.map((f) => executionFingerprint(f.contract).fingerprint)); // a temporary override never widens the approved list (P5.57 review)
  if (temp && approvedFps.has(executionFingerprint(temp.contract).fingerprint) && executionFingerprint(temp.contract).fingerprint === a.fingerprint && Date.parse(temp.until ?? '') > nowOf()) return { allowed: true, matched: 'fallback:override', expected: c.primary, actual: temp.contract, reason: `${clean(temp.reason ?? 'temporary fallback', 60)} (until ${temp.until})`, fallback: true };
  return { allowed: false, expected: c.primary, actual: want, reason: 'execution fingerprint changed: only a pre-approved fallback may run it' };
}
const nowOf = () => nowMs();

/** The temporary fallback while it has not expired: { contract, reason, until } or null. Header-based (visible in git, one line); read by roadctl.mjs (`routine done`). */
export function fallbackOverride(header, now = nowMs()) {
  const o = header.fallback_override !== undefined ? unb64(header.fallback_override) : null;
  return o && o.contract && typeof o.contract === 'object' && Number.isFinite(Date.parse(o.until ?? '')) && Date.parse(o.until) > now ? { contract: o.contract, reason: o.reason, until: o.until } : null;
}

// ---------------------------------------------------------------- machine state: overrides, state checks, shadow counts

const POLICY_STATE_FILE = 'service-policy.json';
const policyStatePath = (env = process.env) => path.join(stateDir(env), POLICY_STATE_FILE);

export function readPolicyState(env = process.env) {
  try {
    const s = JSON.parse(fs.readFileSync(policyStatePath(env), 'utf8'));
    if (s && typeof s === 'object' && !Array.isArray(s) && typeof s.overrides === 'object' && s.overrides !== null) return s;
  } catch { /* missing or broken: the safe start is an empty policy state */ }
  return { v: 1, overrides: {}, checks: {}, shadows: {} };
}

function writePolicyState(env, state) {
  const file = policyStatePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`);
  fs.renameSync(tmp, file);
}

export function activeOverrides(state, key, now = nowMs()) {
  return (state.overrides[key] ?? []).filter((o) => Date.parse(o.until ?? '') > now);
}

function addOverride(env, key, entry) {
  const s = readPolicyState(env);
  const list = (s.overrides[key] ?? []).filter((o) => o.kind !== entry.kind && Date.parse(o.until ?? '') > nowOf());
  list.push(entry);
  s.overrides[key] = list;
  writePolicyState(env, s);
}

function dropOverride(env, key, kind) {
  const s = readPolicyState(env);
  s.overrides[key] = (s.overrides[key] ?? []).filter((o) => o.kind !== kind);
  writePolicyState(env, s);
}

// ---------------------------------------------------------------- the gates: one evaluation for the hook, preview and show

/**
 * The policy gates of one routine: { reasons, waive, fresh }. `reasons` refuse the run (they land in routineRows and so in
 * tick, list, show, status, digest and lint); `waive` may only lift the hours gate, and only for an explicit night policy or
 * an unexpired night override. Fail closed: anything unreadable is a refusal.
 */
export function policyGates({ board, header, now = nowMs(), env = process.env, api, state = readPolicyState(env) }) {
  const reasons = [];
  const waive = [];
  const present = POLICY_KEYS.filter((k) => header[k] !== undefined);
  const requiresOk = (api?.compareVersions(board?.config?.requires ?? '', SERVICE_REQUIRES) ?? -1) >= 0;
  if (present.length && !requiresOk) reasons.push(`policy keys need requires ${SERVICE_REQUIRES}: update every roadctl copy, then raise requires (refusing until then)`);
  if (!requiresOk && !present.length) return { reasons, waive, fresh: null, policy: null };
  const scopes = api?.scopesOf ? api.scopesOf(header.approved) : String(header.approved ?? '').includes('external') ? ['external'] : [];
  const svc = lc(header.service);
  if (header.service !== undefined && !SERVICE_CLASSES.includes(svc)) reasons.push(`service must be ${SERVICE_CLASSES.join(', ')}`);
  if (header.stale_after !== undefined && parseSpan(header.stale_after).error) reasons.push(`stale_after ${clean(header.stale_after, 20)} ${parseSpan(header.stale_after).error}`);
  if (header.night !== undefined && !NIGHT_MODES.includes(lc(header.night))) reasons.push(`night must be ${NIGHT_MODES.join(' or ')}`);
  const effect = header.effect === undefined ? 'observe' : lc(header.effect);
  if (header.effect !== undefined && !EFFECT_CLASSES.includes(effect)) reasons.push(`effect must be ${EFFECT_CLASSES.join(', ')}`);
  const fresh = freshness(header);
  const c = routineContracts(header);
  if (c && !c.ok) reasons.push(c.reason);
  if (c?.ok && (String(c.primary.agent ?? '') !== String(header.agent ?? '') || String(c.primary.model ?? '') !== String(header.model ?? '') || String(c.primary.environment ?? '') !== String(header.env ?? ''))) reasons.push('execution contract does not match the routine: approve again (roadctl policy approve ID --by NAME)');
  // Act: the separate narrow approval, the idempotency key and a fresh current-state check; external scope is always Act.
  if (effect === 'act') {
    if (!ACT_APPROVAL_RE.test(String(header.act_approval ?? ''))) reasons.push('act needs its own narrow approval: roadctl policy approve ID --act --by NAME --source REF');
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(String(header.act_idempotency ?? ''))) reasons.push('act needs an idempotency key: roadctl policy approve ID --act --idempotency KEY');
    const check = state.checks[stateKey(board?.project, header.id)];
    const freshMs = fresh.ms ?? STATE_CHECK_FRESH_MS;
    const checkFresh = check && Number.isFinite(Date.parse(check.at)) && now - Date.parse(check.at) < freshMs;
    if (!checkFresh) reasons.push(`act needs a current-state check within ${fresh.ms ? `${Math.round(fresh.ms / 60000)}m` : '1h'}: roadctl policy state-check ID --found "..."`);
  }
  if (scopes.includes('external') && effect !== 'act') reasons.push(`external scope is effect act: record the narrow approval first (effect is ${effect})`);
  // Overrides: always expiring, never widening. pause/snooze/skip-next/frequency refuse; night waives the hours gate.
  const key = stateKey(board?.project, header.id);
  const active = activeOverrides(state, key, now);
  for (const o of active) {
    if (['pause', 'snooze'].includes(o.kind)) reasons.push(`${o.kind} override until ${o.until} (by ${clean(o.by ?? '-', 40)})`);
    else if (o.kind === 'skip-next') reasons.push(`skip-next override: this due is skipped (by ${clean(o.by ?? '-', 40)})`);
    else if (o.kind === 'frequency' && parseSpan(o.every).ms > 0) {
      const last = Date.parse(header.last_run ?? '');
      if (Number.isFinite(last) && now - last < parseSpan(o.every).ms) reasons.push(`frequency override: not before ${new Date(last + parseSpan(o.every).ms).toISOString().replace('.000Z', 'Z')} (until ${o.until})`);
    } else if (o.kind === 'night') waive.push('outside hours');
    // run-once and expired overrides change nothing here; fallback only matters to the executor choice
  }
  if (lc(header.night ?? '') === 'run') waive.push('outside hours');
  // the overdue warning is switched on by an explicit `stale_after` (a9): the default SLA of a class is shown, it never warns
  const overdue = fresh.source === 'explicit' && fresh.ms !== null && Number.isFinite(Date.parse(header.last_run ?? '')) && now - Date.parse(header.last_run) > fresh.ms;
  return { reasons, waive: [...new Set(waive)], fresh: { ...fresh, overdue }, policy: { effect, service: header.service === undefined ? null : svc, night: header.night === undefined ? 'defer' : lc(header.night), keys: present.length } };
}

// ---------------------------------------------------------------- observations: typed records with provenance, one episode per stable key

const OBSERVATIONS_FILE = 'service-policy-observations.jsonl';
const observationsPath = (env = process.env) => path.join(stateDir(env), OBSERVATIONS_FILE);

export function readObservations(env = process.env) {
  let lines = [];
  try {
    lines = fs.readFileSync(observationsPath(env), 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { /* no file yet */ }
  // One episode per (board, routine, key): the board is the real path of the board directory, so two boards that share a basename never mix, even on
  // the same key (P5.57 review). Legacy records carry project (the basename) and routine without a board and keep their own episodes. Attachment comes
  // first, chronology second (P5.57 review): every record first finds its episode by scope — a routed or resolution record by the exact board, else the
  // one legacy episode its scope fits, else, without a board, the one episode of the key that matches the scope it names — and then each episode
  // replays its records in the order of their `at`, whatever the order of the file: an observation after a fix reopens the problem, a resolution after
  // it closes it again. Anything that matches zero or several episodes stays unattached: a guess across scopes is never made, and an unattached
  // resolution refuses any further routing or correction of that key, because one fix is counted once.
  const episodes = new Map();
  const positions = new Map(lines.map((e, i) => [e, i]));
  const bucket = (e) => `${e.board ?? ''}|${e.project ?? ''}|${e.routine ?? ''}|${e.key}`;
  const valid = (e) => e && typeof e.key === 'string' && KEY_RE.test(e.key);
  for (const e of lines) {
    if (!valid(e) || e.event !== 'observation') continue;
    const b = bucket(e);
    const ep = episodes.get(b) ?? { bucket: b, key: e.key, board: e.board ?? null, project: e.project ?? null, routine: e.routine ?? null, records: [] };
    ep.records.push(e);
    episodes.set(b, ep);
  }
  const unattached = [];
  for (const e of lines) {
    if (!valid(e) || !['routed', 'resolution'].includes(e.event)) continue;
    const sameKey = [...episodes.values()].filter((ep) => ep.key === e.key);
    const agree = (ep) => (e.project === undefined || (ep.project ?? null) === (e.project ?? null)) && (e.routine === undefined || (ep.routine ?? null) === (e.routine ?? null));
    let candidates = e.board !== undefined ? sameKey.filter((ep) => ep.board === e.board && agree(ep)) : sameKey.filter(agree);
    if (!candidates.length && e.board !== undefined) candidates = sameKey.filter((ep) => ep.board == null && agree(ep)); // the episode predates the board identity
    if (candidates.length !== 1) { unattached.push({ event: e.event, key: e.key, board: e.board, project: e.project, routine: e.routine, matches: candidates.length }); continue; }
    candidates[0].records.push(e);
  }
  const out = [];
  for (const ep of episodes.values()) {
    const ordered = ep.records.map((e) => [e, positions.get(e)]).sort(([a, ai], [b, bi]) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0) || ai - bi);
    const view = { key: ep.key, board: ep.board, project: ep.project, routine: ep.routine, count: 0, first_seen: null, last_seen: null, last: null, resolved: null, routed: null };
    for (const [e] of ordered) {
      if (e.event === 'observation') {
        view.count += 1;
        view.first_seen = view.first_seen ?? e.at;
        view.last_seen = e.at;
        view.last = { at: e.at, source: e.source, agent: e.agent ?? null, model: e.model ?? null, confidence: e.confidence ?? null, text: e.text ?? '' };
        view.routine = e.routine ?? view.routine;
        view.project = e.project ?? view.project;
        view.board = e.board ?? view.board;
        view.resolved = null; // a repeat after the fix reopens the episode; the route below stays and keeps one fix per problem
      } else if (e.event === 'routed') view.routed = { at: e.at, title: e.title ?? '', result: e.result ?? '', goal: e.goal ?? null, roadmap: e.roadmap ?? null, mandate: e.mandate ?? null };
      else view.resolved = { at: e.at, by: e.by, note: e.note ?? '' };
    }
    out.push(view);
  }
  return { episodes: out, lines, unattached };
}

export function recordObservation(env, entry) {
  const file = observationsPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return appendLine(file, entry);
}

/** Provenance is stored with every observation; confidence never comes back out of a record into a permission (no gate reads it). The lookup is scoped: the exact board when the caller knows it, else the single legacy episode of the project (basename); never one of another board or routine. */
export function episodeOf(env, key, scope = null) {
  const all = readObservations(env).episodes.filter((e) => e.key === key);
  const hits = scope?.board ? all.filter((e) => e.board === scope.board && (!scope.routine || e.routine === scope.routine))
    : all.filter((e) => e.board == null && (!scope?.project || e.project === scope.project) && (!scope?.routine || e.routine === scope.routine));
  return hits.length === 1 ? hits[0] : null;
}

// ---------------------------------------------------------------- the module

/** The episodes of one key that belong to this board: the exact board scope first; the legacy records (no board, basename project) only when no exact record exists. */
function episodesForKey(episodes, key, { boardId, project, routineFilter }) {
  const all = episodes.filter((e) => e.key === key && (!routineFilter || e.routine === routineFilter));
  const exact = all.filter((e) => e.board === boardId);
  return exact.length ? exact : all.filter((e) => e.board == null && e.project === project);
}

/** The episode of this key that carries a route or a fix under the OTHER kind of identity — a legacy record (no board) beside a scoped one, or the reverse: the basename cannot prove or disprove that it is the same problem, so acting again would count one fix twice. Two scoped episodes of two boards that share a basename stay separate: both identities are proven. */
const resolvedTwinOf = (episodes, key, ep, project) => episodes.find((x) => x.key === key && x !== ep && (x.routine ?? null) === (ep.routine ?? null) && (x.project == null || (x.project ?? null) === (ep.project ?? project)) && (x.board == null) !== (ep.board == null) && (x.routed || x.resolved));

/** The resolution of this key that matched several episodes and so is attached to nobody: it may already be this episode's fix. */
const orphanResolutionOf = (unattached, key, ep, project) => unattached.find((u) => u.event === 'resolution' && u.key === key && (u.board === undefined || u.board === (ep.board ?? null)) && (u.project === undefined || u.project === (ep.project ?? project)) && (u.routine === undefined || u.routine === (ep.routine ?? null)));

const findRoutineOrThrow = (board, id) => {
  const r = (board.routines ?? []).find((x) => x.header.id === id);
  if (!r) throw new Error(`no routine with id ${clean(id, 40)}`);
  if (board.routines.filter((x) => x.header.id === id).length > 1) throw new Error(`${id} is a duplicate routine id; run roadctl lint`);
  return r;
};

/**
 * The executor context of one run request (P5.57 a2): the primary contract for the routine's own agent; for another agent the
 * single contract that names it (the approved fallback runs with the model and environment of its contract). Explicit --model /
 * --env narrow that choice and must not contradict it. Ambiguity is an error, never a guess.
 */
function executorContext(header, agent, model, env) {
  const primary = contractOf(header);
  if (String(agent) === String(header.agent)) return { want: { ...primary, ...(model !== undefined ? { model } : {}), ...(env !== undefined ? { environment: env } : {}) }, ambiguity: null };
  const c = routineContracts(header);
  const pool = [...(c?.ok ? c.fallbacks.map((f) => f.contract) : []), ...(fallbackOverride(header) ? [fallbackOverride(header).contract] : [])];
  const seenFp = new Set(); // an override that names an approved fallback is the same contract, not a second opinion
  const named = pool.filter((x) => { const fp = executionFingerprint(x).fingerprint; if (seenFp.has(fp)) return false; seenFp.add(fp); return true; }).filter((x) => String(x.agent) === String(agent));
  if (named.length > 1) return { want: null, ambiguity: `${agent} is named by ${named.length} contracts; pass --model and --env of the one you mean` };
  if (named.length === 1) {
    const want = { ...named[0] };
    if ((model !== undefined && String(model) !== String(want.model)) || (env !== undefined && String(env) !== String(want.environment))) return { want: null, ambiguity: `the contract of ${agent} is model ${want.model} in ${want.environment}` };
    return { want, ambiguity: null };
  }
  return { want: { ...primary, agent }, ambiguity: null };
}

const POLICY_USAGE = 'usage: roadctl policy preview <id> [--json] | set <id> --by NAME [--service critical|standard|background] [--stale-after SPAN] [--night defer|run] [--effect observe|prepare|act] [--model-when TEXT] [--clear] | approve <id> --by NAME [--act --source REF --idempotency KEY] [--fallback "AGENT,MODEL,ENV" --fallback-reason R] | fallback <id> --agent A [--model M] [--env E] [--json] | begin <id> --as AGENT [--model M] [--env E] [--run ID] [--json] | state-check <id> --found TEXT [--as AGENT] | shadow <id> --as AGENT --did TEXT | override <id> --kind K --until ISO|--for SPAN --by NAME [--every SPAN] [--fallback "A,M,E"] [--reason R] [--clear] | observation <id> < observation.json | escalate <key> --title T --goal G|--roadmap R [--check "method: text"] [--routine ID] | resolve <key> --by AGENT [--mandate] [--note T] [--routine ID]';

function writeRoutine(r, { by, message }) {
  return `not committed: run roadctl save; the policy is part of the approval hash, so run roadctl routine on ${r.header.id} --by NAME --source REF again${by ? ` (recorded for ${clean(by, 40)}: ${clean(message, 80)})` : ''}`;
}

/** The machine-state manual-due file of one routine on this machine: the same file `routine due` and `run-now` write (shared state dir). */
const dueFileOf = (board, id, env) => path.join(stateDir(env), 'routine-due', `${crypto.createHash('sha256').update(JSON.stringify([fs.realpathSync(board.dir), id])).digest('hex')}.json`);

const setKeys = (t, entries) => {
  for (const [k, v] of Object.entries(entries)) t = changeHeader(t, k, v === null ? null : String(v));
  return t;
};

function preview(board, r, { api, env, now }) {
  const header = r.header;
  const gates = policyGates({ board, header, now, env, api });
  const c = routineContracts(header);
  const key = stateKey(board.project, header.id);
  const state = readPolicyState(env);
  const active = activeOverrides(state, key, now);
  const checks = state.checks[key] ?? null;
  const fresh = gates.fresh;
  const deadline = fresh.ms !== null && Number.isFinite(Date.parse(header.last_run ?? '')) ? new Date(Date.parse(header.last_run) + fresh.ms).toISOString().replace('.000Z', 'Z') : null;
  const lines = [
    `policy ${header.id}: effect ${gates.policy.effect} | service ${gates.policy.service ?? 'none'} | freshness ${fresh.ms !== null ? `${fresh.source} stale after ${Math.round(fresh.ms / 60000)}m` : fresh.source}${deadline ? ` | fresh until ${deadline}` : ''}${fresh.overdue ? ' | STALE: overdue now' : ''} | night ${gates.policy.night} | cadence ${header.every ? `every ${header.every}` : header.calendar ? `calendar ${clean(header.calendar, 40)}` : header.once_at ? `once_at ${header.once_at}` : '?'}`,
    `execution: ${c ? `${shortFp(c.primary)} ${c.ok ? 'approved' : 'NOT approved'}; fallbacks ${c.fallbacks.length}` : `no contract (agent ${clean(header.agent ?? '-', 40)} runs it)`}${header.last_execution ? ` | last run: ${clean(header.last_execution, 120)}` : ''}`,
    `gates would refuse: ${gates.reasons.length ? gates.reasons.join('; ') : 'nothing'}`,
  ];
  if (active.length) lines.push(`overrides: ${active.map((o) => `${o.kind} until ${o.until}`).join(', ')}`);
  if (header.model_when) lines.push(`model analysis when: ${clean(header.model_when, 120)}`);
  if (checks) lines.push(`last state check: ${checks.at} by ${clean(checks.by ?? '-', 40)}: ${clean(checks.found ?? '', 80)}`);
  const shadows = state.shadows[key]?.count ?? 0;
  if (header.enabled !== 'true') lines.push(shadows ? `shadow runs: ${shadows} — ready to propose enable (the owner runs roadctl routine on ${header.id})` : 'draft: no shadow run yet (roadctl policy shadow)');
  return {
    text: lines.join('\n'),
    json: {
      id: header.id, effect: gates.policy.effect, service: gates.policy.service, freshness: { ...fresh, deadline, overdue: fresh.overdue }, night: gates.policy.night, cadence: { every: header.every ?? null, calendar: header.calendar ?? null, hours: header.hours ?? null }, model_when: header.model_when ?? null,
      execution: c ? { approved: c.ok, primary_fingerprint: shortFp(c.primary), fallbacks: c.fallbacks.map((f) => ({ fingerprint: shortFp(f.contract), reason: f.reason ?? '', agent: f.contract.agent, model: f.contract.model, environment: f.contract.environment })) } : { approved: null, primary_fingerprint: null, fallbacks: [] },
      act: { approval: header.act_approval ?? null, idempotency: header.act_idempotency ?? null, state_check: checks },
      overrides: active.map((o) => ({ kind: o.kind, until: o.until, by: o.by })), shadow_runs: shadows, gates: { reasons: gates.reasons }, last_execution: header.last_execution ?? null,
    },
  };
}

function policyCommand(ctx) {
  const { flags, args, out, env, api } = ctx;
  const sub = args[1] ?? '';
  const str = (k) => (typeof flags[k] === 'string' && flags[k] && !flags[k].startsWith('--') ? flags[k] : undefined);
  const boardOf = () => {
    const dir = api.findBoard(process.cwd(), typeof flags.board === 'string' ? flags.board : undefined, env);
    if (!dir) throw new Error('no board found; run inside the project or use --board DIR / --project NAME');
    return api.loadBoard(dir);
  };
  const requiresGuard = (board) => {
    if ((api.compareVersions(board.config.requires ?? '', SERVICE_REQUIRES) ?? -1) < 0) throw new Error(`this board has requires ${board.config.requires ?? 'none'}: the policy keys need ${SERVICE_REQUIRES}. Update roadctl on every machine first, then raise requires, then write the keys`);
  };
  const now = nowMs(env);
  if (sub === 'preview' || sub === 'show') {
    if (!args[2]) throw new Error(POLICY_USAGE);
    const board = boardOf();
    const p = preview(board, findRoutineOrThrow(board, args[2]), { api, env, now });
    out(flags.json ? JSON.stringify(p.json, null, 2) : p.text);
    return 0;
  }
  if (sub === 'set') {
    const id = args[2];
    if (!id || !str('by')) throw new Error('usage: roadctl policy set <id> --by NAME [--service S] [--stale-after SPAN] [--night N] [--effect E] [--model-when TEXT] [--clear]; the owner decides this');
    const board = boardOf();
    requiresGuard(board);
    const r = findRoutineOrThrow(board, id);
    const clear = flags.clear === true;
    const entries = {};
    if (clear) for (const k of ['service', 'stale_after', 'night', 'effect', 'model_when']) entries[k] = null;
    if (flags.service !== undefined) { if (!SERVICE_CLASSES.includes(lc(str('service')))) throw new Error(`--service must be ${SERVICE_CLASSES.join(', ')}`); entries.service = lc(str('service')); }
    if (flags['stale-after'] !== undefined) { const s = parseSpan(str('stale-after')); if (s.error) throw new Error(`--stale-after ${s.error}`); entries.stale_after = str('stale-after'); }
    if (flags.night !== undefined) { if (!NIGHT_MODES.includes(lc(str('night')))) throw new Error(`--night must be ${NIGHT_MODES.join(' or ')}`); entries.night = lc(str('night')); }
    if (flags.effect !== undefined) { if (!EFFECT_CLASSES.includes(lc(str('effect')))) throw new Error(`--effect must be ${EFFECT_CLASSES.join(', ')}`); entries.effect = lc(str('effect')); }
    if (flags['model-when'] !== undefined) { if (!clear && !clean(str('model-when'), 160)) throw new Error('--model-when needs the condition as text'); entries.model_when = clear ? null : clean(str('model-when'), 160); }
    if (!Object.keys(entries).length) throw new Error('nothing to set: name at least one of --service, --stale-after, --night, --effect, --model-when, or --clear');
    const raw = fs.readFileSync(r.file, 'utf8').replace(/\r\n/g, '\n');
    const t = setKeys(raw, entries);
    const message = `POLICY ${clear ? 'cleared' : 'set'} ${Object.entries(entries).map(([k, v]) => `${k}=${v === null ? '-' : clean(v, 40)}`).join(' ')}`;
    fs.writeFileSync(r.file, insertLog(t, api.today(env), str('by'), message));
    out(`${id}: ${message.toLowerCase()}. ${writeRoutine(r, { by: str('by'), message })}`);
    return 0;
  }
  if (sub === 'approve') {
    const id = args[2];
    if (!id || !str('by')) throw new Error('usage: roadctl policy approve <id> --by NAME [--act --source REF --idempotency KEY] [--fallback "AGENT,MODEL,ENV" --fallback-reason R]; the owner decides this');
    const board = boardOf();
    requiresGuard(board);
    const r = findRoutineOrThrow(board, id);
    const raw = fs.readFileSync(r.file, 'utf8').replace(/\r\n/g, '\n');
    if (flags.act) {
      const source = str('source');
      const key = str('idempotency');
      if (!source || !key) throw new Error('policy approve --act needs --source REF (where the owner said so) and --idempotency KEY');
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(key)) throw new Error('--idempotency must be a short token (letters, digits, . _ : -)');
      const t = setKeys(raw, { act_approval: `${clean(str('by'), 60)} at=${api.today(env)} source=${clean(source, 150)}`, act_idempotency: key });
      fs.writeFileSync(r.file, insertLog(t, api.today(env), str('by'), `POLICY act approved source=${clean(source, 80)} idempotency=${key}`));
      out(`${id}: act approved (idempotency ${key}). ${writeRoutine(r, { by: str('by'), message: 'act approval' })}`);
      return 0;
    }
    const primary = contractOf(r.header);
    if (!TOKEN_RE.test(primary.agent) || !TOKEN_RE.test(primary.environment)) throw new Error(`the routine has no usable agent/env: set agent, model and env first (roadctl routine new does)`);
    const fallbackFlags = Array.isArray(flags.fallback) ? flags.fallback : flags.fallback ? [flags.fallback] : [];
    const reasonFlags = Array.isArray(flags['fallback-reason']) ? flags['fallback-reason'] : flags['fallback-reason'] ? [flags['fallback-reason']] : [];
    const fallbacks = fallbackFlags.map((f, i) => {
      const [agent, model, environment] = String(f).split(',');
      if (!TOKEN_RE.test(agent ?? '') || !TOKEN_RE.test(model ?? '') || !TOKEN_RE.test(environment ?? '')) throw new Error(`--fallback "${clean(f, 40)}" must be AGENT,MODEL,ENV`);
      return { contract: buildContract({ agent, model, env: environment, timeout_s: primary.timeout_s }), reason: clean(reasonFlags[i] ?? reasonFlags.at(-1) ?? 'reserve', 80) };
    });
    const seen = new Set([executionFingerprint(primary).fingerprint]);
    const agents = new Set();
    for (const f of fallbacks) {
      const fp = executionFingerprint(f.contract).fingerprint;
      if (seen.has(fp)) throw new Error('a fallback must differ from the primary and from every other fallback');
      if (agents.has(f.contract.agent)) throw new Error(`two fallback contracts name ${f.contract.agent}: an executor is matched by its agent, name it once`);
      seen.add(fp); agents.add(f.contract.agent);
    }
    const entries = { execution_contract: b64(primary), ...(fallbacks.length ? { execution_fallbacks: b64(fallbacks) } : { execution_fallbacks: null }), execution_approval: `${clean(str('by'), 60)} at=${api.today(env)} hash=${executionApprovalHash(primary, fallbacks)}` };
    const t = setKeys(raw, { ...entries, fallback_override: null });
    fs.writeFileSync(r.file, insertLog(t, api.today(env), str('by'), `POLICY execution contract approved${fallbacks.length ? ` with ${fallbacks.length} fallback(s)` : ''}`));
    out(`${id}: execution contract approved${fallbacks.length ? `, ${fallbacks.length} fallback(s): ${fallbacks.map((f) => `${f.contract.agent} (${f.reason})`).join(', ')}` : ' (no fallback: only the primary runs it)'}. ${writeRoutine(r, { by: str('by'), message: 'contract approval' })}`);
    return 0;
  }
  if (sub === 'fallback') {
    if (!args[2] || !str('agent')) throw new Error('usage: roadctl policy fallback <id> --agent A [--model M] [--env E] [--json]; asks, starts nothing');
    const board = boardOf();
    const r = findRoutineOrThrow(board, args[2]);
    const { want, ambiguity } = executorContext(r.header, str('agent'), str('model'), str('env'));
    if (ambiguity) throw new Error(ambiguity);
    const temp = fallbackOverride(r.header, now);
    const d = fallbackDecision(r.header, want, temp);
    out(flags.json ? JSON.stringify({ ...d, expected_fingerprint: d.expected ? shortFp(d.expected) : null, actual_fingerprint: shortFp(want) }, null, 2) : `${args[2]}: ${d.allowed ? `allowed (${d.matched}; ${d.reason})` : `refused: ${d.reason}`}`);
    return d.allowed ? 0 : 1;
  }
  if (sub === 'begin') {
    if (!args[2] || !str('as')) throw new Error('usage: roadctl policy begin <id> --as AGENT [--model M] [--env E] [--run ID] [--json]');
    const board = boardOf();
    const r = findRoutineOrThrow(board, args[2]);
    const as = str('as');
    const { want, ambiguity } = executorContext(r.header, as, str('model'), str('env'));
    if (ambiguity) { ctx.io.err(`roadctl policy begin: refused: ${ambiguity}\n`); return 1; }
    const temp = fallbackOverride(r.header, now);
    const d = fallbackDecision(r.header, want, temp);
    if (!d.allowed) { ctx.io.err(`roadctl policy begin: refused: ${d.reason}\n`); return 1; }
    if (d.fallback && (str('model') !== undefined && String(str('model')) !== String(d.actual.model) || str('env') !== undefined && String(str('env')) !== String(d.actual.environment))) { ctx.io.err(`roadctl policy begin: refused: the approved fallback runs with model ${d.actual.model} in ${d.actual.environment}; pass no --model/--env, or the values of its contract\n`); return 1; }
    const refusal = api.routineBeginGate?.(board, r.header.id, now, env) ?? []; // the same gate `run begin` applies: disabled, approval, HOLD, hours, pause and the policy reasons
    if (refusal.length) { ctx.io.err(`roadctl policy begin: refused by the gates: ${refusal.join('; ')}\n`); return 1; }
    const explicit = flags.run !== undefined && typeof flags.run === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(flags.run) ? flags.run : undefined;
    const res = beginRun(env, {
      kind: 'routine', project: path.basename(board.project), id: r.header.id, agent: as, model: want.model, anchor: r.header.last_run ?? null, deadlineMs: now + timeoutMs(r.header.timeout), now, version: api.VERSION,
      ...(d.expected ? { execution: { expected: executionFingerprint(d.expected), actual: executionFingerprint(d.actual), reason: d.reason } } : {}),
      runId: explicit,
    });
    if (res.status === 'unavailable') { ctx.io.err(`roadctl policy begin: warning: ${res.reason}; this run is not recorded\n`); out(flags.json ? JSON.stringify({ status: 'unavailable', run_id: null }) : 'run not recorded (run ledger unavailable)'); return 0; }
    if (res.status === 'already') { ctx.io.err(`roadctl policy begin: run ${res.run.run_id} is already open (attempt ${res.run.attempt}); do not start another\n`); return 5; }
    const run = res.run;
    out(flags.json ? JSON.stringify({ status: res.status, run }, null, 2) : `run ${run.run_id} begun (${run.kind} ${run.project}/${run.id} as ${as}${d.fallback ? `, fallback: ${d.reason}` : ''}); counts as crashed if not finished by ${run.deadline}`);
    return 0;
  }
  if (sub === 'state-check') {
    if (!args[2] || !str('found')) throw new Error('usage: roadctl policy state-check <id> --found "what is true now" [--as AGENT]; the fresh pre-action check an Act run needs');
    const board = boardOf();
    const r = findRoutineOrThrow(board, args[2]);
    const s = readPolicyState(env);
    s.checks[stateKey(board.project, r.header.id)] = { at: isoAt(now), by: str('as') ?? r.header.agent ?? 'unknown', found: clean(str('found'), 200), agent: str('as') ?? r.header.agent ?? null };
    writePolicyState(env, s);
    out(`${args[2]}: state check recorded at ${isoAt(now)}; an act run may start while it is fresh`);
    return 0;
  }
  if (sub === 'shadow') {
    const did = Array.isArray(flags.did) ? flags.did.map((x) => clean(x, 120)).filter(Boolean).join('; ') : str('did');
    if (!args[2] || !str('as') || !did) throw new Error('usage: roadctl policy shadow <id> --as AGENT --did "what was checked"; a draft runs shadow before enable is proposed');
    const board = boardOf();
    const r = findRoutineOrThrow(board, args[2]);
    if (r.header.enabled === 'true') throw new Error(`${args[2]} is enabled: a shadow run is for a draft (disable it first, or record a real run with routine done)`);
    if (r.header.agent !== str('as')) throw new Error(`only the routine's agent (${r.header.agent ?? '-'}) runs its shadow, not ${str('as')}`);
    const res = beginRun(env, { kind: 'routine', project: path.basename(board.project), id: r.header.id, agent: str('as'), model: r.header.model ?? null, anchor: r.header.last_run ?? null, deadlineMs: now + timeoutMs(r.header.timeout), now, version: api.VERSION });
    if (res.status === 'already') { ctx.io.err(`roadctl policy shadow: run ${res.run.run_id} is already open; do not start another\n`); return 5; }
    if (res.status === 'unavailable') { ctx.io.err(`roadctl policy shadow: warning: ${res.reason}; the shadow run is not recorded\n`); return 0; }
    finishRun(env, { runId: res.run.run_id, plan: res.run, kind: 'routine', project: path.basename(board.project), id: r.header.id, agent: str('as'), model: r.header.model ?? null, outcome: 'ok', fields: { did: [`shadow: ${did}`], 'not_checked': 'shadow run of a draft: nothing outside this machine was written' }, anchor: r.header.last_run ?? null, now, version: api.VERSION });
    const s = readPolicyState(env);
    const key = stateKey(board.project, r.header.id);
    s.shadows[key] = { count: (s.shadows[key]?.count ?? 0) + 1, last: isoAt(now) };
    writePolicyState(env, s);
    out(`${args[2]}: shadow run ${res.run.run_id} recorded (no board write, no external effect). After preview and shadow, propose enable: the owner runs roadctl routine on ${args[2]} --by NAME --source REF`);
    return 0;
  }
  if (sub === 'override') {
    const id = args[2];
    if (!id || !str('by') || !str('kind')) throw new Error('usage: roadctl policy override <id> --kind K --until ISO|--for SPAN --by NAME [--every SPAN] [--fallback "A,M,E"] [--reason R] [--clear]; temporary, never widening, never lifting a HOLD; the owner decides this');
    if (flags.agent !== undefined || flags.model !== undefined || flags.scope !== undefined || flags.env !== undefined) throw new Error('an override cannot change agent, model, environment or scope: only the owner changes the routine itself');
    const kind = str('kind');
    if (!OVERRIDE_KINDS.includes(kind)) throw new Error(`--kind must be ${OVERRIDE_KINDS.join(', ')}; a HOLD is lifted by roadctl routine resume --by NAME only`);
    const board = boardOf();
    const r = findRoutineOrThrow(board, id);
    const key = stateKey(board.project, r.header.id);
    if (flags.clear === true) {
      if (kind === 'fallback') { const t = setKeys(fs.readFileSync(r.file, 'utf8').replace(/\r\n/g, '\n'), { fallback_override: null }); fs.writeFileSync(r.file, t); out(`${id}: fallback override cleared (routine file; roadctl save commits it)`); return 0; }
      if (kind === 'run-once') { fs.rmSync(dueFileOf(board, id, env), { force: true }); out(`${id}: run-once override cleared (the manual due on this machine is gone)`); return 0; }
      dropOverride(env, key, kind);
      out(`${id}: ${kind} override cleared`);
      return 0;
    }
    const until = flags.until !== undefined && str('until') ? Date.parse(str('until')) : flags.for !== undefined && parseSpan(str('for')).ms ? now + parseSpan(str('for')).ms : NaN;
    if (!Number.isFinite(until) || until <= now) throw new Error('an override always has an expiry: --until ISO (in the future) or --for SPAN');
    const iso = new Date(until).toISOString().replace('.000Z', 'Z');
    if (kind === 'run-once') {
      // the same machine-state due signal `roadctl routine due` writes: one manual due on this machine, ordinary gates still apply; the expiry is kept (P5.57 review)
      const last = localLastRunCopy(board, r.header, env);
      fs.mkdirSync(path.dirname(dueFileOf(board, id, env)), { recursive: true });
      fs.writeFileSync(dueFileOf(board, id, env), JSON.stringify({ v: 1, origin: 'override', last_run: last ?? null, until: iso }), { mode: 0o600 });
      out(`${id}: run-once: due on this machine until ${iso} (origin override); ordinary gates still apply. Recorded by ${clean(str('by'), 40)}`);
      return 0;
    }
    if (kind === 'fallback') {
      const [agent, model, environment] = String(str('fallback') ?? '').split(',');
      if (!TOKEN_RE.test(agent ?? '') || !TOKEN_RE.test(model ?? '') || !TOKEN_RE.test(environment ?? '')) throw new Error('--kind fallback needs --fallback "AGENT,MODEL,ENV"');
      requiresGuard(board);
      const contract = buildContract({ agent, model, env: environment, timeout_s: contractOf(r.header).timeout_s });
      if (executionFingerprint(contract).fingerprint === executionFingerprint(contractOf(r.header)).fingerprint) throw new Error('a fallback override must differ from the primary');
      const c = routineContracts(r.header); // P5.57 review: an override chooses among the approved fallbacks, it never adds a contract outside the approved list
      if (!c?.ok) throw new Error('a fallback override needs an approved execution contract first: roadctl policy approve ID --by NAME');
      if (!c.fallbacks.some((f) => executionFingerprint(f.contract).fingerprint === executionFingerprint(contract).fingerprint)) throw new Error('a fallback override may only name a pre-approved fallback of this routine, never a new contract: approve it first (roadctl policy approve ID --fallback "AGENT,MODEL,ENV" --by NAME)');
      const entry = { kind, contract, reason: clean(str('reason') ?? 'temporary fallback', 80), until: iso, by: clean(str('by'), 40), created: isoAt(now) };
      const raw = fs.readFileSync(r.file, 'utf8').replace(/\r\n/g, '\n');
      fs.writeFileSync(r.file, insertLog(setKeys(raw, { fallback_override: b64(entry) }), api.today(env), str('by'), `POLICY fallback override until ${iso}: ${agent}`));
      out(`${id}: fallback override until ${iso} (${agent}); the routine file changed: roadctl save commits it`);
      return 0;
    }
    if (kind === 'frequency') {
      const e = parseSpan(str('every'));
      if (e.error) throw new Error(`--kind frequency needs --every SPAN (the temporary minimum interval; it only ever stretches, never shortens): ${e.error}`);
      addOverride(env, key, { kind, every: str('every'), until: iso, by: clean(str('by'), 40), created: isoAt(now) });
      out(`${id}: frequency override: at most one run per ${str('every')} until ${iso}`);
      return 0;
    }
    addOverride(env, key, { kind, until: iso, by: clean(str('by'), 40), created: isoAt(now) });
    const effect = { pause: 'no run until then', snooze: 'no run until then', 'skip-next': 'the next due on this machine is skipped', night: 'runs outside hours until then' }[kind] ?? '';
    out(`${id}: ${kind} override until ${iso} (${effect}); it expires by itself and never widens permissions`);
    return 0;
  }
  if (sub === 'observation') {
    if (!args[2]) throw new Error('usage: roadctl policy observation <id> < {"source":"deterministic|model","key":"...","text":"...","confidence":0.9,"agent":"A","model":"M"}; stores provenance; confidence never grants permission');
    const board = boardOf();
    const r = findRoutineOrThrow(board, args[2]);
    let data;
    try { data = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { throw new Error('stdin is not JSON'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('stdin JSON must be an object');
    const key = String(data.key ?? '');
    const text = clean(data.text, 200);
    if (!KEY_RE.test(key)) throw new Error('the key must be 1-40 characters of letters, digits, . _ -');
    if (!text) throw new Error('text is required');
    const source = lc(data.source ?? 'deterministic');
    if (!['deterministic', 'model'].includes(source)) throw new Error('source must be deterministic or model');
    if (source === 'model') {
      if (!clean(r.header.model_when, 10)) throw new Error(`the user first sets the condition for model analysis: roadctl policy set ${r.header.id} --model-when "when to classify"`); // P5.57 a10: no condition, no model analysis
      if (!TOKEN_RE.test(String(data.agent ?? '')) || !TOKEN_RE.test(String(data.model ?? ''))) throw new Error('a model-classified observation records provenance: agent and model are required');
      if (data.confidence !== undefined && (typeof data.confidence !== 'number' || data.confidence < 0 || data.confidence > 1)) throw new Error('confidence is a number between 0 and 1 (provenance, not permission)');
    } else if (data.confidence !== undefined) throw new Error('a deterministic observation has no confidence; confidence belongs to a model classification');
    if ('command' in data || (data.observations ?? data.problems ?? []).some?.((p) => p && 'command' in p)) throw new Error('an observation cannot contain a command');
    const entry = { event: 'observation', at: isoAt(now), board: boardIdOf(board), project: path.basename(board.project), routine: r.header.id, key, source, agent: source === 'model' ? clean(data.agent, 60) : (TOKEN_RE.test(String(data.agent ?? '')) ? clean(data.agent, 60) : r.header.agent ?? null), model: source === 'model' ? clean(data.model, 60) : null, confidence: source === 'model' ? (typeof data.confidence === 'number' ? data.confidence : null) : null, text };
    recordObservation(env, entry);
    const ep = episodeOf(env, key, { board: boardIdOf(board), project: path.basename(board.project), routine: r.header.id });
    out(`${key}: episode updated (repeats of one episode update the result): seen ${ep.count}x, last ${ep.last.source} at ${ep.last.at}${ep.last.confidence !== null ? `, confidence ${ep.last.confidence}` : ''}${ep.resolved ? ' (resolved)' : ''}`);
    return 0;
  }
  if (sub === 'escalate') {
    const key = args[2];
    if (!key || !str('title')) throw new Error('usage: roadctl policy escalate <key> --title T --goal G | --roadmap R [--check "method: text"] [--routine ID]; routes one recorded observation through the planner check');
    if (!KEY_RE.test(key)) throw new Error(`${key}: the key must be 1-40 characters of letters, digits, . _ -`);
    const board = boardOf();
    const boardId = boardIdOf(board);
    const project = path.basename(board.project);
    const routineFilter = str('routine');
    const { episodes: allEpisodes, unattached } = readObservations(env);
    const hits = episodesForKey(allEpisodes, key, { boardId, project, routineFilter });
    if (hits.length > 1) throw new Error(`${key} was recorded by ${hits.length} routines of this board (${hits.map((e) => e.routine ?? 'legacy').join(', ')}): name the routine, roadctl policy escalate ${key} ... --routine ID`);
    const ep = hits[0] ?? null;
    if (!ep || !ep.last) throw new Error(`no recorded observation ${key} on this board${routineFilter ? ` for routine ${routineFilter}` : ''}: policy observation records it first (stable key: repeats update the same episode)`);
    if (!ep.routine) throw new Error(`${key}: the recorded episode names no routine (a legacy record): record the observation again (roadctl policy observation <id> < ...) before routing it`);
    const twin = resolvedTwinOf(allEpisodes, key, ep, project);
    if (twin) throw new Error(`${key} is already ${twin.resolved ? 'resolved' : 'routed'} on the ${twin.board ? 'record of another identity of this project' : 'legacy record'}: one problem is one fix — a new occurrence needs a new key`);
    const orphan = orphanResolutionOf(unattached, key, ep, project);
    if (orphan) throw new Error(`${key}: a resolution event of this key matches several episodes and is attached to nobody, so a fix may already be counted: one fix is counted once — sort the records out in the machine state or use a new key`);
    if (ep.resolved) throw new Error(`${key} is resolved: record a new observation instead`);
    if (ep.routed) throw new Error(`${key} was already routed at ${ep.routed.at} ("${clean(ep.routed.title, 60)}"): a stable key is one episode, duplicates create no card`);
    const goal = str('goal');
    const roadmap = str('roadmap');
    if (!goal === !roadmap) throw new Error('name exactly one destination: --goal G (a mandate goal) or --roadmap R (a ROADMAP item)');
    const cardId = episodeCardId(ep.routine, key);
    const file = flags.file !== undefined && str('file') ? str('file') : path.join(stateDir(env), 'proposals', episodeProposalName(board, ep.routine, key));
    // the package is apply-ready (P5.34): the current plan basis when the board has one, and a planner question, so `plan check` and `plan apply`
    // work on it without editing the JSON — a proposed card cannot be applied without questions (P5.57 review)
    const mandate = readMandate(board, api);
    const basis = currentBasis(board, mandate);
    const destination = goal ? `mandate goal ${goal}` : `ROADMAP ${roadmap}`;
    const pkg = {
      plan: 1, source: 'collab',
      ...(basis ? { basis } : {}),
      cards: [{ key: cardId, title: clean(str('title'), 100), goal: clean(str('goal-text') ?? ep.last.text, 200), criteria: [{ id: 'a1', text: clean(str('goal-text') ?? ep.last.text, 200), check: clean(str('check') ?? 'inspect: the observation is resolved and stays resolved', 160) }], kind: 'fix', size: 'S', env: 'Local', role: 'worker', effects: 'board-only: Log lines and proposal files', stop_conditions: 'one attempt; still unresolved after it, stop and ask the owner', ...(goal ? { mandate_goal: goal } : { roadmap }), questions: [{ prompt: `Apply the card for observation ${key} of routine ${ep.routine} ("${clean(str('title'), 60)}")?`, recommendation: `${destination} — observation: ${clean(ep.last.text, 120)}` }] }],
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
    const result = checkPlan(pkg, { board, mandate, reg: registryView(api, env) });
    const card = result.cards[0];
    const verdict = card.result === 'in-mandate' ? 'in-mandate: the planner may plan it (owner approval, or a START admission by an approved L3/L4 mandate, still applies)' : card.result === 'proposed' ? 'proposed: out of mandate, it stays a proposal/question for the owner; nothing is applied' : `refused [${card.reasons.map((x) => x.code).join(', ')}]: no card is created`;
    recordObservation(env, { event: 'routed', at: isoAt(now), board: boardId, project, routine: ep.routine, key, title: pkg.cards[0].title, result: card.result, ...(card.result === 'in-mandate' ? { mandate: mandate.hash } : {}), ...(goal ? { goal } : { roadmap }) });
    out(`proposal ${file}\n${key}: ${verdict}${card.result === 'refused' && card.reasons.some((x) => x.code === 'duplicate') ? ' (a duplicate observation never creates a card)' : ''}`);
    return card.result === 'refused' ? 1 : 0;
  }
  if (sub === 'resolve') {
    const key = args[2];
    if (!key || !str('by')) throw new Error('usage: roadctl policy resolve <key> --by AGENT [--mandate] [--note T] [--routine ID]; correction needs authority over this episode or a mandate and spends a development run');
    if (!KEY_RE.test(key)) throw new Error(`${key}: the key must be 1-40 characters of letters, digits, . _ -`);
    const board = boardOf();
    const boardId = boardIdOf(board);
    const project = path.basename(board.project);
    const routineFilter = str('routine');
    const { episodes: allEpisodes, unattached } = readObservations(env);
    const hits = episodesForKey(allEpisodes, key, { boardId, project, routineFilter });
    if (hits.length > 1) throw new Error(`${key} was recorded by ${hits.length} routines of this board (${hits.map((e) => e.routine ?? 'legacy').join(', ')}): name the routine, roadctl policy resolve ${key} ... --routine ID`);
    const ep = hits[0] ?? null;
    if (!ep || !ep.last) throw new Error(`no recorded observation ${key} on this board${routineFilter ? ` for routine ${routineFilter}` : ''}`);
    if (!ep.routine) throw new Error(`${key}: the recorded episode names no routine (a legacy record): record the observation again (roadctl policy observation <id> < ...) before resolving it`);
    const twin = resolvedTwinOf(allEpisodes, key, ep, project);
    if (twin) throw new Error(`${key} is already ${twin.resolved ? 'resolved' : 'routed'} on the ${twin.board ? 'record of another identity of this project' : 'legacy record'}: one fix is counted once — a new occurrence needs a new key`);
    const orphan = orphanResolutionOf(unattached, key, ep, project);
    if (orphan) throw new Error(`${key}: a resolution event of this key matches several episodes and is attached to nobody, so a fix may already be counted: one fix is counted once — sort the records out in the machine state or use a new key`);
    if (ep.resolved) throw new Error(`${key} is already resolved (${ep.resolved.at} by ${ep.resolved.by})`);
    const by = str('by');
    const cardId = episodeCardId(ep.routine, key);
    let authority = null;
    if (ep.routed && ep.routed.result !== 'refused') { // only the episode's own routing can have produced this card: a matching id without a route, or after a refused route, is somebody else's card (P5.57 review)
      const card = board.cards.find((c) => c.header.id === cardId);
      if (card) {
        const info = api.delegationInfo(card);
        const claimOk = info.claim?.agent === by && (!info.claim?.until || Date.parse(info.claim.until) > now);
        const delegateOk = info.delegate?.to === by && ['open', 'claimed'].includes(info.delegate?.state ?? '');
        if (claimOk || delegateOk) authority = `card ${cardId}`;
      }
    }
    let mandateWhy = null;
    if (!authority && flags.mandate === true) {
      const m = readMandate(board, api); // a live mandate fits only when this episode was routed in-mandate to a goal of this very mandate
      let reg = null, regNote = null;
      try { reg = api.loadRegistry(env); } catch (e) { regNote = clean(e.message, 120); }
      const live = m?.state === 'approved' && ['L3', 'L4'].includes(m.level) && !m.problems.length;
      const covers = live && ep.routed?.result === 'in-mandate' && ep.routed?.mandate === m.hash && ep.routed?.goal && m.goals.some((g) => g.id === ep.routed.goal);
      // the mandate names no persons: an executor acts under it the way the project admits executors everywhere else — the owner's registry lists
      // them (the same admission `claim` applies to a delegator). Without a registry nobody is excluded; an unreadable registry admits nobody.
      const admitted = reg ? Object.hasOwn(reg.agents ?? {}, by) : !regNote;
      if (live && covers && admitted) authority = `mandate ${m.level} (goal ${ep.routed.goal})`;
      else mandateWhy = !live ? `the mandate is not a live approved L3/L4 mandate now (state ${m?.state ?? 'none'}, level ${m?.level ?? '?'})`
        : !covers ? 'the live mandate does not cover the goal this episode was routed to in-mandate'
        : regNote ? `the registry cannot be read (${regNote}), so the executor cannot be admitted under the mandate`
        : `${by} is not in the owner's registry (${reg.path}); the mandate names no persons, only a registry-listed executor acts under it`;
    }
    if (!authority) {
      const routeWhy = !ep.routed ? `it was never routed (roadctl policy escalate ${key} routes it first; a card that shares its identity without that route is not this episode's)`
        : ep.routed.result === 'refused' ? 'its routing was refused, so no card of this episode exists and a matching id on the board is somebody else\'s'
        : ep.routed.result === 'proposed' ? 'its routing stayed a proposal for the owner, so --mandate does not take it: once the owner applies the proposal, the holder of the applied card resolves it'
        : null;
      const why = [routeWhy, mandateWhy].filter(Boolean).join('; ') || 'nothing grants authority over this episode';
      throw new Error(`${by} has no authority over ${key}: ${why}. Hold the card of this episode (${cardId}) — a live claim or a delegation to you — or pass --mandate when the problem was routed in-mandate to a goal of the current approved L3/L4 mandate; the routine that observed it resolves nothing`);
    }
    const res = beginRun(env, { kind: 'task', project, id: `policy-${key}`, agent: by, model: null, anchor: null, deadlineMs: now + 1800e3, now, version: api.VERSION });
    if (res.status !== 'begun') { ctx.io.err(`roadctl policy resolve: refused: the development run cannot be recorded (${res.status === 'already' ? `run ${res.run.run_id} is already open; do not start another` : res.reason}); a correction is written only together with its recorded development run\n`); return res.status === 'already' ? 5 : 1; }
    const fin = finishRun(env, { runId: res.run.run_id, plan: res.run, kind: 'task', project, id: `policy-${key}`, agent: by, model: null, outcome: 'ok', fields: { did: [`resolved observation ${key} via ${authority}`], writes: [`observation:${key}`] }, anchor: null, now, version: api.VERSION });
    if (fin.status !== 'ended') { ctx.io.err(`roadctl policy resolve: refused: the development run ${res.run.run_id} could not be finished in the ledger; the resolution is not recorded\n`); return 1; }
    recordObservation(env, { event: 'resolution', at: isoAt(now), board: boardId, project, routine: ep.routine, key, by, note: clean(str('note') ?? '', 200), authority });
    out(`${key}: resolved by ${by} via ${authority}; the development run ${res.run.run_id} is recorded (resources spent)`);
    return 0;
  }
  throw new Error(POLICY_USAGE);
}

/** The later of the routine's git last_run and the last quiet observation of this machine (the rule `manualDue` compares against). */
function localLastRunCopy(board, header, env) {
  const git = header.last_run;
  let seen = null;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(stateDir(env), 'observe.state.json'), 'utf8'));
    seen = s.routines?.[`${path.basename(board.project)}/${header.id}`]?.last_observed ?? null;
  } catch { /* no snapshot */ }
  const okSeen = seen && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(seen);
  const okGit = git && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(git);
  return okSeen && (!okGit || Date.parse(seen) > Date.parse(git)) ? seen : okGit ? git : null;
}

export default {
  name: 'service-policy',
  routineKeys: POLICY_KEYS,
  commands: {
    policy: {
      group: 'Synchronize', effect: 'write', hidden: true,
      owner: { sub: ['set', 'approve', 'override'] }, // P5.57 review: the owner decides these — every call is audited (owner-commands.jsonl), an unattended run is refused
      summary: 'the policy of a routine: preview, set, approve, override, observations, escalate, resolve',
      purpose: 'The operational policy of a routine obligation (P5.57). preview shows service class, cadence, freshness SLA, hours/night behaviour, effect class and the execution fingerprint; the STALE overdue warning only with an explicit stale_after (a9). set writes the policy keys (the owner decides; they are part of the approval hash). approve records the exact execution contract with optional pre-approved fallbacks, or the separate narrow Act approval with an idempotency key. fallback asks whether an executor may run the routine (only the primary or an approved fallback). begin starts a recorded run as the primary or an approved fallback, under the same gates as run begin, writing expected/actual provenance into the run record. state-check records the fresh current-state check an Act run needs. shadow records a draft run without board writes. override sets an expiring temporary override (pause, snooze, skip-next, run-once, frequency, night, fallback); it never widens permissions, a fallback override names only a pre-approved fallback, and it never lifts a HOLD. observation stores a typed observation with provenance (deterministic or model-classified with confidence, which never becomes permission; model_when is free text for the caller to follow; the CLI cannot evaluate it); repeats of one stable key update the episode, and episodes are scoped to their board (its real path, so same-basename boards stay distinct), routine and key — a lookup never crosses scopes. escalate routes one recorded observation through the model-free planner check: in-mandate is planned, a duplicate creates no card, out-of-mandate stays a proposal; the proposal file and the card identity (policy-<board tag>-<pair hash>.json, obs-<pair hash> — the plan_key) hash the serialized routine and key, so routine a- with key b and routine a with key -b never meet, and equal keys on different boards or routines never overwrite each other; the package carries a planner question and the current plan basis when a course exists; plan apply requires that current basis. resolve corrects an episode; it needs a route of its own — the holder of the card this episode was routed to (a proposed route once the owner applies the proposal), or a live mandate whose goal the route named in-mandate, with the executor admitted by the owner\'s registry when one exists (the mandate names no persons; the same admission a claim applies) — and it records a real development run, refusing without one. Records attach to their episode by scope first and replay in the order of their `at` afterwards: an observation after a fix reopens the problem, the route stays, and an unattached resolution refuses further routing or correction of that key, because one fix is counted once.',
      usage: [POLICY_USAGE],
      flags: [['--service S', 'set: critical, standard or background'], ['--stale-after SPAN', 'set: the explicit freshness deadline (30m, 2h, 1d)'], ['--night N', 'set: defer or run (behaviour outside hours)'], ['--effect E', 'set: observe, prepare or act'], ['--model-when TEXT', 'set: the user\'s condition for model analysis of observations'], ['--clear', 'set/override: remove the policy keys or the named override'], ['--act', 'approve: the narrow Act approval instead of the execution contract'], ['--source REF', 'approve --act: where the owner said so'], ['--idempotency KEY', 'approve --act: the idempotency key of the external effect'], ['--fallback "A,M,E"', 'approve/override: one pre-approved fallback AGENT,MODEL,ENV (repeatable for approve)'], ['--fallback-reason R', 'approve: why this fallback exists (provenance)'], ['--agent A / --model M / --env E', 'fallback: the executor to ask about; begin: override the actual context'], ['--as AGENT', 'begin, shadow, state-check: who runs it'], ['--run ID', 'begin: an explicit run id'], ['--kind K', 'override: pause, snooze, skip-next, run-once, frequency, night or fallback'], ['--until ISO / --for SPAN', 'override: the expiry (always required)'], ['--every SPAN', 'override --kind frequency: the temporary minimum interval'], ['--reason R', 'override --kind fallback: why'], ['--by NAME', 'set, approve, override: the owner who decided'], ['--goal G / --roadmap R', 'escalate: the mandate goal or ROADMAP item the problem belongs to'], ['--check TEXT', 'escalate: the checkable criterion (method: text)'], ['--routine ID', 'escalate, resolve: which routine recorded the observation (needed when several routines recorded the same key)'], ['--mandate', 'resolve: act on the current mandate\'s authority'], ['--note T', 'resolve: what was corrected'], ['--json', 'machine-readable output']],
      examples: ['roadctl policy preview mr-status', 'roadctl policy approve mr-status --by NAME --fallback "codex@home-wsl,glm-5,Home-wsl" --fallback-reason reserve', 'roadctl policy begin mr-status --as codex@home-wsl', 'roadctl policy override mr-status --kind night --for 12h --by NAME', 'roadctl policy observation mr-status < obs.json', 'roadctl policy escalate disk-full --title "Free disk on srv-3" --roadmap P4.12'],
      changes: 'set, approve and the fallback override write the routine file (roadctl save commits) and are owner only: audited on every call, refused in an unattended run. override, state-check and shadow write the machine state or the run ledger. observation, escalate and resolve write the machine state; escalate writes one proposal file there. preview, fallback read.',
      exits: '0 ok; 1 refused (a gate, an unapproved fallback, a duplicate or refused routing); 5 a run is already open; 2 usage error',
      run: policyCommand,
    },
  },

  hooks: {
    /** The policy gates as reasons a routine would not run; the only waive is the hours gate for an explicit night policy or an unexpired night override. */
    'routine-reasons'({ board, routine, now, env, api }) {
      const g = policyGates({ board, header: routine.header, now, env, api });
      return { reasons: g.reasons, waive: g.waive };
    },

    /** Policy lines in `routine show`: the policy itself, the freshness deadline, active overrides and the provenance of the last fallback run. */
    'routine-show'({ board, routine, env, api }) {
      const now = nowMs(env);
      const g = policyGates({ board, header: routine.header, now, env, api });
      const lines = [];
      const fresh = g.fresh;
      const deadline = fresh?.ms !== null && Number.isFinite(Date.parse(routine.header.last_run ?? '')) ? new Date(Date.parse(routine.header.last_run) + fresh.ms).toISOString().replace('.000Z', 'Z') : null;
      lines.push(`policy: effect ${g.policy.effect} | service ${g.policy.service ?? 'none'} | freshness ${fresh.ms !== null ? `${fresh.source} stale after ${Math.round(fresh.ms / 60000)}m` : fresh.source}${deadline ? ` | fresh until ${deadline}` : ''}${fresh.overdue ? ' | STALE: overdue' : ''} | night ${g.policy.night}`);
      const c = routineContracts(routine.header);
      if (c) lines.push(`execution: ${shortFp(c.primary)} ${c.ok ? 'approved' : 'NOT approved'}; fallbacks ${c.fallbacks.length}`);
      const active = activeOverrides(readPolicyState(env), stateKey(board.project, routine.header.id), now);
      if (active.length) lines.push(`overrides: ${active.map((o) => `${o.kind} until ${o.until}`).join(', ')}`);
      if (routine.header.last_execution) lines.push(`last execution: ${clean(routine.header.last_execution, 150)}`);
      if (routine.header.model_when) lines.push(`model analysis when: ${clean(routine.header.model_when, 120)}`);
      return { lines };
    },

    /** Schema findings that do not stop a routine (rule 32): wrong values already refuse through routine-reasons; here the owner sees the policy debt. */
    'routine-lint'({ board, routine, env, api }) {
      const h = routine.header;
      const findings = [];
      const present = POLICY_KEYS.filter((k) => h[k] !== undefined && k !== 'last_execution');
      const requiresOk = (api.compareVersions(board.config.requires ?? '', SERVICE_REQUIRES) ?? -1) >= 0;
      if (present.length && !requiresOk) findings.push({ level: 'error', text: `policy keys on this board need requires ${SERVICE_REQUIRES}` });
      if (lc(h.service ?? '') === 'critical' && parseSpan(h.stale_after).error) findings.push({ level: 'warning', text: 'critical needs an explicit freshness deadline: roadctl policy set ID --stale-after SPAN' });
      const scopes = api.scopesOf(h.approved);
      if (h.observe_from && scopes.includes('external')) findings.push({ level: 'warning', text: 'observation and development are permitted separately: a watchdog that also writes outside needs effect act and its own approval' });
      const now = nowMs(env);
      const key = stateKey(board.project, h.id);
      const state = readPolicyState(env);
      const staleList = (state.overrides[key] ?? []).filter((o) => Date.parse(o.until ?? '') <= now);
      if (staleList.length) findings.push({ level: 'warning', text: `expired override(s) ${staleList.map((o) => o.kind).join(', ')}: roadctl policy override ID --kind K --clear` });
      try {
        const d = JSON.parse(fs.readFileSync(dueFileOf(board, h.id, env), 'utf8'));
        if (d.origin === 'override' && d.until && Date.parse(d.until) <= now) findings.push({ level: 'warning', text: 'expired run-once override: roadctl policy override ID --kind run-once --clear' });
      } catch { /* no manual-due file of this machine */ }
      const fo = h.fallback_override !== undefined ? unb64(h.fallback_override) : null;
      if (fo && Date.parse(fo.until ?? '') <= now) findings.push({ level: 'warning', text: 'expired fallback override: roadctl policy override ID --kind fallback --clear' });
      const fresh = freshness(h);
      if (fresh.source === 'explicit' && fresh.ms !== null && Number.isFinite(Date.parse(h.last_run ?? '')) && now - Date.parse(h.last_run) > fresh.ms) findings.push({ level: 'warning', text: `stale: overdue since ${new Date(Date.parse(h.last_run) + fresh.ms).toISOString().replace('.000Z', 'Z')} (stale after ${Math.round(fresh.ms / 60000)}m)` }); // an explicit deadline only (a9): the class default never warns
      return { findings };
    },

    /** A recorded run consumes a skip-next override (the next one runs again). */
    'routine-done-after'({ board, id, done, env }) {
      if (!['recorded', 'recorded-local'].includes(done?.status)) return;
      const key = stateKey(board.project, id);
      const s = readPolicyState(env);
      const had = (s.overrides[key] ?? []).some((o) => o.kind === 'skip-next');
      if (had) dropOverride(env, key, 'skip-next');
      return had ? { note: 'skip-next override consumed' } : {};
    },
  },
};
