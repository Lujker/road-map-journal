import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openJobs } from './jobs.mjs';
import { capacityReason, reserve, reserveOrQueue } from './parallel.mjs';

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
  const readOnly = add('8','alias',['four.js'],null);
  assert.equal(capacityReason(db,readOnly,projects),null);
  db.exec("UPDATE jobs SET state='applying' WHERE id='4'");
  assert.equal(capacityReason(db,readOnly,projects),'conflict');
  assert.equal(start(c), true);
  db.exec("UPDATE jobs SET state='completed' WHERE id='3'");
  assert.equal(start(analysis), true);
  assert.equal(start(b), false);
});

test('local develop revisions ignore only another review revision context', t => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-local-revision-'));
  const db = openJobs(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const projects = { a: { root: '/a' }, alias: { root: '/a' } };
  const dev = (tests = [], context = [], create = []) => ({ tests, context, create });
  const add = (id, state, files, edit, revision) => {
    db.prepare('INSERT INTO jobs(id,ref,project,files,edit,state,nonce,created,revision) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, id, 'a', JSON.stringify(files), edit && JSON.stringify(edit), state, id, 100, revision);
    return db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
  };
  const job = add('child', 'draft', ['shared.js'], dev(), 'a'.repeat(40));
  add('old-review', 'review', ['other.js'], dev([], ['shared.js']), 'b'.repeat(40));
  const reason = (candidate = job, local = true) => capacityReason(db, candidate, projects, local);
  const update = (column, value) => db.prepare(`UPDATE jobs SET ${column}=? WHERE id='old-review'`).run(value);
  assert.equal(reason(), null);
  assert.equal(reason(job, false), 'conflict');
  assert.equal(reason(job, 1), 'conflict');
  for (const revision of [null, '', 'z'.repeat(40), 'a'.repeat(40), 'a'.repeat(40).toUpperCase()]) {
    update('revision', revision);
    assert.equal(reason(), 'conflict');
  }
  update('revision', 'b'.repeat(40));
  for (const revision of [null, 'bad', 'b'.repeat(40)]) {
    assert.equal(reason({ ...job, revision }), 'conflict');
  }
  assert.equal(reason({ ...job, revision: 'a'.repeat(64) }), null);
  update('project', 'alias');
  assert.equal(reason(), 'conflict');
  update('project', 'a');
  assert.equal(reason({ ...job, edit: JSON.stringify({ context: [] }) }), 'conflict');
  for (const edit of [dev(['shared.js'], ['shared.js']), dev([], ['shared.js'], ['shared.js'])]) {
    update('edit', JSON.stringify(edit));
    assert.equal(reason(), 'conflict');
  }
  update('edit', JSON.stringify(dev([], ['shared.js'])));
  update('files', JSON.stringify(['shared.js']));
  assert.equal(reason(), 'conflict');
  update('files', JSON.stringify(['other.js']));
  assert.equal(reason({ ...job, edit: JSON.stringify(dev([], ['other.js'])) }), 'conflict');
  for (const state of ['starting', 'running', 'applying', 'verify']) {
    update('state', state);
    assert.equal(reason(), 'conflict');
  }
  update('state', 'review');
  update('edit', null);
  update('files', JSON.stringify(['shared.js']));
  assert.equal(reason(), 'conflict');
});

test('reservation uses direct_jobs local_only for the review context exception', t => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-local-claim-'));
  const db = openJobs(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const projects = { a: { root: '/a' } };
  const add = (id, state, files, edit, revision) => {
    db.prepare('INSERT INTO jobs(id,ref,project,files,edit,state,nonce,created,revision) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, id, 'a', JSON.stringify(files), JSON.stringify(edit), state, id, 100, revision);
    return db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
  };
  add('review', 'review', ['other.js'], { tests: [], context: ['shared.js'], create: [] }, 'b'.repeat(40));
  const normal = add('normal', 'draft', ['shared.js'], { tests: [], context: [], create: [] }, 'a'.repeat(40));
  const local = add('local', 'draft', ['shared.js'], { tests: [], context: [], create: [] }, 'a'.repeat(40));
  db.prepare('INSERT INTO direct_jobs(id,local_only) VALUES(?,1)').run(local.id);
  assert.equal(reserve(db, normal, normal.id, 101, 100, projects), false);
  assert.equal(reserve(db, local, local.id, 101, 100, projects), true);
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

test('two read-only jobs share capacity and only busy analysis may queue once', t => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-readers-'));
  const db = openJobs(dir), peer = openJobs(dir);
  t.after(() => { db.close(); peer.close(); rmSync(dir, { recursive: true, force: true }); });
  const projects = { a: { root: '/a' }, alias: { root: '/a' }, b: { root: '/b' } };
  const add = (id, project, task = id, edit = null) => {
    db.prepare(`INSERT INTO jobs(id,ref,project,task,files,edit,state,nonce,created)
      VALUES(?,?,?,?,'["source.js"]',?,'draft',?,100)`).run(id,id,project,task,edit,id);
    return db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
  };
  const claim = job => reserveOrQueue(peer, job, job.id, 101, 100, projects);
  const a = add('1','a'), b = add('2','b'), c = add('3','alias');
  assert.equal(claim(a),'starting');
  assert.equal(capacityReason(db,b,projects),null);
  assert.equal(claim(b),'starting');
  assert.equal(capacityReason(db,c,projects),'busy');
  assert.equal(claim(add('4','alias','1')),'conflict');
  assert.equal(claim(add('5','a','edit','{}')),'conflict');
  assert.equal(reserveOrQueue(db,c,'bad',101,100,projects),'expired');
  assert.equal(reserveOrQueue(db,c,c.id,200,100,projects),'expired');
  assert.equal(reserve(db,c,c.id,101,100,projects),false);
  assert.equal(claim(c),'queued');
  assert.equal(claim(c),'expired');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs WHERE state='queued' AND nonce IS NULL").get().n,1);
  db.exec("UPDATE jobs SET state='completed' WHERE id='2'");
  assert.equal(capacityReason(db,c,projects),null);
  db.exec("UPDATE jobs SET state='draft',nonce='resume' WHERE id='3'");
  assert.equal(reserveOrQueue(peer,c,'resume',102,100,projects),'starting');
});
