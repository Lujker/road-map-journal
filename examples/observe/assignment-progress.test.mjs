import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { beginProgress, discoverProgress, trackLaunch, linkLaunch, endProgress, detachRuns } from './assignment.mjs';
import { request, decide, approved, revokeAll } from './assignment.mjs';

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
