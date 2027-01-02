import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
import { readAnalysisFile } from './analysis-context.mjs';
import { openJobs } from './jobs.mjs';
import { checkpointTest, inspectionCheckpoint, localControl, localTick } from './local-run.mjs';
import { recordReport, localState } from './local-lease.mjs';
import { revoke, resumeGoals } from './autonomy.mjs';
import { claimUnsent, savedAnswer, recoveryStatus, request, decide, registerConsent, beginProgress, amendGoal, checklist, finishGoal, discoverProgress, recordWait, missingReplyText } from './assignment.mjs';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'atlas-local-'));
  const db=openJobs(join(root,'state'));
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const git=(...args)=>execFileSync('git',args,{cwd:root}).toString().trim();
  git('init','-q','-b','main');
  writeFileSync(join(root,'one.md'),'one');
  writeFileSync(join(root,'one.test.mjs'),'import "node:test";');
  git('add','one.md','one.test.mjs');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','initial');
  const config={workspace:root,directLaunch:true,fullAccess:true,reviewedProjects:new Set(['demo']),
    projects:{demo:{root,allowDevelop:true,allowEdits:true,trustedMerge:true,trustedBranch:'main'}}};
  const action=(action,task='Review one')=>localControl(db,config,'owner',{action,project:'demo',task,files:['one.md'],tests:['one.test.mjs']});
  const messages=[],starts=[];
  const opts={memory:2**31,probe:async()=>({ready:true}),budget:async()=>true,
    manage:async (op,id,guard)=>{guard?.();starts.push(op);return {state:'running'};}};
  const tick=(extra={},send=async text=>'telegram:'+messages.push(text))=>localTick(db,config,'owner',()=>{},send,{...opts,...extra});
  return {db,action,tick,messages,starts,config,git};
}

test('explicit local work stays non-mergeable by scheduler even with full access',async t=>{
  const {db,action,tick,messages,starts,git}=fixture(t);
  const base=git('rev-parse','HEAD');
  assert.throws(()=>action('localPlan'));
  action('localResume');
  assert.ok(action('localPlan').queued);
  assert.equal(action('localPlan').queued,false);
  await tick({memory:100});
  assert.deepEqual(starts,[]);
  await tick();
  assert.deepEqual(starts,['start']);
  assert.equal(db.prepare('SELECT merge_allowed FROM direct_jobs').get().merge_allowed,0);
  db.exec(`UPDATE jobs SET state='review',edit=json_set(edit,'$.verdict','ok','$.tree','abc'),result='Проверена обработка повтора'`);
  await tick(); await tick();
  assert.equal(messages.length,1);
  assert.match(messages[0],/Проверено локально/);
  assert.equal(db.prepare('SELECT receipt FROM local_work').get().receipt,'telegram:1');
  assert.equal(db.prepare('SELECT announced FROM events').get().announced,1);
  assert.equal(git('rev-parse','HEAD'),base);
});
test('tenth report does not stop the queue or prevent independent work',async t=>{
  const {db,action,tick,messages,starts}=fixture(t);
  const s=action('localResume');
  for(let i=0;i<9;i++) recordReport(db,'owner',s.generation,String(i));
  action('localPlan');action('localPlan','Next');
  await tick({probe:async()=>({ready:false,reason:'conflict'})});
  await tick();await tick();
  assert.equal(action('localStatus').count,10);
  // A repeated platform ID must not inflate the count.
  recordReport(db,'owner',s.generation,'telegram:1');
  assert.equal(action('localStatus').count,10);
  assert.equal(localState(db,'owner').state,'active');
  assert.ok(messages.every(message=>!/🔴.*ОСТАНОВЛЕНА/.test(message)));
  assert.deepEqual(starts,['start']);
  assert.equal(db.prepare('SELECT task FROM jobs').get().task,'Next');
});
test('explicit pause cannot be resumed by owner ack',async t=>{
  const {db,action,tick,starts}=fixture(t);
  action('localResume');
  action('localPlan');
  action('localPause');
  assert.equal(action('localAck').state,'paused');
  await tick();
  assert.deepEqual(starts,[]);
  action('localResume');await tick();
  assert.deepEqual(starts,['start']);
  revoke(db);
  assert.equal(localState(db,'owner').state,'paused');
});
test('transient block yields to independent work, failed send is not replayed',async t=>{
  const {db,action,tick,starts}=fixture(t);
  action('localResume'); action('localPlan'); action('localPlan','Second');
  await tick({probe:async()=>({ready:false,reason:'quota'})});
  await tick();
  assert.equal(db.prepare('SELECT task FROM jobs').get().task,'Second');
  db.exec("UPDATE jobs SET state='failed'");
  let attempts=0;
  const send=async()=>{attempts++;throw Error();};
  await tick({},send);await tick({},send);
  assert.equal(attempts,1);
  assert.equal(action('localStatus').count,0);
  assert.equal(action('localStatus').state,'paused');
  assert.deepEqual(starts,['start']);
});
test('expired lease stops the active unit and preserves a visible reason',async t=>{
  const {db,action,tick,messages}=fixture(t);
  action('localResume');action('localPlan');await tick();
  assert.equal(db.prepare("SELECT state FROM jobs").get()?.state,"starting");
  db.exec("UPDATE local_leases SET expires=0");
  let stopped=0;
  await tick({manage:async op=>{assert.equal(op,'stop');stopped++;}});
  assert.equal(stopped,1);
  assert.match(messages[0],/7 суток/);
  assert.match(action('localStatus').notice,/ОСТАНОВЛЕНА/);
  assert.equal(action('localAck').state,'paused');
});
test('a fulfilled transport with no valid receipt pauses local delivery without inventing a report ID or repeating',async t=>{
  for (const invalid of [undefined,{},false,'  ',0,-1,NaN]) {
    const {db,action,tick}=fixture(t);
    action('localResume');action('localPlan');
    db.exec("UPDATE local_work SET phase='done',reason='Check finished'");
    let sent=0;
    const run=()=>tick({},async()=>{sent++;return invalid;});
    await run();
    const row=db.prepare('SELECT receipt,delivery FROM local_work').get();
    assert.equal(row.delivery,'uncertain');
    assert.equal(row.receipt,null);
    assert.equal(action('localStatus').state,'paused');
    assert.equal(db.prepare('SELECT count(*) n FROM local_lease_reports').get().n,0);
    action('localResume');await run();
    assert.equal(sent,1);
  }
});

test('a lost report response never replays or leaves a stale lock',async t=>{
  const {db,action,tick,messages}=fixture(t);
  action('localResume');action('localPlan');
  db.exec("UPDATE local_work SET delivery='sending',phase='done',next=0");
  await tick();
  const status=action('localStatus');
  assert.equal(status.items[0].delivery,'uncertain');
  assert.equal(status.state,'paused');
  action('localResume');await tick();
  assert.equal(messages.length,0);
});
test('an interrupted claim becomes a blocker and never starts again',async t=>{
  const {db,action,tick,messages,starts}=fixture(t);
  action('localResume');action('localPlan');
  db.exec("UPDATE local_work SET phase='claim',next=0");
  await tick();await tick();
  assert.equal(messages.length,1);
  assert.match(messages[0],/Обрыв/);
  assert.deepEqual(starts,[]);
});
test('worker independently refuses revoked access even when scheduler is off',async t=>{
  const {localWorkerAllowed}=await import('./worker.mjs');
  const {db,action,config}=fixture(t);
  const job={project:'demo',owner:'owner'};
  const s=action('localResume');
  assert.ok(localWorkerAllowed(db,job,config));
  assert.ok(!localWorkerAllowed(db,job,config,s.expires-10,true));
  assert.ok(!localWorkerAllowed(db,job,config,s.expires));
  assert.ok(!localWorkerAllowed(db,job,{...config,fullAccess:false}));
  assert.ok(!localWorkerAllowed(db,job,{...config,directLaunch:false}));
  action('localPause');
  assert.ok(!localWorkerAllowed(db,job,config));
  action('localResume');
  db.exec('INSERT INTO atlas_stop VALUES(1)');
  assert.ok(!localWorkerAllowed(db,job,config));
});
test('external stop also covers frozen local units without touching ordinary work',async t=>{
  const {stopRevokedLocal}=await import('./autonomy.mjs');
  const {command}=await import('./jobs.mjs');
  const {db,action,tick,config}=fixture(t);
  action('localResume');action('localPlan');await tick();
  const {id,ref}=db.prepare('SELECT id,ref FROM jobs').get();
  db.exec("UPDATE jobs SET state='running';INSERT INTO jobs(id,owner,state) VALUES('other','owner','running');INSERT INTO direct_jobs(id) VALUES('other')");
  for (const op of ['pause','resume'])
    assert.match(await command(db,config,'owner',op+' '+ref,()=>{},()=>assert.fail()),/заморозку/);
  revoke(db);
  const calls=[];
  await stopRevokedLocal(db,{...config,directLaunch:false},async (op,target)=>{
    calls.push([op,target]);return {state:'ended'};
  });
  assert.deepEqual(calls,[['stop',id]]);
  assert.equal(db.prepare("SELECT state FROM jobs WHERE id='other'").get().state,'running');
});
test('initiative selects only scoped tracked pairs, deduplicates and blocks a changed revision',async t=>{
  const {db,action,tick,config,git,starts}=fixture(t);
  const root=config.projects.demo.root;
  writeFileSync(join(root,'one.mjs'),'export const n=1;');
  git('add','one.mjs');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','module');
  const goal=files=>localControl(db,config,'owner',{action:'localGoal',project:'demo',task:'Проверь границы',files});
  assert.throws(()=>goal());
  action('localResume');
  assert.equal(goal(['outside.mjs']).reason,'no_matching_tests');
  assert.deepEqual(goal().items,['one.mjs']);
  assert.equal(goal().reason,'already_planned');
  await tick({probe:async()=>({ready:true,revision:'changed'})});
  assert.deepEqual(starts,[]);
  assert.match(action('localStatus').items[0].reason,/изменилась/);
});
test('quiet hours defer notices, not independent work, count only the delivered digest',async t=>{
  const {action,tick,starts,db,messages}=fixture(t);
  action('localResume');action('localPlan');action('localPlan','Next');
  await tick({probe:async()=>({ready:false,reason:'conflict'})},null);
  await tick({},null);
  assert.deepEqual(starts,['start']);
  assert.equal(action('localStatus').count,0);
  db.exec("UPDATE jobs SET state='completed'");
  await tick();
  assert.equal(action('localStatus').count,1);
  assert.equal(messages.length,1);
  assert.match(messages[0],/пересечение/);
});
test('a completed initiative is reported immediately if the next task cannot start',async t=>{
  const {db,action,tick,messages,starts}=fixture(t);
  action('localResume');action('localPlan');action('localPlan','Next');
  await tick();
  db.exec("UPDATE jobs SET state='completed';UPDATE local_work SET args=json_set(args,'$.snapshot','rev') WHERE job IS NOT NULL");
  await tick({memory:100});
  assert.equal(messages.length,1);
  assert.deepEqual(starts,['start']);
});

function planFixture(t) {
  const f=fixture(t);
  const {db,action,config,git}=f;
  for (const name of ['two','three']) writeFileSync(join(config.workspace,name+'.md'),name);
  git('add','two.md','three.md');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','more');
  action('localResume');
  const steps=['one','two','three'].map((name,i)=>({task:'Improve '+name,acceptance:'Correct '+name,
    files:[name+'.md'],tests:['one.test.mjs'],after:i===1?[1]:[]}));
  const plan=(stepsIn=steps,key)=>localControl(db,config,'owner',{action:'persistentPlan',task:'Pilot',project:'demo',steps:stepsIn},key);
  const proof=conn=>conn.exec(`UPDATE jobs SET state='review',edit=json_set(edit,'$.verdict','ok','$.answer','diff','$.tree','checked') WHERE state='starting'`);
  return {...f,steps,plan,proof};
}
// Every patch passes by itself. Only a transitive check against the first
// step's test can detect that the three changes together exceed the limit.
async function combinedPlan(t,repair,shared=false) {
  const {db,tick,action,config,git,starts,messages}=fixture(t);
  const {work}=await import('./worker.mjs');
  const root=config.workspace;
  const names=['a','b','c','free'];
  const write=(file,src)=>writeFileSync(join(root,file),src+'\n');
  for(const name of names) {
    write(name+'.mjs','export default 0');
    write(name+'.test.mjs','import test from "node:test"; import assert from "node:assert/strict";'+
      (shared && name==='a'?'import a from "./a.mjs";import b from "./b.mjs";test("main",()=>assert.ok(true));if(!a || !b)test("extra",()=>assert.ok(true))':
       name==='a'?'import a from "./a.mjs";import b from "./b.mjs";import c from "./c.mjs";test("sum",()=>assert.ok(a+b+c<=2.5))':
      'import value from "./'+name+'.mjs";test("range",()=>assert.ok(value>=0))'));
  }
  git('add','--','*.mjs');git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','base');
  const rev=git('rev-parse','HEAD');
  const old=git('worktree','list','--porcelain');
  action('localResume');
  const steps=names.map((name,i)=>({task:'Improve '+name+'. Internal details.',acceptance:'Checked '+name,files:[name+'.mjs'],
    tests:[(shared?'a':name)+'.test.mjs'],after:i===1?[1]:i===2?[2]:[]}));
  const plan=()=>localControl(db,config,'owner',{action:'persistentPlan',project:'demo',task:'Keep the shared limit',steps});
  assert.equal(plan().queued,true);
  const opts={probe:async()=>({ready:true,revision:rev,agent:'terra'})};
  const calls=[],edits=[];
  const run=async (name,change,externalCommit=false)=>{
    await tick(opts);
    const job=db.prepare("SELECT * FROM jobs WHERE state='starting'").get();
    assert.equal(JSON.parse(job?.files??'[]')[0],name+'.mjs');
    let attempt=0;
    await work(db,job.id,config.projects,async (agent,prompt)=>{
      const dev=agent===job.agent;
      calls.push([name,dev?'dev':'review']);
      if(dev && attempt) {
        assert.match(prompt,/combined/i);
        assert.doesNotMatch(prompt,/a\+b\+c|2\.5/);
      }
      if (change?.(dev,job,prompt)==='empty')
        return {state:'completed',text:JSON.stringify({summary:'Cannot inspect prerequisites',edits:[]})};
      const after='export default '+(dev && attempt++ && repair?'0.5':'1');
      return {state:'completed',text:JSON.stringify(dev?
        {summary:'updated',edits:[{file:name+'.mjs',before:'export default 0',after}]}:
        {approve:true,reason:'checked'})};
    },async()=>true);
    const result=db.prepare('SELECT * FROM jobs WHERE id=?').get(job.id);
    edits.push(JSON.parse(result.edit));
    const head=git('rev-parse','HEAD');
    if (externalCommit) assert.notEqual(head,rev);
    else assert.equal(head,rev);
    assert.equal(git('worktree','list','--porcelain'),old.replace(rev,head));
    assert.equal(git('status','--porcelain','--untracked-files=no'),'');
    return result;
  };
  return {run,db,action,tick,opts,calls,edits,plan,starts,messages,root,git};
}

for (const repair of [false,true]) test('dependent steps verify transitive patches, repair only the current step: '+repair,
  {skip:process.platform!=='linux'||!existsSync('/usr/bin/bwrap')},async t=>{
  const {run,db,action,tick,opts,calls,edits,plan,starts,messages}=await combinedPlan(t,repair);
  assert.equal((await run('a')).state,'review');
  assert.equal((await run('b')).state,'review');
  assert.equal((await run('c')).state,repair?'review':'failed');
  assert.equal((await run('free')).state,'review');
  assert.equal(edits[0].combined,undefined);
  assert.equal(edits[3].combined,undefined);
  assert.deepEqual(edits[1].combined.steps,[1,2]);
  assert.equal(edits[1].combined.tests,2);
  assert.notEqual(edits[1].tree,edits[1].combined.tree);
  if(repair){
    assert.deepEqual(edits[2].combined.steps,[1,2,3]);
    assert.equal(edits[2].combined.tests,3);
    assert.equal(edits[2].combined.passed,3);
    assert.match(edits[2].answer,/0\.5/);
  } else {
    assert.equal(edits[2].checkFailure,'combined');
    assert.equal(edits[2].verdict,undefined);
  }
  const channel=repair?'telegram':'vk';
  await tick({...opts,channel});await tick({...opts,channel});
  assert.equal(plan().queued,false);
  const [status]=action('localStatus').plans;
  assert.equal(status.state,repair?'ready_for_review':'blocked');
  assert.deepEqual(status.steps.map(s=>s.state),['reviewed','reviewed',repair?'reviewed':'blocked','reviewed']);
  assert.deepEqual(status.steps[1].combined,{steps:[1,2],tests:2,passed:2});
  assert.equal(calls.filter(([name,who])=>name==='c' && who==='dev').length,2);
  assert.equal(calls.filter(([,who])=>who==='review').length,repair?4:3);
  assert.equal(messages.length,1);
  assert.match(messages[0],/совместн/iu);
  assert.doesNotMatch(messages[0],/export default|2\.5|\.mjs|Вопрос к тебе|Internal details/);
  assert.match(messages[0],/Совместно проверены шаги 1, 2 · 2 теста/);
  assert.ok(messages[0].includes('/atlas status '+status.steps[2].ref));
  assert.equal(messages[0].split('Ответ для копирования').length,2);
  assert.doesNotMatch(messages[0],/Keep the shared limit|Improve /);
  if (!repair) assert.equal(db.prepare('SELECT result FROM jobs WHERE ref=?').get(status.steps[2].ref).result,'Совместная проверка шагов не прошла.');
  assert.match(messages[0],repair?/Подтверждено 4 из 4/:/Подтверждено 3 из 4/);
  assert.match(messages[0],repair?/[\x60]\/atlas status [a-f0-9]{10}[\x60]/:/Совместная проверка шагов не прошла/);
  if (!repair) assert.doesNotMatch(messages[0],/\*\*|\x60/);
  assert.ok(messages[0].length<700);
  assert.equal(starts.length,4);
  assert.equal(db.prepare('SELECT count(*) n FROM direct_jobs WHERE merge_allowed<>0 OR local_only<>1').get().n,0);
});

