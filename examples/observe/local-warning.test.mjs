import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { expiryWarning, stopText, localControl, localTick } from './local-run.mjs';
import { openJobs } from './jobs.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('предупреждение показывается за последние 24 часа с временем МСК', () => {
  const expires=Date.UTC(2026,0,2,12,34,56);
  assert.match(expiryWarning(expires,expires-86400000), /02\.01\.2026.*15:34:56.*МСК/);
  assert.equal(expiryWarning(expires,expires-86400001),'');
  assert.equal(expiryWarning(expires,expires),'');
  assert.equal(expiryWarning(null,expires),'');
});

test('пауза reports описана как прежнее правило', () => {
  assert.match(stopText({reason:'reports'}),/прежнему правилу: 10 отчётов без ответа/);
});

function fixture(t,channel='telegram') {
  const root=mkdtempSync(join(tmpdir(),'atlas-warning-'));
  const db=openJobs(join(root,'state'));
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const config={workspace:root,fullAccess:true,directLaunch:true,reviewedProjects:new Set(['atlas']),
    projects:{atlas:{root,allowDevelop:true,allowEdits:true,trustedBranch:'main'}}};
  localControl(db,config,'owner',{action:'localResume'});
  const scope=JSON.stringify([config.workspace,config.projects.atlas]);
  const messages=[];
  const send=async text=>{messages.push(text);return 'receipt';};
  const tick=deliver=>localTick(db,config,'owner',()=>{},deliver,{allowWork:true,memory:0,channel});
  const add=(id,delivery='idle',mode='analysis')=>{
    db.prepare('INSERT INTO jobs(id,owner,project,state,updated) VALUES(?,?,?,?,?)').run('job-'+id,'owner','atlas','running',Date.now());
    db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,job) VALUES(?,?,?,?,'bound',?,?)")
      .run(id,'owner',scope,JSON.stringify({project:'atlas',mode,task:id}),delivery,'job-'+id);
  };
  const complete=id=>db.prepare("UPDATE jobs SET state='completed',result='IDEA: полезная идея',updated=? WHERE id=?").run(Date.now(),'job-'+id);
  const ideas=()=>localControl(db,config,'owner',{action:'localPreference',task:'ideas'});
  return {db,scope,messages,send,tick,add,complete,ideas};
}

test('в режиме идей фоновый анализ сообщает только итог без повторов',async t=>{
  const f=fixture(t);
  f.ideas();
  f.add('work');
  await f.tick(null);
  assert.equal(f.messages.length,0);
  await f.tick(f.send); await f.tick(f.send);
  assert.deepEqual(f.messages,[]);
  f.complete('work');
  await f.tick(f.send); await f.tick(f.send);
  assert.equal(f.messages.length,1);
  assert.match(f.messages[0],/полезная идея/);
});

test('в режиме идей тихое завершение сохраняется до отложенной сводки',async t=>{
  const f=fixture(t);
  f.ideas();
  f.add('quiet');
  f.complete('quiet');
  await f.tick(null);
  assert.equal(f.db.prepare("SELECT delivery FROM local_work WHERE id='quiet'").get().delivery,'recorded');
  await f.tick(f.send);
  assert.equal(f.messages.length,0);
  f.db.prepare("UPDATE idle_history SET at=? WHERE id='quiet'").run(Date.now()-7*60*60*1000);
  await f.tick(f.send); await f.tick(f.send);
  assert.equal(f.messages.length,1);
  assert.match(f.messages[0],/полезная идея/);
});

for (const channel of ['telegram','vk']) test('автоматический анализ не рассылает непроверенную идею даже позднее · '+channel,async t=>{
  const f=fixture(t,channel);
  f.add('work'); f.complete('work');
  await f.tick(f.send);
  f.db.prepare("UPDATE idle_history SET at=? WHERE id='work'").run(Date.now()-7*60*60*1000);
  f.ideas();
  await f.tick(f.send);
  assert.deepEqual(f.messages,[]);
  assert.equal(f.db.prepare("SELECT delivery FROM local_work WHERE id='work'").get().delivery,'internal');
});

test('BLOCKED без задания сообщает причину один раз',async t=>{
  const f=fixture(t,'vk');
  f.db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,reason) VALUES('blocked','owner',?,?,'done','idle','Доступ отозван')")
    .run(f.scope,JSON.stringify({project:'atlas',mode:'analysis',task:'blocked'}));
  await f.tick(f.send); await f.tick(f.send);
  assert.equal(f.messages.length,1);
  assert.match(f.messages[0],/Доступ отозван/);
  assert.doesNotMatch(f.messages[0],/[`*]/);
});

test('обычный localPlan без шагов сообщает о запуске в VK',async t=>{
  const f=fixture(t,'vk');
  f.add('manual',null,'develop');
  await f.tick(f.send); await f.tick(f.send);
  assert.deepEqual(f.messages,['🔄 Atlas · Идёт разработка\nРаботаю локально. Отвечать не нужно.']);
});
