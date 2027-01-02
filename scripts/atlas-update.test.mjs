import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {activate,idle,prepareStop,ready} from './atlas-update.mjs';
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
  const edit={tree,root,branch:'main',commit:head,reviewer:'astra',verdict:'ok',tests:['a.test.mjs']};
  db.prepare("INSERT INTO jobs(id,owner,agent,state,project,revision,edit) VALUES('id','o','terra','merged','demo',?,?)").run(base,JSON.stringify(edit));
  db.exec("INSERT INTO direct_jobs(id,merge_allowed) VALUES('id',1)");
  assert.equal(proof(),true);
  const reviewer=db.prepare("UPDATE jobs SET edit=json_set(edit,'$.reviewer',?) WHERE id='id'");
  for (const name of ['terra','glm','other']) {
    reviewer.run(name);
    assert.equal(proof(),false,name);
  }
  reviewer.run('astra');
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
test('unexpired local launches and sends keep the updater idle even after a goal closes',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE jobs(state,updated); CREATE TABLE host_operation(id); CREATE TABLE atlas_batches(state);
    CREATE TABLE local_work(phase,delivery,next); CREATE TABLE idle_history(announced,at);
    CREATE TABLE assignment_progress(id,binding,state,created); CREATE TABLE assignment_runs(assignment,binding,state,due);
    INSERT INTO assignment_progress VALUES('goal',NULL,'closed',0);`);
  const due=Date.now()+120000;
  db.prepare("INSERT INTO assignment_runs VALUES('goal','detached','sending',?)").run(due);
  assert.equal(idle(db),false);
  db.exec('UPDATE assignment_runs SET due=0');
  assert.equal(idle(db),true);
  db.prepare("INSERT INTO local_work VALUES('claim','idle',?)").run(due);
  assert.equal(idle(db),false);
  db.exec("UPDATE local_work SET phase='done',delivery='sending'");
  assert.equal(idle(db),false);
  db.exec('UPDATE local_work SET next=0');
  assert.equal(idle(db),true);
  db.prepare("INSERT INTO idle_history VALUES(-1,?)").run(Date.now());
  assert.equal(idle(db),false);
  db.exec("UPDATE idle_history SET announced=1");
  assert.equal(idle(db),true);
  db.exec("UPDATE idle_history SET announced=-1,at=0");
  assert.equal(idle(db),true);
});

const revision='d'.repeat(40);
const startup='[plugins] Atlas 1 telegram FULL_ACCESS revision='+revision+'\n[telegram] isolated polling ingress started account=default';
async function simulate({logs=startup,respond=()=>true,pid='17',restart=0,installed,until=0}={}) {
  let ms=0,probes=0,checks=0,boot=0,badScope=false;
  const result=await ready(revision,{
    now:()=>ms,sleep:async n=>{ms+=n;},port:1234,installed:()=>installed,
    exec:(cmd,args,dir,timeout)=>{
      if(timeout<=0 || timeout>3000 || timeout>120000-ms) badScope=true;
      if(cmd==='/usr/bin/systemctl'){
        if(++checks===restart) boot++;
        return 'MainPID='+pid+'\nActiveState=active\nInvocationID='+String(boot+1).repeat(32)+'\n';
      }
      if(cmd!=='/usr/bin/journalctl' || args.includes('-n') || !args.includes('-g') || !args.includes('_PID='+pid) ||
        !args.includes('_SYSTEMD_INVOCATION_ID='+String(boot+1).repeat(32))) badScope=true;
      return logs;
    },
    request:async(url,options)=>{
      if(url!=='http://127.0.0.1:1234/readyz' || options.redirect!=='error' || !options.signal) badScope=true;
      const n=++probes;
      if(ms<until)return {ok:false,json:async()=>({ready:true})};
      const value=respond(n);
      if(value==='timeout')throw Error('offline');
      if(value==='late')ms=120001;
      return {ok:true,json:async()=>({ready:value==='late'?true:value})};
    }
  });
  assert.equal(badScope,false);
  return {result,ms,probes};
}
test('one invocation must be ready twice, with a bounded allowance for a slow startup',async()=>{
  assert.deepEqual(await simulate(),{result:true,ms:1000,probes:2});
  assert.deepEqual(await simulate({until:98000}),{result:true,ms:99000,probes:51});
  assert.deepEqual(await simulate({until:120000}),{result:false,ms:120000,probes:60});
  assert.deepEqual(await simulate({respond:n=>n===2?'timeout':true}),{result:true,ms:4000,probes:4});
  assert.equal((await simulate({respond:n=>n%2===1})).result,false);
  assert.equal((await simulate({respond:n=>n===2?'late':true})).result,false);
  assert.equal((await simulate({respond:()=>1})).result,false);
  assert.equal((await simulate({pid:'0'})).probes,0);
  assert.equal((await simulate({restart:3})).probes,3,'same PID, new invocation between observations');
  assert.equal((await simulate({restart:4})).probes,4,'same PID, new invocation during the second observation');
});
test('readiness binds the revision and Telegram profile to the same log line and current boot',async()=>{
  for(const logs of [startup.split('\n')[0],startup.replace('telegram','vk'),startup.replace('default','other'),
    startup.replace(revision,revision+'a'),startup.replace('revision=', '\n[vk] revision='),
    startup.replace('[telegram]','[vk]')]) assert.equal((await simulate({logs})).result,false);
  const logs=startup.replace('Atlas 1','Atlas 0.21.0').replace(' revision='+revision,'');
  assert.equal((await simulate({logs,installed:{version:'0.21.0',atlasRevision:revision}})).result,true);
  assert.equal((await simulate({logs,installed:{version:'0.21.0',atlasRevision:'0'.repeat(40)}})).result,false);
  const mismatch=logs.replace('FULL_ACCESS','FULL_ACCESS revision=other');
  assert.equal((await simulate({logs:mismatch,installed:{version:'0.21.0',atlasRevision:revision}})).result,false);
});
