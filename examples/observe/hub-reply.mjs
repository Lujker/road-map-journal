// A scoped Telegram or MAX reader or, for legacy Hub, an owner-provided snapshot on stdin.
import { readPage, readMaxWindow, maxId, readingAllowed, position } from '../../scripts/atlas-reader.mjs';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { appendLog, boardRequires, findCard, loadBoard, routineDoneWithHooks, routineObserve, withRepoLock } from '../../scripts/roadctl.mjs';
import { readRuns } from '../../scripts/roadctl/run-store.mjs';
import { takeoverPending } from '../../scripts/roadctl/takeover.mjs';
import { readAssignment } from '../../scripts/roadctl/assignment.mjs';
import { acquireLock, stateDir } from '../../scripts/roadctl/state.mjs';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const author = 'atlas-hub';
const actions = {
  pending: 'Review the exact request in Hub before sending.',
  open: 'Check again at the next scheduled review.',
  review: 'Check the quoted MAX reply and later activity manually before continuing.',
  ambiguous: 'Review the conversation with the owner before continuing.',
  matched: 'Review the reply in Hub and decide the next project step.',
  expired: 'Review the deadline with the owner.',
  unknown: 'Verify delivery in Hub before any further action.',
  failed: 'Review the delivery failure in Hub.',
  rejected: 'Respect the rejected request.',
  stale: 'Review the outdated request with the owner.',
  retired: 'No longer tracked by Hub.',
};

// Bind the original question and recipient, never the mutable delivery state.
function fingerprint(row) {
  const identity = [row.op_id, row.account, row.provider, row.chat_id, row.user_id, row.question];
  if (row.source !== 'direct' || !['telegram', 'max'].includes(row.provider) ||
      !identity.every(value => typeof value === 'string' && value.trim())) return null;
  return hash(identity);
}

function fromPanel({ expectations, ambiguous }, link, key) {
  const rows = expectations.filter(row => link ? row?.op_id === link : row && fingerprint(row) === key);
  if (rows.length !== 1 || expectations.filter(row => row?.op_id === rows[0].op_id).length !== 1)
    throw Error('Missing or ambiguous Hub operation. Check the original receipt.');
  const row = rows[0], receipt = fingerprint(row);
  let status = row.status;
  if (typeof status !== 'string' || !Object.hasOwn(actions, status)) throw Error('Unknown Hub status.');
  if (status === 'open' && ambiguous.some(event => event.candidate_ids.includes(row.op_id))) status = 'ambiguous';
  if (status === 'matched' && (typeof row.sent_at !== 'string' || !Number.isFinite(Date.parse(row.sent_at)) ||
      typeof row.answer_id !== 'string' || !row.answer_id.trim())) throw Error('Missing Hub reply evidence.');
  return { receipt, status, answer: row.answer_id };
}

// Observe a single original outgoing message. Never guess from chronological proximity.
function fromChat(page, id, days) {
  const sent = page.original_outgoing_time;
  if (page.original_outgoing_id !== id || !Number.isSafeInteger(page.chat_id) || page.chat_id <= 0 ||
      !Number.isSafeInteger(sent) || sent <= 0 || !position(page.last_outgoing_id) || page.last_outgoing_id < id || page.events.some(event => Number(event.id) <= id))
    throw Error('Cannot verify the original outgoing message in this private chat.');
  const receipt = hash(['telegram', page.source, id, sent]);
  const deadline = days ? sent + Number(days) * 86400 : Infinity;
  const replies = page.events.filter(event => event.reply_to === id);
  if (page.last_outgoing_id !== id || page.events.length >= 49 || replies.length > 1 ||
      page.events.some(event => event.time < sent || (event.reply_to !== null && (!position(event.reply_to) ||
          !event.reply_to || event.reply_to >= Number(event.id)))))
    return { receipt, status: 'ambiguous' };
  if (replies.length === 1) {
    const event = replies[0];
    if (event.time > deadline) return { receipt, status: 'expired' };
    return { receipt, status: 'matched', answer: hash([event.id, event.time, event.text]) };
  }
  if (page.events.some(event => event.reply_to === null)) return { receipt, status: 'ambiguous' };
  return { receipt, status: Date.now() / 1000 > deadline ? 'expired' : 'open' };
}

// MAX provides a bounded window without proof of completeness. Never auto-record it.
function fromMax(page, id, days) {
  const receipt = hash(['max', page.source, id, page.sent_ms]);
  const deadline = days ? page.sent_ms + Number(days) * 86400000 : Infinity;
  const replies = page.events.filter(event => event.reply_to === id);
  if (page.events.some(event => event.out || event.time_ms === page.sent_ms || event.reply_to === null)
      || replies.length > 1 || replies[0]?.time_ms > deadline)
    return { receipt, status: 'ambiguous' };
  if (replies.length === 1) return { receipt, status: 'review' };
  return { receipt, status: Date.now() > deadline ? 'ambiguous' : 'open' };
}

