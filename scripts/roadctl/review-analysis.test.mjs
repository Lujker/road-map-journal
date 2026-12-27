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

test('deep review lists each prerequisite once in first-seen order and excludes completed ones', () => {
  const board = { dir: '/projects/alpha/board', project: '/projects/alpha', config: { status_map: { shipped: 'done' } },
    cards: [
      { header: { id: 'A', status: 'ready' } },
      { header: { id: 'B', status: 'ready', depends_on: 'A, A' } },
      { header: { id: 'C', status: 'ready', depends_on: 'B, A, B, D,, A' } },
      { header: { id: 'D', status: 'shipped' } },
    ] };
  const { deep } = explicitReviewAnalysis(board, { deep: true }, {}, {});
  assert.deepEqual(deep.dependencies, [
    { card: 'B', waiting_for: ['A'], reason: null },
    { card: 'C', waiting_for: ['B','A'], reason: null },
  ]);
  assert.equal(deep.waiting, 2);
  assert.deepEqual(deep.bottlenecks, [{ id: 'A', blocks: ['B','C'] }, { id: 'B', blocks: ['C'] }]);
  assert.equal(board.cards[1].header.depends_on, 'A, A');
});

test('status labels are data in counts and in the project status map', () => {
  const values = ['constructor','__proto__','toString','constructor','ready'];
  const board = { dir: '/projects/a/board', project: '/projects/a', config: { status_map: {} },
    cards: values.map((status, i) => ({ header: { id: String(i), status } })) };
  const measure = () => explicitReviewAnalysis(board, { deep: true }, {}, {}).deep.counts;
  const counts = measure();
  assert.deepEqual(counts, { constructor: 2, ['__proto__']: 1, toString: 1, ready: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(counts)), counts);
  board.config.status_map = { constructor: 'done', ['__proto__']: 'done' };
  assert.deepEqual(measure(), { done: 3, toString: 1, ready: 1 });
});
