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

test('one project check at HEAD, owner revocation while running and restart recovery',{skip}, async t=>{
  const {execFileSync}=await import('node:child_process');
  const {writeFileSync}=await import('node:fs');
  const db=fixture(t), root=mkdtempSync('/tmp/atlas-host-repo-');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:root,env:{PATH:'/usr/bin:/bin',HOME:root,GIT_CONFIG_NOSYSTEM:'1'}}).toString();
  git('init','-q','--template=');
  writeFileSync(join(root,'fast.test.mjs'),"import test from 'node:test'; test('ok',()=>{});");
  writeFileSync(join(root,'slow.test.mjs'),"import test from 'node:test'; test('slow',()=>new Promise(r=>setTimeout(r,12000)));");
  git('add','.');
  git('-c','user.name=Atlas','-c','user.email=test@localhost','commit','-qm','tests');
  grantPilot(db,'owner',2);
  const settings={root,allowDevelop:true,allowEdits:true};
  const run=(file,p=settings)=>pilotAction(db,'owner','hostTests',()=>{},undefined,{project:'demo',settings:p,tests:[file]});
  assert.equal((await run('fast.test.mjs')).reason,'project_not_granted');
  grantPilot(db,'owner',2,{project:'demo',settings});
  assert.equal((await run('fast.test.mjs',{...settings,root:'/other'})).reason,'project_not_granted');
  await assert.rejects(run('../fast.test.mjs'));
  await assert.rejects(run('fast.test.mjs',{...settings,rmjProfile:'worker'}));
  assert.equal((await run('fast.test.mjs')).passed,true);
  const slow=run('slow.test.mjs');
  assert.equal(hostStatus(db,'owner').running,'hostTests');
  assert.equal((await run('fast.test.mjs')).reason,'busy_or_revoked');
  const timer=setTimeout(()=>revokePilot(db,'owner'),450);
  t.after(()=>clearTimeout(timer));
  const now=Date.now();
  await assert.rejects(slow,/incomplete/);
  assert.ok(Date.now()-now<5000);
  assert.equal(git('worktree','list','--porcelain').match(/^worktree /gm).length,1);
  assert.equal(git('status','--porcelain'),'');
  db.exec("INSERT INTO host_operation VALUES(1,'owner','old','hostTests',1,'0','old')");
  assert.equal(hostStatus(db,'owner').recent[0].outcome,'unknown_after_restart');
  assert.equal(hostStatus(db,'owner').running,undefined);
});

test('one reservation reads one subscription once, rejects removed accounts and never reuses a stale decision',async()=>{
  const {launchAvailability}=await import('./jobs.mjs');
  const seen=[];
  let percent=31;
  const observe=async ([provider])=>{
    seen.push(provider);
    return [{state:'observed',source:'codex',windows:[{remainingPercent:percent}]}];
  };
  assert.deepEqual(await launchAvailability(['terra','astra'],observe),{ready:true});
  assert.deepEqual(seen,['codex']);
  percent=30;
  assert.equal((await launchAvailability(['terra','astra'],observe)).reason,'quota_reserve');
  assert.deepEqual(seen,['codex','codex']);
  percent=NaN;
  assert.equal((await launchAvailability(['terra','astra'],observe)).reason,'unverified');
  assert.deepEqual(seen,['codex','codex','codex']);
  await assert.rejects(launchAvailability(['glm'],assert.fail),/Subscription required/);
  assert.equal((await launchAvailability(['astra'],async()=>[])).reason,'unverified');
  assert.equal((await launchAvailability(['terra'],async()=>{throw Error('offline');})).reason,'unverified');
});

test('subscription status distinguishes stale data from reserve and excludes metered models',async()=>{
  const {subscriptionStatus}=await import('./jobs.mjs');
  const read=(state,remainingPercent)=>async()=>[{state,source:'codex',windows:[{remainingPercent}]}];
  assert.equal((await subscriptionStatus('terra',read('observed',31))).ready,true);
  assert.equal((await subscriptionStatus('terra',read('observed',30))).reason,'quota_reserve');
  assert.equal((await subscriptionStatus('terra',read('stale',100))).reason,'stale');
  await assert.rejects(subscriptionStatus('glm',assert.fail),/Subscription required/);
  await assert.rejects(subscriptionStatus('deepseek',read('observed',100)));
});

