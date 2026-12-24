import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resumeLocal, localState, pauseLocal, acknowledgeLocal, recordReport } from './local-lease.mjs';

const week = 7 * 24 * 60 * 60 * 1000;

test('expiry persists across connections and needs an explicit resume', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-'));
  try {
    let db = new DatabaseSync(join(dir, 'db'));
    assert.equal(localState(db, 'a', 0).state, 'off');
    assert.equal(resumeLocal(db, 'a', 100).generation, 1);
    db.close();
    db = new DatabaseSync(join(dir, 'db'));
    assert.equal(localState(db, 'a', 100 + week - 1).state, 'active');
    assert.equal(localState(db, 'a', 100 + week).reason, 'expired');
    assert.equal(acknowledgeLocal(db, 'a', 101 + week).state, 'paused');
    assert.equal(resumeLocal(db, 'a', 102 + week).generation, 2);
    assert.equal(localState(db, 'b', 0).state, 'off');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unique reports, generations, acknowledgement and explicit pause', () => {
  const db = new DatabaseSync(':memory:');
  const gen = resumeLocal(db, 'a', 0).generation;
  assert.equal(recordReport(db, 'a', gen, 'same', 1).count, 1);
  assert.equal(recordReport(db, 'a', gen, 'same', 1).count, 1);
  const next = acknowledgeLocal(db, 'a', 2);
  assert.equal(next.count, 0);
  assert.equal(next.expires, week + 2);
  assert.equal(recordReport(db, 'a', gen, 'stale', 3).count, 0);
  for (let i = 0; i < 10; i++) recordReport(db, 'a', next.generation, String(i), 3);
  assert.equal(localState(db, 'a', 3).reason, 'reports');
  assert.equal(recordReport(db, 'a', next.generation, 'extra', 3).count, 10);
  assert.equal(resumeLocal(db, 'a', 4).count, 0);
  assert.equal(pauseLocal(db, 'a', 5).reason, 'paused');
  assert.equal(acknowledgeLocal(db, 'a', 6).state, 'paused');
  db.close();
});