function reconcile(dir, { assignment, link, record, status: local }, snapshot) {
  const board = loadBoard(dir);
  const reason = boardRequires(board.config);
  if (reason) throw Error(reason);
  const item = readAssignment(board, assignment);
  if (!item?.accepted || item.cards.length !== 1) throw Error('Expected an accepted single-card assignment.');
  const card = findCard(board, item.cards[0]);
  if (card.errors.length || board.cards.filter(c => c.header.id === card.header.id).length !== 1)
    throw Error('Resolve the RMJ card before linking.');
  for (const file of [card.file, join(dir, 'assignments', assignment + '.json')]) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || realpathSync(file) !== file) throw Error('Expected regular RMJ files.');
  }
  const prefix = 'Hub ' + assignment + ' ';
  const entries = card.log.filter(e => e.author === author && e.text.startsWith(prefix)).map(e => e.text.slice(prefix.length));
  const links = entries.filter(s => s.startsWith('linked '));
  if (links.length > 1 || (!links.length && !link && !local)) throw Error('Expected one Hub link for this assignment.');
  const saved = links[0]?.match(/^linked ([a-f0-9]{64})(?: days=([1-9]|[12][0-9]|30))?$/);
  if (links.length && (!saved || (snapshot.days && snapshot.days !== saved[2])))
    throw Error('Check the existing Hub link and its deadline.');
  const reports = entries.filter(s => s.startsWith('reply received '));
  const resume = ['roadctl', 'assignment', 'resume', assignment, '--board', dir];
  if (local) {
    if (reports.length && (!saved || reports.length !== 1 || !/^reply received [a-f0-9]{64}$/.test(reports[0])))
      throw Error('Check the existing reply record.');
    return { assignment, card: card.header.id, status: reports.length ? 'recorded' : saved ? 'linked' : 'unlinked',
      changed: false, recorded: Boolean(reports.length), resume,
      next: 'Local journal only. Reconcile the existing assignment and writer before any further work.' };
  }
  const key = saved?.[1], days = saved?.[2] ?? snapshot.days;
  const { receipt, status, answer } = snapshot.page
    ? (snapshot.max ? fromMax : fromChat)(snapshot.page, snapshot.id, days) : fromPanel(snapshot, link, key);
  if (!receipt || (key !== undefined && key !== receipt)) throw Error('Hub receipt conflicts with this assignment.');
  if (link && board.cards.some(c => c.log.some(e => e.author === author &&
      e.text.split(' days=')[0].endsWith(' linked ' + receipt) && (c !== card || !e.text.startsWith(prefix)))))
    throw Error('This Hub operation already belongs to another assignment.');
  const report = 'reply received ' + hash([receipt, answer]);
  const reported = reports.length > 0;
  if (reported && (reports.length !== 1 || reports[0] !== report || status !== 'matched'))
    throw Error('Stale Hub snapshot. Check the recorded reply.');
  let entry;
  if (link && !links.length) entry = 'linked ' + receipt + (days ? ' days=' + days : '');
  if (record && status === 'matched' && !reported) entry = report;
  if (entry) appendLog(board, card.header.id, prefix + entry, { author });
  return { assignment, card: card.header.id, status, changed: Boolean(entry),
    recorded: reported || entry === report, ...(reported || entry === report ? { resume } : {}),
    next: reported ? 'Already recorded. Reconcile the existing assignment before repeating any work.' : actions[status] };
}

