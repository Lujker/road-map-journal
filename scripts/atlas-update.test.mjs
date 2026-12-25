import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {activate,idle,prepareStop} from './atlas-update.mjs';
import {DatabaseSync} from 'node:sqlite';
import {pushCommit,reviewedRange} from '../examples/observe/release.mjs';
import {openJobs} from '../examples/observe/jobs.mjs';

test('idle protects fresh assignments and retains legacy and job checks',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE jobs(state TEXT,updated INTEGER);
    CREATE TABLE host_operation(id INTEGER);
    CREATE TABLE atlas_batches(state TEXT);`);
  assert.equal(idle(db),true, 'legacy database');
  db.exec(`CREATE TABLE assignment_progress(owner TEXT,state TEXT,binding TEXT,created INTEGER);
    CREATE TABLE assignments(owner TEXT,state TEXT,created_at INTEGER);`);
  const now=Date.now(), stale=now-24*60*60*1000-1000;
  db.prepare('INSERT INTO assignment_progress VALUES(?,?,?,?)').run('other','open','binding',now);
  assert.equal(idle(db),false, 'open bound assignment');
  db.exec("UPDATE assignment_progress SET state='closed'");
  assert.equal(idle(db),true, 'completed assignment');
  db.exec("UPDATE assignment_progress SET state='open',binding=NULL");
  assert.equal(idle(db),true, 'detached assignment');
  db.prepare('UPDATE assignment_progress SET binding=?,created=?').run('binding',stale);
  assert.equal(idle(db),true, 'stale assignment');
  for(const state of ['active','pending']) {
    db.prepare('INSERT INTO assignments VALUES(?,?,?)').run('other',state,now);
    assert.equal(idle(db),false, state);
    db.exec("UPDATE assignments SET state='completed'");
    assert.equal(idle(db),true, 'completed trusted assignment');
    db.prepare('UPDATE assignments SET state=?,created_at=?').run(state,stale);
    assert.equal(idle(db),true, 'stale trusted assignment');
    db.exec('DELETE FROM assignments');
  }
  db.exec("INSERT INTO jobs VALUES('running',0)");
  assert.equal(idle(db),false, 'busy job');
});

test('prepareStop requires a valid lease, stable PID and renewed permission',async()=>{
  const now=100000;
  async function check(result,{pids=['42','42','42'],allowed=true,fail=false}={}) {
    const calls=[];
    const rpc=async(method,params)=>{ calls.push([method,params]); if(fail && method.endsWith('prepare')) throw Error('RPC'); return result; };
    const ok=await prepareStop(rpc,()=>pids.shift()??'42',async()=>allowed,()=>now);
    return {ok,calls};
  }
  const ready={status:'ready',suspensionId:'lease',expiresAtMs:now+6000};
  const success=await check(ready);
  assert.equal(success.ok,true);
  assert.match(success.calls[0][1].requestId,/^[0-9a-f-]{36}$/);
  assert.equal(success.calls.length,1);
  for(const [result,options] of [
    [{status:'busy'},{}],
    [{...ready,status:'busy'},{}],
    [{...ready,suspensionId:''},{}],
    [{...ready,expiresAtMs:now+5000},{}],
    [ready,{pids:['42','43']}],
    [ready,{allowed:false}],
    [ready,{fail:true}]
  ]) {
    const {ok,calls}=await check(result,options);
    assert.equal(ok,false);
    if(result.suspensionId && !options.fail) assert.deepEqual(calls.at(-1),['gateway.suspend.resume',{suspensionId:'lease'}]);
  }
});

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'atlas-release-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('failed startup restores the old files, a successful deployment retains an explicit rollback',async t=>{
  const dir=fixture(t),a=join(dir,'a'),b=join(dir,'b');
  for(const path of [a,b]) {
    mkdirSync(path);
    writeFileSync(join(path,'index.mjs'),path);
    writeFileSync(join(path,'openclaw.plugin.json'),'{"version":"1"}');
    writeFileSync(join(path,'package.json'),JSON.stringify({version:'1',atlasRevision:path.at(-1).repeat(40),
      atlasSources:{'index.mjs':createHash('sha256').update(path).digest('hex')}}));
  }
  let state;
  const deploy=(ok,rollback=false)=>activate(a,b,{rollback},s=>state=s,()=>{},async rev=>ok||rev==='a'.repeat(40));
  await assert.rejects(deploy(false),/Readiness/);
  assert.equal(state.status,'recovered');
  assert.equal(readFileSync(join(a,'index.mjs'),'utf8'),a);
  await deploy(true);
  assert.equal(state.status,'healthy');
  assert.equal(readFileSync(join(a,'index.mjs'),'utf8'),b);
  await deploy(true,true);
  assert.equal(state.status,'rolled_back');
  assert.equal(readFileSync(join(a,'index.mjs'),'utf8'),a);
  writeFileSync(join(b,'index.mjs'),'corrupt');
  await assert.rejects(deploy(true),/mismatch/);
});
test('review proof covers all commits, push is fast-forward only',async t=>{
  const root=fixture(t),remote=join(root,'remote.git'),db=openJobs(join(root,'state'));
  t.after(()=>db.close());
  const git=(...args)=>execFileSync('/usr/bin/git',['-c','user.name=Atlas','-c','user.email=test@example.org',...args],{cwd:root}).toString().trim();
  git('init','-qb','main');git('init','--bare','-q',remote);
  const commit=()=>{git('commit','--allow-empty','-qm','fixture');return git('rev-parse','HEAD')};
  const base=commit(),head=commit(),tree=git('rev-parse','HEAD^{tree}');
  const p={root,trustedBranch:'main',trustedMerge:true};
  const proof=()=>reviewedRange(db,'o','demo',p,base,head);
  assert.equal(proof(),false);
  const edit={tree,root,branch:'main',commit:head,reviewer:'glm',verdict:'ok',tests:['a.test.mjs']};
  db.prepare("INSERT INTO jobs(id,owner,agent,state,project,revision,edit) VALUES('id','o','terra','merged','demo',?,?)").run(base,JSON.stringify(edit));
  db.exec("INSERT INTO direct_jobs(id,merge_allowed) VALUES('id',1)");
  assert.equal(proof(),true);
  const push=sha=>pushCommit(root,remote,sha,'refs/heads/main',{cwd:'/'},()=>{});
  await push(base);await push(head);await assert.rejects(push(base));
  assert.equal(git('--git-dir='+remote,'rev-parse','main'),head);
  assert.equal(reviewedRange(db,'o','demo',p,base,commit()),false);
});

test('scheduled recovery protects an old assignment but not a detached record',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs(state,updated); CREATE TABLE host_operation(id); CREATE TABLE atlas_batches(state);
    CREATE TABLE assignment_progress(id,binding,state,created); CREATE TABLE assignment_runs(assignment,binding,state);
    INSERT INTO assignment_progress VALUES('id','run','open',0); INSERT INTO assignment_runs VALUES('id','run','waiting');`);
  assert.equal(idle(db),false);
  db.exec("UPDATE assignment_progress SET binding=NULL");
  assert.equal(idle(db),true);
  db.close();
});