test('short clock rollback waits only for the existing grant and never changes its validity',{skip},async t=>{
  const {grantClockWait}=await import('./host-access.mjs');
  const db=fixture(t);
  const issued=Date.now();
  let now=issued;
  t.mock.method(Date,'now',()=>now);
  const issue=()=>{
    now=issued;
    grantPilot(db,'owner',2);
    db.prepare("UPDATE host_pilot SET boot='atlas-projects-v1',scope=?").run(JSON.stringify(['a'.repeat(64)]));
    now=issued-10;
  };
  issue();
  assert.equal(hostStatus(db,'owner').mode,'off');
  const before=db.prepare('SELECT * FROM host_pilot').get();
  const first=grantClockWait(db,'owner');
  assert.ok(first);
  assert.equal(grantClockWait(db,'other'),null);
  assert.equal(hostStatus(db,'owner').mode,'off');
  now=issued;
  await first;
  assert.equal(hostStatus(db,'owner').mode,'projects');
  assert.deepEqual(db.prepare('SELECT * FROM host_pilot').get(),before);
  assert.equal(grantClockWait(db,'owner'),null);
  now=issued-2100;
  assert.throws(()=>grantClockWait(db,'owner'));
  now=issued-10;
  await assert.rejects(grantClockWait(db,'owner'));
  const signal=AbortSignal.abort();
  await assert.rejects(grantClockWait(db,'owner',signal));
  for (const change of ["UPDATE host_pilot SET token='new'", "UPDATE host_pilot SET scope=NULL", 'DELETE FROM host_pilot']) {
    issue();
    const waiting=grantClockWait(db,'owner');
    db.exec(change);
    now=issued;
    await assert.rejects(waiting);
  }
  issue();
  const waiting=grantClockWait(db,'owner');
  revoke(db);
  now=issued;
  await assert.rejects(waiting);
  assert.equal(hostStatus(db,'owner').mode,'off');
});
test('a short clock rollback cannot start a temporary pilot early or extend it',{skip},async t=>{
  const {grantClockWait}=await import('./host-access.mjs');
  const db=fixture(t), issued=Date.now();
  let now=issued;
  t.mock.method(Date,'now',()=>now);
  for (const change of ['', 'expires=expires+1','deadline=deadline+1',"token='other'","boot='old'"]) {
    grantPilot(db,'owner',1);
    const before=db.prepare('SELECT * FROM host_pilot').get();
    now=issued-8;
    const pending=grantClockWait(db,'owner');
    assert.ok(pending);
    assert.equal(hostStatus(db,'owner').mode,'off');
    if (change) db.exec('UPDATE host_pilot SET '+change);
    now=issued;
    if (change) await assert.rejects(pending,/changed/);
    else {
      await pending;
      assert.deepEqual(db.prepare('SELECT * FROM host_pilot').get(),before);
      assert.equal(hostStatus(db,'owner').mode,'pilot');
    }
  }
});

test('clock rollback after claim delays dispatch exactly once and checks the original access', {skip},async t=>{
  for (const change of ['none','revoke','replace','expired','abort','stopped','large','guard']) {
    const db=fixture(t), owner='owner';
    const controller=new AbortController();
    grantPilot(db,owner,2);
    const original=db.prepare('SELECT * FROM host_pilot').get();
    const claimed=()=>db.prepare('SELECT count(*) n FROM host_operation').get().n;
    const started=()=>db.prepare("SELECT count(*) n FROM host_audit WHERE action='hostCheck' AND outcome='started'").get().n;
    let ready=false,authorized=true;
    const now=t.mock.method(Date,'now',()=>original.issued-(claimed() && !ready ? (change==='large'?2101:24) : 0));
    const work=pilotAction(db,owner,'hostCheck',()=>{if (!authorized) throw Error();},controller.signal);
    assert.equal(started(),0);
    if (change!=='large') assert.equal(claimed(),1);
    if (change==='revoke') db.exec('DELETE FROM host_pilot');
    if (change==='replace') db.exec("UPDATE host_pilot SET token='other'");
    if (change==='expired') db.exec('UPDATE host_pilot SET expires=0');
    if (change==='stopped') revoke(db);
    if (change==='guard') authorized=false;
    if (change==='abort') controller.abort();
    ready=true;
    if (change==='none') {
      assert.equal((await work).cleanup,'ok');
      assert.deepEqual(db.prepare('SELECT * FROM host_pilot').get(),original);
    } else await assert.rejects(work);
    now.mock.restore();
    assert.equal(started(),Number(change==='none'),change);
    assert.equal(claimed(),0);
  }
});

test('snapshot delivery checks the original grant even when wall time recovers', {skip},async t=>{
  const {pinReadGrant}=await import('./host-access.mjs');
  for(const change of ['none','replace','revoke','change-scope','cancel','expired','large']) {
    const db=fixture(t);
    grantPilot(db,'owner',1);
    const original=db.prepare('SELECT * FROM host_pilot').get();
    const controller=new AbortController();
    const check=pinReadGrant(db,'owner',controller.signal);
    let clock=original.issued-(change==='large'?2101:12);
    const now=t.mock.method(Date,'now',()=>clock);
    if (change==='replace') db.exec("UPDATE host_pilot SET token='other'");
    const pending=check();
    if (change==='revoke') revokePilot(db,'owner');
    if (change==='change-scope') db.exec("UPDATE host_pilot SET scope='unrelated'");
    if (change==='cancel') controller.abort();
    if (change==='expired') db.exec('UPDATE host_pilot SET expires=0');
    clock=original.issued;
    if (change==='none') {
      await pending;
      assert.deepEqual(db.prepare('SELECT * FROM host_pilot').get(),original);
      grantPilot(db,'owner',1);
      await assert.rejects(check());
    } else await assert.rejects(pending);
    now.mock.restore();
  }
});
