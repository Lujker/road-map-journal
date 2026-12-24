import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { registryProblems, selectCandidates } from '../../scripts/roadctl/environment.mjs';

// Snapshot is supplied by the operator; no command or provider is contacted here.
export async function recommend(registry, need, observations) {
  const problems = registryProblems(registry);
  if (problems.length) throw Error(`Invalid registry: ${problems.join('; ')}`);
  if (!need?.role || !Array.isArray(registry?.preference?.[need.role]) || !registry.preference[need.role].length ||
      !Array.isArray(need.needs) || need.needs.some(x => typeof x !== 'string' || !x) ||
      !observations || typeof observations !== 'object' || Array.isArray(observations)) throw Error('Explicit role preference, needs and observations are required');
  if (Object.keys(need).some(k => !['role', 'env', 'needs', 'agent', 'maxCost'].includes(k)) ||
      (need.agent !== undefined && !registry.preference[need.role].includes(need.agent)) ||
      (need.maxCost !== undefined && (!Number.isFinite(need.maxCost) || need.maxCost < 0)))
    throw Error('Check the requested worker, cost ceiling and request fields');
  const reach = async agent => observations[agent]?.available === true
    ? { state: 'reachable' } : { state: 'unreachable', why: 'availability unknown or unavailable' };
  const limits = async agent => {
    const o = observations[agent];
    if (o?.available !== true) return { verdict: 'unknown', message: 'availability unknown or unavailable' };
    if (o.limit !== 'allowed' && o.limit !== 'reserve') return { verdict: 'unknown', message: 'limit unknown' };
    if (o.limit === 'reserve') return { verdict: 'reserve', message: 'owner reserve reached' };
    const a = registry.agents[agent];
    const provider = a.provider ?? ({ codex: 'codex', 'claude-code': 'claude' })[a.host];
    const kind = registry.providers?.[provider]?.kind ?? (['codex', 'claude'].includes(provider) ? 'subscription' : null);
    if (!['api', 'subscription'].includes(kind)) return { verdict: 'unknown', message: 'provider cost type unknown' };
    if (kind === 'api' && !need.agent) return { verdict: 'unknown', message: 'metered worker requires explicit choice' };
    if (kind === 'subscription' ? o.cost !== 'subscription' : !(typeof o.cost === 'number' && Number.isFinite(o.cost) && o.cost >= 0))
      return { verdict: 'unknown', message: 'cost unknown' };
    if (kind === 'api' && need.maxCost !== undefined && o.cost > need.maxCost)
      return { verdict: 'unknown', message: 'estimate exceeds cost ceiling' };
    return { verdict: 'allowed', api: kind === 'api', provider };
  };
  const result = await selectCandidates(registry, need, { reach, limits, pool: need.agent ? [need.agent] : null });
  return { ...result, advisory: 'Supplied observations are not verified; recheck availability, limits, cost and permissions before any start. No launch authorized.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 5) throw Error('Usage: node worker-choice.mjs REGISTRY.json NEED.json OBSERVATIONS.json');
    const [registry, need, observations] = process.argv.slice(2).map(file => JSON.parse(readFileSync(file, 'utf8')));
    const result = await recommend(registry, need, observations);
    console.log(JSON.stringify(result, null, 2));
    if (!result.chosen) process.exitCode = 1;
  } catch (error) { console.error(error instanceof SyntaxError ? 'Invalid JSON input' : error.message); process.exitCode = 2; }
}