for (const supported of [true,false]) test('dependent steps can try an allowed alternative after an empty reply: '+supported,
  {skip:process.platform!=='linux'||!existsSync('/usr/bin/bwrap')},async t=>{
    const {run,edits,calls}=await combinedPlan(t,true);
    const first=await run('a',(dev,job,prompt)=>{
      if (dev) assert.doesNotMatch(prompt,/fixed prerequisites/);
    });
    assert.equal(first.state,'review');
    assert.equal((await run('b')).state,'review');
    let attempts=0;
    const third=await run('c',(dev,job,prompt)=>{
      if (!dev) return;
      assert.doesNotMatch(prompt,/a\+b\+c|2\.5|[ab]\.mjs/);
      if (++attempts===1) return 'empty';
      if (attempts===2) {
        assert.match(prompt,/fixed prerequisites/);
        assert.match(prompt,/empty proposal/);
        if (!supported) return 'empty';
      }
      if (attempts===3) assert.match(prompt,/Combined checks against/);
    });
    assert.equal(attempts,supported?3:2);
    assert.equal(third.state,supported?'review':'completed');
    assert.equal(calls.filter(([step,who])=>step==='c' && who==='review').length,supported?1:0);
    if (supported) assert.deepEqual(edits[2].combined.steps,[1,2,3]);
    else assert.equal(edits[2].tree,undefined);
    assert.equal((await run('free')).state,'review');
  });

test('dependent steps reject a silent drop in a shared suite, even on exit zero',
  {skip:process.platform!=='linux'||!existsSync('/usr/bin/bwrap')},async t=>{
  const {run,edits,calls}=await combinedPlan(t,true,true);
  assert.equal((await run('a')).state,'review');
  assert.deepEqual(edits[0].checkCounts,[2]);
  assert.equal((await run('b')).state,'failed');
  assert.equal(edits[1].checkFailure,'combined');
  assert.deepEqual(calls.at(-1),['b','dev']);
  assert.equal(calls.length,3);
});

for (const mode of ['untrusted','stale','cancel','during review','broken candidate','different scope','branch moved']) test(
  'dependent steps reject changed prerequisites: '+mode,
  {skip:process.platform!=='linux'||!existsSync('/usr/bin/bwrap')},async t=>{
    const {db,run,calls,edits,root,git}=await combinedPlan(t,true);
    const first=await run('a');
    assert.equal(first.state,'review');
    if (mode==='broken candidate') db.prepare("UPDATE jobs SET edit=json_set(edit,'$.tree',?) WHERE id=?").run('1'.repeat(40),first.id);
    if (mode==='untrusted') db.prepare("UPDATE direct_jobs SET merge_allowed=1 WHERE id=?").run(first.id);
    if (mode==='different scope') db.prepare("UPDATE local_work SET scope='changed' WHERE job=?").run(first.id);
    const next=await run('b',dev=>{
      if (mode==='stale' && dev) db.prepare("UPDATE jobs SET state='failed' WHERE id=?").run(first.id);
      if (mode==='cancel' && dev) db.exec("UPDATE local_leases SET state='paused'");
      if (mode==='during review' && !dev) db.prepare("UPDATE jobs SET edit=json_set(edit,'$.answer','changed') WHERE id=?").run(first.id);
      if (mode==='branch moved' && dev)
        git('-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-qm','owner update');
    },mode==='branch moved');
    assert.equal(next.state,'failed');
    assert.equal(edits.at(-1).checkFailure,'planChanged');
    assert.equal(edits.at(-1).verdict,undefined);
    assert.equal(edits.at(-1).combined,undefined);
    assert.deepEqual(calls.filter(([name])=>name==='b').map(([,role])=>role),
      ['untrusted','different scope'].includes(mode)?[]:mode==='during review'?['dev','review']:['dev']);
    assert.ok(existsSync(join(root,'b.mjs')));
  });

test('two local plans remain linked to the goal after reopen',t=>{
  const {db,plan,steps,config}=planFixture(t);
  const key=JSON.stringify(['owner','session','run']);
  const grant=request(db,key,'goal'); decide(db,key,grant.id,true);
  beginProgress(db,'owner',key,'goal');
  checklist(db,'owner',key,{criteria:['one'],item:1,outcome:'done',evidence:'one.md reviewed at HEAD'});
  const first=plan([steps[0]]);
  assert.equal(plan([steps[0]],key).queued,false);
  const second=plan([steps[2]],key);
  db.prepare("UPDATE local_work SET phase='done' WHERE id IN (SELECT work FROM local_steps WHERE plan=?)").run(first.id);
  assert.deepEqual(finishGoal(db,'owner',key),{closed:false,next:'wait',plan:second.id});
  const other=openJobs(join(config.workspace,'state'));
  try {
    assert.equal(other.prepare('SELECT count(*) n FROM assignment_local_plans').get().n,2);
    assert.deepEqual(discoverProgress(other,'owner')[0].plans.map(p=>p.id).sort(),[first.id,second.id].sort());
    assert.equal(plan([steps[2]],key).queued,false);
    assert.equal(other.prepare('SELECT count(*) n FROM assignment_local_plans').get().n,2);
    assert.deepEqual(finishGoal(other,'owner',key),{closed:false,next:'wait',plan:second.id});
    other.prepare("UPDATE local_work SET phase='done' WHERE id IN (SELECT work FROM local_steps WHERE plan=?)").run(second.id);
    const problem=finishGoal(other,'owner',key);
    assert.equal(problem.next,'inspect');
    assert.ok([first.id,second.id].includes(problem.plan));
    assert.deepEqual(problem.repair.tests,['one.test.mjs']);
    other.exec(`INSERT INTO jobs(id,owner,project,state,ref,edit)
      SELECT id,owner,'demo','review',substr(id,1,16),'{"tree":"checked","verdict":"reviewed","answer":"diff"}' FROM local_work;
      UPDATE local_work SET job=id`);
    const pending=finishGoal(other,'owner',key);
    assert.equal(pending.closed,false);
    assert.equal(pending.next,'continue');
    assert.equal(pending.item.outcome,'pending');
    assert.match(pending.item.title,/goal/);
    const progress=discoverProgress(other,'owner')[0];
    assert.deepEqual(finishGoal(other,'owner',key),pending);
    assert.deepEqual(discoverProgress(other,'owner')[0],progress);
    checklist(other,'owner',key,{item:pending.item.item,outcome:'done',evidence:'Сверено с исходной целью goal'});
    assert.deepEqual(finishGoal(other,'owner',key),{closed:true,next:'ready'});
  } finally { other.close(); }
});
test('stale ready probe cannot claim a step deferred by another tick',async t=>{
  const {db,plan,steps,tick,action,starts,git}=planFixture(t);
  plan([steps[0]]);
  let release,entered;
  const probing=new Promise(resolve=>{entered=resolve;});
  const delayed=new Promise(resolve=>{release=resolve;});
  const old=tick({probe:async()=>{entered();await delayed;return {ready:true,revision:git('rev-parse','HEAD')};}});
  await probing;
  await tick({probe:async()=>({ready:false,reason:'quota'})});
  const deferred=db.prepare('SELECT phase,tries,next,reason FROM local_work').get();
  assert.equal(deferred.phase,'ready');
  assert.equal(deferred.tries,1);
  assert.ok(deferred.next>Date.now());
  release();
  await old;
  assert.deepEqual(starts,[]);
  assert.deepEqual(db.prepare('SELECT phase,tries,next,reason FROM local_work').get(),deferred);
  const step=action('localStatus').plans[0].steps[0];
  assert.equal(step.retryAt,deferred.next);
  assert.equal(step.retries,1);
});
test('persistent plan retries a reservation conflict and reports once',async t=>{
  const {db,plan,steps,proof,tick,git,starts,messages}=planFixture(t);
  plan([steps[0]]);
  db.prepare("INSERT INTO jobs(id,owner,project,state,files,edit) VALUES(?,?,?,'review',?,?)")
    .run('conflict','owner','demo',JSON.stringify(['one.md']),JSON.stringify({tests:[],context:[],create:[]}));
  const options={probe:async()=>({ready:true,revision:git('rev-parse','HEAD')})};
  await tick(options);
  assert.deepEqual(starts,[]);
  const blocked=db.prepare("SELECT w.job,j.state,r.reason FROM local_work w JOIN jobs j ON j.id=w.job JOIN local_refusals r ON r.job=j.id").get();
  assert.equal(blocked.state,'blocked');
  assert.equal(blocked.reason,'conflict');
  await tick(options);
  const waiting=db.prepare('SELECT phase,job,tries,next,reason FROM local_work').get();
  assert.equal(waiting.phase,'ready');
  assert.equal(waiting.job,null);
  assert.equal(waiting.tries,1);
  assert.ok(waiting.next>Date.now());
  assert.match(waiting.reason,/пересечение/);
  assert.equal(messages.length,0);
  db.exec("UPDATE jobs SET state='completed' WHERE id='conflict'; UPDATE local_work SET next=0");
  await tick(options);
  assert.deepEqual(starts,['start']);
  assert.equal(db.prepare('SELECT reason FROM local_work').get().reason,'');
  proof(db);
  await tick(options); await tick(options);
  assert.deepEqual(starts,['start']);
  assert.equal(messages.length,1);
});
test('a late plan refusal has two retries, keeps the final receipt and reports the cause once',async t=>{
  const {db,plan,steps,git,tick,starts,messages}=planFixture(t);
  plan([steps[0]]);
  const opts={probe:async()=>({ready:true,revision:git('rev-parse','HEAD')}),budget:async()=>false};
  for(let n=0;n<3;n++) {
    await tick(opts);
    await tick(opts);
    const w=db.prepare('SELECT phase,job,tries,reason FROM local_work').get();
    assert.equal(w.phase,n<2?'ready':'done');
    assert.equal(w.job===null,n<2);
    assert.match(w.reason,/Резерв подписки/);
    if(n<2) db.exec("UPDATE local_work SET next=0");
  }
  await tick(opts);
  assert.deepEqual(starts,[]);
  assert.equal(db.prepare("SELECT count(*) n FROM local_refusals WHERE reason='quota'").get().n,3);
  assert.equal(messages.length,1);
  assert.match(messages[0],/Резерв подписки/);
});
test('persistent plan survives reopen, blocks only descendants, delivers exactly one final report',async t=>{
  const {db,plan,proof,tick,config,messages,starts}=planFixture(t);
  const {id}=plan();
  assert.equal(plan().queued,false);
  await tick({probe:async()=>({ready:false,reason:'conflict'})});
  assert.equal(messages.length,0);
  const other=openJobs(join(config.workspace,'state'));
  try {
    const status=owner=>localControl(other,config,owner,{action:'localStatus',ref:id}).plans;
    assert.deepEqual(status('stranger'),[]);
    const next=()=>localTick(other,config,'owner',()=>{},async m=>messages.push(m),{
      memory:2**31,probe:async()=>({ready:true,revision:status('owner')[0].revision}),
      manage:async op=>{starts.push(op);return {state:'running'};},budget:async()=>true});
    await next();
    assert.equal(messages.length,0);
    assert.deepEqual(starts,['start']);
    assert.match(other.prepare('SELECT task FROM jobs').get().task,/three/);
    proof(other);
    await next();await next();
    assert.equal(status('owner')[0].state,'blocked');
    assert.deepEqual(status('owner')[0].steps.map(s=>s.state),['blocked','blocked','reviewed']);
    assert.equal(messages.length,1);
    assert.match(messages[0],/Нужна сверка/);
    assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,1);
  } finally { other.close(); }
});
test('persistent plan follows checked gates, respects pause and never calls empty edits an implementation',async t=>{
  const {db,plan,steps,proof,tick,action,starts,messages,git}=planFixture(t);
  assert.throws(()=>plan([{...steps[0],after:[1]}]));
  assert.throws(()=>plan([steps[0],steps[0]]));
  assert.equal(action('localStatus').plans.length,0);
  plan();
  const opts={probe:async()=>({ready:true,revision:git('rev-parse','HEAD')})};
  await tick(opts);proof(db);action('localPause');await tick(opts);
  assert.equal(starts.length,1);
  action('localResume');await tick(opts);proof(db);await tick(opts);
  assert.equal(starts.length,3); assert.equal(messages.length,0);
  db.exec("UPDATE jobs SET state='completed' WHERE state='starting'");
  await tick(opts);
  assert.equal(action('localStatus').plans[0].state,'blocked');
  assert.equal(messages.length,1);
});
test('blocked steps have fixed reasons and independent work continues',async t=>{
  const {db,plan,proof,tick,action,git,starts}=planFixture(t);
  plan();
  const opts={probe:async()=>({ready:true,revision:git('rev-parse','HEAD')})};
  await tick(opts);
  db.exec("UPDATE jobs SET state='failed',result='SECRET_RESULT',edit=json_set(edit,'$.answer','SECRET_ANSWER') WHERE state='starting'");
  await tick(opts);
  assert.equal(starts.length,2);
  let status=action('localStatus').plans[0];
  assert.equal(status.steps[0].state,'blocked');
  assert.equal(status.steps[0].reason,'Задание завершилось с ошибкой. Необходимо сверить статус этапа.');
  assert.equal(status.steps[1].reason,'Не выполнено условие предыдущего шага.');
  assert.doesNotMatch(JSON.stringify(status),/SECRET_RESULT|SECRET_ANSWER/);
  proof(db);
  await tick(opts);
  status=action('localStatus').plans[0];
  assert.equal(status.steps[2].state,'reviewed');
  const job=db.prepare('SELECT job FROM local_work ORDER BY rowid LIMIT 1').get().job;
  const update=db.prepare('UPDATE jobs SET state=? WHERE id=?');
  for (const [state,reason] of [['completed','Задание завершилось без патча.'],
    ['review','Нет валидного ревью.'],['blocked','Необходимо сверить состояние задания.']]) {
    update.run(state,job);
    const step=action('localStatus').plans[0].steps[0];
    assert.equal(step.state,'blocked');
    assert.equal(step.reason,reason);
    assert.doesNotMatch(JSON.stringify(step),/SECRET_RESULT|SECRET_ANSWER/);
  }
  db.prepare("UPDATE local_work SET reason='Явная причина' WHERE job=?").run(job);
  assert.equal(action('localStatus').plans[0].steps[0].reason,'Явная причина');
});
test('persistent all verified, no early notices or automatic acceptance',async t=>{
  const {db,plan,steps,proof,tick,action,messages,git}=planFixture(t);
  plan(steps.slice(0,2));
  const options={probe:async()=>({ready:true,revision:git('rev-parse','HEAD')})};
  for(let i=0;i<2;i++){await tick(options);proof(db);assert.equal(messages.length,0);}
  await tick(options);await tick(options);
  assert.equal(action('localStatus').plans[0].state,'ready_for_review');
  assert.equal(messages.length,1);
  assert.equal(db.prepare("SELECT count(*) n FROM local_work WHERE delivery='sent'").get().n,2);
  assert.equal(db.prepare('SELECT sum(merge_allowed) n FROM direct_jobs').get().n,0);
});

test('persistent plan preflight ignores review from another revision',async t=>{
  const {db,action,tick,config,starts}=fixture(t);
  action('localResume');
  localControl(db,config,'owner',{action:'persistentPlan',project:'demo',task:'Pilot',steps:[{
    task:'Improve one',acceptance:'Correct one',files:['one.md'],tests:['one.test.mjs']
  }]});
  db.prepare("INSERT INTO jobs(id,owner,project,state,revision,files,edit) VALUES(?,?,?,'review',?,?,?)")
    .run('old','owner','demo','a'.repeat(40),JSON.stringify(['other.md']),JSON.stringify({context:['one.md'],tests:[]}));
  await tick({probe:undefined,budget:async()=>true});
  assert.deepEqual(starts,['start']);
  assert.equal(db.prepare("SELECT count(*) n FROM local_work w JOIN jobs j ON j.id=w.job WHERE j.id<>'old'").get().n,1);
  assert.equal(db.prepare('SELECT local_only FROM direct_jobs').get().local_only,1);
  assert.equal(db.prepare('SELECT merge_allowed FROM direct_jobs').get().merge_allowed,0);
});

test('overlapping plans retain new work without repeating an existing step',t=>{
  const {plan,steps,db,config}=planFixture(t);
  localControl(db,config,'owner',{action:'persistentPlan',task:'Earlier',project:'demo',steps:[steps[0]]});
  const {id}=plan([steps[0],steps[2]]);
  const rows=db.prepare('SELECT phase,reason FROM local_steps JOIN local_work ON work=id WHERE plan=? ORDER BY position').all(id);
  assert.deepEqual(rows.map(r=>r.phase),['done','ready']);
  assert.match(rows[0].reason,/зарегистрирован/);
  assert.equal(plan([steps[0],steps[2]]).queued,false);
});

