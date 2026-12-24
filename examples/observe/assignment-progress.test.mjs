import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { beginProgress, discoverProgress, trackLaunch, linkLaunch, endProgress, detachRuns, checklist } from './assignment.mjs';
import { request, decide, approved, revokeAll, revokeOwner } from './assignment.mjs';

test('progress survives restart and rebinds without transferring consent', () => {
  const dir=mkdtempSync('/tmp/atlas-progress-'), path=join(dir,'db');
  try {
    let db=new DatabaseSync(path);
    db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT)');
    const old=JSON.stringify(['owner','session','old']), fresh=JSON.stringify(['owner','session','fresh']);
    const consent=request(db,old,'goal'); decide(db,old,consent.id,true);
    const id=beginProgress(db,'owner',old,'goal');
    assert.equal(beginProgress(db,'owner',old,'goal'),id);
    const launch={project:'demo',agent:'terra',task:'goal'};
    const tracked=trackLaunch(db,'owner',old,launch);
    assert.equal(tracked.replay,false);
    assert.equal(discoverProgress(db,'owner')[0].uncertain,0);
    assert.equal(trackLaunch(db,'owner',old,launch).replay,false);
    db.exec("BEGIN; INSERT INTO jobs VALUES('job','abc','demo','owner','running'); COMMIT");
    assert.equal(linkLaunch(db,tracked,'abc'),true);
    assert.equal(linkLaunch(db,tracked,'abc'),false);
    assert.equal(discoverProgress(db,'owner')[0].uncertain,0);
    assert.deepEqual(discoverProgress(db,'other'),[]);
    db.close();
    db=new DatabaseSync(path);
    assert.equal(discoverProgress(db,'owner')[0].jobs[0].next,'wait');
    assert.equal(approved(db,fresh),false);
    assert.throws(()=>beginProgress(db,'other',fresh,'goal',id));
    assert.throws(()=>beginProgress(db,'owner',fresh,'wrong',id));
    const next=request(db,fresh,'goal'); decide(db,fresh,next.id,true);
    assert.equal(beginProgress(db,'owner',fresh,'goal',id),id);
    assert.equal(trackLaunch(db,'owner',fresh,launch).replay,true);
    assert.equal(endProgress(db,'owner',old),false);
    detachRuns(db,['old']);
    assert.equal(discoverProgress(db,'owner')[0].attached,true);
    detachRuns(db,['fresh']);
    assert.equal(discoverProgress(db,'owner')[0].attached,false);
    assert.equal(approved(db,fresh),true); // detach alone never creates or transfers consent
    db.exec("DELETE FROM jobs WHERE id='job'");
    assert.equal(discoverProgress(db,'owner')[0].jobs[0].state,'unavailable');
    beginProgress(db,'owner',fresh,'goal',id);
    revokeAll(db);
    assert.equal(discoverProgress(db,'owner')[0].attached,false);
    beginProgress(db,'owner',fresh,'goal',id);
    assert.equal(endProgress(db,'owner',fresh),true);
    assert.deepEqual(discoverProgress(db,'owner'),[]);
    assert.throws(()=>beginProgress(db,'owner',old,'goal',id));
    db.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('checklist persists, appends, validates and remains owner scoped', () => {
  const dir=mkdtempSync('/tmp/atlas-checklist-'), path=join(dir,'db');
  try {
    let db=new DatabaseSync(path);
    db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT)');
    const key=JSON.stringify(['owner','session','run']);
    const id=beginProgress(db,'owner',key,'goal');
    assert.deepEqual(checklist(db,'owner',key),{items:[],next:'plan'});
    assert.equal(checklist(db,'owner',key,{criteria:['one','two']}).next,'continue');
    assert.throws(()=>checklist(db,'other',key));
    assert.throws(()=>checklist(db,'owner','foreign',{criteria:['bad']}));
    assert.throws(()=>checklist(db,'owner',key,{criteria:['one']}));
    assert.throws(()=>checklist(db,'owner',key,{criteria:['']}));
    assert.throws(()=>checklist(db,'owner',key,{item:1,outcome:'done'}));
    assert.throws(()=>checklist(db,'owner',key,{criteria:['three'],item:9,outcome:'pending'}));
    assert.equal(checklist(db,'owner',key).items.length,2);
    checklist(db,'owner',key,{item:1,outcome:'blocked',evidence:'waiting'});
    assert.equal(checklist(db,'owner',key,{item:2,outcome:'done',evidence:'verified'}).next,'blocked');
    db.close();
    db=new DatabaseSync(path);
    assert.equal(discoverProgress(db,'owner')[0].items[0].evidence,'waiting');
    assert.equal(checklist(db,'owner',key,{item:1,outcome:'done',evidence:'resolved'}).next,'ready');
    assert.equal(checklist(db,'owner',key,{criteria:['three']}).next,'continue');
    detachRuns(db,['run']);
    assert.throws(()=>checklist(db,'owner',key));
    const fresh=JSON.stringify(['owner','session','fresh']);
    beginProgress(db,'owner',fresh,'goal',id);
    assert.equal(checklist(db,'owner',fresh).items.length,3);
    assert.equal(endProgress(db,'owner',fresh),true);
    assert.throws(()=>checklist(db,'owner',fresh));
    db.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('revocation detaches only the owner and rolls back together inside transactions', () => {
  const db=new DatabaseSync(':memory:');
  const a=JSON.stringify(['a','s','a']), b=JSON.stringify(['b','s','b']);
  const ca=request(db,a,'goal'), cb=request(db,b,'goal');
  decide(db,a,ca.id,true); decide(db,b,cb.id,true);
  beginProgress(db,'a',a,'goal'); beginProgress(db,'b',b,'goal');
  db.exec('BEGIN');
  revokeOwner(db,'a');
  assert.equal(approved(db,a),false);
  assert.equal(db.prepare("SELECT binding FROM assignment_progress WHERE owner='a'").get().binding,null);
  assert.equal(db.prepare("SELECT binding FROM assignment_progress WHERE owner='b'").get().binding,b);
  assert.equal(approved(db,b),true);
  db.exec('ROLLBACK');
  assert.equal(approved(db,a),true);
  assert.equal(db.prepare("SELECT binding FROM assignment_progress WHERE owner='a'").get().binding,a);
  db.exec("CREATE TRIGGER fail_revoke BEFORE UPDATE OF state ON assignments WHEN NEW.state='revoked' BEGIN SELECT RAISE(ABORT,'fail'); END");
  for (const revoke of [()=>revokeOwner(db,'a'),()=>revokeAll(db)]) {
    assert.throws(revoke);
    assert.equal(approved(db,a),true);
    assert.equal(db.prepare("SELECT binding FROM assignment_progress WHERE owner='a'").get().binding,a);
    assert.equal(db.prepare("SELECT binding FROM assignment_progress WHERE owner='b'").get().binding,b);
  }
  db.close();
});
