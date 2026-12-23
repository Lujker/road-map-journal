import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openJobs} from './jobs.mjs';
import {revoke} from './autonomy.mjs';
import {grantPilot,hostStatus,pilotAction,revokePilot} from './host-access.mjs';

const skip=process.platform!=='linux'||process.getuid()===0;
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'atlas-pilot-')), db=openJobs(dir);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  return db;
}
test('host pilot defaults off and cannot be granted by model actions',async t=>{
  const db=fixture(t);
  assert.equal(hostStatus(db,'owner').mode,'off');
  assert.equal((await pilotAction(db,'owner','hostCheck',()=>{})).ran,false);
  await assert.rejects(pilotAction(db,'owner','pilot',()=>{}));
  assert.throws(()=>grantPilot(db,'owner',31));
});
test('local pilot expires, checks owner and cannot survive halt or instance change',{skip}, async t=>{
  const db=fixture(t), grant=()=>grantPilot(db,'owner',2);
  grant();
  assert.equal(hostStatus(db,'other').mode,'off');
  assert.equal(hostStatus(db,'owner').fullAccess,false);
  assert.equal((await pilotAction(db,'owner','hostCheck',()=>{})).cleanup,'ok');
  for(const clause of ["instance='other'","boot='old'",'expires=0','deadline=0']) {
    db.exec('UPDATE host_pilot SET '+clause);
    assert.equal(hostStatus(db,'owner').mode,'off');
    grant();
  }
  revoke(db);
  assert.throws(grant);
  db.exec('DELETE FROM atlas_stop');
  assert.equal(hostStatus(db,'owner').mode,'off');
  assert.equal(hostStatus(db,'owner').recent[0].outcome,'halted');
});
test('revocation interrupts the probe and audit excludes request data',{skip},async t=>{
  const db=fixture(t);
  grantPilot(db,'owner',1);
  let count=0;
  await assert.rejects(pilotAction(db,'owner','hostCheck',()=>{
    if(++count===3)revokePilot(db,'owner');
  }),/incomplete/);
  const state=hostStatus(db,'owner');
  assert.equal(state.mode,'off');
  assert.equal(state.recent[0].outcome,'interrupted_or_failed');
  assert.doesNotMatch(JSON.stringify(state),/\/tmp|token|owner/);
});
