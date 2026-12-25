import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, decide, current, finishGoal, revokeAll } from './assignment.mjs';

test('consent is exclusive, owner scoped, and persistent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assignment-'));
  try {
    const path = join(dir, 'db.sqlite');
    let db = new DatabaseSync(path);
    const item = request(db, 'alice', 'goal');
    assert.match(item.id, /^[0-9a-f]{16}$/);
    assert.throws(() => request(db, 'alice', 'another'));
    assert.equal(decide(db, 'bob', item.id, true), null);
    assert.equal(finishGoal(db, 'bob', 'bob').closed, false);
    assert.deepEqual(decide(db, 'alice', item.id, true), { ...item, state: 'active' });
    assert.equal(decide(db, 'alice', item.id, false), null);
    db.close();
    db = new DatabaseSync(path);
    assert.equal(current(db, 'alice').state, 'active');
    assert.equal(finishGoal(db, 'alice', 'alice').closed, true);
    const next = request(db, 'alice', 'next');
    assert.equal(decide(db, 'alice', next.id, false).state, 'denied');
    request(db, 'alice', 'third');
    request(db, 'bob', 'other');
    assert.equal(revokeAll(db), 2);
    assert.equal(current(db, 'alice'), null);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pending requests expire and cannot be decided', () => {
  const db = new DatabaseSync(':memory:');
  const item = request(db, 'alice', 'goal');
  db.prepare('UPDATE assignments SET created_at = ? WHERE id = ?').run(Date.now() - 16 * 60 * 1000, item.id);
  assert.equal(decide(db, 'alice', item.id, true), null);
  assert.equal(current(db, 'alice'), null);
  assert.equal(request(db, 'alice', 'new').state, 'pending');
  db.close();
});
