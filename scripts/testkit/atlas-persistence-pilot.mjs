#!/usr/bin/env node
// Opt-in subscription check. Uses synthetic files, an isolated job store and
// the normal quota guards. No personal project, Telegram send or Git remote.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openJobs, quota, models } from '../../examples/observe/jobs.mjs';
import { localTick } from '../../examples/observe/local-run.mjs';
import { recoveryStatus } from '../../examples/observe/assignment.mjs';
import { resumeGoals } from '../../examples/observe/autonomy.mjs';
import { work } from '../../examples/observe/worker.mjs';

if (process.argv.length!==3 || process.argv[2]!=='--live' || process.platform!=='linux' || process.getuid()===0)
  throw Error('Run as an ordinary Linux user with --live to use the Codex subscription.');
const budget=async agent=>agent==='terra' && await quota(agent);
if (!await budget('terra')) throw Error('Codex reserve not confirmed');
const root=mkdtempSync('/tmp/atlas-persistence-');
let db;
try {
  const git=(...args)=>execFileSync('git',args,{cwd:root,env:{PATH:'/usr/bin:/bin',HOME:root,GIT_CONFIG_NOSYSTEM:'1'}}).toString().trim();
  git('init','-q','--template=','-b','main');
  writeFileSync(join(root,'first.csv'),'id,value\nalpha,13\nbeta,18\n');
  writeFileSync(join(root,'second.csv'),'id,value\nalpha,13\nbeta,18\ngamma,26\n');
  git('add','first.csv','second.csv');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','input');
  const revision=git('rev-parse','HEAD');
  const config={workspace:root,directLaunch:true,fullAccess:true,reviewedProjects:new Set(['demo']),
    projects:{demo:{root,allowDevelop:true,allowEdits:true,trustedMerge:true,trustedBranch:'main'}}};
  const firstTurn=`
    import {openJobs} from './jobs.mjs';
    import {beginProgress} from './assignment.mjs';
    import {localControl,inspectionCheckpoint} from './local-run.mjs';
    const config=JSON.parse(process.argv[1]);
    config.reviewedProjects=new Set(['demo']);
    const owner='pilot',key=JSON.stringify([owner,'test','first']);
    const db=openJobs(config.workspace+'/state');
    localControl(db,config,owner,{action:'localResume'});
    const inspection=await inspectionCheckpoint(db,config,owner,{project:'demo',files:['first.csv','second.csv']});
    beginProgress(db,owner,key,'Сравни две выгрузки first.csv и second.csv. Сообщи суммы value в обоих файлах, изменение суммы и новый id. Только чтение.',
      undefined,true,{criteria:['Суммы value по каждому файлу','Разница сумм и новый id'],inspection});
    process.exit(0);
  `;
  execFileSync(process.execPath,['--input-type=module','-e',firstTurn,JSON.stringify(config)],
    {cwd:new URL('../../examples/observe/',import.meta.url),timeout:15000});
  db=openJobs(join(root,'state'));
  const signal=AbortSignal.timeout(300000), sent=[];
  const guard=project=>{signal.throwIfAborted();assert.ok(!project || project==='demo');return true;};
  const send=async text=>{sent.push(text);return 'pilot:1'};
  const wake=()=>resumeGoals(db,'pilot',guard,send,signal,{config,allowPlan:true});
  await wake(); await wake();
  assert.equal(db.prepare('SELECT count(*) n FROM local_work').get().n,1);
  let starts=0;
  const manage=async(op,id,check)=>{
    assert.equal(op,'start');assert.equal(++starts,1);check?.();
    assert.equal(db.prepare('SELECT agent FROM jobs WHERE id=?').get(id).agent,'terra');
    await work(db,id,config.projects,undefined,budget);
    return {state:'running'};
  };
  const tick=()=>localTick(db,config,'pilot',guard,null,{manage,budget,allowPlan:true,allowWork:false});
  await tick(); await tick();
  const job=db.prepare('SELECT state,edit,agent,revision,result FROM jobs').get();
  const detail=db.prepare('SELECT phase,reason,tries FROM local_work').get();
  console.log(JSON.stringify({model:models.terra,starts,job:job?.state,...detail,analysis:job?.result?.slice(0,400)}));
  assert.equal(job?.state,'completed');
  assert.equal(job.edit,null);
  assert.equal(job.revision,revision);
  assert.equal(db.prepare('SELECT merge_allowed FROM direct_jobs').get().merge_allowed,0);
  // A host clock correction can wake the timer before the durable due time.
  // Count verifier runs, not wakeups. The shared signal bounds the pilot.
  for (;;) {
    await wake();
    const [status]=recoveryStatus(db,'pilot');
    console.log(JSON.stringify({attempt:status.attempts,state:status.state,reason:status.delayReason,result:status.resultStatus,delivery:status.deliveryStatus}));
    if (status.state!=='waiting' || !['retry','unverified'].includes(status.delayReason) || !status.nextCheck) break;
    const {setTimeout:delay}=await import('node:timers/promises');
    await delay(Math.max(100,status.nextCheck-Date.now()+10),undefined,{signal});
  }
  await wake();
  const [status]=recoveryStatus(db,'pilot');
  assert.equal(starts,1);assert.equal(sent.length,1);
  assert.equal(status.resultStatus,'verified');
  assert.equal(status.deliveryStatus,'confirmed');
  const result=sent[0].split('\n').slice(1).join('\n');
  for (const word of ['31','57','26','gamma']) assert.ok(result.includes(word),result);
  assert.equal(git('rev-parse','HEAD'),revision);assert.equal(git('diff','HEAD','--'),'');
  assert.equal(git('remote'),'');
  console.log(JSON.stringify({passed:true,deliveries:sent.length,committed:false,service:'intercepted',result}));
} finally {
  db?.close();
  rmSync(root,{recursive:true,force:true});
}