function dialog(t) {
  const f=planFixture(t);
  const {db,plan,steps,config,git,tick,proof}=f;
  const ctx={sessionKey:'s',runId:'owner-run'}, owner='owner', key=JSON.stringify([owner,ctx.sessionKey,ctx.runId]);
  let settle;
  const hooks={}, open=()=>openJobs(join(config.workspace,'state'));
  registerConsent({on:(n,fn)=>hooks[n]=fn,agent:{events:{registerAgentEventSubscription:sub=>{settle=sub.handle}}},
    runtime:{config:{current:()=>({commands:{ownerAllowFrom:['telegram:7']}})}}},open,()=>owner,()=>true,()=>false);
  const id=beginProgress(db,owner,key,'Improve one and two locally',undefined,true);
  checklist(db,owner,key,{criteria:['one','two']});
  const p=plan(steps.slice(0,2),key);
  const advance=async()=>{
    await tick({probe:async()=>({ready:true,revision:git('rev-parse','HEAD')})});
    proof(db);
  };
  const recover=(ask,send=async text=>{f.messages.push(text);return 'telegram:7'})=>
    resumeGoals(db,owner,()=>{},send,new AbortController().signal,{ask,budget:async()=>({ready:true})});
  const ack=()=>({state:'completed',text:JSON.stringify({approve:true,proof:[[1,'step:1','Improve one'],[2,'step:2','Improve two']],reason:'Обновлены one.md и two.md, обе проверки прошли.'})});
  return {...f,ctx,id,key,hooks,advance,recover,ack,settle:e=>settle({...ctx,data:{executionSettled:true},...e}),p};
}

test('two early finals, process loss after wait and duplicate wake produce one verified answer',async t=>{
  const {db,key,ctx,hooks,advance,recover,ack,starts,messages,p,id}=dialog(t);
  const other=JSON.stringify(['owner',ctx.sessionKey,'other']);
  assert.throws(()=>beginProgress(db,'owner',other,'Improve one and two locally',id,true));
  for (const stopHookActive of [false,true]) assert.equal(hooks.before_agent_finalize({stopHookActive},ctx).action,'revise');
  assert.equal(hooks.reply_payload_sending({kind:'final'},ctx).cancel,true);
  assert.equal(hooks.reply_payload_sending({kind:'final'},{...ctx,runId:'other'}),undefined);
  const empty={kind:'final',payload:{isError:true,isStatusNotice:true,text:'No answer was returned. Ask again if you still need one.'}};
  const notice=hooks.reply_payload_sending(empty,ctx);
  assert.equal(notice.payload.isError,true);
  assert.match(notice.payload.text,/Поручение сохранено.*atlas now/);
  assert.equal(hooks.reply_payload_sending(empty,{...ctx,runId:'other'}),undefined);
  assert.equal(hooks.reply_payload_sending(empty,{sessionKey:ctx.sessionKey}),undefined);
  assert.equal(hooks.reply_payload_sending({...empty,payload:{...empty.payload,text:'permission denied'}},ctx),undefined);
  await advance();
  assert.equal(finishGoal(db,'owner',key).next,'wait');
  db.exec("UPDATE assignment_runs SET gateway='previous'");
  await recover(assert.fail);
  await advance(); await advance();
  assert.equal(messages.length,0);
  let checks=0;
  const review=async (_,prompt)=>{
    assert.match(prompt,/two.md|Improve two/);
    assert.ok(prompt.includes('пунктов [1,2]'));
    checks++;
    return ack();
  };
  await Promise.all([recover(review),recover(review)]);
  await recover(assert.fail);
  assert.equal(checks,1);
  assert.deepEqual(starts,['start','start'],JSON.stringify(db.prepare('SELECT phase,reason FROM local_work').all()));
  assert.equal(messages.length,1);
  assert.equal(db.prepare('SELECT receipt FROM assignment_runs').get().receipt,'telegram:7');
  assert.equal(discoverProgress(db,'owner').length,0);
  assert.equal(db.prepare('SELECT count(*) n FROM local_steps WHERE plan=?').get(p.id).n,2);
});
test('settlement is scoped, a pause defers checking, ambiguous delivery is never replayed',async t=>{
  const {db,advance,recover,ack,settle,action}=dialog(t);
  await advance();await advance();await advance();
  settle({runId:'stranger'});settle({data:{executionSettled:false}});
  await recover(assert.fail);
  settle();action('localPause');await recover(assert.fail);action('localResume');
  let deliveries=0;
  await recover(ack,async()=>{deliveries++;throw Error('response lost')});
  await recover(assert.fail);
  assert.equal(deliveries,1);
  assert.equal(db.prepare('SELECT state FROM assignment_runs').get().state,'uncertain');
});
test('a stop during review, reset or revoke prevents an answer or new work',async t=>{
  for (const stop of ['stop','reset','revoke']) {
    const {db,advance,recover,ack,settle,hooks,ctx,messages,starts}=dialog(t);
    await advance();
    if (stop==='reset') {
      hooks.session_end({sessionKey:ctx.sessionKey,reason:'reset'});
      await advance();await advance();
      assert.equal(starts.length,1);
    } else {
      await advance();await advance();settle();
      await recover(()=>{
        if (stop==='stop') hooks.run_stopped({runIds:[ctx.runId]});
        else revoke(db);
        return ack();
      });
    }
    await recover(assert.fail);
    assert.equal(messages.length,0);
    assert.equal(discoverProgress(db,'owner')[0].attached,false);
  }
});
test('a session-bound review asks once, then the exact reply resumes the same goal',async t=>{
  const {db,id,advance,settle,ctx,hooks,messages}=dialog(t);
  await advance();await advance();await advance();
  const through={sessionId:'s1',entryId:'e1'};
  settle();
  hooks.agent_end({},{...ctx,completedTurn:through});
  const subagent={async runForkedTurn(options){
    assert.deepEqual(options.through,through);
    assert.deepEqual(options.tools,[]);
    const text=JSON.stringify({approve:false,reason:'В каком из двух репозиториев нужен итог?'});
    return {status:'settled',value:await options.onSettled({ok:true,text})};
  }};
  const deliver=async text=>{messages.push(text);return 'telegram:8'};
  await resumeGoals(db,'owner',()=>{},deliver,new AbortController().signal,{budget:async()=>({ready:true}),subagent,ask:assert.fail});
  assert.equal(messages.length,1);
  assert.match(messages[0],/репозиториев/);
  assert.equal(recoveryStatus(db,'owner')[0].resultStatus,'question');
  assert.equal(recoveryStatus(db,'owner')[0].deliveryStatus,'confirmed');
  const a=discoverProgress(db,'owner')[0];
  assert.equal(a.attached,false);
  assert.equal(beginProgress(db,'owner',JSON.stringify(['owner','s','next']),a.goal,id,true),id);
  assert.equal(discoverProgress(db,'owner').length,1);
});
test('session review falls back to isolated verification only for a missing auth route',async t=>{
  const {db,advance,settle,ctx,hooks,messages,ack,starts}=dialog(t);
  await advance();await advance();await advance();settle();
  hooks.agent_end({},{...ctx,completedTurn:{sessionId:'s1',entryId:'e1'}});
  const error=Error('No route-compatible authentication source is configured for openai.');
  const deliver=async text=>{messages.push(text);return 'telegram:8'};
  let calls=0;
  const ask=async(agent,prompt,progress,review)=>{
    calls++;
    assert.equal(agent,'terra');assert.equal(review,true);
    assert.match(prompt,/Improve one and two locally/);
    return ack();
  };
  const recover=runForkedTurn=>resumeGoals(db,'owner',()=>{},deliver,new AbortController().signal,
    {budget:async()=>({ready:true}),subagent:{runForkedTurn},ask});
  await recover(async()=>({status:'refused',reason:'tool_policy'}));
  assert.equal(calls,0);
  db.exec('UPDATE assignment_runs SET due=0');
  await recover(async options=>({status:'settled',value:await options.onSettled({ok:false,error,cancelled:true})}));
  assert.equal(calls,0);
  db.exec('UPDATE assignment_runs SET due=0');
  const before=starts.length;
  await recover(async options=>({status:'settled',value:await options.onSettled({ok:false,error,cancelled:false})}));
  assert.equal(calls,1);
  assert.equal(messages.length,1);
  assert.equal(starts.length,before);
  assert.equal(db.prepare('SELECT state FROM assignment_runs').get().state,'sent');
});

test('recovery keeps query parameters in a verified source and still rejects a follow-up question',async t=>{
  const {db,id,advance,settle,ack,recover,messages,starts}=dialog(t);
  await advance();await advance();await advance();settle();
  const link='https://example.org/report?first=1&last=2',calls=starts.length;
  const reply=tail=>()=>{
    const result=ack(),parsed=JSON.parse(result.text);
    parsed.reason+=' Источник: '+link+tail;
    return {...result,text:JSON.stringify(parsed)};
  };
  await recover(reply(' Продолжить?'));
  assert.equal(messages.length,0);
  db.exec('UPDATE assignment_runs SET due=0');
  await recover(reply(''));
  await recover(assert.fail);
  assert.equal(messages.length,1);
  assert.ok(messages[0].includes(link));
  assert.equal(recoveryStatus(db,'owner').find(a=>a.assignment===id).resultStatus,'verified');
  assert.equal(starts.length,calls);
});

test('recovery cannot ask for continue or certify an uncertain launch',async t=>{
  const {db,advance,settle,recover,ack,messages,id}=dialog(t);
  await advance();await advance();await advance();settle();
  await recover(()=>({state:'completed',text:JSON.stringify({approve:true,reason:'Готово'})}));
  assert.equal(db.prepare('SELECT state FROM assignment_runs').get().state,'waiting');
  db.exec('UPDATE assignment_runs SET due=0');
  await recover(()=>({state:'completed',text:JSON.stringify({approve:false,reason:'Продолжить?'})}));
  db.exec('UPDATE assignment_runs SET due=0');
  db.prepare("INSERT INTO assignment_launches VALUES(?,'unknown',NULL,NULL)").run(id);
  const before=db.prepare('SELECT attempts FROM assignment_runs').get().attempts;
  let calls=0;
  const tick=()=>recover(()=>{calls++;return ack()});
  await tick();await tick();
  assert.equal(messages.length,0);
  assert.equal(discoverProgress(db,'owner')[0].uncertain,1);
  assert.equal(recoveryStatus(db,'owner')[0].delayReason,'receipt');
  assert.equal(db.prepare('SELECT attempts FROM assignment_runs').get().attempts,before);
  db.exec('UPDATE assignment_runs SET due=0');
  await tick();await tick();
  assert.equal(calls,0);
  assert.equal(messages.length,1);
  assert.match(messages[0],/нет подтверждения запуска задания/);
  assert.equal(recoveryStatus(db,'owner')[0].resultStatus,'unverified');
});
test('a late launch reference permits verification without a second launch',async t=>{
  const {db,id,advance,settle,ack,recover,messages,starts}=dialog(t);
  await advance();await advance();await advance();settle();
  const before=starts.length;
  db.prepare("INSERT INTO assignment_launches VALUES(?,'late',NULL,NULL)").run(id);
  await recover(assert.fail);
  assert.equal(recoveryStatus(db,'owner')[0].delayReason,'receipt');
  db.exec("UPDATE assignment_launches SET ref=(SELECT ref FROM jobs LIMIT 1) WHERE fingerprint='late';UPDATE assignment_runs SET due=0");
  await recover(ack);await recover(assert.fail);
  assert.equal(messages.length,1);
  assert.equal(recoveryStatus(db,'owner')[0].resultStatus,'verified');
  assert.equal(starts.length,before);
});

test('one broken plan and a deferred quota do not starve other recoveries',async t=>{
  const {db,advance,settle,id,messages}=dialog(t);
  await advance();await advance();await advance();settle();
  db.exec("UPDATE local_work SET args='{' WHERE rowid=(SELECT min(rowid) FROM local_work)");
  for (const run of ['unverified','quota_reserve','available']) {
    const key=JSON.stringify(['owner','s',run]);
    beginProgress(db,'owner',key,run,undefined,true);
    checklist(db,'owner',key,{criteria:['read'],item:1,outcome:'done',evidence:'read 42 bytes'});
    settle({runId:run});
  }
  let calls=0;
  const recover=()=>resumeGoals(db,'owner',()=>{},async text=>{messages.push(text);return 'telegram:7'},new AbortController().signal,{
    budget:async()=>[{ready:false,reason:'unverified'},{ready:false,reason:'quota_reserve'},{ready:true}][calls++],
    ask:async()=>({state:'completed',text:JSON.stringify({approve:true,reason:'read 42 bytes'})})});
  await recover(); await recover(); await recover();
  assert.equal(db.prepare('SELECT state FROM assignment_runs WHERE assignment=?').get(id).state,'sent');
  assert.equal(discoverProgress(db,'owner',id)[0].attached,false);
  assert.equal(messages.length,2);
  assert.equal(messages.filter(m=>m.includes('повреждена запись плана')).length,1);
  const pending=db.prepare("SELECT attempts,due,delay_reason FROM assignment_runs WHERE state='waiting' ORDER BY due").all();
  assert.deepEqual(pending.map(r=>r.delay_reason),['unverified','quota_reserve']);
  assert.deepEqual(pending.map(r=>r.attempts),[0,0]);
  assert.ok(pending[0].due<Date.now()+90000 && pending[1].due>Date.now()+3500000);
});
test('oversized or sensitive records produce one safe blocker without sending them to a model',async t=>{
  for (const goal of ['api_key='+'A'.repeat(25),'private'.repeat(6000)]) {
    const {db,messages}=fixture(t), key=JSON.stringify(['owner','s','lost']);
    const id=beginProgress(db,'owner',key,goal,undefined,true);
    db.exec("UPDATE assignment_runs SET gateway='previous'");
    let probes=0;
    const recover=()=>resumeGoals(db,'owner',()=>{},async text=>{messages.push(text);return 'telegram:8'},
      new AbortController().signal,{budget:async()=>{probes++;return {ready:false}}});
    await Promise.all([recover(),recover()]);
    assert.equal(probes,0);
    assert.equal(messages.length,1);
    assert.doesNotMatch(messages[0],/api_key|private/);
    assert.equal(discoverProgress(db,'owner',id)[0].attached,false);
  }
});
test('recovery accepts a linked merged correction only for the same failed step', async t=>{
  for (const related of [true,false]) {
    const {db}=fixture(t), key=JSON.stringify(['owner','s','lost']);
    const id=beginProgress(db,'owner',key,'fix demo',undefined,true);
    const add=db.prepare(`INSERT INTO jobs(id,ref,owner,project,state,agent,task,files,edit,revision)
      VALUES(?,?,'owner','demo',?,'terra','fix demo','["one.md"]','{"tests":["one.test.mjs"]}','same')`);
    add.run('a','first','failed');
    add.run('b','second','merged');
    if (related) {
      add.run('c','third','merged');
      db.exec("INSERT INTO revisions VALUES('b','a','fix'),('c','b','followup')");
    }
    db.prepare('INSERT INTO assignment_jobs SELECT ?,id,ref,project FROM jobs ORDER BY rowid').run(id);
    db.exec("UPDATE assignment_runs SET gateway='previous'");
    let facts, sent=0;
    const ask=async(_,prompt)=>{
      facts=JSON.parse(prompt.split('\n').at(-1));
      return {state:'completed',text:JSON.stringify({approve:true,reason:'demo corrected in followup'})};
    };
    await resumeGoals(db,'owner',()=>{},async()=>{sent++;return 'telegram:7'},new AbortController().signal,
      {ask,budget:async()=>({ready:true})});
    assert.equal(facts.jobs[0].resolvedBy,related?'third':undefined);
    assert.equal(facts.jobs[1].retryOf,related?'first':undefined);
    assert.equal(sent,Number(related));
    assert.equal(discoverProgress(db,'owner').length,related?0:1);
  }
});

