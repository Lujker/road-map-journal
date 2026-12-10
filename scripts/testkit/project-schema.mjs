const object = (x) => x && typeof x === 'object' && !Array.isArray(x);
const keys = (value, expected, where, out) => {
  if (!object(value)) return out.push(`${where} must be an object`);
  const actual = Object.keys(value).sort(), wanted = [...expected].sort();
  if (actual.join(',') !== wanted.join(',')) out.push(`${where} keys: ${actual.join(',')}; expected ${wanted.join(',')}`);
};

export function projectSnapshotProblems(value) {
  const out = [];
  keys(value, ['snapshot', 'project', 'generated', 'liveness', 'execution', 'cursor', 'course', 'milestone', 'active', 'next', 'selection', 'graph', 'changes', 'problems', 'decisions', 'autonomy', 'recommendations', ...(Object.hasOwn(value ?? {}, 'routines') ? ['routines'] : [])], 'snapshot', out);
  if (value?.routines !== undefined && !Array.isArray(value.routines)) out.push('routines must be a list');
  if (value?.snapshot !== 1) out.push('snapshot version must be 1');
  keys(value?.cursor, ['consumer', 'after', 'next'], 'cursor', out);
  keys(value?.graph, ['nodes', 'edges', 'blocked', 'critical_path'], 'graph', out);
  keys(value?.autonomy, ['level', 'state', 'enabled', 'continuing'], 'autonomy', out);
  for (const name of ['active', 'next', 'changes', 'problems', 'decisions', 'recommendations']) if (!Array.isArray(value?.[name])) out.push(`${name} must be a list`);
  return out;
}
