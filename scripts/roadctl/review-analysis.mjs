import path from 'node:path';

// A prerequisite contributes one edge, preserving its first position on the card.
export const dependencyIds = card => [...new Set(String(card.header.depends_on ?? '').split(',').map(id => id.trim()).filter(Boolean))];

export function statusOf(board, card) {
  const { status } = card.header;
  const map = board.config.status_map;
  return map && Object.hasOwn(map, status) ? map[status] ?? status : status;
}

function analyze(board, deep) {
  const status = card => statusOf(board, card);
  const completed = new Set(board.cards.filter(card => status(card) === 'done').map(card => card.header.id));
  const dependencies = [];
  const counts = Object.create(null);
  for (const card of board.cards) {
    const state = status(card);
    counts[state] = (counts[state] ?? 0) + 1;
    if (completed.has(card.header.id)) continue;
    const waiting = dependencyIds(card).filter(id => !completed.has(id));
    if (waiting.length || card.header.blocked || state === 'blocked') dependencies.push({ card: card.header.id, waiting_for: waiting, reason: card.header.blocked ?? null });
  }
  const sources = [...new Set(dependencies.flatMap(row => row.waiting_for))];
  return { project: path.basename(board.project), board: board.dir, counts: { ...counts }, waiting: dependencies.length, ...(deep ? {
    dependencies, bottlenecks: sources.map(id => ({ id, blocks: dependencies.filter(row => row.waiting_for.includes(id)).map(row => row.card) }))
      .sort((a, b) => b.blocks.length - a.blocks.length || a.id.localeCompare(b.id)),
  } : {}) };
}

export function explicitReviewAnalysis(board, flags, env, api) {
  if (!flags.deep && flags.compare === undefined) return {};
  const focal = analyze(board, !!flags.deep);
  const output = flags.deep ? { deep: focal } : {};
  if (flags.compare === undefined) return output;
  if (typeof flags.compare !== 'string') throw new Error('--compare needs project names separated by commas');
  const projects = [...new Set(flags.compare.split(',').map(name => name.trim()))];
  const known = api.knownBoards(env);
  const comparison = [focal];
  for (const name of projects) {
    if (!name || name === focal.project) throw new Error('--compare needs another project name');
    const matches = known.filter(item => path.basename(path.dirname(item.dir)) === name);
    if (matches.length !== 1) throw new Error('unknown or ambiguous comparison project: ' + name);
    const peer = api.loadBoard(matches[0].dir);
    const refusal = api.boardRequires(peer.config);
    if (refusal) throw new Error(refusal);
    comparison.push(analyze(peer, !!flags.deep));
  }
  return { ...output, comparison };
}