test('after a lost wait the verifier sees the full analysis and the actual wait target',async t=>{
  const {db}=fixture(t), key=JSON.stringify(['owner','s','lost']);
  const id=beginProgress(db,'owner',key,'Check delivery and duplicates',undefined,true);
  checklist(db,'owner',key,{criteria:['explain delivery']});
  db.exec("INSERT INTO jobs(id,ref,owner,project,state,agent) VALUES('job','abcd','owner','demo','running','terra')");
  db.prepare("INSERT INTO assignment_jobs VALUES(?,'job','abcd','demo')").run(id);
  assert.equal(finishGoal(db,'owner',key).next,'wait');
  for (const ref of ['','unrelated','abcd','abcd']) recordWait(db,'owner',key,ref);
  db.prepare("UPDATE jobs SET state='completed',result=?,revision=?").run('proof '.repeat(200)+'uncertain prevents duplicates','a'.repeat(40));
  db.exec("UPDATE assignment_runs SET gateway='previous'");
  let facts;
  const ask=async(_,prompt)=>{
    facts=JSON.parse(prompt.split('\n').at(-1));
    return {state:'completed',text:JSON.stringify({approve:true,proof:[[1,'job:abcd','uncertain prevents duplicates']],reason:'uncertain prevents duplicates'})};
  };
  await resumeGoals(db,'owner',()=>{},async()=> 'telegram:7',new AbortController().signal,{ask,budget:async()=>({ready:true})});
  assert.match(facts.jobs[0].result,/uncertain prevents duplicates/);
  assert.equal(facts.jobs[0].revision,'a'.repeat(40));
  assert.equal(facts.endReturnedWait,true);
  assert.deepEqual(facts.waitRefs,['abcd']);
  assert.equal(discoverProgress(db,'owner').length,0);
});
test('a positive review cannot substitute evidence for a missing direct step',async t=>{
  const {db,messages}=fixture(t), key=JSON.stringify(['owner','s','lost']);
  beginProgress(db,'owner',key,'Read both files',undefined,true);
  checklist(db,'owner',key,{criteria:['one','two'],item:1,outcome:'done',evidence:'one.txt: 200 bytes'});
  db.exec("UPDATE assignment_runs SET gateway='previous'");
  const ask=async()=>({state:'completed',text:JSON.stringify({approve:true,reason:'one.txt: 200 bytes'})});
  await resumeGoals(db,'owner',()=>{},async text=>messages.push(text),new AbortController().signal,{ask,budget:async()=>({ready:true})});
  assert.equal(messages.length,0);
  assert.equal(discoverProgress(db,'owner')[0].items[1].outcome,'pending');
  checklist(db,'owner',key,{item:2,outcome:'done',evidence:'two.txt: 300 bytes'});
  assert.equal(finishGoal(db,'owner',key).next,'continue');
  db.exec('UPDATE assignment_runs SET due=0');
  let prompt;
  await resumeGoals(db,'owner',()=>{},async()=> 'telegram:7',new AbortController().signal,{
    budget:async()=>({ready:true}),ask:async(_,text)=>{prompt=text;return {state:'completed',text:JSON.stringify({approve:true,reason:'one.txt: 200 bytes, two.txt: 300 bytes'})}}});
  assert.doesNotMatch(prompt,/Сверить исходную цель/);
  assert.match(prompt,/two.txt: 300 bytes/);
  assert.equal(discoverProgress(db,'owner').length,0);
});
test('a premature negative verdict gets one recheck without replaying work',async t=>{
  const {db,advance,settle,recover,ack,messages,starts}=dialog(t);
  await advance();await advance();await advance();settle();
  await recover(()=>({state:'completed',text:JSON.stringify({approve:false,reason:'Пока выполнен только первый шаг.'})}));
  assert.equal(messages.length,0);
  assert.equal(db.prepare('SELECT state FROM assignment_runs').get().state,'waiting');
  db.exec('UPDATE assignment_runs SET due=0');
  await recover(ack);
  assert.equal(messages.length,1);
  assert.deepEqual(starts,['start','start']);
  assert.equal(discoverProgress(db,'owner').length,0);
});
test('a direct goal cannot request continue, and its final receipt stays tied to the run',t=>{
  const {db,config}=fixture(t), owner='owner', ctx={sessionKey:'s',runId:'direct',channelId:'telegram'};
  const key=JSON.stringify([owner,ctx.sessionKey,ctx.runId]), hooks={};
  registerConsent({on:(n,fn)=>hooks[n]=fn},()=>openJobs(join(config.workspace,'state')));
  beginProgress(db,owner,key,'two files',undefined,true);
  checklist(db,owner,key,{criteria:['one']});
  for (const q of ['Хотите, чтобы я продолжил?', 'Делаем дальше?', 'Should I proceed?', 'продолжить?', 'Можно продолжать работу?', 'Готов первый шаг. Продолжить?', 'Какой файл? И какую ветку?', 'Should I continue?', 'Step completed. Continue?']) {
    checklist(db,owner,key,{item:1,outcome:'blocked',evidence:'Пробовал: один файл; Нужен владелец: '+q});
    assert.equal(finishGoal(db,owner,key).next,'continue');
  }
  checklist(db,owner,key,{item:1,outcome:'done',evidence:'one.txt saved'});
  const review=finishGoal(db,owner,key);
  assert.match(review.item.title,/two files/);
  checklist(db,owner,key,{item:review.item.item,outcome:'done',evidence:'one.txt and two.txt checked'});
  assert.equal(finishGoal(db,owner,key).closed,true);
  const view=()=>recoveryStatus(db,owner)[0];
  assert.equal(view().resultStatus,'verified');
  assert.equal(view().deliveryStatus,'pending');
  const content='Результат 42';
  assert.equal(hooks.reply_payload_sending({kind:'final',payload:{text:content}},ctx),undefined);
  registerConsent({on:(n,fn)=>hooks[n]=fn},()=>openJobs(join(config.workspace,'state')));
  hooks.message_sent({success:true,messageId:1},{...ctx,runId:'unrelated'});
  const telegram={sessionKey:ctx.sessionKey,channelId:'telegram'};
  hooks.message_sent({success:true,messageId:1,content:'другая задача'},telegram);
  hooks.message_sent({success:true,messageId:1,content},{...telegram,sessionKey:'other'});
  assert.equal(db.prepare('SELECT receipt FROM assignment_runs').get().receipt,null);
  hooks.message_sent({success:true,messageId:2,content},telegram);
  assert.equal(db.prepare('SELECT receipt FROM assignment_runs').get().receipt,'telegram:2');
  assert.equal(view().deliveryStatus,'confirmed');
  assert.equal(view().resultStatus,'verified');
});

test('only an exact streamed answer for this closed run can get a Telegram receipt',t=>{
  const {db,config}=fixture(t), owner='owner', ctx={sessionKey:'s',runId:'r',channelId:'telegram'};
  const key=JSON.stringify([owner,ctx.sessionKey,ctx.runId]), hooks={};
  registerConsent({on:(n,fn)=>hooks[n]=fn},()=>openJobs(join(config.workspace,'state')));
  beginProgress(db,owner,key,'Вычислить разницу',undefined,true,{criteria:['Сверить итог']});
  const answer='Проверил значения в обеих выгрузках. Разница 18 единиц.';
  const block=(text,extra={})=>hooks.reply_payload_sending({kind:'block',payload:{text}},{...ctx,...extra});
  assert.equal(block(answer).cancel,true);
  checklist(db,owner,key,{item:1,outcome:'done',evidence:'Два итога дают разность 18'});
  const review=finishGoal(db,owner,key);
  checklist(db,owner,key,{item:review.item.item,outcome:'done',evidence:'Значения сверены с обеими выгрузками'});
  assert.equal(finishGoal(db,owner,key,undefined,false,answer).closed,true);
  const read=()=>db.prepare('SELECT direct_ready,state,receipt FROM assignment_runs').get();
  const telegram={sessionKey:'s',channelId:'telegram'};
  const ack=(id,change={},where=telegram)=>hooks.message_sent({success:true,messageId:id,content:answer,...change},where);
  block(answer.slice(0,20)); block(answer,{runId:'wrong'}); block(answer,{sessionKey:'other'});
  block(answer,{runId:undefined});
  ack(1);
  assert.equal(read().direct_ready,1);
  assert.equal(read().receipt,null);
  block(answer);
  assert.equal(read().state,'sending');
  ack(2,{success:false});ack(3,{content:'Другая строка'});ack(4,{},{...telegram,sessionKey:'other'});
  assert.equal(read().receipt,null);
  ack(5);
  assert.equal(read().state,'sent');
  block(answer);ack(6);
  assert.equal(read().receipt,'telegram:5');
});
test('an exact private final handoff keeps the checked wording if a rewrite drops mandatory text',t=>{
  const {db,config}=fixture(t), owner='owner', hooks={};
  let allowed=true;
  const identify=(_,channel,sender)=>['telegram','vk'].includes(channel) && sender==='7'?owner:null;
  registerConsent({on:(n,fn)=>hooks[n]=fn,runtime:{config:{current:()=>({})}}},()=>openJobs(join(config.workspace,'state')),
    identify,()=>allowed,()=>false);
  const answer='Резерв-723. Оба файла проверены.',short='Оба файла проверены.';
  for (const kind of ['telegram','vk','unchanged','not-owner','denied','media','other-run','group','account','unknown-target','other-recipient','unconfirmed','replaced']) {
    const ctx={sessionKey:kind,runId:'direct',channelId:kind==='vk'?'vk':'telegram',senderId:'7',conversationId:'7'};
    const key=JSON.stringify([owner,ctx.sessionKey,ctx.runId]);
    beginProgress(db,owner,key,'Сравни файлы',undefined,true,{criteria:['Проверить файлы','В ответе укажи метку "Резерв-723"']});
    for(const item of [1,2]) checklist(db,owner,key,{item,outcome:'done',evidence:item===1?'Файлы совпали':'Резерв-723'});
    const {item}=finishGoal(db,owner,key);
    checklist(db,owner,key,{item:item.item,outcome:'done',evidence:'Проверены оба условия'});
    assert.ok(finishGoal(db,owner,key,undefined,false,answer).closed);
    const payload={text:kind==='unchanged'?'Готово. '+answer:short};
    if(kind==='not-owner')ctx.senderId='8';
    if(kind==='group')ctx.isGroup=true;
    if(kind==='account')ctx.accountId='other';
    if(kind==='other-run')ctx.runId='unrelated';
    if(kind==='unknown-target')ctx.conversationId='8';
    if(kind==='media')payload.mediaUrl='image';
    if(kind==='unconfirmed')ctx.senderId=undefined;
    if(kind==='replaced')db.prepare('UPDATE assignment_runs SET direct_ready=NULL WHERE binding=?').run(key);
    allowed=kind!=='denied';
    const result=hooks.reply_payload_sending({kind:'final',payload,to:kind==='other-recipient'?'8':'7'},ctx);
    if(!['telegram','vk'].includes(kind)) { assert.equal(result,undefined,kind); continue; }
    assert.equal(result?.payload.text,answer);
    const receipt=()=>db.prepare('SELECT receipt FROM assignment_runs WHERE binding=?').get(key).receipt;
    hooks.message_sent({success:true,messageId:8,content:short},ctx);
    assert.equal(receipt(),null);
    hooks.message_sent({success:true,messageId:9,content:answer},ctx);
    assert.equal(receipt(),kind+':9');
  }
});
test('only the final model text for this private owner can confirm a reworded streamed reply',t=>{
  const {db,config}=fixture(t), owner='owner', hooks={}, turns=new Map();
  const identify=(_,channel,id)=>channel==='telegram' && id==='7'?owner:null;
  const open=()=>openJobs(join(config.workspace,'state'));
  registerConsent({on:(n,fn)=>hooks[n]=fn,runtime:{config:{current:()=>({})}}},open,identify,
    ()=>true,()=>false,undefined,undefined,ctx=>turns.get(ctx.runId));
  const answer='Сверил обе выгрузки. Разница 18 единиц. Итог-723.';
  for (const kind of ['confirmed','missing','lost','question','late']) {
    const ctx={sessionKey:'s',runId:kind,trigger:'user',senderId:'7',channel:'telegram',channelId:'telegram',conversationId:'7'};
    const key=JSON.stringify([owner,ctx.sessionKey,kind]);
    const question=kind==='question'?'Какую из двух выгрузок использовать?':null;
    const text=question?'Какую выгрузку взять за основу?':'**Проверено** · '+kind+'. Разница 18 единиц.'+(kind==='missing'?'':' Итог-723.');
    turns.set(kind,{owner,key,registered:true});
    const id=beginProgress(db,owner,key,'В ответе укажи метку "Итог-723"',undefined,true,{criteria:['Сверить итог']});
    if (question) {
      checklist(db,owner,key,{item:1,outcome:'blocked',evidence:'Пробовал: сверить выгрузки; Нужен владелец: '+question});
      assert.equal(finishGoal(db,owner,key).next,'blocked');
    } else {
      checklist(db,owner,key,{item:1,outcome:'done',evidence:'Сверены выгрузки, разность 18'});
      const review=finishGoal(db,owner,key);
      checklist(db,owner,key,{item:review.item.item,outcome:'done',evidence:'Разница пересчитана, метка Итог-723'});
      assert.equal(finishGoal(db,owner,key,undefined,false,answer).closed,true);
    }
    const read=()=>db.prepare('SELECT state,direct_ready,receipt FROM assignment_runs WHERE binding=?').get(key);
    const finalize=(candidate,extra={},where=ctx)=>hooks.before_agent_finalize({lastAssistantMessage:candidate,...extra},where);
    const block=(value,data={},extra={},where=ctx)=>hooks.reply_payload_sending({kind:'block',payload:{text:value,...data},...extra},where);
    const ack=(value,extra={})=>hooks.message_sent({success:true,messageId:8,content:value,to:'7',...extra},{sessionKey:'s',channelId:'telegram'});
    block(text);
    finalize(text,{runId:'other'}); block(text);
    finalize(text,{}, {...ctx,trigger:'heartbeat'}); block(text);
    finalize(text); finalize('Другой ответ'); block(text);
    finalize(text);
    block(text.slice(0,20)); block(text,{mediaUrl:'video'}); block(text,{isStatusNotice:true}); block(text,{}, {to:'8'});
    block(text,{}, {},{...ctx,accountId:'other'}); block(text,{}, {},{...ctx,isGroup:true});
    block(text,{}, {},{...ctx,conversationId:'8'}); block(text,{}, {},{...ctx,runId:'foreign'});
    ack(text);
    assert.equal(read().direct_ready,1,kind);
    assert.equal(read().receipt,null,kind);
    const reply=block(text);
    const sent=kind==='missing'?answer:text;
    assert.equal(reply?.payload.text??text,sent);
    assert.equal(read().state,'sending',kind);
    assert.equal(read().direct_ready,null);
    ack(sent,{success:false}); ack(sent,{to:'8'}); ack(sent.slice(0,20)); ack(sent,{runId:'other'}); ack(sent,{messageId:0});
    assert.equal(read().receipt,null);
    db.prepare("UPDATE assignment_runs SET gateway='prior' WHERE binding=?").run(key);
    assert.equal(claimUnsent(db,owner),undefined);
    assert.equal(savedAnswer(db,owner,id).answer,question??answer);
    if (kind==='lost') continue;
    if (kind==='late') registerConsent({on:(n,fn)=>{if(n==='message_sent')hooks[n]=fn},runtime:{config:{current:()=>({})}}},open,identify);
    ack(sent);
    assert.equal(read().receipt,'telegram:8',kind);
    if (question) assert.equal(recoveryStatus(db,owner).find(row=>row.assignment===id)?.resultStatus,'question');
    assert.equal(claimUnsent(db,owner),undefined);
  }
});

test('identical answers need a run ID when the Telegram session alone is ambiguous',t=>{
  const {db,config}=fixture(t), hooks={}, ctx={sessionKey:'s',channelId:'telegram'};
  registerConsent({on:(n,fn)=>hooks[n]=fn},()=>openJobs(join(config.workspace,'state')));
  const content='Проверены оба файла';
  for (const runId of ['first','second']) {
    const key=JSON.stringify(['owner','s',runId]);
    beginProgress(db,'owner',key,runId,undefined,true);
    db.prepare("UPDATE assignment_runs SET state='complete' WHERE binding=?").run(key);
    hooks.reply_payload_sending({kind:'final',payload:{text:content}},{...ctx,runId});
  }
  const event={success:true,messageId:8,content};
  hooks.message_sent(event,ctx);
  assert.equal(db.prepare('SELECT count(receipt) n FROM assignment_runs').get().n,0);
  hooks.message_sent(event,{...ctx,runId:'second'});
  assert.equal(db.prepare('SELECT count(receipt) n FROM assignment_runs').get().n,1);
});

