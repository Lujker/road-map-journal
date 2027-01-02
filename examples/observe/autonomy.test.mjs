import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openJobs, launch } from './jobs.mjs';
import { advance, runCard, planBatch, stopped, revoke, setAccess, ownerConfig } from './autonomy.mjs';

const config={workspace:'/workspace',directLaunch:true,projects:{demo:{root:'/demo',rmjProfile:'worker'}}};
const guard=()=>{};
function store(t) {
  const dir=mkdtempSync(join(tmpdir(),'atlas-batch-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('snapshot survives restart, consumes once and stops on unknown outcome',async t=>{
  const dir=store(t);
  let db=openJobs(dir);
  await planBatch(db,config,'a','demo',guard,async()=>['one','two','three']);
  db.close();
  db=openJobs(dir);
  t.after(()=>db.close());
  const calls=[];
  const run=async (_,act,p,check,{assignmentId})=>{
    check();
    calls.push(assignmentId);
    return calls.length===1 ? 'demo · r-123 · получен отчёт исполнителя':'unknown';
  };
  const step=(owner='a',c=config)=>advance(db,c,owner,guard,run);
  await step('b');
  await step('a',{...config,workspace:'/other'});
  assert.deepEqual(calls,[]);
  await Promise.all([step(),step()]);
  assert.deepEqual(calls,['one']);
  await step();
  assert.deepEqual(calls,['one']);
  assert.ok(db.prepare('SELECT until_ms FROM atlas_break').get().until_ms>Date.now()+290000);
  db.exec('DELETE FROM atlas_break');
  await step();
  await step();
  assert.deepEqual(calls,['one','two']);
  assert.equal(db.prepare('SELECT state FROM atlas_batches').get().state,'verify');
  revoke(db);
  assert.ok(stopped(db));
  assert.equal(db.prepare('SELECT state FROM atlas_batches').get().state,'cancelled');
});
test('revoke before dispatch prevents work and invalidates merge',async t=>{
  const db=openJobs(store(t));
  t.after(()=>db.close());
  await planBatch(db,config,'a','demo',guard,async()=>['one']);
  db.exec("INSERT INTO direct_jobs(id,merge_allowed) VALUES('test',1)");
  await assert.rejects(advance(db,config,'a',guard,async (_,act,p,check)=>{
    revoke(db);
    check();
  }));
  assert.equal(db.prepare('SELECT merge_allowed FROM direct_jobs').get().merge_allowed,0);
  assert.equal(db.prepare('SELECT state FROM atlas_batches').get().state,'cancelled');
});
test('identical overlapping natural requests only dispatch once',async t=>{
  const db=openJobs(store(t));
  t.after(()=>db.close());
  let starts=0;
  const run=()=>launch(db,config,'a',{agent:'auto',project:'demo',task:'check'},guard,
    async action=>{if(action==='start') starts++; return {state:'running'};},async agent=>agent==='terra');
  const [a,b]=await Promise.all([run(),run()]);
  assert.equal(a.ref,b.ref);
  assert.equal(starts,1);
  assert.equal(db.prepare('SELECT agent FROM jobs').get().agent,'terra');
});

test('adaptive delay retains the full accepted queue without a task count cap',async t=>{
  const db=openJobs(store(t));
  t.after(()=>db.close());
  const ids=Array.from({length:15},(_,i)=>String(i));
  await planBatch(db,config,'a','demo',guard,async()=>ids);
  await advance(db,config,'a',guard,async()=>({wait:60000}));
  const row=db.prepare('SELECT state,ids FROM atlas_batches').get();
  assert.equal(row.state,'ready');
  assert.deepEqual(JSON.parse(row.ids),ids);
  assert.ok(db.prepare('SELECT until_ms FROM atlas_break').get().until_ms>Date.now()+59000);
});

test('all-project access snapshots eligible roots and respects explicit manual choices', t=>{
  const db=openJobs(store(t));
  t.after(()=>db.close());
  const cfg={directLaunch:true,projects:{
    a:{root:'/a',allowEdits:true,allowDevelop:true},
    b:{root:'/b',allowEdits:true,allowDevelop:true},
    managed:{root:'/m',allowEdits:true,allowDevelop:true,rmjProfile:'worker'},
    restricted:{root:'/r',allowEdits:true,allowDevelop:true,trustedMerge:false},
    readonly:{root:'/x',allowEdits:true},
  }};
  setAccess(db,cfg,'owner','b','manual');
  db.prepare("INSERT INTO jobs(id,ref,owner,project,state) VALUES('j','j','owner','a','review')").run();
  db.prepare("INSERT INTO direct_jobs(id,merge_allowed) VALUES('j',1)").run();
  assert.equal(setAccess(db,cfg,'owner','all','full'),1);
  assert.equal(ownerConfig(db,cfg,'owner').projects.a.trustedMerge,true);
  assert.equal(ownerConfig(db,cfg,'owner').projects.b.trustedMerge,false);
  assert.equal(ownerConfig(db,cfg,'owner').projects.restricted.trustedMerge,false);
  assert.equal(db.prepare("SELECT merge_allowed FROM direct_jobs WHERE id='j'").get().merge_allowed,0);
  assert.equal(ownerConfig(db,cfg,'other').projects.a.trustedMerge,undefined);
  assert.equal(ownerConfig(db,{...cfg,projects:{...cfg.projects,a:{...cfg.projects.a,root:'/new'}}},'owner').projects.a.trustedMerge,undefined);
  assert.equal(setAccess(db,cfg,'owner','all','manual'),2);
  assert.ok(!ownerConfig(db,cfg,'owner').projects.a.trustedMerge);
  assert.equal(setAccess(db,cfg,'owner','all','full'),1);
});

test('one approved initiative consumes one managed assignment and never retries an unknown outcome', async t=>{
  const db=openJobs(store(t));
  t.after(()=>db.close());
  const c={...config,fullAccess:true}, card={project:'demo',id:'A',agent:'worker@test',title:'Review',assignmentId:'a-'+'a'.repeat(32)};
  let calls=0;
  const run=async (_,act,p,check,options)=>{
    check();
    assert.equal(options.assignmentId,card.assignmentId);
    calls++;
    return 'unknown';
  };
  const attempt=(selected=card)=>runCard(db,c,'a',card,guard,run,async()=>selected);
  await attempt({...card,id:'B'});
  assert.equal(calls,0);
  await Promise.all([attempt(),attempt()]);
  db.exec('DELETE FROM atlas_break');
  await attempt();
  await advance(db,c,'a',guard,run);
  assert.equal(calls,1);
  assert.equal(db.prepare('SELECT state FROM atlas_batches').get().state,'verify');
});
