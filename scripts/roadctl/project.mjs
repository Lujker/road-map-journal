// Canonical, read-only project snapshot and typed conversational proposals (P5.55).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readCourse, previewCourse } from './course.mjs';
import { boardEvents, pendingDelivery, loadBoards } from './digest.mjs';
import { readMandate } from './mandate.mjs';
import { ownerItems } from './owner-questions.mjs';
import { boardCardSelection, portfolioSelection } from './portfolio.mjs';
import { serveLiveness } from './serve.mjs';
import { readRuns, readJsonl, ledgerPaths, hostName } from './run-store.mjs';
import { readConductor } from './launch.mjs';
import { acquireLock } from './state.mjs';
import { reviewContinuity } from './review-continuity.mjs';
import { readReviewSource, savedReviewPath, reviewBoardIdentity, reviewSettings, setReviewSettings } from './review-settings.mjs';
import planModule, { planPackageHash } from './plan.mjs';
import { readReviewQueue } from './review-scheduler.mjs';
import { explicitReviewAnalysis } from './review-analysis.mjs';

export const PROJECT_SNAPSHOT_VERSION = 1;
const sha = (value) => `sha256-v1:${crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const statusOf = (board, card) => board.config.status_map?.[card.header.status] ?? card.header.status;
const projectOf = (board) => path.basename(board.project);
const clean = (value, limit = 500) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
const iso = (value, fallback) => {
  if (value === undefined) return fallback;
  const n = Date.parse(value);
  if (!Number.isFinite(n)) throw new Error('--since needs an ISO date or timestamp');
  return new Date(n).toISOString();
};

function milestones(board, api) {
  const dir = path.join(board.dir, 'milestones');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.md')).sort().map((name) => api.parseCard(path.join(dir, name))).filter((m) => !m.errors.length);
}

function eventProblems(events) {
  const current = new Map();
  for (const event of events.sort((a, b) => a.time - b.time)) {
    const prefix = `${event.kind}:${event.id}:`;
    for (const key of [...current.keys()]) if (key.startsWith(prefix)) current.delete(key);
    for (const problem of event.fields.problems ?? []) current.set(`${prefix}${problem.key}`, { key: problem.key, severity: problem.kind === 'unknown' ? 'critical' : problem.kind, source: `${event.kind}:${event.id}`, text: problem.text, at: new Date(event.time).toISOString() });
    if (event.outcome !== 'ok') current.set(`${prefix}outcome`, { key: event.outcome, severity: event.outcome === 'failed' ? 'critical' : 'unknown', source: `${event.kind}:${event.id}`, text: event.outcome, at: new Date(event.time).toISOString() });
  }
  return [...current.values()];
}

export function projectSnapshot(board, { api, env, consumer = 'session', since, agent = null, diagnostics = false } = {}) {
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(consumer)) throw new Error('consumer must be 1-40 letters, digits, dot, underscore or dash');
  const identity = consumer === 'review' ? reviewBoardIdentity(board.dir, env) : path.resolve(board.dir);
  let seen = null;
  if (typeof since === 'string' && since.startsWith('events-v1:')) {
    let cursor;
    try { cursor = JSON.parse(Buffer.from(since.slice(10), 'base64url').toString('utf8')); } catch { throw new Error('invalid event cursor'); }
    if (!cursor || ![identity, path.resolve(board.dir)].includes(cursor.board) || cursor.consumer !== consumer || !Array.isArray(cursor.seen) || cursor.seen.some((id) => typeof id !== 'string')) throw new Error('invalid event cursor for this board or consumer');
    seen = new Set(cursor.seen);
  }
  const now = api.nowMs(env), generated = new Date(now).toISOString(), after = seen ? since : iso(since, new Date(now - 2 * 864e5).toISOString());
  const course = readCourse(board)?.current ?? null;
  const mandate = readMandate(board, api);
  const cards = board.cards.map((card) => ({ id: card.header.id, title: card.header.title, status: statusOf(board, card), depends_on: String(card.header.depends_on ?? '').split(',').map((x) => x.trim()).filter(Boolean), blocked: card.header.blocked ?? null, as_of: card.header.as_of ?? null, claim: api.delegationInfo(card).claim ?? null }));
  const active = cards.filter((card) => ['doing', 'blocked', 'review'].includes(card.status));
  const completed = new Set(cards.filter((card) => card.status === 'done').map((card) => card.id));
  const next = cards.filter((card) => card.status === 'ready' && card.depends_on.every((id) => completed.has(id))).slice(0, 10);
  const ms = milestones(board, api), currentMilestone = ms.find((m) => m.header.milestone_done !== 'true') ?? null;
  const cardChoice = boardCardSelection(board), portfolio = portfolioSelection(api, env, agent, board);
  const allEvents = boardEvents(board, env);
  const changes = allEvents.filter((event) => seen ? !seen.has(event.sig) : event.time > Date.parse(after)).map((event) => ({ id: event.sig, at: new Date(event.time).toISOString(), kind: event.kind, target: event.id, outcome: event.outcome, delivered: false }));
  const decisions = ownerItems(board, now, api).filter((item) => ['question', 'decision', 'review', 'approval', 'escalation', 'proposed', 'milestone', 'refused'].includes(item.type));
  const problems = eventProblems(allEvents);
  const recommendations = [];
  const rows = api.routineRows(board, now, env, { diagnostics });
  const routines = rows.filter((row) => row.diagnostic);
  const overdue = rows.filter(row => row.enabled && row.due).map(row => ({ id: row.id, next_due: row.diagnostic?.next_due ?? null, reasons: row.reasons }));
  const delivery = pendingDelivery(allEvents, env, consumer);
  const allRuns = [...readRuns(env).values()];
  const runs = allRuns.filter(run => run.project === projectOf(board)).sort((a, b) => Number(b.outcome === 'started') - Number(a.outcome === 'started') || String(b.finished ?? b.started ?? '').localeCompare(String(a.finished ?? a.started ?? '')));
  const run = runs[0] ?? allRuns.filter(r => r.kind === 'orchestrator').sort((a, b) => String(b.finished ?? b.started ?? '').localeCompare(String(a.finished ?? a.started ?? '')))[0] ?? null;
  const cond = readConductor(env), service = cond.conductor?.service, profile = cond.conductor?.profiles?.[service?.profile];
  let limits = null;
  try { limits = JSON.parse(fs.readFileSync(api.limitsCachePath(env), 'utf8')).providers ?? null; } catch { /* unavailable is distinct from an open limit */ }
  const files = ledgerPaths(env);
  const contacts = run ? [...readJsonl(files.runsPrev), ...readJsonl(files.runs)].filter(line => line.run_id === run.run_id && line.event === 'note' && Number.isFinite(Date.parse(line.noted))).map(line => line.noted) : [];
  const timestamp = [run?.finished, run?.started, ...contacts].filter(x => x && Number.isFinite(Date.parse(x))).sort().at(-1) ?? null;
  if (decisions.length) recommendations.push({ kind: 'owner-decision', text: `Resolve ${decisions.length} open owner item(s).` });
  if (problems.length) recommendations.push({ kind: 'problem', text: `Investigate ${problems.length} open problem(s).` });
  if (!active.length && next.length) recommendations.push({ kind: 'next', text: `Continue with ${next[0].id}.` });
  return {
    snapshot: PROJECT_SNAPSHOT_VERSION,
    project: projectOf(board),
    generated,
    liveness: { health: serveLiveness(env, now), overdue_obligations: overdue, delivery: { consumer, pending: delivery, meaning: 'not yet printed by digest; no external acknowledgement' } },
    execution: { action: run ? `${run.kind}:${run.id}` : null, reason: run?.reason ?? run?.execution_reason ?? null, machine: run?.host ?? null, local_machine: hostName(env), assigned: run?.execution_expected ?? (run?.kind === 'orchestrator' && profile ? { agent: profile.agent, model: profile.model } : null), actual: run ? { agent: run.agent, model: run.model, contract: run.execution_actual ?? null } : null, limits, source: run ? 'local run ledger' : 'unavailable', observed_at: timestamp, age_seconds: timestamp ? Math.max(0, Math.floor((now - Date.parse(timestamp)) / 1000)) : null, last_contact: timestamp, first_turn: serveLiveness(env, now).first },
    cursor: { consumer, after, next: `events-v1:${Buffer.from(JSON.stringify({ board: identity, consumer, seen: allEvents.map((event) => event.sig) })).toString('base64url')}` },
    course: course ? { objective: course.objective, revision: course.revision, generation: course.generation, added: course.added, deferred: course.deferred } : null,
    milestone: currentMilestone ? { id: currentMilestone.header.id, title: currentMilestone.header.title ?? currentMilestone.header.id, cards: String(currentMilestone.header.cards ?? '').split(',').map((x) => x.trim()).filter(Boolean), waiting: currentMilestone.header.milestone_waiting === 'true' } : null,
    active,
    next,
    selection: { project: portfolio.selected?.project ?? null, card: portfolio.selected?.card ?? null, projects: portfolio.candidates, cards: (portfolio.selected?.cards ?? []).map((c) => ({ id: c.id, unblocks: c.unblocks, risk: c.risk, selected: c.id === portfolio.selected?.card })), executor: { state: 'not-checked', chosen: null, explanation: 'live suitability, reliability evidence, reserve and cost/budget gates run immediately before start; snapshot does not probe or guess while offline' }, explanation: portfolio.selected ? `${portfolio.selected.reason}; ${portfolio.candidates.find((x) => x.project === portfolio.selected.project)?.explanation}` : 'no eligible START under queue/approval/dependency/mandate, slot and paused-project gates' },
    graph: { nodes: cards.length, edges: cards.reduce((n, card) => n + card.depends_on.length, 0), blocked: cards.filter((card) => card.blocked).map((card) => card.id), critical_path: currentMilestone ? String(currentMilestone.header.cards ?? '').split(',').map((x) => x.trim()).filter(Boolean) : [] },
    changes,
    problems,
    decisions,
    autonomy: { level: mandate?.level ?? null, state: mandate?.state ?? 'none', enabled: board.config.autonomy?.enabled === true, continuing: active.filter((card) => !card.blocked).map((card) => card.id) },
    ...(routines.length ? { routines } : {}),
    recommendations,
  };
}

export function projectProjection(snapshot, view) {
  if (!['skill', 'telegram', 'tui'].includes(view)) throw new Error('view must be skill, telegram or tui');
  return { projection: 1, view, snapshot_version: snapshot.snapshot, project: snapshot.project, cursor: snapshot.cursor, sections: ['liveness', 'execution', 'course', 'milestone', 'active', 'next', 'selection', 'graph', 'changes', 'problems', 'decisions', 'autonomy', 'recommendations'] };
}

function typedProposal(board, input, api) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.project !== 1 || typeof input.text !== 'string' || !input.text.trim() || !['status', 'course', 'owner-action', 'plan'].includes(input.action) || !input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) throw new Error('proposal needs project: 1, free-text text, action status|course|owner-action|plan and an object payload');
  let preview, gate;
  if (input.action === 'status') { preview = { effect: 'read', request: clean(input.text) }; gate = 'roadctl project snapshot'; }
  else if (input.action === 'course') { const value = previewCourse(board, input.payload, api); preview = { effect: 'course-change', agreement: value.agreement, impact: value.impact, course_confirmation_hash: value.token }; gate = 'roadctl course confirm FILE --hash HASH --by OWNER'; }
  else if (input.action === 'owner-action') {
    const item = ownerItems(board, Number.MAX_SAFE_INTEGER, api).find((x) => x.type === input.payload.type && x.target === input.payload.target && x.hash === input.payload.hash);
    if (!item) throw new Error('owner action is stale or unknown; refresh the snapshot');
    preview = { effect: 'owner-action', confirmation: item.confirmation, target: item.target, type: item.type, item_hash: item.hash }; gate = 'use the existing owner command and its normal confirmation gate';
  } else { preview = { effect: 'plan-change', request: clean(input.text), package: input.payload }; gate = 'roadctl plan check FILE, then roadctl plan apply FILE --as AGENT'; }
  const proposal = { proposal: 1, action: input.action, text: clean(input.text), payload: input.payload, preview, gate };
  return { ...proposal, confirmation_hash: sha(proposal), applied: false };
}

async function command(ctx) {
  const { args, flags, api, env, out } = ctx;
  const sub = args[1];
  const dir = flags.all && sub === 'snapshot' ? null : api.findBoard(process.cwd(), typeof flags.board === 'string' ? flags.board : undefined, env);
  if (!dir && !(flags.all && sub === 'snapshot')) throw new Error('no board found');
  if (flags.all && typeof flags.since === 'string' && flags.since.startsWith('events-v1:')) throw new Error('a cursor belongs to one board; query it without --all');
  const boards = flags.all && sub === 'snapshot' ? loadBoards(flags, env, api, (message) => ctx.io.err(`${message}\n`)) : [api.loadBoard(dir)];
  const board = boards[0];
  if (sub === 'review' && args.length === 3 && ['settings', 'on', 'off'].includes(args[2])) {
    if (args[2] === 'settings') {
      const settings = reviewSettings(board, env);
      const conductor = readConductor(env).conductor;
      const profile = settings.profile ?? conductor?.service?.profile ?? null;
      const file = savedReviewPath(board.dir, env);
      const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
      out(JSON.stringify({ ...settings, profile, model: settings.model ?? conductor?.profiles?.[profile]?.model ?? null,
        source_paths: { board: board.dir, plan: saved?.sources?.files?.plan?.path ?? 'board cards and course', journal: saved?.sources?.files?.journal?.path ?? 'card and routine logs' } }, null, 2));
    }
    else {
      if (typeof flags.by !== 'string' || flags.by.length > 60 || /[\u0000-\u001f\u007f\[\]]/.test(flags.by) || !flags.by.trim()) throw new Error('project review on/off needs --by OWNER');
      if (flags.periodic && flags['no-periodic']) throw new Error('choose --periodic or --no-periodic');
      const options = { enabled: args[2] === 'on', all: flags.all === true, profile: flags.profile, model: flags.model, host: flags.host, every: flags.every, urgent: typeof flags.urgent === 'string' ? flags.urgent.split(',').filter(Boolean) : undefined, periodic: flags.periodic ? true : flags['no-periodic'] ? false : undefined };
      const allBoards = flags.all ? loadBoards({ ...flags, all: true }, env, api, (message) => ctx.io.err(`${message}\n`)) : [board];
      if (!allBoards.some((item) => item.dir === board.dir)) allBoards.push(board);
      out(JSON.stringify(setReviewSettings(board, env, options, allBoards), null, 2));
    }
    return 0;
  }
  if (sub === 'review' && args.length === 4 && args[2] === 'apply') {
    if (typeof flags.file !== 'string' || typeof flags.as !== 'string') throw new Error('review apply needs --file PLAN --as AGENT');
    const input = path.resolve(flags.file);
    if (fs.statSync(input).size > 1048576) throw new Error('plan too large');
    const raw = fs.readFileSync(input, 'utf8'), plan = JSON.parse(raw);
    const id = `review-${args[3].replace(/^sha256-v1:/, '').slice(0, 24)}`;
    if (plan?.source !== 'mandate' || plan.review_finding !== args[3] || !Array.isArray(plan.cards) || plan.cards.length !== 1 || plan.cards[0].key !== id || !String(plan.cards[0].goal ?? '').includes(args[3]) || (plan.changes?.length ?? 0) || (plan.milestones?.length ?? 0)) throw new Error('plan must contain exactly one linked review finding card and no other changes');
    const file = savedReviewPath(board.dir, env);
    const lock = acquireLock(`${file}.lock`, { staleMs: 30000, waitMs: 3000, strict: true });
    if (!lock.ok) throw new Error(`project review lock: ${lock.reason}`);
    const tempPlan = `${file}.${process.pid}.plan.json`, tempReview = `${file}.${process.pid}.tmp`;
    try {
      const review = JSON.parse(fs.readFileSync(file, 'utf8'));
      const finding = review.findings.find((item) => item.id === args[3]);
      if (!finding) throw new Error('unknown review finding');
      if (['skip', 'defer'].includes(finding.decision?.action)) throw new Error('owner decision prevents mandate application');
      const hash = planPackageHash(plan);
      if (finding.decision?.action === 'card') {
        if (finding.decision.card === id && finding.decision.package === hash) { out(JSON.stringify(finding, null, 2)); return 0; }
        throw new Error('finding already has a card');
      }
      fs.writeFileSync(tempPlan, raw, { mode: 0o600 });
      let checked = '';
      const planCtx = { ...ctx, requireInMandate: true, args: ['plan', 'check', tempPlan], flags: { ...flags, board: board.dir, json: true }, out: (value) => { checked += value; } };
      let applied = false;
      try { applied = JSON.parse(fs.readFileSync(path.join(board.dir, 'plan.json'), 'utf8')).packages.some((item) => item.hash === hash && item.cards.includes(id)) && board.cards.some((item) => item.header.id === id); } catch { /* no prior application */ }
      if (!applied) {
        if (planModule.commands.plan.run(planCtx) !== 0 || JSON.parse(checked).cards[0]?.result !== 'in-mandate') throw new Error('review plan is not admitted by the current mandate');
        const code = planModule.commands.plan.run({ ...planCtx, args: ['plan', 'apply', tempPlan], out: () => {} });
        if (code !== 0) return code;
      }
      finding.decision = { action: 'card', card: id, package: hash, by: flags.as, at: new Date(api.nowMs(env)).toISOString() };
      fs.writeFileSync(tempReview, `${JSON.stringify(review, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tempReview, file);
      out(JSON.stringify(finding, null, 2));
    } finally { fs.rmSync(tempPlan, { force: true }); fs.rmSync(tempReview, { force: true }); lock.release(); }
    return 0;
  }
  if (sub === 'review' && args[2] === 'decide' && ((args.length === 5 && ['skip', 'defer'].includes(args[4])) || (args.length === 7 && args[4] === 'card'))) {
    if (typeof flags.by !== 'string' || flags.by.length > 60 || /[\u0000-\u001f\u007f\[\]]/.test(flags.by) || !flags.by.trim()) throw new Error('project review decide needs --by OWNER');
    const file = savedReviewPath(board.dir, env);
    const lock = acquireLock(`${file}.lock`, { staleMs: 30000, waitMs: 3000, strict: true });
    if (!lock.ok) throw new Error(`project review lock: ${lock.reason}`);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      const review = JSON.parse(fs.readFileSync(file, 'utf8'));
      const finding = review.findings.find((item) => item.id === args[3]);
      if (!finding) throw new Error('unknown review finding');
      if (finding.decision?.action === 'card' && (args[4] !== 'card' || finding.decision.card !== args[5])) throw new Error('finding already has a card');
      if (args[4] === 'card') {
        const [id, title] = args.slice(5);
        const marker = `REVIEW finding ${finding.id}`;
        const existing = board.cards.find((item) => item.header.id === id);
        if (existing && !(existing.header.title === title && existing.log.some((line) => line.text.startsWith(marker)))) throw new Error('card id already exists');
        if (!existing) {
          const created = api.newCard(board, id, title, 'idea');
          try { api.appendLog(api.loadBoard(board.dir), id, `${marker}: ${finding.text}`, { author: flags.by, loose: true }); }
          catch (error) { fs.rmSync(created, { force: true }); throw error; }
        }
      }
      finding.decision = { action: args[4], ...(args[4] === 'card' ? { card: args[5] } : {}), by: flags.by, at: new Date(api.nowMs(env)).toISOString() };
      fs.writeFileSync(tmp, `${JSON.stringify(review, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
      out(JSON.stringify(finding, null, 2));
    } finally { fs.rmSync(tmp, { force: true }); lock.release(); }
    return 0;
  }
  if (sub === 'review' && args.length === 3 && args[2] === 'result') {
    if (typeof flags.file !== 'string') throw new Error('project review result needs --file PATH');
    const inputFile = path.resolve(flags.file);
    if (fs.statSync(inputFile).size > 1048576) throw new Error('review result too large');
    const result = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
    if (!result || typeof result.cursor !== 'string' || typeof result.analysis !== 'string' || (result.token !== undefined && typeof result.token !== 'string')) throw new Error('review result needs cursor and analysis strings');
    const file = savedReviewPath(board.dir, env);
    const lock = acquireLock(`${file}.lock`, { staleMs: 30000, waitMs: 3000, strict: true });
    if (!lock.ok) throw new Error(`project review lock: ${lock.reason}`);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      const review = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof result.revision !== 'string' || result.revision !== review.revision || review.sources.cursor.next !== result.cursor) throw new Error('review changed; refresh the analysis');
      if (result.token !== undefined && readReviewQueue(board.dir, env)?.attempt !== result.token) throw new Error('review attempt is stale');
      review.analysis = { revision: result.revision, text: result.analysis, cursor: result.cursor, token: result.token ?? null, generated: new Date(api.nowMs(env)).toISOString() };
      fs.writeFileSync(tmp, `${JSON.stringify(review, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
      out(JSON.stringify(review, null, 2));
    } finally { fs.rmSync(tmp, { force: true }); lock.release(); }
    return 0;
  }
  if (sub === 'review' && args.length === 3 && args[2] === 'save') {
    if (typeof flags.file !== 'string') throw new Error('project review save needs --file PATH');
    const inputFile = path.resolve(flags.file);
    if (fs.statSync(inputFile).size > 1048576) throw new Error('review too large');
    const review = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
    if (review?.review !== 1 || review.sources?.board !== reviewBoardIdentity(board.dir, env) && review.sources?.board !== board.dir || !Array.isArray(review.findings) || typeof review.sources?.cursor?.next !== 'string') throw new Error('invalid review');
    projectSnapshot(board, { api, env, consumer: 'review', since: review.sources.cursor.next });
    const file = savedReviewPath(board.dir, env);
    const lock = acquireLock(`${file}.lock`, { staleMs: 30000, waitMs: 3000, strict: true });
    if (!lock.ok) throw new Error(`project review lock: ${lock.reason}`);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
      if (review.basis !== (previous ? sha(previous) : null)) throw new Error('review changed; refresh the preview');
      if (flags['expected-cursor'] !== undefined && flags['expected-cursor'] !== previous?.sources.cursor.next) throw new Error('review cursor changed; refresh the preview');
      // Preview publication cannot create, revoke or replace owner decisions.
      const published = new Map((previous?.findings ?? []).map(item => [item.id, item]));
      const known = new Set(published.keys());
      for (const event of boardEvents(board, env)) {
        for (const problem of eventProblems([event])) known.add(sha([problem.source, problem.key]));
      }
      const seen = new Set();
      for (const finding of review.findings) {
        if (!finding || finding.id !== sha([finding.source, finding.key]) || !known.has(finding.id) || seen.has(finding.id)) throw new Error('unknown, renamed or duplicate finding');
        seen.add(finding.id);
        finding.decision = published.get(finding.id)?.decision ?? null;
        published.delete(finding.id);
      }
      review.findings.push(...published.values());
      review.analysis = previous?.analysis ?? null;
      review.revision = crypto.randomUUID();
      fs.writeFileSync(tmp, `${JSON.stringify(review, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
      out(JSON.stringify(review, null, 2));
    } finally { fs.rmSync(tmp, { force: true }); lock.release(); }
    return 0;
  }
  if (sub === 'review' && args.length === 3 && ['run', 'show'].includes(args[2])) {
    const file = savedReviewPath(board.dir, env);
    if (args[2] === 'run') {
      const lock = acquireLock(`${file}.lock`, { staleMs: 30000, waitMs: 3000, strict: true });
      if (!lock.ok) throw new Error(`project review lock: ${lock.reason}`);
      try {
        const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
        const basis = previous ? sha(previous) : null;
        const baseline = projectSnapshot(board, { api, env, consumer: 'review', since: flags.since ?? previous?.sources.cursor.next });
        const snapshot = !previous && !flags.since ? projectSnapshot(board, { api, env, consumer: 'review', since: baseline.cursor.next }) : baseline;
        const changed = new Map(snapshot.changes.map((event) => [event.id, event]));
        const entries = [...(board.cards ?? []), ...(board.routines ?? [])].flatMap((item) => (item.log ?? []).map((line) => line.text));
        const files = {};
        for (const [kind, flag] of [['plan', 'roadmap'], ['journal', 'journal']]) {
          const name = flags[flag] ?? previous?.sources.files?.[kind]?.path;
          if (name === undefined) continue;
          if (typeof name !== 'string') throw new Error(`--${flag} needs a path`);
          const source = path.resolve(name);
          const { data, hash } = readReviewSource(source);
          files[kind] = { path: source, hash, excerpt: kind === 'journal' ? data.slice(-2000) : data.slice(0, 2000), changed: previous?.sources.files?.[kind]?.hash !== hash };
          if (kind === 'journal') entries.push(...data.split(/\r?\n/));
        }
        const findings = previous?.findings ?? [];
        for (const event of boardEvents(board, env)) {
          const evidence = changed.get(event.sig);
          if (!evidence) continue;
          for (const problem of eventProblems([event])) {
            const id = sha([problem.source, problem.key]);
            const existing = findings.find((item) => item.id === id);
            if (!existing) findings.push({ ...problem, id, evidence: [evidence], decision: null });
            else {
              Object.assign(existing, problem);
              if (!existing.evidence.some((old) => old.id === evidence.id)) existing.evidence.push(evidence);
            }
          }
        }
        const review = { review: 1, revision: crypto.randomUUID(), basis, project: snapshot.project, generated: snapshot.generated, sources: { board: reviewBoardIdentity(board.dir, env), cursor: snapshot.cursor, changes: snapshot.changes, files }, plan: { course: snapshot.course, milestone: snapshot.milestone, active: snapshot.active.map(card => card.id), next: snapshot.next.map(card => card.id) }, findings, continuity: reviewContinuity(entries), analysis: previous?.analysis ?? null, ...explicitReviewAnalysis(board, flags, env, api) };
        if (!flags.preview) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          const tmp = `${file}.${process.pid}.tmp`;
          try { fs.writeFileSync(tmp, `${JSON.stringify(review, null, 2)}\n`, { mode: 0o600 }); fs.renameSync(tmp, file); }
          finally { fs.rmSync(tmp, { force: true }); }
        }
        out(JSON.stringify(review, null, 2));
      } finally { lock.release(); }
    } else {
      if (!fs.existsSync(file)) throw new Error('no saved project review');
      out(fs.readFileSync(file, 'utf8').trimEnd());
    }
    return 0;
  }
  if (sub === 'snapshot') {
    if (args.length !== 2) throw new Error('usage: roadctl project snapshot [--consumer NAME] [--since ISO_OR_CURSOR] [--view skill|telegram|tui] --json');
    let check = null;
    if (flags.check) {
      if (typeof flags.agent !== 'string') throw new Error('project snapshot --check needs --agent NAME');
      const result = await api.checkLimits(flags.agent, api.loadRegistry(env), { fresh: true, env });
      check = { agent: flags.agent, code: result.code, message: result.message ?? null, at: new Date(api.nowMs(env)).toISOString() };
    }
    const snapshots = boards.map((b) => {
      const snapshot = projectSnapshot(b, { api, env, consumer: flags.consumer, since: flags.since, agent: typeof flags.agent === 'string' ? flags.agent : null, diagnostics: flags.diagnostics === true });
      return { ...snapshot, ...(flags.view ? { projection: projectProjection(snapshot, flags.view) } : {}), ...(check ? { check } : {}) };
    });
    out(JSON.stringify(flags.all ? snapshots : snapshots[0], null, 2));
    return 0;
  }
  if (sub === 'propose' && args.length === 3) {
    const file = path.resolve(args[2]);
    if (fs.statSync(file).size > 1048576) throw new Error('proposal too large');
    out(JSON.stringify(typedProposal(board, JSON.parse(fs.readFileSync(file, 'utf8')), api), null, 2));
    return 0;
  }
  throw new Error('usage: roadctl project snapshot | project propose FILE');
}

export default { name: 'project', commands: { project: { group: 'Look', effect: 'write', hidden: true, owner: { sub: ['review on', 'review off', 'review decide'] }, summary: 'project snapshot, local review and typed proposal preview', purpose: 'Read project status or preview a typed request. --check explicitly refreshes the named agent limits without starting a task.', usage: ['roadctl project snapshot [--all] [--agent AGENT --check] --json', 'roadctl project snapshot --agent AGENT --consumer telegram --since ISO_OR_CURSOR --view telegram --json', 'roadctl project propose FILE --json', 'roadctl project review settings|show --json', 'roadctl project review on|off --by OWNER [--all] [--profile NAME --model NAME --host NAME --every SPAN] [--periodic|--no-periodic] [--urgent KEYS]', 'roadctl project review run [--preview] [--since ISO_OR_CURSOR] [--roadmap PATH] [--journal PATH] [--deep] [--compare PROJECTS] --json', 'roadctl project review decide FINDING skip|defer --by OWNER', 'roadctl project review decide FINDING card ID TITLE --by OWNER', 'roadctl project review apply FINDING --file PLAN --as AGENT', 'roadctl project review save|result --file PATH --json'], flags: [['--all', 'read all known project boards'], ['--check', 'refresh the named agent limits, without starting tasks'], ['--diagnostics', 'include trigger timing for every-only routines'], ['--agent NAME', 'executor whose START permissions the portfolio snapshot evaluates'], ['--consumer NAME', 'independent caller cursor name'], ['--since ISO_OR_CURSOR', 'closed and delivered history after this time'], ['--view NAME', 'skill, telegram or tui projection']], examples: ['roadctl project snapshot --agent orchestrator@host --consumer session --view skill --json'], changes: 'Review run saves local state; --check may update the local limits cache; action gates are separate commands.', exits: '0 success; 2 invalid input', run: command } } };