function interruptedTest(t,{fail=false,compare=false,goal='Проверить тест и сообщить результат.'}={}) {
  const f=fixture(t), {action,config,db,git}=f;
  action('localResume');
  const tests=['one.test.mjs'];
  writeFileSync(join(config.workspace,tests[0]),"import test from 'node:test';\ntest('isolated case',()=>{"+(fail?"throw Error('failed')":"")+"});\n");
  git('add',...tests);
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','checks');
  const key=JSON.stringify(['owner','s','prior']);
  const initial=`
    import {openJobs} from './jobs.mjs';
    import {beginProgress,checklist} from './assignment.mjs';
    import {checkpointTest,inspectionCheckpoint} from './local-run.mjs';
    import {grantPilot} from './host-access.mjs';
    const {config,key,tests,goal,compare}=JSON.parse(process.argv[1]);
    config.reviewedProjects=new Set(['demo']);
    const db=openJobs(config.workspace+'/state');
    grantPilot(db,'owner',2,{project:'demo',settings:config.projects.demo});
    const pin=checkpointTest(db,config,'owner',{project:'demo',tests});
    const criteria=['Проверить one.test.mjs'];
    if (compare) criteria.push('Содержимое документа');
    const inspection=compare ? await inspectionCheckpoint(db,config,'owner',{project:'demo',files:['one.md']}) : pin;
    beginProgress(db,'owner',key,goal,undefined,true,{criteria,inspection});
    checklist(db,'owner',key,{item:1,outcome:'pending',testRequired:true,project:'demo',tests},
      undefined,undefined,pin);
    db.close();
  `;
  execFileSync(process.execPath,['--input-type=module','-e',initial,JSON.stringify({config,key,tests,goal,compare})],{cwd:new URL('.',import.meta.url)});
  const receipts=()=>db.prepare('SELECT * FROM assignment_test_receipts').all();
  const wake=(extra={},deliver=null,guard=()=>true)=>resumeGoals(db,'owner',guard,deliver,new AbortController().signal,
    {config,allowPlan:true,budget:async()=>({ready:true}),ask:assert.fail,...extra});
  return {...f,key,receipts,wake};
}
const pinnedTest={skip:process.platform!=='linux'||process.getuid()===0||!existsSync('/usr/bin/bwrap')};
test('after process loss the pending test runs once in isolation even without a delivery window',pinnedTest,async t=>{
  const {wake,db,receipts,git}=interruptedTest(t);
  await wake({allowPlan:false});
  assert.equal(receipts().length,0);
  await Promise.all([wake(),wake()]);
  await wake();
  assert.equal(receipts().length,1,JSON.stringify(db.prepare('SELECT action,outcome FROM host_audit').all()));
  const [receipt]=receipts();
  assert.equal(receipt.passed,1);
  assert.equal(receipt.revision,git('rev-parse','HEAD'));
  const [item]=discoverProgress(db,'owner')[0].items;
  assert.equal(item.testReceipt,receipt.id);
  assert.equal(item.outcome,'done');
  const sent=[];
  const deliver=async text=>{ sent.push(text);return 'telegram:7'; };
  const ask=async()=>({state:'completed',text:JSON.stringify({approve:true,proof:[],reason:'Тест one.test.mjs пройден в изолированной копии.'})});
  await wake({ask},deliver);await wake({ask},deliver);
  assert.equal(sent.length,1,JSON.stringify(db.prepare('SELECT state,attempts FROM assignment_runs').get()));
  assert.equal(discoverProgress(db,'owner').length,0);
  assert.equal(receipts().length,1);
  assert.equal(git('status','--porcelain','--untracked-files=no'),'');
});
test('a second process loss between host success and checklist commit recovers once',pinnedTest, async t=>{
  const {db,wake,config,receipts}=interruptedTest(t);
  const child=`
    import {openJobs} from './jobs.mjs';
    import {resumeGoals} from './autonomy.mjs';
    const config=JSON.parse(process.argv[1]);
    config.reviewedProjects=new Set(['demo']);
    const db=openJobs(config.workspace+'/state');
    const guard=()=>{
      if(db.prepare("SELECT 1 FROM assignment_test_receipts WHERE passed=1").get()) process.exit(79);
      return true;
    };
    await resumeGoals(db,'owner',guard,null,new AbortController().signal,{config,allowPlan:true});
  `;
  assert.throws(()=>execFileSync(process.execPath,['--input-type=module','-e',child,JSON.stringify(config)],
    {cwd:new URL('.',import.meta.url),timeout:30000}),{status:79});
  const read=()=>db.prepare("SELECT state,due,pending_tests FROM assignment_runs").get();
  assert.equal(read().state,'checking');
  assert.ok(read().due>Date.now());
  assert.equal(JSON.parse(read().pending_tests)[1].claimed,true);
  assert.equal(discoverProgress(db,'owner')[0].items[0].outcome,'pending');
  await Promise.all([wake(),wake()]);
  const item=discoverProgress(db,'owner')[0].items[0];
  assert.equal(item.outcome,'done');
  assert.equal(item.testReceipt,receipts()[0].id);
  assert.equal(read().pending_tests,'{}');
  assert.equal(receipts().length,1);
  assert.equal(db.prepare("SELECT count(*) n FROM host_audit WHERE action='hostTests' AND outcome='started'").get().n,1);
});

test('a claimed test without a receipt cannot be dispatched again',pinnedTest,async t=>{
  const {db,wake,receipts}=interruptedTest(t);
  db.exec(`UPDATE assignment_runs SET state='checking',pending_tests=json_set(pending_tests,'$."1".claimed',json('true'))`);
  await wake();await wake();
  assert.equal(receipts().length,0);
  assert.equal(discoverProgress(db,'owner')[0].items[0].outcome,'pending');
  assert.equal(db.prepare("SELECT count(*) n FROM host_audit WHERE action='hostTests' AND outcome='started'").get().n,0);
});

test('a saved claim with no test receipt needs reconciliation, not a verifier or a dispatch',pinnedTest,async t=>{
  const {db,wake,receipts,messages}=interruptedTest(t);
  db.exec(`UPDATE assignment_runs SET state='checking',pending_tests=json_set(pending_tests,'$."1".claimed',json('true'))`);
  let probes=0;
  const deliver=async text=>{messages.push(text);return 'telegram:test'};
  const tick=()=>wake({budget:async()=>{probes++;return {ready:false}}},deliver);
  await tick();await tick();
  assert.equal(probes,0);
  assert.equal(receipts().length,0);
  assert.equal(messages.length,1);
  assert.match(messages[0],/неизвестен исход теста/);
  assert.equal(recoveryStatus(db,'owner')[0].resultStatus,'unverified');
  const [goal]=discoverProgress(db,'owner');
  assert.equal(goal.attached,false);
  assert.equal(goal.uncertain,1);
  assert.throws(()=>beginProgress(db,'owner',JSON.stringify(['owner','s','again']),goal.goal,goal.id,true),/Unconfirmed test/);
  assert.equal(discoverProgress(db,'owner')[0].uncertain,1);
  db.prepare("INSERT INTO assignment_test_receipts(id,assignment,kind,project,inputs,revision,passed) VALUES('older',?,'hostTests','demo',?,'old',1)")
    .run(goal.id,JSON.stringify(['one.test.mjs']));
  assert.equal(discoverProgress(db,'owner')[0].uncertain,1,'a previous revision cannot settle the missing attempt');
  db.exec("UPDATE assignment_runs SET pending_tests='{'");
  assert.equal(discoverProgress(db,'owner')[0].uncertain,1,'a damaged record cannot disappear on recovery');
});

test('lost foreground turn links its exact passing test before verification with no second launch',pinnedTest, async t=>{
  const {wake,config,key,db,receipts}=interruptedTest(t);
  const {pilotAction}=await import('./host-access.mjs');
  const result=await pilotAction(db,'owner','hostTests',()=>{},new AbortController().signal,
    {project:'demo',settings:config.projects.demo,tests:['one.test.mjs'],progressKey:key});
  assert.equal(result.passed,true);
  assert.equal(discoverProgress(db,'owner')[0].items[0].outcome,'pending');
  await wake({allowPlan:false});
  assert.equal(discoverProgress(db,'owner')[0].items[0].outcome,'pending');
  await Promise.all([wake(),wake()]);
  const item=discoverProgress(db,'owner')[0].items[0];
  assert.equal(item.testReceipt,result.operation);
  assert.equal(item.outcome,'done');
  assert.equal(receipts().length,1);
  assert.equal(db.prepare("SELECT count(*) n FROM host_audit WHERE action='hostTests' AND outcome='started'").get().n,1);
  const sent=[];
  const ask=async()=>({state:'completed',text:JSON.stringify({approve:true,proof:[],reason:'Тест one.test.mjs прошёл в изолированной копии.'})});
  const deliver=async text=>{ sent.push(text);return 'telegram:7'; };
  await Promise.all([wake({ask},deliver),wake({ask},deliver)]);
  await wake({},deliver);
  assert.equal(sent.length,1);assert.equal(receipts().length,1);
  assert.deepEqual(discoverProgress(db,'owner'),[]);
});

test('wrong revision, changed access, failed or wider test receipts never complete a pinned test',pinnedTest,async t=>{
  for (const change of ['revision','failed','wide','generation','revoked']) {
    const {db,key,git,wake,receipts,action}=interruptedTest(t);
    const id=discoverProgress(db,'owner')[0].id;
    const inputs=change==='wide'?['one.test.mjs','more.test.mjs']:['one.test.mjs'];
    db.prepare("INSERT INTO assignment_test_receipts(id,assignment,kind,project,inputs,revision,passed) VALUES('prior',?,'hostTests','demo',?,?,?)")
      .run(id,JSON.stringify(inputs),change==='revision'?'0'.repeat(40):git('rev-parse','HEAD'),Number(change!=='failed'));
    if (change==='generation') { action('localPause');action('localResume'); }
    await wake({},null,p=>!p || change!=='revoked');
    const item=discoverProgress(db,'owner')[0].items[0];
    assert.equal(item.outcome,'pending',change);assert.equal(item.testReceipt,undefined,change);
    assert.equal(receipts().length,1);
    assert.equal(db.prepare("SELECT count(*) n FROM host_audit WHERE action='hostTests' AND outcome='started'").get().n,0);
  }
});

test('a pause holds only the boundary between checks, survives reopening and never resets the saved test or quota',pinnedTest,async t=>{
  const {checkpointControl,changeCheckpoint}=await import('./assignment.mjs');
  const {openJobs}=await import('./jobs.mjs');
  const {wake,key,db,receipts,config}=interruptedTest(t);
  const due=Date.now()+180000;
  db.prepare("UPDATE assignment_runs SET state='waiting',delay_reason='quota_reserve',due=?").run(due);
  const row=()=>db.prepare('SELECT * FROM assignment_runs').get();
  const {assignment:id,pending_tests}=row();
  const hold=checkpointControl(db,'owner','s',id).args;
  const set=(handle,args,guard=()=>true)=>changeCheckpoint(handle,'owner','s',id,args,guard);
  assert.equal(set(db,hold,()=>false),false);
  assert.equal(set(db,hold),true);
  assert.equal(set(db,hold),false);
  const other=openJobs(config.workspace+'/state');
  try {
    assert.equal(recoveryStatus(other,'owner')[0].state,'held');
    const play=checkpointControl(other,'owner','s',id).args;
    for (const binding of [key,JSON.stringify(['owner','s','new'])])
      assert.throws(()=>beginProgress(other,'owner',binding,discoverProgress(other,'owner',id)[0].goal,id,true));
    assert.equal(set(other,play),true);
    assert.equal(set(other,hold),false);
    assert.equal(row().pending_tests,pending_tests);
    assert.equal(row().due,due);
    await wake();
    assert.equal(receipts().length,0);
    const stale=checkpointControl(other,'owner','s',id).args;
    db.exec("UPDATE assignment_runs SET due=0,delay_reason=NULL");
    assert.equal(set(other,stale),false);
    assert.equal(set(other,checkpointControl(other,'owner','s',id).args),true);
    await Promise.all([wake(),wake()]);
    assert.equal(receipts().length,0);
    assert.equal(row().attempts,0);
    assert.equal(set(other,checkpointControl(other,'owner','s',id).args),true);
    await Promise.all([wake(),wake()]);
    assert.equal(receipts().length,1);
    assert.equal(receipts()[0].passed,1);
    assert.equal(set(other,play),false);
  } finally { other.close(); }
});

test('only a dead verifier can release a future check, never a quota wait or send',pinnedTest,async t=>{
  const {gateway}=await import('./assignment.mjs');
  for(const kind of ['dead','active','legacy','quota','send','foreign send']) {
    const {wake,db,receipts}=interruptedTest(t);
    const prior=db.prepare('SELECT gateway FROM assignment_runs').get().gateway;
    assert.match(prior,/^linux:/);
    const state=kind==='quota'?'waiting':kind.includes('send')?'sending':'checking';
    const due=Date.now()+180000;
    db.prepare('UPDATE assignment_runs SET state=?,gateway=?,due=?,delay_reason=?')
      .run(state,kind==='legacy'?'gateway-legacy':kind==='active'?gateway:prior,due,kind==='quota'?'quota_reserve':null);
    if(kind==='foreign send') db.exec("UPDATE assignment_progress SET owner='other'");
    await Promise.all([wake(),wake()]);
    const r=db.prepare('SELECT state,receipt FROM assignment_runs').get();
    assert.equal(r.state,kind==='dead'?'waiting':kind==='send'?'uncertain':state,kind);
    assert.equal(r.receipt,null);
    assert.equal(receipts().length,kind==='dead'?1:0,kind);
    if(kind==='dead')assert.equal(receipts()[0].passed,1);
  }
});

test('an unfinished reply instruction survives a restart without holding or repeating an authorized test',pinnedTest,async t=>{
  const {wake,key,db,receipts}=interruptedTest(t);
  checklist(db,'owner',key,{criteria:['Уточнение. В том же итоге обязательно назови вторую метку Берёза-914. Уже пройденные тесты не запускай повторно.']});
  const sent=[];
  const deliver=async text=>{ sent.push(text);return 'telegram:6'; };
  const approve=reason=>async(_agent,prompt)=>{
    assert.match(prompt,/Берёза-914/);
    return {state:'completed',text:JSON.stringify({approve:true,proof:[],reason})};
  };
  await wake({allowPlan:false});
  assert.equal(receipts().length,0);
  await Promise.all([wake(),wake()]);
  assert.deepEqual(receipts().map(x=>x.passed),[1]);
  await wake({ask:approve('Один тест пройден. Берёза-9140.')},deliver);
  assert.deepEqual(sent,[],'a partial match must not close the goal');
  assert.equal(discoverProgress(db,'owner')[0].items[1].outcome,'pending');
  db.exec('UPDATE assignment_runs SET due=0');
  await wake({ask:approve('Берёза-914. Пройден один тест в изоляции.')},deliver);
  await wake({},deliver);
  assert.equal(sent.length,1,JSON.stringify(db.prepare('SELECT state,attempts FROM assignment_runs').get()));
  assert.match(sent[0],/Берёза-914\./u);
  assert.equal(discoverProgress(db,'owner').length,0);
  assert.equal(receipts().length,1);
});
test('a restart validates the original task label and a later reply requirement against the same answer',pinnedTest,async t=>{
  const goal='Проверь тест. Метка Ветка-205. Не меняй исходники.';
  const {wake,key,db,receipts}=interruptedTest(t,{goal});
  assert.equal(amendGoal(db,'owner',key,'Уточнение к Ветка-205. В ответе укажи фразу «План принят».'),true);
  const sent=[],prompts=[];
  const deliver=async text=>{sent.push(text);return 'telegram:4';};
  const approve=reason=>async(_,prompt)=>{
    prompts.push(prompt);
    return {state:'completed',text:JSON.stringify({approve:true,proof:[],reason})};
  };
  await wake();
  assert.deepEqual(receipts().map(x=>x.passed),[1]);
  await wake({ask:approve('План принят. Один тест пройден.')},deliver);
  assert.deepEqual(sent,[],'an amendment cannot replace the original task label');
  assert.equal(discoverProgress(db,'owner').length,1);
  assert.ok(prompts[0].includes('"includeInReply":["Ветка-205","План принят"]'));
  assert.ok(prompts[0].includes('пустой массив proof'));
  assert.doesNotMatch(prompts[0],/дословная цитата|тройка/u);
  db.exec('UPDATE assignment_runs SET due=0');
  await wake({ask:approve('План принят. Ветка-205. Один тест пройден.')},deliver);
  await wake({},deliver);
  assert.equal(sent.length,1);
  assert.match(sent[0],/План принят\. Ветка-205\./u);
  assert.equal(discoverProgress(db,'owner').length,0);
  assert.equal(receipts().length,1);
  const missing=(goal,answer='')=>missingReplyText({goal,items:[]},answer);
  assert.equal(missing('Проверь. Метка задачи: Файл-57.','Файл-578'), 'Файл-57');
  assert.equal(missing('В ответе укажи фразу «Сверка проведена». Ничего не применяй.'),'Сверка проведена');
  for(const text of ['Есть метка Ветка-205.', 'Метка Ветка-205 отсутствует.', 'Смени метку Ветка-205.', 'Метка Ветка-205?', 'Найди «Метка Ветка-205».', 'Уточнение к Ветка-205. Проверь оба задания.'])
    assert.equal(missing(text),undefined,text);
});