// Only the approved, running script can publish an observation. Leave the card
// untouched until a client rechecks the answer and records it explicitly.
function watcher(values) {
  const { ROADCTL_ROUTINE_ID: id, ROADCTL_ROUTINE_AGENT: as, ROADCTL_ROUTINE_BOARD: dir, ROADCTL_RUN_ID: run } = process.env;
  const active = readRuns().get(run);
  if (!id || !as || !dir || !run || values.board !== undefined || values.link !== undefined || values.record ||
      !values.message || !values.reader || active?.source !== 'supervisor' || active.outcome !== 'started' ||
      active.kind !== 'routine' || active.model !== 'none' || active.id !== id || active.agent !== as)
    throw Error('Expected a supervised model-free reply check with --message.');
  const board = loadBoard(realpathSync(dir));
  if (active.project !== basename(board.project) || takeoverPending(board))
    throw Error('Check project and takeover before observing replies.');
  values.board = board.dir;
  return result => {
    if (takeoverPending(board) || readRuns().get(run)?.outcome !== 'started')
      throw Error('The active routine changed during the check.');
    const { status, recorded, assignment } = result;
    const problems = status === 'open' || recorded ? [] : [{
      key: 'reply-' + hash([assignment, status]).slice(0, 24),
      text: actions[status] + ' ' + assignment,
    }];
    const did = 'Atlas reply ' + status + (assignment ? ' ' + assignment : '');
    // A quiet-hours skip must not clear an outstanding reply.
    const { r } = status === 'deferred'
      ? routineDoneWithHooks(board, id, { as, result: 'ok', text: did })
      : routineObserve(board, id, { as, input: JSON.stringify({ did, problems }), heartbeatMs: 12 * 3600000 });
    if (!['recorded', 'recorded-local'].includes(r.status)) throw Error('Check the RMJ routine result.');
    return { ...result, observation: r.status };
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    'reader-name': { type: 'string' }, status: { type: 'boolean' }, max: { type: 'string' }, routine: { type: 'boolean' }, reader: { type: 'boolean' }, days: { type: 'string' }, telegram: { type: 'string' }, message: { type: 'string' },
    board: { type: 'string' }, assignment: { type: 'string' }, link: { type: 'string' }, record: { type: 'boolean' },
  } });
  if (values.status && Object.keys(values).some(key => !['status', 'board', 'assignment', 'reader'].includes(key)))
    throw Error('Use --status with only --board and --assignment.');
  const finish = values.routine ? watcher(values) : result => result;
  if (!values.board || !values.assignment || (values.link !== undefined && (!values.link || values.record)))
    throw Error('Expected --board DIR --assignment ID [--link OP_ID | --record]');
  const dir = realpathSync(values.board);
  if (values.status) return reconcile(dir, values, {});
  let snapshot;
  if (values.days !== undefined && (!values.link || !/^(?:[1-9]|[12][0-9]|30)$/.test(values.days)))
    throw Error('Use --days 1..30 only when linking a message.');
  if (values.max !== undefined) {
    const id = values.link ?? values.message;
    if (values.telegram !== undefined || values.record || !maxId(id) || (values.link && values.message !== undefined))
      throw Error('Use --max CONNECTOR with --link or --message, manual review only.');
    try {
      if (await readingAllowed(values.routine)) snapshot = { max: true, page: readMaxWindow(values.max, id, values['reader-name']), id, days: values.days };
    } catch { throw Error('Cannot verify the MAX dialog and original. Review manually.'); }
    if (!snapshot) return finish({ status: 'deferred', changed: false });
  } else if (values.reader || values['reader-name'] !== undefined || values.telegram !== undefined || values.message !== undefined || values.days !== undefined) {
    const raw = values.link ?? values.message;
    const id = Number(raw);
    if (!values.telegram || !position(id) || !id || String(id) !== raw || (values.link && values.message !== undefined))
      throw Error('Use --telegram CONNECTOR with --link MESSAGE_ID or --message MESSAGE_ID [--record].');
    try {
      if (await readingAllowed(values.routine)) snapshot = { page: readPage(values.telegram, id - 1, values['reader-name']), id, days: values.days };
    } catch { throw Error('Check the Atlas profile and scoped Hub reader.'); }
    if (!snapshot) return finish({ status: 'deferred', changed: false });
  } else {
    let data;
    try { data = JSON.parse(readFileSync(0, 'utf8')); }
    catch { throw Error('Expected a Hub expectations snapshot on stdin.'); }
    if (!Array.isArray(data?.expectations) || !Array.isArray(data.ambiguous) ||
        data.ambiguous.some(e => !Array.isArray(e?.candidate_ids))) throw Error('Invalid Hub snapshot.');
    snapshot = { expectations: data.expectations, ambiguous: data.ambiguous };
  }
  const run = () => reconcile(dir, values, snapshot);
  if (!values.link && !values.record) return finish(run());
  // Also serialize writes on local boards outside Git.
  const lock = acquireLock(join(stateDir(), 'hub-reply-' + hash(dir) + '.lock'),
    { strict: true, staleMs: 120000, waitMs: 3000 });
  if (!lock.ok) throw Error('Another Hub update is in progress.');
  try {
    const result = withRepoLock({ dir, project: join(dir, '..') }, run);
    if (result.status === 'busy') throw Error(result.message);
    return result;
  } finally { lock.release(); }
}

try { console.log(JSON.stringify(await main())); }
catch (error) { console.error(error.message); process.exitCode = 1; }
