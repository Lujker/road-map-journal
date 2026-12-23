export async function selectAgent(args, guard, budget) {
  if (args.agent !== 'auto') return args;
  guard();
  // Development already needs both subscriptions for independent review.
  if (args.mode !== 'develop') {
    for (const agent of ['terra', 'glm']) {
      const available = await budget(agent);
      guard();
      if (available === true) return { ...args, agent };
    }
  }
  // The launch check enforces quota and records a blocked job when needed.
  return { ...args, agent: 'terra' };
}
