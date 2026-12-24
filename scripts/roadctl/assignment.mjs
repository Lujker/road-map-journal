import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { boardIdentity, readRuns } from './run-store.mjs';
import { reviewBoardIdentity } from './review-settings.mjs';
import { acquireLock, stateDir } from './state.mjs';
import { assignmentApproval, assignmentRuns, nextCriterion, resumeAssignment, runAdvice } from './resume.mjs';
import { readMandate, admission } from './mandate.mjs';
import { serveLiveness } from './serve.mjs';

const validInstruction = (value) => value === undefined || (value && text(value.text) && text(value.source));
const validId = (id) => /^a-[a-f0-9]{32}$/.test(id ?? '');
const text = (value) => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 500 && !/[\x00-\x1f\x7f]/.test(value);
const stageId = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id);
const timestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
function stageMembers(board, stage, api) {
  const milestone = api.parseCard(path.join(board.dir, 'milestones', stage + '.md'));
  if (milestone.errors.length || !milestone.header.cards) throw new Error('stage needs a milestone with existing cards');
  return milestone.header.cards.split(',').map(id => id.trim());
}
const fileOf = (board, id) => {
  if (!validId(id)) throw new Error('invalid assignment id');
  return path.join(board.dir, 'assignments', `${id}.json`);
};
export function readAssignment(board, id) {
  try {
    const item = JSON.parse(fs.readFileSync(fileOf(board, id), 'utf8'));
    if (item.version !== 1 || item.id !== id || (item.stage !== undefined && !stageId(item.stage)) || !text(item.outcome) || !text(item.executor) || !text(item.completion) || !text(item.by) || !validInstruction(item.instruction) || (item.instructions !== undefined && (!Array.isArray(item.instructions) || item.instructions.some((v) => !validInstruction(v) || v.by !== item.by || !timestamp(v.at)))) || !timestamp(item.created) || !Array.isArray(item.cards) || !item.cards.length || item.cards.some((c) => !text(c)) || new Set(item.cards).size !== item.cards.length || !(item.accepted === null || (item.accepted?.as === item.executor && timestamp(item.accepted.at) && Date.parse(item.accepted.at) >= Date.parse(item.created)))) throw new Error('invalid assignment');
    return item;
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
export function assignmentForRun(board, card, agent, now) {
  try {
    const folder = path.join(board.dir, 'assignments');
    if (!fs.existsSync(folder)) return null;
    const matches = fs.readdirSync(folder).filter((f) => /^a-[a-f0-9]{32}\.json$/.test(f)).map((f) => readAssignment(board, f.slice(0, -5))).filter((item) => item.executor === agent && item.cards.includes(card) && item.accepted && Date.parse(item.accepted.at) <= now);
    return matches.length === 1 ? matches[0].id : null;
  } catch { return null; }
}
// Bind the assignment to the authority and work that the executor accepted.
// A later mandate, project change or narrower per-card approval cannot inherit it.
function l4Basis(board, card, item, api) {
  if (!card?.header.by_mandate || card.header.approved || card.header.blocked || !card.header.goal) return null;
  const m = readMandate(board, api);
  if (m?.level !== 'L4' || !m.approved?.by || !admission(board, card, m, 'work', api).ok ||
      !card.log.some(entry => entry.text === 'approved by mandate ' + m.hash)) return null;
  const info = api.delegationInfo(card);
  if (!info.delegate || info.errors.length) return null;
  const { state, ...delegation } = info.delegate;
  const { id, kind, size, goal, depends_on, env, role, needs } = card.header;
  const { outcome, executor, completion, by, instruction, instructions } = item;
  return crypto.createHash('sha256').update(JSON.stringify([path.basename(board.project), m.hash,
    id, kind, size, goal, depends_on, env, role, needs, outcome, executor, completion, by, instruction, instructions,
    card.sections.Goal, card.sections.Plan, card.sections.Delegation, card.sections.Acceptance, delegation])).digest('hex');
}

export function l4Admitted(board, card, item, api) {
  return !!item?.accepted?.l4_basis && item.cards.length === 1 && item.cards[0] === card?.header.id &&
    item.accepted.l4_basis === l4Basis(board, card, item, api);
}

// Delay from the latest supervised assignment on this board, including across gateway restarts.
export function adaptiveWait(board, env, now, runs = readRuns(env)) {
  const identity = boardIdentity(reviewBoardIdentity(board.dir, env));
  let until = now;
  for (const run of runs.values()) {
    if (run.kind !== 'task' || run.source !== 'supervisor' || run.board_id !== identity || run.project !== path.basename(board.project)) continue;
    if (run.outcome === 'started') return 60000;
    const finished = Date.parse(run.finished);
    if (!Number.isFinite(finished)) continue;
    // Half the work time, bounded between 5 and 30 minutes. Errors get one hour.
    const pause = run.outcome === 'ok' ? Math.min(1800000, Math.max(300000, (run.duration_s ?? 0) * 500)) : 3600000;
    until = Math.max(until, finished + pause);
  }
  return until - now;
}

function status(board, item, api, env) {
  const { runs, unresolved } = assignmentRuns(board, item, env);
  const cards = item.cards.map((id) => {
    const card = board.cards.find((c) => c.header.id === id);
    if (!card) return { id, missing: true };
    const { claim, delegate } = api.delegationInfo(card);
    const admitted = l4Admitted(board, card, item, api);
    const wait = admitted && readMandate(board, api)?.budget.adaptive ? adaptiveWait(board, env, api.nowMs(env)) : 0;
    return { id, title: card.header.title, status: card.header.status, file: card.file, claim, delegation: delegate, criteria: card.criteria, handoff: card.sections.Handoff?.trim() ?? '', approval: assignmentApproval(board, card, api), l4_admitted: admitted, l4_wait_ms: wait, recorded_mandate: card.header.by_mandate ?? null, evidence: card.sections.Evidence?.trim() ?? '', journal: card.log, reports: card.log.filter((entry) => /\bREPORT:/.test(entry.text)) };
  });
  let takeover = null;
  try { takeover = JSON.parse(fs.readFileSync(path.join(board.dir, 'takeover.json'), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') takeover = { state: 'unreadable' }; }
  const pending = cards.flatMap(card => {
    if (card.missing) return [`${card.id}: locate the assigned card.`];
    const advice = runAdvice(card.id, runs, unresolved);
    if (advice) return [card.id + ': ' + advice];
    if (!card.delegation || card.delegation.state === 'reported') return [`${card.id}: reconcile the delegation and handoff before further work.`];
    if (card.delegation.state !== 'claimed' || card.claim?.agent !== item.executor || api.leaseExpired(card.claim)) return [`${card.id}: verify the assigned executor and claim before further work.`];
    const next = nextCriterion(card, card.delegation);
    if (!next) return [];
    return [card.approval ? `${card.id}: ${next.id}: ${next.text}` : `${card.id}: confirm implementation approval or the current mandate before continuing.`];
  });
  return { ...item, scope: item.stage ? 'stage' : item.cards.length === 1 ? 'task' : 'group', takeover, state: runs.length ? 'started' : item.accepted ? 'accepted' : 'saved', cards_current: cards, runs, evidence_scope: 'assignment-bound starts in the local supervisor ledger; older, ambiguous and remote runs may be unknown', machine_first_cycle: serveLiveness(env, api.nowMs(env)).first, next: pending[0] ?? 'Review the result and acceptance evidence.', freshness: 'current local board; pull separately to refresh from remote' };
}
async function command(ctx) {
  const { args, flags, api, env, out } = ctx;
  const op = args[1];
  if (op === 'start') {
    if (args.length !== 3 || !validId(args[2]) || typeof flags.profile !== 'string' || ctx.rest.length ||
        Object.keys(flags).some(key => !['board', 'profile', 'json'].includes(key))) throw new Error('usage: roadctl assignment start ID --profile NAME [--board DIR]');
    const dir = api.findBoard(process.cwd(), typeof flags.board === 'string' ? flags.board : undefined);
    if (!dir) throw new Error('no board found');
    const item = readAssignment(api.loadBoard(dir), args[2]);
    if (!item?.accepted || item.cards.length !== 1) throw new Error('expected an accepted single-card assignment');
    const { superviseRun } = await import('./supervise.mjs');
    const result = await superviseRun({ ...ctx, assignment: item, flags: {
      card: item.cards[0], board: dir, as: item.executor, 'auto-profile': flags.profile,
    } });
    out(JSON.stringify({ id: item.id, code: result.code, run_id: result.run_id ?? null, outcome: result.outcome ?? null, text: result.text }));
    return result.code;
  }
  if (!['save', 'show', 'list', 'accept', 'resume', 'find', 'instruct'].includes(op) || args.length !== (op === 'list' ? 2 : 3)) throw new Error('usage: roadctl assignment save FILE --by OWNER | show ID | list | accept ID --as AGENT | resume ID');
  const dir = api.findBoard(process.cwd(), typeof flags.board === 'string' ? flags.board : undefined);
  if (!dir) throw new Error('no board found');
  const board = api.loadBoard(dir);
  const execute = () => {
    const current = api.loadBoard(dir);
    if (op === 'find') {
      if (!text(args[2])) throw new Error('find needs an expected result');
      const query = args[2].toLocaleLowerCase();
      const matches = current.cards.filter((card) => `${card.header.title ?? ''}\n${card.sections.Goal ?? ''}`.toLocaleLowerCase().includes(query)).map((card) => ({ id: card.header.id, title: card.header.title, goal: card.sections.Goal?.trim() ?? '', status: card.header.status }));
      out(JSON.stringify({ matches, selection_required: matches.length !== 1 })); return 0;
    }
    if (op === 'list') {
      const folder = path.join(dir, 'assignments');
      const ids = fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => /^a-[a-f0-9]{32}\.json$/.test(f)).map((f) => f.slice(0, -5)).sort() : [];
      out(JSON.stringify(ids.map((id) => status(current, readAssignment(current, id), api, env)))); return 0;
    }
    if (op === 'resume') { out(JSON.stringify(resumeAssignment(current, args[2], api, readAssignment, env))); return 0; }
    if (op === 'show') {
      const item = readAssignment(current, args[2]);
      if (!item) throw new Error('assignment not found');
      out(JSON.stringify(status(current, item, api, env))); return 0;
    }
    if (op === 'instruct') {
      const item = readAssignment(current, args[2]);
      if (!item || flags.by !== item.by || !text(flags.source) || !text(flags.note)) throw new Error('instruction requires the original owner, --source and --note');
      const history = item.instructions ?? [];
      const last = history.at(-1);
      if (!last || last.text !== flags.note || last.source !== flags.source || last.by !== flags.by) history.push({ text: flags.note, source: flags.source, by: flags.by, at: new Date(api.nowMs(env)).toISOString() });
      item.instructions = history;
      const file = fileOf(current, item.id), tmp = `${file}.${process.pid}.tmp`;
      try { fs.writeFileSync(tmp, `${JSON.stringify(item)}\n`, { flag: 'wx', mode: 0o600 }); fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, { force: true }); }
      out(JSON.stringify(status(current, item, api, env))); return 0;
    }
    if (op === 'save') {
      const input = JSON.parse(fs.readFileSync(args[2], 'utf8'));
      if (!input || !text(input.outcome) || !text(input.executor) || !text(input.completion) || !text(flags.by) || !validInstruction(input.instruction)) throw new Error('assignment needs outcome, executor, completion and owner');
      if (input.stage !== undefined && (!stageId(input.stage) || input.cards !== undefined)) throw new Error('choose a milestone stage or explicit cards');
      // Identical submissions (including a retry after the reply was lost) reopen the same assignment.
      const request = [flags.by, input.outcome, input.executor, input.completion, input.stage ?? null, input.cards ?? null, input.instruction?.text ?? null, input.instruction?.source ?? null];
      const id = input.id ?? 'a-' + crypto.createHash('sha256').update(JSON.stringify(request)).digest('hex').slice(0, 32);
      const file = fileOf(current, id), existing = readAssignment(current, id);
      const cards = input.stage ? existing?.cards ?? stageMembers(current, input.stage, api) : input.cards;
      if (!Array.isArray(cards) || !cards.length || cards.some(id => !text(id) || (!existing && !current.cards.some(c => c.header.id === id))) || new Set(cards).size !== cards.length) throw new Error('assignment needs distinct existing card ids');
      if (existing) {
        if (existing.outcome !== input.outcome || existing.executor !== input.executor || existing.completion !== input.completion || existing.by !== flags.by || existing.stage !== input.stage || existing.instruction?.text !== input.instruction?.text || existing.instruction?.source !== input.instruction?.source || JSON.stringify(existing.cards) !== JSON.stringify(cards)) throw new Error('assignment id already used for different work');
        out(JSON.stringify(status(current, existing, api, env))); return 0;
      }
      const item = { version: 1, id, outcome: input.outcome, cards, ...(input.stage ? { stage: input.stage } : {}), executor: input.executor, completion: input.completion, by: flags.by, ...(input.instruction ? { instruction: input.instruction } : {}), created: new Date(api.nowMs(env)).toISOString(), accepted: null };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      try { fs.writeFileSync(tmp, `${JSON.stringify(item)}\n`, { flag: 'wx', mode: 0o600 }); fs.linkSync(tmp, file); } finally { fs.rmSync(tmp, { force: true }); }
      out(JSON.stringify(status(current, item, api, env))); return 0;
    }
    const item = readAssignment(current, args[2]);
    if (!item || flags.as !== item.executor) throw new Error('assignment not found or executor differs');
    if (!item.accepted) {
      item.accepted = { as: flags.as, at: new Date(api.nowMs(env)).toISOString() };
      const basis = item.cards.length === 1 && l4Basis(current, current.cards.find(c => c.header.id === item.cards[0]), item, api);
      if (basis) item.accepted.l4_basis = basis;
      if (Date.parse(item.accepted.at) < Date.parse(item.created)) throw new Error('acceptance cannot precede assignment creation');
      const file = fileOf(current, item.id), tmp = `${file}.${process.pid}.tmp`;
      try { fs.writeFileSync(tmp, `${JSON.stringify(item)}\n`, { flag: 'wx', mode: 0o600 }); fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, { force: true }); }
    }
    out(JSON.stringify(status(current, item, api, env))); return 0;
  };
  if (['find', 'show', 'list', 'resume'].includes(op)) return execute();
  return withAssignmentLock(dir, env, () => {
    const result = api.withRepoLock(board, execute);
    if (typeof result !== 'number') throw new Error(result?.message ?? 'repository lock unavailable');
    return result;
  });
}

export function withAssignmentLock(dir, env, fn, waitMs = 2000) {
  const lock = acquireLock(path.join(stateDir(env), `assignment-${boardIdentity(fs.realpathSync(dir))}.lock`), { staleMs: 6 * 3600e3, waitMs, strict: true });
  if (!lock.ok) throw new Error(`assignment lock unavailable: ${lock.reason}`);
  try { return fn(); } finally { lock.release(); }
}
export default { name: 'assignment', commands: { assignment: {
  group: 'Delegate', effect: 'write', hidden: true, owner: { sub: ['save', 'instruct'] }, summary: 'save, inspect or start a fixed assignment',
  purpose: 'Save existing cards as a fixed assignment; this does not approve or start work. Acceptance and supervisor start evidence are distinct.',
  usage: ['roadctl assignment find RESULT', 'roadctl assignment save FILE --by OWNER', 'roadctl assignment show ID', 'roadctl assignment list', 'roadctl assignment start ID --profile NAME', 'roadctl assignment accept ID --as AGENT', 'roadctl assignment resume ID', 'roadctl assignment instruct ID --by OWNER --source REF --note TEXT'],
  flags: [['--profile NAME', 'local conductor profile for a single supervised start'], ['--by OWNER', 'owner authorizing the assignment'], ['--as AGENT', 'assigned executor'], ['--source REF', 'instruction source'], ['--note TEXT', 'owner instruction']], examples: ['roadctl assignment show a-0123456789abcdef0123456789abcdef'],
  changes: 'Save and accept write assignment files on the board; save the board separately to share. Start claims a delegated card and runs the approved profile under supervision.', exits: '0 success; 2 invalid input', run: command,
} } };
