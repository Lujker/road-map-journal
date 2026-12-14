import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openJobs } from './jobs.mjs';
import { reserve } from './parallel.mjs';

test('reservation is atomic, bounded, and respects writes, reads and pending reviews', t => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-parallel-'));
  const db = openJobs(dir), other = openJobs(dir);
  t.after(() => { db.close(); other.close(); rmSync(dir, { recursive: true, force: true }); });
  const projects = { a: { root: '/a' }, alias: { root: '/a' }, b: { root: '/b' } };
  const add = (id, project, files, edit, state = 'draft') => {
    db.prepare('INSERT INTO jobs(id,ref,project,files,edit,state,nonce,created) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, id, project, JSON.stringify(files), edit && JSON.stringify(edit), state, id, 100);
    return db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
  };
  const dev = (tests = ['shared.test.js'], context = []) => ({ create: [], tests, context });
  const start = (job, connection = db) => reserve(connection, job, job.id, 101, 100, projects);
  const a = add('1', 'a', ['one.js'], dev());
  const b = add('2', 'alias', ['two.js'], dev());
  const c = add('3', 'b', ['three.js'], dev());
  assert.equal(start(a), true);
  assert.equal(start(a, other), false);
  assert.equal(start(b, other), true);
  assert.equal(start(c), false);
  db.exec("UPDATE jobs SET state='completed' WHERE id IN ('1','2')");
  const reader = add('4', 'a', ['four.js'], dev(['shared.test.js'], ['one.js']));
  assert.equal(start(reader), true);
  const writer = add('5', 'a', ['one.js'], dev());
  assert.equal(start(writer, other), false);
  const testsWriter = add('6', 'a', ['shared.test.js'], dev());
  assert.equal(start(testsWriter), false);
  const analysis = add('7', 'b', [], null);
  assert.equal(start(analysis), false);
  db.exec("UPDATE jobs SET state='review' WHERE id='4'");
  assert.equal(start(writer), false);
  assert.equal(start(c), true);
  db.exec("UPDATE jobs SET state='completed' WHERE id='3'");
  assert.equal(start(analysis), true);
  assert.equal(start(b), false);
});

test('openJobs migrates the old active index and retains transfer protection', t => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-migrate-'));
  let db = openJobs(dir);
  db.exec("CREATE UNIQUE INDEX one_active ON jobs((1)) WHERE state IN ('starting','running')");
  db.close();
  db = openJobs(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='one_active'").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='one_transfer'").get().n, 1);
});
