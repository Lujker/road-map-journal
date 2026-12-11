import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appendReview, readReviewQueue, saveReviewQueue } from './review-scheduler.mjs';

test('scheduled cursor and pending batch survive restart together and deduplicate', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-queue-'));
  try {
    const board = path.join(root, 'board'); fs.mkdirSync(board);
    const env = { XDG_STATE_HOME: path.join(root, 'state') };
    const review = { generated: '2026-01-01T00:00:00Z', sources: { cursor: { next: 'cursor-1' }, changes: [{ id: 'one' }] }, findings: [{ id: 'problem', key: 'urgent', evidence: [{ id: 'one' }] }] };
    saveReviewQueue(board, env, appendReview(null, review));
    const recovered = readReviewQueue(board, env);
    assert.equal(recovered.cursor, 'cursor-1'); assert.equal(recovered.pending.length, 1);
    const next = appendReview(recovered, { ...review, sources: { cursor: { next: 'cursor-2' }, changes: [{ id: 'one' }, { id: 'two' }] } });
    saveReviewQueue(board, env, next);
    assert.deepEqual(readReviewQueue(board, env).pending.map(item => item.id), ['one', 'two']);
    assert.equal(readReviewQueue(board, env).cursor, 'cursor-2');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
