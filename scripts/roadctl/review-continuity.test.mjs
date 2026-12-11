import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewContinuity } from './review-continuity.mjs';

test('review reports explicit journal measurements and leaves missing data unknown', () => {
  const review = reviewContinuity([
    'ordinary log entry',
    'continuity {"owner_restatements":1,"repeated_steps":0,"resumed_at":"2026-12-11T09:00:00Z","first_action_at":"2026-12-11T09:01:30Z","note":"Scope repeated"}',
    'continuity {"owner_restatements":0}',
  ]);
  assert.equal(review.reviewed, 2);
  assert.deepEqual(review.observations[0], { line: 2, note: 'Scope repeated', owner_restatements: 1, repeated_steps: 0, first_action_seconds: 90 });
  assert.equal(review.observations[1].first_action_seconds, null);
  assert.deepEqual(review.summary, { owner_restatements: 1, repeated_steps: null });
  assert.equal(reviewContinuity([]).summary.owner_restatements, null);
});