test('recovery waits for the original grant before consuming a saved test',pinnedTest,async t=>{
  const {wake,db,receipts}=interruptedTest(t,{fail:true});
  const grant=()=>db.prepare('SELECT * FROM host_pilot').get();
  const original=grant();
  let now=original.issued-40;
  t.mock.method(Date,'now',()=>now);
  const a=wake(), b=wake();
  assert.ok(JSON.parse(db.prepare('SELECT pending_tests FROM assignment_runs').get().pending_tests)[1]);
  assert.equal(db.prepare("SELECT count(*) n FROM host_audit WHERE action='hostTests'").get().n,0);
  now=original.issued;
  await Promise.all([a,b]);
  await wake();
  assert.deepEqual(grant(),original);
  assert.deepEqual(receipts().map(r=>r.passed),[0]);
  assert.equal(db.prepare("SELECT count(*) n FROM host_audit WHERE action='hostTests' AND outcome='started'").get().n,1);
});
test('a clock correction during an isolated check preserves its one result but cannot mask revocation',pinnedTest,async t=>{
  for (const change of ['same','replace','revoke']) {
    const {wake,db,receipts}=interruptedTest(t,{fail:true});
    const {issued}=db.prepare('SELECT issued FROM host_pilot').get();
    let now=issued, correcting=false;
    const time=t.mock.method(Date,'now',()=>{
      if (now<issued && !correcting) {
        correcting=true;
        queueMicrotask(()=>{
          if (change==='replace') db.exec("UPDATE host_pilot SET token='replacement'");
          if (change==='revoke') db.exec('DELETE FROM host_pilot');
          now=issued;
        });
      }
      return now;
    });
    const running=wake();
    assert.equal(db.prepare("SELECT count(*) n FROM host_audit WHERE action='hostTests' AND outcome='started'").get().n,1);
    now=issued-60;
    await running;
    assert.ok(correcting);
    await wake();
    time.mock.restore();
    // After dispatch the attempt remains visible. A changed grant can never settle it.
    assert.deepEqual(receipts().map(r=>r.passed),change==='same'?[0]:[null],change);
    assert.equal(discoverProgress(db,'owner')[0].uncertain,change==='same'?0:1);
    assert.equal(db.prepare("SELECT count(*) n FROM host_audit WHERE action='hostTests' AND outcome='started'").get().n,1);
  }
});
test('a changed grant or an excessive clock step cannot start a saved check',pinnedTest,async t=>{
  const {wake,db,receipts}=interruptedTest(t);
  const {issued}=db.prepare('SELECT issued FROM host_pilot').get();
  let now=issued-2100;
  t.mock.method(Date,'now',()=>now);
  await wake();
  assert.ok(JSON.parse(db.prepare('SELECT pending_tests FROM assignment_runs').get().pending_tests)[1]);
  now=issued-50;
  const waiting=wake();
  db.exec("UPDATE host_pilot SET token='replacement'");
  now=issued;
  await waiting;
  assert.ok(JSON.parse(db.prepare('SELECT pending_tests FROM assignment_runs').get().pending_tests)[1]);
  assert.equal(receipts().length,0);
  assert.equal(db.prepare("SELECT count(*) n FROM host_audit WHERE action='hostTests' AND outcome='started'").get().n,0);
});
test('an interrupted foreground test is recorded before dispatch and recovery never replays it',pinnedTest,async t=>{
  const {wake,config,key,db,receipts}=interruptedTest(t);
  const {pilotAction}=await import('./host-access.mjs');
  const abort=new AbortController();
  // A revoked handoff between execution and result storage has no trustworthy outcome.
  const request={project:'demo',settings:config.projects.demo,tests:['one.test.mjs'],progressKey:key};
  const run=signal=>pilotAction(db,'owner','hostTests',()=>{
    if (signal && receipts().length) abort.abort();
  },signal,request);
  await assert.rejects(run(abort.signal),/incomplete/);
  assert.equal(receipts().length,1);
  assert.equal(receipts()[0].passed,null);
  assert.match(receipts()[0].revision,/^[a-f0-9]{40}$/);
  const [progress]=discoverProgress(db,'owner');
  assert.equal(progress.testReceipts[0].state,'unverified');
  assert.equal(progress.uncertain,1);
  await assert.rejects(run(),/incomplete/);
  await Promise.all([wake(),wake()]);
  assert.equal(receipts().length,1);
  const sent=[];
  const deliver=async text=>{sent.push(text);return 'telegram:18';};
  await wake({},deliver);
  await wake({},deliver);
  assert.equal(sent.length,1);
  assert.match(sent[0],/неизвестен исход теста/);
  assert.doesNotMatch(sent[0],/one\.test|\/tmp\//);
  assert.equal(recoveryStatus(db,'owner')[0].resultStatus,'unverified');
});

test('a pinned test and a file comparison survive the same interruption and produce one proven answer',pinnedTest,async t=>{
  const goal='Сравни материалы и запусти one.test.mjs. В ответе укажи метку «Март-208».';
  const {wake,db,tick,receipts,git,starts}=interruptedTest(t,{goal,compare:true});
  const id=discoverProgress(db,'owner')[0].id, sent=[];
  const deliver=async text=>{sent.push(text);return 'telegram:17';};
  await wake({allowPlan:false});
  assert.equal(receipts().length,0);
  await Promise.all([wake(),wake()]);
  assert.deepEqual(receipts().map(r=>r.passed),[1]);
  assert.equal(receipts()[0].revision,git('rev-parse','HEAD'));
  assert.equal(discoverProgress(db,'owner')[0].items[0].testReceipt,receipts()[0].id);
  await Promise.all([wake(),wake()]);
  assert.equal(db.prepare('SELECT count(*) n FROM local_work').get().n,1);
  const opts={allowPlan:true,allowWork:false,probe:undefined};
  await tick(opts,null);
  const row=db.prepare('SELECT * FROM jobs').get();
  assert.ok(row,JSON.stringify(db.prepare('SELECT phase, reason FROM local_work').all()));
  assert.equal(row.edit,null);
  assert.equal(row.revision,receipts()[0].revision);
  assert.match(row.task,/Содержимое документа/);
  assert.equal(starts.length,1);
  db.prepare("UPDATE jobs SET state='completed',result=? WHERE id=?").run('В документе одна строка со словом one.',row.id);
  await tick(opts,null);
  const ask=async (_,prompt)=>{
    const facts=JSON.parse(prompt.split('\n').at(-1));
    assert.equal(facts.testReceipts[0].state,'completed');
    assert.equal(facts.steps[0].state,'inspected');
    return {state:'completed',text:JSON.stringify({approve:true,reason:'Март-208. В документе одна строка со словом one. Пройден один тест.',
      proof:[[2,'step:1','одна строка со словом one']]})};
  };
  await Promise.all([wake({ask},deliver),wake({ask},deliver)]);
  await wake({},deliver);
  assert.equal(sent.length,1);
  assert.ok(sent[0].includes(id));
  assert.equal(receipts().length,1);
  assert.equal(recoveryStatus(db,'owner')[0].deliveryStatus,'confirmed');
  assert.equal(recoveryStatus(db,'owner')[0].resultStatus,'verified');
  assert.equal(discoverProgress(db,'owner').length,0);
  assert.equal(git('status','--porcelain','--untracked-files=no'),'');
});

test('mixed recovery needs the same read snapshot and the originally scoped checklist',pinnedTest,async t=>{
  for (const change of ['new work','new pin','foreign project','different revision','changed lease','changed scope','clear','blocked']) {
    const {wake,db,key,receipts}=interruptedTest(t,{compare:true});
    if (change==='new work') checklist(db,'owner',key,{criteria:['Исправить исходный файл']});
    if (change==='blocked') checklist(db,'owner',key,{item:2,outcome:'blocked',evidence:'Нужно уточнение'});
    const field={'new pin':'files','foreign project':'project','different revision':'revision','changed lease':'generation','changed scope':'scope'}[change];
    if (field) db.prepare('UPDATE assignment_runs SET inspection=json_set(inspection,?,?)').run('$.'+field,'different');
    if (change==='clear') db.exec('UPDATE assignment_runs SET inspection=NULL');
    await wake();
    assert.equal(receipts().length,0,change);
    assert.equal(db.prepare("SELECT count(*) n FROM host_audit WHERE action='hostTests' AND outcome='started'").get().n,0,change);
  }
});

test('failed automatic test is evidence of failure and is never rerun',pinnedTest,async t=>{
  const {wake,db,receipts}=interruptedTest(t,{fail:true});
  await wake();await wake();
  assert.equal(receipts().length,1,JSON.stringify(db.prepare('SELECT action,outcome FROM host_audit').all()));
  assert.equal(receipts()[0].passed,0);
  assert.equal(discoverProgress(db,'owner')[0].plans.length,0,'a failed required test must not turn into a source analysis');
  assert.equal(discoverProgress(db,'owner')[0].items[0].outcome,'pending');
});
test('recovery cannot run a saved check on changed inputs, a replacement lease, an uncertain command or a revoked project',pinnedTest,async t=>{
  for (const change of ['dirty','advance','replace','stop','scope','guard','uncertain','pending','mixed']) {
    const {wake,db,receipts,action,config,git,key}=interruptedTest(t);
    if (change==='dirty') writeFileSync(join(config.workspace,'one.test.mjs'),'changed');
    if (change==='advance') git('-c','user.name=Test','-c','user.email=test@example.org','commit','-q','--allow-empty','-m','advance');
    if (change==='replace') {
      const first=localState(db,'owner').generation;
      action('localPause');
      assert.ok(action('localResume').generation>first);
    }
    if (change==='stop') revoke(db);
    if (change==='scope') config.projects.demo.trustedBranch='other';
    if (change==='mixed') checklist(db,'owner',key,{criteria:['В ответе укажи метку Гамма-811 и замени исходный файл']});
    if (change==='pending') checklist(db,'owner',key,{criteria:['Ещё не законченная работа']});
    if (change==='uncertain') db.prepare(`INSERT INTO assignment_commands(id,assignment,binding,call,fingerprint)
      SELECT 'operation',assignment,binding,'call','never' FROM assignment_runs`).run();
    await wake({},null,p=>!p || change!=='guard');
    assert.equal(receipts().length,0,change);
    assert.equal(db.prepare("SELECT count(*) n FROM host_audit WHERE action='hostTests' AND outcome='started'").get().n,0,change);
  }
});

test('an interrupted signed-in read resumes from pinned files, even during quiet hours, and reports once',async t=>{
  const {config,git,db,action,tick,starts}=fixture(t), owner='owner', key=JSON.stringify([owner,'s','r']);
  const root=config.workspace;
  const files=['before.csv','after.csv'];
  writeFileSync(join(root,files[0]),'name\nred\nblue\n');
  writeFileSync(join(root,files[1]),'name\nred\nblue\ngreen\n');
  git('add',...files);
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','counts');
  action('localResume');
  const initial=`
    import {openJobs} from './jobs.mjs';
    import {beginProgress,checklist} from './assignment.mjs';
    import {inspectionCheckpoint} from './local-run.mjs';
    import {resumeGoals} from './autonomy.mjs';
    const {config,owner,key,files}=JSON.parse(process.argv[1]);
    config.reviewedProjects=new Set(['demo']);
    const db=openJobs(config.workspace+'/state');
    beginProgress(db,owner,key,'Сравнить две выгрузки и посчитать прирост.',undefined,true);
    const checkpoint=await inspectionCheckpoint(db,config,owner,{project:'demo',files});
    checklist(db,owner,key,{criteria:['Проверить выгрузки','Сравнить размеры','Посчитать прирост'],
      item:1,outcome:'done',evidence:'Два файла в текущей ревизии'},checkpoint);
    await resumeGoals(db,owner,()=>true,null,new AbortController().signal,{config,allowPlan:true});
    process.exit(0);
  `;
  execFileSync(process.execPath,['--input-type=module','-e',initial,JSON.stringify({config,owner,key,files})],{cwd:new URL('.',import.meta.url)});
  const {assignment:id,inspection}=db.prepare('SELECT assignment,inspection FROM assignment_runs').get();
  assert.equal(inspection.includes('blue'),false);
  // A new Node process reads the journal after the first turn was lost.
  const resume=`
    import {openJobs} from './jobs.mjs';
    import {resumeGoals} from './autonomy.mjs';
    const config=JSON.parse(process.argv[1]);
    config.reviewedProjects=new Set(['demo']);
    const db=openJobs(config.workspace+'/state');
    try {
      await resumeGoals(db,'owner',()=>true,null,new AbortController().signal,{config,allowPlan:true});
    } finally { db.close(); }
  `;
  const wake=()=>execFileSync(process.execPath,['--input-type=module','-e',resume,JSON.stringify(config)],{cwd:new URL('.',import.meta.url)});
  assert.equal(db.prepare('SELECT count(*) n FROM local_work').get().n,0);
  wake(); wake();
  assert.equal(db.prepare('SELECT count(*) n FROM local_work').get().n,1);
  assert.equal(db.prepare('SELECT inspection FROM assignment_runs').get().inspection,null);
  assert.equal(db.prepare('SELECT assignment FROM assignment_local_plans').get().assignment,id);
  const options={allowWork:false,allowPlan:true,probe:undefined};
  await tick(options,null);
  await tick(options,null);
  assert.deepEqual(starts,['start'],JSON.stringify(db.prepare('SELECT phase,reason FROM local_work').all()));
  const job=db.prepare('SELECT * FROM jobs').get();
  assert.equal(job.revision,git('rev-parse','HEAD'));
  assert.equal(job.edit,null);
  assert.equal(db.prepare('SELECT merge_allowed FROM direct_jobs').get().merge_allowed,0);
  assert.deepEqual(JSON.parse(job.files),files);
  assert.match(job.task,/Посчитать прирост/);
  const rows=files.map(f=>readAnalysisFile(root,job.revision,f).trim().split('\n').length-1);
  const result='Было '+rows[0]+', стало '+rows[1]+'. Прирост '+(rows[1]-rows[0])+' строка.';
  writeFileSync(join(root,files[1]),'dirty');
  db.prepare("UPDATE jobs SET state='completed',result=? WHERE id=?").run(result,job.id);
  await tick(options,null);
  const sent=[];
  const ask=async (_,prompt)=>{
    const facts=JSON.parse(prompt.split('\n').at(-1));
    assert.equal(facts.steps[0].state,'inspected');
    assert.equal(facts.steps[0].result,result);
    assert.equal(facts.steps[0].revision,job.revision);
    assert.deepEqual(facts.steps[0].files,files);
    assert.ok(facts.steps[0].sourceText.includes('name\nred\nblue\ngreen'));
    assert.ok(!facts.steps[0].sourceText.includes('dirty'));
    return {state:'completed',text:JSON.stringify({approve:true,reason:result,
      proof:[[2,'step:1','Было 2, стало 3'],[3,'step:1','Прирост 1 строка']]})};
  };
  const recover=()=>resumeGoals(db,owner,()=>true,async msg=>{sent.push(msg);return 'telegram:7'},new AbortController().signal,
    {config,allowPlan:true,budget:async()=>({ready:true}),ask});
  await Promise.all([recover(),recover()]);wake();await recover();
  assert.deepEqual(sent,['Атлас · '+id+'\n'+result]);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM assignment_runs').all()).includes('blue'));
  assert.equal(recoveryStatus(db,owner)[0].resultStatus,'verified');
  assert.equal(recoveryStatus(db,owner)[0].deliveryStatus,'confirmed');
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,1);
});

test('large read-only inputs survive a restart and never enter an edit or a saved checkpoint',async t=>{
  const {config,db,action,git}=fixture(t), owner='owner', key=JSON.stringify([owner,'test','old']);
  const root=config.workspace, files=['big.test.mjs','one.md','one.test.mjs'];
  const content='Q'.repeat(104000);
  writeFileSync(join(root,files[0]),content);
  git('add',files[0]);
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','large');
  action('localResume');
  const snapshot=await inspectionCheckpoint(db,config,owner,{project:'demo',files},true);
  assert.deepEqual(JSON.parse(snapshot).files,files);
  assert.throws(()=>checkpointTest(db,config,owner,{project:'demo',tests:[files[0]]}),/Unsafe file/);
  assert.equal(JSON.parse(snapshot).revision,git('rev-parse','HEAD'));
  assert.ok(!snapshot.includes('Q'.repeat(100)));
  beginProgress(db,owner,key,'Сравни три файла',undefined,true,{criteria:['Проверить файлы'],inspection:snapshot});
  db.exec("UPDATE assignment_runs SET gateway='prior'");
  const resume=()=>resumeGoals(db,owner,()=>true,null,new AbortController().signal,
    {config,allowPlan:true,ask:assert.fail});
  await Promise.all([resume(),resume()]);
  const rows=db.prepare('SELECT args FROM local_work').all();
  assert.equal(rows.length,1);
  const spec=JSON.parse(rows[0].args);
  assert.deepEqual(spec.files,files);
  assert.equal(spec.mode,'analysis');
  assert.equal(spec.snapshot,git('rev-parse','HEAD'));
  assert.equal(db.prepare('SELECT inspection FROM assignment_runs').get().inspection,null);
  assert.ok(!rows[0].args.includes('Q'.repeat(100)));
});

test('revoking a lease during a read prevents a checkpoint, even if the owner resumes it',async t=>{
  const {config,db,action}=fixture(t);
  action('localResume');
  const pin=inspectionCheckpoint(db,config,'owner',{project:'demo',files:['one.md']});
  action('localPause');
  action('localResume');
  await assert.rejects(pin,/Checkpoint changed/);
  assert.equal(db.prepare('SELECT count(*) n FROM local_work').get().n,0);
});

test('read-only checkpoints reject secrets outside the first page and oversized files',async t=>{
  const {config,db,action,git}=fixture(t);
  action('localResume');
  for (const text of ['L'.repeat(66000)+' token='+'x'.repeat(24),'L'.repeat(1024*1024+1)]) {
    writeFileSync(join(config.workspace,'one.md'),text);
    git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qam','invalid');
    await assert.rejects(async()=>inspectionCheckpoint(db,config,'owner',{project:'demo',files:['one.md']},true));
  }
  assert.equal(db.prepare('SELECT count(*) n FROM local_work').get().n,0);
});

test('optional analysis never grants background access or loses direct work',async t=>{
  const {config,db,action}=fixture(t),req={project:'demo',files:['one.md']};
  const pin=()=>inspectionCheckpoint(db,config,'owner',req,true);
  assert.equal(await pin(),undefined);
  await assert.rejects(()=>inspectionCheckpoint(db,config,'owner',req));
  for (const files of [['../file.md'],['one.md','one.md'],['private_key.md']])
    await assert.rejects(()=>inspectionCheckpoint(db,config,'owner',{...req,files},true));
  action('localResume');
  assert.equal(JSON.parse(await pin()).project,'demo');
  db.prepare('UPDATE local_leases SET expires=?').run(Date.now()+300000);
  assert.equal(await pin(),undefined);
  action('localPause');
  assert.equal(await pin(),undefined);
  config.reviewedProjects.clear();
  await assert.rejects(pin);
  assert.equal(db.prepare('SELECT count(*) n FROM local_work').get().n,0);
});

