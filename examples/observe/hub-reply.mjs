// Feed a fresh Hub panel expectations snapshot on stdin. No account or network access.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { appendLog, boardRequires, findCard, loadBoard, withRepoLock } from '../../scripts/roadctl.mjs';
import { readAssignment } from '../../scripts/roadctl/assignment.mjs';
import { acquireLock, stateDir } from '../../scripts/roadctl/state.mjs';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const author = 'atlas-hub';
const actions = {
  pending: 'Review the exact request in Hub before sending.',
  open: 'Wait for Hub to match a reply.',
  ambiguous: 'Choose the correct conversation and question in Hub.',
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

function reconcile(dir, { assignment, link, record }, { expectations, ambiguous }) {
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
  if (links.length > 1 || (!links.length && !link)) throw Error('Expected one Hub link for this assignment.');
  const key = links[0]?.slice('linked '.length);
  const rows = expectations.filter(row => link ? row?.op_id === link : row && fingerprint(row) === key);
  if (rows.length !== 1 || expectations.filter(row => row?.op_id === rows[0].op_id).length !== 1)
    throw Error('Missing or ambiguous Hub operation. Check the original receipt.');
  const row = rows[0], receipt = fingerprint(row);
  if (!receipt || (key !== undefined && key !== receipt)) throw Error('Hub receipt conflicts with this assignment.');
  if (link && board.cards.some(c => c.log.some(e => e.author === author &&
      e.text.endsWith(' linked ' + receipt) && (c !== card || !e.text.startsWith(prefix)))))
    throw Error('This Hub operation already belongs to another assignment.');
  let status = row.status;
  if (typeof status !== 'string' || !Object.hasOwn(actions, status)) throw Error('Unknown Hub status.');
  if (status === 'open' && ambiguous.some(event => event.candidate_ids.includes(row.op_id))) status = 'ambiguous';
  const reports = entries.filter(s => s.startsWith('reply received '));
  const report = 'reply received ' + hash([receipt, row.answer_id]);
  const reported = reports.length > 0;
  if (reported && (reports.length !== 1 || reports[0] !== report || status !== 'matched'))
    throw Error('Stale Hub snapshot. Check the recorded reply.');
  if (status === 'matched' && (typeof row.sent_at !== 'string' || !Number.isFinite(Date.parse(row.sent_at)) ||
      typeof row.answer_id !== 'string' || !row.answer_id.trim())) throw Error('Missing Hub reply evidence.');
  let entry;
  if (link && !links.length) entry = 'linked ' + receipt;
  if (record && status === 'matched' && !reported) entry = report;
  if (entry) appendLog(board, card.header.id, prefix + entry, { author });
  return { assignment, card: card.header.id, status, changed: Boolean(entry),
    recorded: reported || entry === report, next: actions[status] };
}

function main() {
  const { values } = parseArgs({ options: {
    board: { type: 'string' }, assignment: { type: 'string' }, link: { type: 'string' }, record: { type: 'boolean' },
  } });
  if (!values.board || !values.assignment || (values.link !== undefined && (!values.link || values.record)))
    throw Error('Expected --board DIR --assignment ID [--link OP_ID | --record]');
  const dir = realpathSync(values.board);
  let snapshot;
  try { snapshot = JSON.parse(readFileSync(0, 'utf8')); }
  catch { throw Error('Expected a Hub expectations snapshot on stdin.'); }
  if (!Array.isArray(snapshot?.expectations) || !Array.isArray(snapshot.ambiguous) ||
      snapshot.ambiguous.some(e => !Array.isArray(e?.candidate_ids))) throw Error('Invalid Hub snapshot.');
  const run = () => reconcile(dir, values, snapshot);
  if (!values.link && !values.record) return run();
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

try { console.log(JSON.stringify(main())); }
catch (error) { console.error(error.message); process.exitCode = 1; }
