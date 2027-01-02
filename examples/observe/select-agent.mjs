// Worker identities are distinct from the review-only Codex session.
export const subscriptions = Object.freeze(['terra']);
export const reviewerFor = agent => agent === 'terra' ? 'astra' :
  ['dsh', 'dsh-pro'].includes(agent) ? 'terra' : undefined;
export const codexReview = (agent, reviewer) => agent === 'terra' && reviewer === reviewerFor(agent);

export function selectAgent(args, guard) {
  guard();
  // Preflight and launch each verify the account; selection never probes a fallback.
  if (args.agent === 'auto') return { ...args, agent: 'terra' };
  if (!reviewerFor(args.agent)) throw Error('Unsupported worker');
  return args;
}