test('read-only recovery rejects a changed revision, missing scope, expired or changed lease and a blocked owner',async t=>{
  for (const change of ['revision','dirty','access','lease','pause','block','disabled','stop']) {
    const {config,git,db,action}=fixture(t), key=JSON.stringify(['owner','s','r']);
    const req={project:'demo',files:['one.md']};
    await assert.rejects(()=>inspectionCheckpoint(db,config,'owner',req));
    action('localResume');
    for (const path of ['../oops.md','private_key.md','not-found.md'])
      await assert.rejects(()=>inspectionCheckpoint(db,config,'owner',{...req,files:[path]}));
    beginProgress(db,'owner',key,'Сравни две строки',undefined,true);
    const checkpoint=await inspectionCheckpoint(db,config,'owner',req);
    checklist(db,'owner',key,{criteria:['Сравни строки']},checkpoint);
    db.exec("UPDATE assignment_runs SET gateway='prior'");
    if (['revision','dirty'].includes(change)) {
      writeFileSync(join(config.workspace,'one.md'),'changed');
      if (change==='revision') git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qam','update');
    }
    if (change==='access') config.reviewedProjects.clear();
    if (change==='lease') db.exec('UPDATE local_leases SET expires=1');
    if (change==='pause') action('localPause');
    if (change==='block') checklist(db,'owner',key,{item:1,outcome:'blocked',evidence:'Пробовал: открыть; Нужен владелец: Какой проект нужен?'});
    if (change==='stop') revoke(db,'owner');
    await resumeGoals(db,'owner',()=>true,null,new AbortController().signal,
      {config,allowPlan:change!=='disabled',ask:assert.fail});
    assert.equal(db.prepare('SELECT count(*) n FROM local_work').get().n,0,change);
  }
});

test('read-only dependencies allow a shared file but never an edit or a synthetic test',t=>{
  const {plan,steps,db}=planFixture(t);
  const read={...steps[0],mode:'analysis',tests:undefined};
  assert.throws(()=>plan([{...read,create:['more.md']}]));
  assert.throws(()=>plan([{...read,tests:steps[0].tests}]));
  assert.throws(()=>plan([{...read,mode:'shell'}]));
  assert.equal(plan([read,{...read,task:'Summarize',after:[1]}]).queued,true);
  assert.deepEqual(db.prepare('SELECT phase FROM local_work ORDER BY rowid').all().map(r=>r.phase),['ready','waiting']);
});

test('a late receipt reconciles only the matching answer after recovery without replay',async t=>{
  const {db,config}=fixture(t), key=JSON.stringify(['owner','s','r']);
  beginProgress(db,'owner',key,'Check size',undefined,true);
  checklist(db,'owner',key,{criteria:['read'],item:1,outcome:'done',evidence:'read 42 bytes'});
  db.exec("UPDATE assignment_runs SET gateway='previous'");
  let content, deliveries=0;
  const tick=()=>resumeGoals(db,'owner',()=>{},async text=>{ content=text; deliveries++; throw Error('lost response'); },
    new AbortController().signal,{budget:async()=>({ready:true}),
      ask:async()=>({state:'completed',text:JSON.stringify({approve:true,reason:'read 42 bytes'})})});
  await tick();
  const hooks={}, telegram={sessionKey:'s',channelId:'telegram'};
  registerConsent({on:(n,fn)=>hooks[n]=fn,runtime:{config:{current:()=>({})}}},()=>openJobs(join(config.workspace,'state')),
    (_,channel,id)=>channel==='telegram' && id==='7'?'owner':null);
  const confirm=change=>hooks.message_sent({to:'7',content,success:true,messageId:8,...change},telegram);
  for (const change of [{success:false},{to:'8'},{content:'other'},{messageId:'invalid'},{runId:'other'}]) confirm(change);
  assert.equal(db.prepare('SELECT state FROM assignment_runs').get().state,'uncertain');
  assert.equal(recoveryStatus(db,'owner')[0].resultStatus,'verified');
  assert.equal(recoveryStatus(db,'owner')[0].deliveryStatus,'uncertain');
  confirm({});confirm({messageId:9});
  await tick();
  assert.equal(db.prepare('SELECT receipt FROM assignment_runs').get().receipt,'telegram:8');
  assert.equal(deliveries,1);
});

