import test from 'node:test';
import assert from 'node:assert/strict';
import { explicitReviewAnalysis } from './review-analysis.mjs';

test('deep review identifies dependency bottlenecks and compares only named peers', () => {
  const make = name => ({ dir: '/projects/' + name + '/board', project: '/projects/' + name, config: {},
    cards: ['A', 'B', 'C'].map(id => ({ header: { id, status: 'ready', depends_on: id === 'A' ? '' : 'A' } })) });
  const a = make('alpha'), b = make('beta'), seen = [];
  const api = { knownBoards: () => [a,b,make('other')], loadBoard: dir => { seen.push(dir); return b; }, boardRequires: () => null };
  assert.deepEqual(explicitReviewAnalysis(a, {}, {}, {}), {});
  const result = explicitReviewAnalysis(a, { deep: true, compare: 'beta' }, {}, api);
  assert.deepEqual(result.deep.bottlenecks, [{ id: 'A', blocks: ['B','C'] }]);
  assert.deepEqual(result.comparison.map(row => row.project), ['alpha','beta']);
  assert.deepEqual(seen, [b.dir]);
  assert.throws(() => explicitReviewAnalysis(a, { compare: 'missing' }, {}, api), /unknown/);
});
