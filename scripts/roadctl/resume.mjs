import { takeoverPending } from './takeover.mjs';
import { spawnSync } from 'node:child_process';

function git(workdir, args) {
  const r = spawnSync('git', args, { cwd: workdir, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  if (r.error || r.status !== 0) throw new Error(`cannot inspect workdir: ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout;
}

export function assignmentApproval(board, card, api) {
  if (api.scopesOf(card.header.approved).includes('implementation')) return card.header.approved;
  if (card.header.by_mandate && api.approvalBasis(board, card, 'work').ok) return card.header.by_mandate;
  return null;
}

export function nextCriterion(card, delegation) {
  return card.criteria.find(criterion => criterion.mark === ' ' &&
    (!delegation || delegation.criteria === 'all' || delegation.criteria?.includes(criterion.id)));
}

export function resumeAssignment(board, id, api, readAssignment) {
  const assignment = readAssignment(board, id);
  if (!assignment) throw new Error('assignment not found');
  const paused = takeoverPending(board);
  const cards = assignment.cards.map((id) => {
    const card = board.cards.find((c) => c.header.id === id);
    if (!card) return { id, error: 'card unavailable', next: 'locate the card before continuing' };
    const info = api.delegationInfo(card), workdir = info.claim?.workdir;
    let work = null;
    if (workdir) {
      try {
        work = { workdir, sha: git(workdir, ['rev-parse', 'HEAD']).trim(), status: git(workdir, ['status', '--porcelain=v1', '--untracked-files=all']) };
        try { work.diff = git(workdir, ['diff', 'HEAD', '--no-ext-diff', '--no-textconv']); } catch (e) { work.diff_error = e.message; }
      } catch (e) { work = { workdir, error: e.message }; }
    }
    const reports = card.log.filter((l) => /\bREPORT:/.test(l.text));
    const checks = card.log.filter((l) => /\b(test|tests|pytest|провер\w*|тест\w*)/iu.test(l.text));
    const first = nextCriterion(card, info.delegate);
    const conflicts = card.criteria.filter((c) => c.mark !== 'x' && reports.some((r) => new RegExp(`\\b${c.id}\\b`, 'i').test(r.text))).map((c) => c.id);
    const approval = assignmentApproval(board, card, api);
    let gate = null;
    if (paused) gate = 'Check the project takeover and the receiving session before continuing.';
    else if (!approval) gate = 'Confirm implementation approval or the current mandate before continuing.';
    else if (!info.claim || info.delegate?.state !== 'claimed' || api.leaseExpired(info.claim) || info.claim.agent !== assignment.executor) gate = 'Reconcile the current delegation and claim before resuming the edits.';
    return {
      id, source: card.file, status: card.header.status, approval, recorded_mandate: card.header.by_mandate ?? null,
      owner_log_claims: card.log.filter((l) => /\bowner\b|владел|решени[ея] владельца/iu.test(`${l.author} ${l.text}`)),
      delegation: info.delegate, claim: info.claim, delegation_errors: info.errors, work,
      reports, checks, board_evidence: card.sections.Evidence?.trim() ?? '',
      criteria: card.criteria, discrepancy: conflicts.length ? `Report mentions ${conflicts.join(', ')} while those criteria are unchecked on the board; reconcile the report and evidence.` : reports.length ? 'Compare reported claims with board criteria and evidence; neither establishes unrecorded checks.' : 'No report is recorded on the board.',
      next: gate ?? (work?.error || work?.diff_error ? 'Locate the claimed workdir and reconcile its state before continuing.'
        : !first ? 'Reconcile the completion evidence and hand off the delegated result for review.'
        : `${work?.status ? 'Preserve the existing changes and reconcile their evidence' : 'Reconcile the reported checks with board evidence'}, then continue with ${first.id}: ${first.text}`),
    };
  });
  return { assignment, owner_instruction: assignment.instructions?.at(-1) ?? (assignment.instruction ? { ...assignment.instruction, by: assignment.by, at: assignment.created } : null), cards, note: 'Board log and evidence are recorded claims, not independently verified test results; untracked file contents are not included in the diff.' };
}