test('persistent goal survives reopening the database without repeating a lost delivery',async t=>{
  const root=mkdtempSync(join(tmpdir(),'atlas-restart-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'state'), key=JSON.stringify(['owner','s','r']);
  let db=openJobs(dir);
  const id=beginProgress(db,'owner',key,'Check size',undefined,true);
  checklist(db,'owner',key,{criteria:['read'],item:1,outcome:'done',evidence:'read 42 bytes'});
  db.exec("UPDATE assignment_runs SET gateway='previous'");
  db.close();
  db=openJobs(dir);
  let deliveries=0, checks=0;
  const tick=()=>resumeGoals(db,'owner',()=>{},async()=>{deliveries++;throw Error('response lost')},
    new AbortController().signal,{budget:async()=>({ready:true}),ask:async()=>{checks++;return {state:'completed',text:JSON.stringify({approve:true,reason:'read 42 bytes'})}}});
  assert.equal(discoverProgress(db,'owner',id).length,1);
  await tick();
  db.close();
  db=openJobs(dir);
  await tick();
  assert.equal(checks,1);
  assert.equal(deliveries,1);
  assert.equal(recoveryStatus(db,'owner')[0].deliveryStatus,'uncertain');
  db.close();
});

test('a stale Host slot with no exit receipt cannot certify a command or silently hang',async t=>{
  const {db,messages}=fixture(t), key=JSON.stringify(['owner','s','lost']);
  const id=beginProgress(db,'owner',key,'one task',undefined,true);
  db.prepare("INSERT INTO assignment_commands VALUES('cmd1',?,?,'call','hash',NULL)").run(id,key);
  db.prepare("INSERT INTO assignment_commands VALUES('cmd2',?,?,'call2','hash2',NULL)").run(id,key);
  db.prepare("INSERT INTO assignment_checklist(assignment,item,title,outcome) VALUES(?,1,'Test','pending')").run(id);
  db.exec("INSERT INTO host_operation VALUES(1,'owner','cmd1','hostExec',123,'gone','previous'); UPDATE assignment_runs SET gateway='previous'");
  const tick=()=>resumeGoals(db,'owner',()=>{},async text=>{messages.push(text);return 'telegram:7'},
    new AbortController().signal,{budget:async()=>{throw Error('must not need a model')}});
  await tick();await tick();
  assert.equal(messages.length,1);
  assert.match(messages[0],/неизвестен исход команды cmd1/);
  assert.equal(discoverProgress(db,'owner',id)[0].uncertain,2);
  assert.match(messages[0],/всего без подтверждения 2, ещё cmd2/);
  assert.match(messages[0],/выполнено 0 из 1/);
  assert.equal(db.prepare('SELECT count(*) n FROM host_operation').get().n,0);
});

test('lost wait with a blocked dependency preserves independent work without duplicates',async t=>{
  const {db,plan,steps,tick,proof,config,messages,starts,git}=planFixture(t);
  const key=JSON.stringify(['owner','session','blocked-run']);
  beginProgress(db,'owner',key,'Pilot',undefined,true);
  checklist(db,'owner',key,{criteria:['Pilot']});
  const p=plan(steps,key);
  assert.equal(finishGoal(db,'owner',key).next,'wait');
  await tick({probe:async()=>({ready:false,reason:'conflict'})});
  db.exec("UPDATE assignment_runs SET gateway='previous'");
  const other=openJobs(join(config.workspace,'state'));
  try {
    const next=()=>localTick(other,config,'owner',()=>{},async m=>messages.push(m),{
      memory:2**31,probe:async()=>({ready:true,revision:git('rev-parse','HEAD')}),
      manage:async op=>{starts.push(op);return {state:'running'};},budget:async()=>true});
    await next(); proof(other); await next(); await next(); await next();
    const status=localControl(other,config,'owner',{action:'localStatus',ref:p.id}).plans[0];
    assert.deepEqual(status.steps.map(s=>s.state),['blocked','blocked','reviewed']);
    assert.equal(other.prepare('SELECT count(*) n FROM local_steps WHERE plan=?').get(p.id).n,3);
    assert.equal(other.prepare('SELECT count(*) n FROM jobs').get().n,1);
    assert.equal(messages.length,0);
    const reason='Какую ветку выбрать для первого шага?';
    const recover=()=>resumeGoals(other,'owner',()=>{},async text=>{messages.push(text);return 'telegram:1'},
      new AbortController().signal,{budget:async()=>({ready:true}),
        ask:async()=>({state:'completed',text:JSON.stringify({approve:false,reason})})});
    await recover(); await recover();
    assert.equal(messages.length,1);
    assert.ok(messages[0].endsWith(reason));
    assert.equal(discoverProgress(other,'owner')[0].items[0].outcome,'blocked');
  } finally { other.close(); }
});

test('direct work uses plan permission independently of initiative',async t=>{
  const {action,tick,starts}=fixture(t);
  action('localResume'); action('localPlan');
  await tick({allowWork:false,allowPlan:false});
  assert.deepEqual(starts,[]);
  await tick({allowWork:false,allowPlan:true});
  assert.deepEqual(starts,['start']);
});

test('failed expiry notice retains unknown outcome without replay',async t=>{
  const {db,action,tick}=fixture(t);
  action('localResume');
  db.prepare('UPDATE local_leases SET expires=? WHERE owner=?').run(Date.now()-1,'owner');
  let attempts=0;
  await tick({},async()=>{attempts++;throw Error('lost response');});
  await tick({},async()=>{attempts++;});
  assert.equal(attempts,1);
  assert.equal(db.prepare('SELECT state FROM local_stop_delivery').get().state,'uncertain');
});

test('a linked result for A cannot prove pending criterion B after restart',async t=>{
  const {db}=fixture(t), key=JSON.stringify(['owner','s','lost']);
  const id=beginProgress(db,'owner',key,'Read A and B',undefined,true);
  checklist(db,'owner',key,{criteria:['read A','read B'],item:1,outcome:'done',evidence:'A has 42 bytes'});
  db.exec("INSERT INTO jobs(id,ref,owner,project,state,agent,result) VALUES('job','abcd','owner','demo','completed','terra','A has 42 bytes')");
  db.prepare("INSERT INTO assignment_jobs VALUES(?,'job','abcd','demo')").run(id);
  db.exec("UPDATE assignment_runs SET gateway='previous'");
  for (const proof of [undefined,[[2,'job:abcd','B has 42 bytes']],[[2,'job:abcd','A has 42 bytes']]]) {
    db.exec('UPDATE assignment_runs SET due=0');
    const ask=async()=>({state:'completed',text:JSON.stringify({approve:true,reason:'A has 42 bytes',proof})});
    await resumeGoals(db,'owner',()=>{},assert.fail,new AbortController().signal,{ask,budget:async()=>({ready:true})});
    assert.equal(discoverProgress(db,'owner')[0].items[1].outcome,'pending');
  }
});

test('paused plan transfers one report on explicit resume, never after reset or revoke',async t=>{
  for (const operation of ['resume','reset','revoke']) {
    const {db,key,action,hooks,tick,messages,starts}=dialog(t);
    db.exec('UPDATE local_leases SET expires=0');
    assert.equal(finishGoal(db,'owner',key).next,'blocked');
    assert.equal(recoveryStatus(db,'owner')[0].state,'paused');
    if (operation==='reset') hooks.session_end({sessionKey:'s',reason:'reset'});
    if (operation==='revoke') { revoke(db); db.exec('DELETE FROM atlas_stop'); }
    action('localResume');
    if (operation==='resume') db.exec("UPDATE local_work SET phase='done',reason='checked'");
    await tick({},async text=>{ messages.push(text);return 'telegram:9'; }); await tick();
    if (operation==='resume') {
      const [status]=recoveryStatus(db,'owner');
      assert.equal(status.receipt,'telegram:9');
      assert.equal(status.resultStatus,'unverified');
    }
    assert.equal(messages.length,operation==='resume'?1:0);
    assert.equal(starts.length,0);
  }
});

test('two distinct facts from one result can prove two pending criteria',async t=>{
  const {db}=fixture(t), key=JSON.stringify(['owner','s','lost']);
  const id=beginProgress(db,'owner',key,'Read A and B',undefined,true);
  checklist(db,'owner',key,{criteria:['read A','read B']});
  db.exec("INSERT INTO jobs(id,ref,owner,project,state,agent,result) VALUES('job','abcd','owner','demo','completed','terra','A has 42 bytes. B   has 22 bytes.')");
  db.prepare("INSERT INTO assignment_jobs VALUES(?,'job','abcd','demo')").run(id);
  db.exec("UPDATE assignment_runs SET gateway='previous'");
  const proof=[[1,'job:abcd','A has 42 bytes'],[2,'job:abcd','B has 22 bytes']];
  const ask=async()=>({state:'completed',text:JSON.stringify({approve:true,reason:'A and B verified',proof})});
  await resumeGoals(db,'owner',()=>{},async()=>'telegram:1',new AbortController().signal,{ask,budget:async()=>({ready:true})});
  assert.equal(recoveryStatus(db,'owner')[0].resultStatus,'verified');
});

test('direct result is durably armed until handoff, replayed once only on restart and attributed to the owner',async t=>{
  for (const kind of ['complete','question','lost','stop','reset','revoke','historical','uncertain','media','confirmed','no-run','no-run-media','settled','trusted','sibling']) {
    const {db,config}=fixture(t), owner='owner', key=JSON.stringify([owner,'s','r']), hooks={};
    const ctx={sessionKey:'s',runId:'r',channelId:'telegram'};
    registerConsent({on:(n,fn)=>hooks[n]=fn,agent:{events:{registerAgentEventSubscription:s=>{hooks.settled=s.handle}}}},()=>openJobs(join(config.workspace,'state')));
    if (kind==='trusted') decide(db,key,request(db,key,'Проверить размер').id,true);
    const id=beginProgress(db,owner,key,'Проверить размер',undefined,kind!=='trusted');
    const question='Какой из двух файлов считать исходным?';
    const blocked=kind==='question';
    const answer=blocked?question:'Проверено содержимое, общий размер 42 байта.';
    checklist(db,owner,key,{criteria:['Проверить размер'],item:1,outcome:blocked?'blocked':'done',
      evidence:blocked?'Пробовал: сопоставить версии; Нужен владелец: '+question:'Размер 42 байта'});
    if (!blocked) {
      const review=finishGoal(db,owner,key);
      checklist(db,owner,key,{item:review.item.item,outcome:'done',evidence:'Размер совпадает с заданием'});
    }
    assert.equal(finishGoal(db,owner,key,undefined,false,answer).closed,!blocked);
    assert.equal(savedAnswer(db,'other',id),undefined);
    assert.equal(savedAnswer(db,owner,id).answer,answer);
    const send=[];
    const recover=async (who=owner)=>resumeGoals(db,who,()=>true,async text=>{
      send.push(text);
      if (kind==='lost') throw Error('timeout after sending');
      return 'telegram:7';
    },new AbortController().signal,{ask:assert.fail,budget:assert.fail});
    await recover();
    assert.equal(send.length,0);
    if (kind==='no-run' || kind==='no-run-media') {
      const session={sessionKey:'s',channelId:'telegram'};
      hooks.reply_payload_sending({kind:'final',payload:kind==='no-run'?{text:answer}:{mediaUrl:'photo'}},session);
      if (kind==='no-run') hooks.message_sent({success:true,messageId:8,content:answer},session);
    }
    if (kind==='settled') {
      hooks.settled({...ctx,data:{executionSettled:true}});
      assert.ok(db.prepare('SELECT due FROM assignment_runs').get().due>Date.now());
      db.exec('UPDATE assignment_runs SET due=1');
      await recover();
    }
    if (kind==='sibling') {
      // A second live worker can see the same journal before handoff.
      const source=`import {openJobs} from './jobs.mjs';import {claimUnsent} from './assignment.mjs';
        const db=openJobs(process.argv[1]); if(claimUnsent(db,'owner')) process.exit(1); db.close();`;
      execFileSync(process.execPath,['--input-type=module','-e',source,join(config.workspace,'state')],{cwd:new URL('.',import.meta.url)});
      assert.equal(db.prepare('SELECT direct_ready FROM assignment_runs').get().direct_ready,1);
      return;
    }
    if (kind==='historical') db.exec("UPDATE assignment_runs SET direct_ready=NULL");
    if (kind==='stop') hooks.run_stopped({runIds:['r']});
    if (kind==='reset') hooks.session_end({sessionKey:'s',reason:'reset'});
    if (kind==='revoke') revoke(db,owner);
    if (['confirmed','uncertain','media'].includes(kind)) {
      hooks.reply_payload_sending({kind:'final',payload:kind==='media'?{mediaUrl:'photo'}:{text:answer}},ctx);
      if (kind==='confirmed') hooks.message_sent({success:true,messageId:8,content:answer},ctx);
    }
    db.exec("UPDATE assignment_runs SET gateway='prior'");
    await recover('other');
    assert.equal(send.length,0);
    await Promise.all([recover(),recover()]);
    db.exec("UPDATE assignment_runs SET gateway='prior'");
    await recover();
    const needed=['complete','question','lost'].includes(kind);
    assert.deepEqual(send,needed?['Атлас · '+id+'\n'+answer]:[],kind);
    const view=recoveryStatus(db,owner)[0];
    if (['media','uncertain','lost','no-run-media','settled'].includes(kind)) assert.equal(view.deliveryStatus,'uncertain');
    if (['complete','question','confirmed'].includes(kind)) assert.equal(view.deliveryStatus,'confirmed');
    if (blocked) assert.equal(view.resultStatus,'question');
    if (kind==='confirmed' || kind==='no-run') assert.equal(view.receipt,'telegram:8');
  }
});
test('unavailable reviewer quota gets an earlier bounded retry without occupying the execution slot',async t=>{
  const {db,tick,plan,steps,starts}=planFixture(t);
  plan([steps[0]]);
  const now=Date.now();
  const blocked={probe:async()=>({ready:false,reason:'quota',unavailable:[{agent:'astra',role:'reviewer',reason:'unverified'}]})};
  await tick(blocked);
  const state=()=>db.prepare('SELECT phase,next,tries,reason FROM local_work').get();
  const first=state();
  assert.equal(first.phase,'ready');assert.equal(first.tries,1);
  assert.match(first.reason,/лимиты ревьюера Codex.*через 5 минут/);
  assert.ok(first.next>=now+300000 && first.next<=Date.now()+300000);
  await tick(blocked);
  assert.deepEqual(state(),first);
  db.exec('UPDATE local_work SET next=0');await tick(blocked);
  assert.ok(state().next>=now+3600000);
  assert.match(state().reason,/через час/);
  db.exec('UPDATE local_work SET next=0');await tick(blocked);
  assert.equal(state().phase,'done');
  assert.match(state().reason,/Шаг не запущен. Повторов больше нет/);
  assert.deepEqual(starts,[]);
});
test('analysis worker knows the Git source, verifier keeps the full approved report and rejects duplicate keys before parsing',async t=>{
  const {db,config,git}=fixture(t), owner='owner', key=JSON.stringify([owner,'s','r']);
  const revision=git('rev-parse','HEAD');
  const id=beginProgress(db,owner,key,'Read one.md and explain in detail',undefined,true,{criteria:['Explain the contents']});
  db.prepare(`INSERT INTO jobs(id,ref,owner,project,state,agent,files,task,revision)
    VALUES('job','abcd','owner','demo','starting','terra','["one.md"]','Explain one.md',?)`).run(revision);
  db.prepare("INSERT INTO assignment_jobs VALUES(?,'job','abcd','demo')").run(id);
  writeFileSync(join(config.workspace,'one.md'),'uncommitted source');
  const {work}=await import('./worker.mjs');
  let prompt;
  const report='Commit contents are confirmed. '+Array.from({length:45},(_,i)=>'Detail '+i+' with context.').join('\n');
  await work(db,'job',config.projects,async(_,input)=>{
    prompt=input;
    return {state:'completed',text:report};
  },async()=>true);
  assert.ok(prompt.includes(revision));
  assert.ok(prompt.includes('--- one.md ---\none'));
  assert.ok(!prompt.includes('uncommitted source'));
  db.exec("UPDATE assignment_runs SET gateway='previous'");
  const sent=[];
  const recover=text=>resumeGoals(db,owner,()=>{},async answer=>{sent.push(answer);return 'receipt'},new AbortController().signal,
    {budget:async()=>({ready:true}),ask:async()=>({state:'completed',text})});
  const proof=[[1,'job:abcd','Commit contents are confirmed.']];
  await recover('{"approve":false,"approve":true,"reason":"looks good","proof":'+JSON.stringify(proof)+'}');
  assert.deepEqual(sent,[]);
  assert.equal(discoverProgress(db,owner)[0].items[0].outcome,'pending');
  db.exec('UPDATE assignment_runs SET due=0');
  await recover(JSON.stringify({approve:true,reason:report,proof}));
  assert.deepEqual(sent,['Атлас · '+id+'\n'+report]);
  assert.equal(savedAnswer(db,owner,id).answer,report);
  assert.equal(recoveryStatus(db,owner)[0].resultStatus,'verified');
  assert.ok(db.prepare('SELECT max(length(evidence)) n FROM assignment_checklist').get().n<=600);
});

test('confirmed analysis inputs reach only the originating model under current policy, never a fork',async t=>{
  for (const mode of ['same','other','fork','disabled','unreviewed','stale','revoked']) {
    const {db,config,git}=fixture(t), owner='owner', key=JSON.stringify([owner,'s','r']);
    const id=beginProgress(db,owner,key,'Read one.md',undefined,true,{criteria:['Explain the contents']});
    db.prepare(`INSERT INTO jobs(id,ref,owner,project,state,agent,files,task,revision,result)
      VALUES('j','abcd','owner','demo','completed',?,'["one.md"]','Explain one.md',?,'First line is one')`)
      .run(mode==='other'?'glm':'terra',git('rev-parse','HEAD'));
    db.prepare("INSERT INTO assignment_jobs VALUES(?,'j','abcd','demo')").run(id);
    db.prepare("UPDATE assignment_runs SET gateway='previous',anchor=?").run(mode==='fork'?'{}':null);
    if (mode==='unreviewed') config.reviewedProjects.clear();
    if (mode==='stale') git('-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-qm','advance');
    const requests=[];
    const ask=async (_,prompt)=>{
      requests.push(JSON.parse(prompt.split('\n').at(-1)).jobs[0].sourceText);
      return {state:'completed',text:JSON.stringify({approve:true,reason:'First line is one',proof:[[1,'job:abcd','First line is one']]})};
    };
    const subagent={runForkedTurn:async({prompt})=>({status:'settled',value:{ok:true,...await ask(null,prompt)}})};
    const guard=()=>mode!=='revoked' || !db.prepare("SELECT 1 FROM assignment_runs WHERE state='checking'").get();
    await resumeGoals(db,owner,guard,async()=> 'receipt',new AbortController().signal,
      {config,allowPlan:mode!=='disabled',budget:async()=>({ready:true}),subagent,ask});
    assert.deepEqual(requests,mode==='revoked'?[]:[mode==='same'?'\n--- one.md ---\none':undefined],mode);
  }
});

// Separate Node processes, real WAL. Only the worker and the receiving end
// are doubles. Kill the sender after the receiver has durably accepted.
function interrupt(t,point) {
  const f=fixture(t), root=f.config.workspace;
  const run=(phase)=>{
    const child=spawnSync(process.execPath,['--input-type=module','-e',String.raw`
      import {appendFileSync} from 'node:fs';
      import {openJobs,launch} from './jobs.mjs';
      import {beginProgress,discoverProgress,checklist,trackLaunch,startBrowserCheck} from './assignment.mjs';
      import {resumeGoals} from './autonomy.mjs';
      import assert from 'node:assert/strict';
      const [root,point,phase]=process.argv.slice(1);
      const db=openJobs(root+'/state'), owner='owner', key=JSON.stringify([owner,'s','r']);
      const accept=(op,value)=>{
        appendFileSync(root+'/accepted',JSON.stringify({op,value})+'\n',{flush:true});
        if (point===op) process.kill(process.pid,'SIGKILL');
      };
      if (phase==='start') {
        beginProgress(db,owner,key,'Check one.md',undefined,true);
        checklist(db,owner,key,{criteria:['Check one.md']});
        if (point==='write') {
          startBrowserCheck(db,owner,key,{action:'click'},'page');
          accept('write','saved');
        } else {
          const args={agent:'terra',mode:'analysis',project:'demo',task:'Check one.md',files:['one.md']};
          await launch(db,{workspace:root,directLaunch:true,fullAccess:true,projects:{demo:{root}}},owner,args,()=>{},
            async (op,id)=>{assert.equal(op,'start');accept('launch',id);return {state:'running'};},
            async()=>true,trackLaunch(db,owner,key,args));
        }
      } else {
        const [progress]=discoverProgress(db,owner);
        if (progress?.jobs.length) {
          const [{ref}]=progress.jobs;
          assert.equal(progress.jobs.length,1);
          assert.equal(progress.uncertain,0);
          assert.equal(db.prepare('SELECT ref FROM assignment_launches').get().ref,ref);
        }
        await resumeGoals(db,owner,()=>{},async answer=>{accept('send',answer);return 'telegram:7'},
          new AbortController().signal,{budget:async()=>({ready:true}),ask:async(_,prompt)=>{
            const {jobs}=JSON.parse(prompt.split('\n').at(-1));
            const reason='one.md contains one';
            if (point==='write') {
              accept('verify',point);
              return {state:'completed',text:JSON.stringify({approve:true,reason})};
            }
            assert.equal(jobs[0].result,reason);
            accept('verify',jobs[0].ref);
            return {state:'completed',text:JSON.stringify({approve:true,proof:[[1,'job:'+jobs[0].ref,reason]],reason})};
          }});
      }
      db.close();
    `,root,point,phase],{cwd:import.meta.dirname,encoding:'utf8',timeout:15000});
    const killed=phase==='start'?['launch','write'].includes(point):phase==='finish' && point==='send';
    assert.equal(child.signal,killed?'SIGKILL':null,child.stderr);
    if (!killed) assert.equal(child.status,0,child.stderr);
  };
  run('start');
  const log=()=>readFileSync(join(root,'accepted'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  return {...f,run,log};
}

test('two restarts find the same accepted job across a lost launch or delivery reply',{skip:process.platform!=='linux'},t=>{
  for (const point of ['control','launch','send']) {
    const {db,run,log,config}=interrupt(t,point);
    const started=performance.now();
    run('restart');
    const [job]=db.prepare('SELECT id,ref FROM jobs').all();
    assert.deepEqual(log(),[{op:'launch',value:job.id}]);
    assert.equal(discoverProgress(db,'owner')[0].jobs[0].next,'wait');
    t.diagnostic(point+' · restart to recovered wait '+Math.round(performance.now()-started)+' ms');
    db.prepare("UPDATE jobs SET state='completed',result='one.md contains one' WHERE id=?").run(job.id);
    run('finish');
    run('restart');
    assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,1);
    assert.deepEqual(log().map(e=>e.op),['launch','verify','send']);
    const [status]=recoveryStatus(db,'owner');
    assert.equal(status.resultStatus,'verified');
    assert.equal(status.deliveryStatus,point==='send'?'uncertain':'confirmed');
    if (point==='send') {
      const hooks={};
      registerConsent({on:(n,fn)=>hooks[n]=fn,runtime:{config:{current:()=>({})}}},
        ()=>openJobs(join(config.workspace,'state')),(_,channel,id)=>channel==='telegram' && id==='7'?'owner':null);
      const ack=(to,messageId)=>hooks.message_sent({to,content:log().at(-1).value,success:true,messageId},
        {sessionKey:'s',channelId:'telegram'});
      ack('8',8);
      assert.equal(recoveryStatus(db,'owner')[0].deliveryStatus,'uncertain');
      ack('7',9); ack('7',10);
      run('restart');
      assert.equal(recoveryStatus(db,'owner')[0].receipt,'telegram:9');
      assert.equal(log().length,3);
    }
  }
});

test('an amendment survives a lost write and only a read of the same tab can confirm it',{skip:process.platform!=='linux'},async t=>{
  const {startBrowserCheck}=await import('./assignment.mjs');
  for (const known of [false,true]) {
    const {db,run,log}=interrupt(t,'write');
    const key=JSON.stringify(['owner','s','r']), note='Проверь также размер файла';
    assert.equal(amendGoal(db,'owner',key,note),true);
    checklist(db,'owner',key,{criteria:['Проверь также размер файла']});
    const read=tab=>startBrowserCheck(db,'owner',key,{action:'read'},tab)(
      {ok:true,verified:log()[0].value==='saved',url:'https://example.test/'},tab);
    read('other');
    assert.throws(()=>startBrowserCheck(db,'owner',key,{action:'click'},'page'));
    const current=()=>discoverProgress(db,'owner')[0];
    assert.equal(current().browser.reason,'uncertain');
    checklist(db,'owner',key,{item:2,outcome:'done',evidence:'one.md: 3 bytes'});
    if (known) {
      read('page');
      assert.equal(current().browser.state,'verified');
      checklist(db,'owner',key,{item:1,outcome:'done',evidence:'Saved on page'});
    }
    run('restart');run('restart');
    assert.equal(log().filter(v=>v.op==='write').length,1);
    assert.equal(log().filter(v=>v.op==='send').length,1);
    assert.equal(log().filter(v=>v.op==='verify').length,Number(known));
    if (known) assert.equal(recoveryStatus(db,'owner')[0].resultStatus,'verified');
    else {
      assert.match(log().at(-1).value,/неизвестен исход действия/);
      assert.ok(current().goal.includes(note));
      assert.deepEqual(current().items.slice(0,2).map(i=>i.outcome),['pending','done']);
      assert.notEqual(recoveryStatus(db,'owner')[0].resultStatus,'verified');
    }
  }
});

test('restart respects the remaining authority and the original verification limit',async t=>{
  const {checkpointControl,changeCheckpoint}=await import('./assignment.mjs');
  for (const reason of ['held','expired','revoked','exhausted']) {
    const {db,config,action}=fixture(t), owner='owner', key=JSON.stringify([owner,'s','r']);
    if (reason==='expired') {
      action('localResume');action('localPlan');
      db.exec('UPDATE local_leases SET expires=0');
    } else {
      const id=beginProgress(db,owner,key,'Check one.md',undefined,true);
      checklist(db,owner,key,{criteria:['Check one.md'],item:1,outcome:'done',evidence:'one.md contains one'});
      db.prepare("UPDATE assignment_runs SET state='waiting',due=0,attempts=?").run(reason==='exhausted'?3:1);
      if (reason==='held')
        assert.equal(changeCheckpoint(db,owner,'s',id,checkpointControl(db,owner,'s',id).args,()=>true),true);
      if (reason==='revoked') revoke(db);
    }
    const sent=[];
    for (let i=0;i<2;i++) {
      const fresh=openJobs(join(config.workspace,'state'));
      try {
        const unexpected=()=>{sent.push('unexpected work');throw Error('unexpected work')};
        const send=async text=>{sent.push(text);return 'telegram:7'};
        if (reason==='expired')
          await localTick(fresh,config,owner,()=>{},send,{manage:unexpected,probe:unexpected,budget:unexpected,memory:2**31});
        else await resumeGoals(fresh,owner,()=>{},send,new AbortController().signal,{ask:unexpected,budget:unexpected});
      } finally { fresh.close(); }
    }
    assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,0);
    if (reason==='expired' || reason==='exhausted') {
      assert.equal(sent.length,1);
      assert.match(sent[0],reason==='expired'?/7 суток/:/три попытки/);
    } else assert.deepEqual(sent,[]);
  }
});

test('older report, amended read-only test and restart preserve adjacent work and deliver once',pinnedTest,async t=>{
  const {assignmentReply,readOnlyGoal}=await import('./assignment.mjs');
  for(const revoke of [false,true]) {
    const {db,key,config,git,receipts}=interruptedTest(t,{goal:'Проверь другим способом, без изменения файлов. Отчёт №41.'});
    const old=discoverProgress(db,'owner')[0].id;
    const report=(n,name)=>{
      const binding=JSON.stringify(['owner','s',name]);
      const id=beginProgress(db,'owner',binding,name,undefined,true);
      db.prepare("UPDATE assignment_runs SET state='sent',receipt=? WHERE assignment=?").run('telegram:'+n,id);
      return id;
    };
    const a=report(41,'A'),b=report(42,'B');
    const neighbour=()=>db.prepare('SELECT * FROM assignment_runs WHERE assignment=?').get(b);
    const before=neighbour(),head=git('rev-parse','HEAD');
    assert.ok(assignmentReply(db,'owner','s',41).includes(a));
    const reopened=openJobs(config.workspace+'/state');
    try {
      assert.equal(amendGoal(reopened,'owner',key,'Только второй случай.'),true);
      const current=discoverProgress(reopened,'owner',old)[0];
      assert.ok(readOnlyGoal(current.goal));
      assert.match(current.goal,/второй случай/);
      const tests=['one.test.mjs'],project='demo';
      const resume=`
        import {openJobs} from './jobs.mjs';
        import {beginProgress,checklist} from './assignment.mjs';
        import {checkpointTest} from './local-run.mjs';
        const {config,old,goal,project,tests}=JSON.parse(process.argv[1]);
        config.reviewedProjects=new Set([project]);
        const db=openJobs(config.workspace+'/state');
        const binding=JSON.stringify(['owner','s','second']);
        beginProgress(db,'owner',binding,goal,old,true);
        const pin=checkpointTest(db,config,'owner',{project,tests});
        checklist(db,'owner',binding,{item:1,outcome:'pending',testRequired:true,project,tests},undefined,undefined,pin);
        db.close();`;
      execFileSync(process.execPath,['--input-type=module','-e',resume,JSON.stringify({config,old,goal:current.goal,project,tests})],
        {cwd:new URL('.',import.meta.url)});
      const sent=[];
      const wake=deliver=>resumeGoals(reopened,'owner',p=>!revoke||!p,deliver,new AbortController().signal,
        {config,allowPlan:true,budget:async()=>({ready:true}),ask:async()=>({state:'completed',text:JSON.stringify({approve:true,proof:[],reason:'Второй случай проверен. Тест one.test.mjs пройден в изоляции.'})})});
      await wake(null);await wake(null);
      assert.equal(receipts().length,revoke?0:1);
      if (!revoke) {
        const deliver=async text=>{sent.push(text);return 'telegram:43'};
        await wake(deliver);await wake(deliver);
        assert.equal(sent.length,1);
        assert.match(sent[0],/one.test.mjs/);
      }
      assert.equal(git('rev-parse','HEAD'),head);
      assert.equal(git('status','--porcelain','--untracked-files=no'),'');
      assert.deepEqual(neighbour(),before);
    } finally {reopened.close();}
  }
});
