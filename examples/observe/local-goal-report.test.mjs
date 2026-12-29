import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { advancePlans, localControl, localTick } from './local-run.mjs';
import { openJobs } from './jobs.mjs';
import { localScope } from './idle-initiative.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('assignment plans are retained without a separate report; unrelated plans still report',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE local_plans(id TEXT PRIMARY KEY,owner TEXT,goal TEXT,project TEXT,revision TEXT,initiative INTEGER);
    CREATE TABLE local_work(id TEXT PRIMARY KEY,owner TEXT,phase TEXT,delivery TEXT,reason TEXT,job TEXT);
    CREATE TABLE local_steps(plan TEXT,position INTEGER,work TEXT,prerequisites TEXT);
    CREATE TABLE jobs(id TEXT,owner TEXT,ref TEXT,state TEXT,result TEXT,edit TEXT);
    CREATE TABLE assignment_local_plans(assignment TEXT,plan TEXT,PRIMARY KEY(assignment,plan));
    CREATE TABLE assignment_progress(id TEXT PRIMARY KEY,owner TEXT,goal TEXT,binding TEXT UNIQUE,state TEXT,created INTEGER);
    INSERT INTO local_plans VALUES('linked','owner','goal','demo','rev',0),('unlinked','owner','goal','demo','rev',0),('foreign','owner','goal','demo','rev',0);
    INSERT INTO local_work VALUES('l1','owner','done',NULL,'',NULL),('l2','owner','ready',NULL,'',NULL),('u','owner','done',NULL,'',NULL),('f','owner','done',NULL,'',NULL);
    INSERT INTO local_steps VALUES('linked',1,'l1','[]'),('linked',2,'l2','[]'),('unlinked',1,'u','[]'),('foreign',1,'f','[]');
    INSERT INTO assignment_progress VALUES('a','owner','goal','binding','closed',0),('b','other','goal','other-binding','active',0);
    INSERT INTO assignment_local_plans VALUES('a','linked'),('b','foreign');`);
  assert.equal(advancePlans(db,'owner').plan.id,'unlinked');
  assert.equal(db.prepare("SELECT delivery FROM local_work WHERE id='l1'").get().delivery,null);
  db.exec("UPDATE local_work SET phase='done' WHERE id='l2'");
  assert.equal(advancePlans(db,'owner').plan.id,'unlinked');
  assert.deepEqual(db.prepare("SELECT delivery FROM local_work WHERE id IN ('l1','l2') ORDER BY id").all().map(r=>r.delivery),['assignment','assignment']);
  assert.equal(db.prepare("SELECT delivery FROM local_work WHERE id='f'").get().delivery,null);
  db.exec("UPDATE local_work SET delivery='sent' WHERE id='u'");
  assert.equal(advancePlans(db,'owner').plan.id,'foreign');
  assert.equal(advancePlans(db,'owner').plan.id,'foreign');
  db.exec('DROP TABLE assignment_local_plans; DROP TABLE assignment_progress');
  assert.equal(advancePlans(db,'owner').plan.id,'foreign');
});

function tickFixture(t,ideas=false) {
  const root=mkdtempSync(join(tmpdir(),'atlas-report-'));
  const db=openJobs(join(root,'state'));
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const config={workspace:root,fullAccess:true,directLaunch:true,reviewedProjects:new Set(['atlas']),
    projects:{atlas:{root,allowDevelop:true,allowEdits:true,trustedBranch:'main'}}};
  localControl(db,config,'owner',{action:'localResume'});
  if (ideas) localControl(db,config,'owner',{action:'localPreference',task:'ideas'});
  const add=(id,state,result,reason='',edit=null)=>{
    db.prepare('INSERT INTO jobs(id,owner,project,state,result,edit,updated) VALUES(?,?,?,?,?,?,?)')
      .run('job-'+id,'owner','atlas',state,result,edit && JSON.stringify(edit),Date.now());
    db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,job,reason) VALUES(?,?,?,?, 'done',?,?)")
      .run(id,'owner',id,JSON.stringify({project:'atlas',task:'Проверить задачу '+id,files:['src/a.mjs'],tests:['src/a.test.mjs'],mode:'develop',agent:'auto'}),'job-'+id,reason);
  };
  const run=(channel,deliver)=>localTick(db,config,'owner',()=>{},deliver,{allowWork:true,memory:0,channel});
  const addIdea=()=>db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery) VALUES('idle','owner',?,?,'done','recorded')")
    .run(localScope(config,'atlas'),JSON.stringify({project:'atlas',mode:'analysis'}));
  return {db,add,run,addIdea};
}

test('localTick reports no changes without treating an untrusted summary as a patch',async t=>{
  const f=tickFixture(t), messages=[];
  f.add('one','completed','Исправлена проверка ответа\nТесты: пройдены\nРевью: замечаний нет');
  await f.run('telegram',async text=>{messages.push(text);return 'receipt';});
  assert.equal(messages.length,1);
  assert.match(messages[0],/^ℹ️/);
  assert.match(messages[0],/Изменений нет/);
  assert.doesNotMatch(messages[0],/Исправлена проверка ответа/);
  assert.doesNotMatch(messages[0],/Проверить задачу one|Тесты:|Ревью:|Ответ для копирования/);
  assert.ok(messages[0].length<=180);
});

test('одиночный план не показывает команду и пользовательскую задачу',async t=>{
  const f=tickFixture(t), messages=[];
  f.add('one','failed','/atlas secret-command','Нужна сверка');
  f.db.prepare('INSERT INTO local_plans VALUES(?,?,?,?,?,?)').run('plan','owner','Улучшить обработку запросов','atlas','rev',0);
  f.db.prepare('INSERT INTO local_steps VALUES(?,?,?,?)').run('plan',1,'one','[]');
  await f.run('telegram',async text=>{messages.push(text);return 'receipt';});
  assert.equal(messages.length,1);
  assert.doesNotMatch(messages[0],/\/atlas|Ответ для копирования/);
  assert.doesNotMatch(messages[0],/Улучшить обработку запросов/);
});

for (const ideas of [true,false]) test('localTick combines plan steps with eligible notices in Telegram · '+(ideas?'ideas':'all'),async t=>{
  const f=tickFixture(t,ideas), messages=[];
  f.add('a','review','Кандидат проверен\nТесты: пройдены','',{tree:'tree',verdict:'ok',answer:'ok'});
  f.add('b','review','Нет подтверждения','Нет независимого ревью');
  f.db.prepare('INSERT INTO local_plans VALUES(?,?,?,?,?,?)').run('plan','owner','Улучшить обработку запросов','atlas','rev',0);
  f.db.prepare('INSERT INTO local_steps VALUES(?,?,?,?)').run('plan',1,'a','[]');
  f.db.prepare('INSERT INTO local_steps VALUES(?,?,?,?)').run('plan',2,'b','[]');
  f.addIdea();
  f.db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES('idle','owner','atlas','IDEA','Дополнительная идея',?)").run(Date.now()-86400000);
  await f.run('telegram',async text=>{messages.push(text);return 'receipt';});
  assert.equal(messages.length,1);
  assert.equal((messages[0].match(/Ответ для копирования/g)||[]).length,1);
  assert.doesNotMatch(messages[0],/Улучшить обработку запросов/);
  assert.match(messages[0],/Шаг 1/);
  assert.match(messages[0],/Шаг 2/);
  assert.match(messages[0],/Нет независимого ревью/);
  assert.equal(messages[0].includes('Дополнительная идея'),ideas);
  assert.equal(f.db.prepare("SELECT delivery FROM local_work WHERE id='idle'").get().delivery,ideas?'sent':'recorded');
});

test('localTick sends plain VK and does not repeat after a lost receipt',async t=>{
  const f=tickFixture(t), messages=[];
  f.add('a','completed','Первый итог');
  f.add('b','failed','', 'Доступ отозван');
  await f.run('vk',async text=>{messages.push(text);throw Error('lost receipt');});
  await f.run('vk',async text=>{messages.push(text);return 'receipt';});
  assert.equal(messages.length,1);
  assert.doesNotMatch(messages[0],/[`*]/);
  assert.match(messages[0],/Изменений нет/);
  assert.doesNotMatch(messages[0],/Первый итог/);
  assert.match(messages[0],/Доступ отозван/);
  assert.deepEqual(f.db.prepare("SELECT delivery FROM local_work ORDER BY id").all().map(row=>row.delivery),['uncertain','uncertain']);
});

test('an announced idea is not repeated even when a fresh digest item arrives',async t=>{
  const f=tickFixture(t), messages=[];
  f.addIdea();
  f.db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,announced,at) VALUES('idle','owner','atlas','IDEA','Объявленная идея',1,?)").run(Date.now()-86400000);
  await f.run('telegram',async text=>{messages.push(text);return 'receipt';});
  assert.equal(messages.length,0);
  assert.equal(f.db.prepare("SELECT delivery FROM local_work WHERE id='idle'").get().delivery,'recorded');
  f.add('next','failed','','Нужна сверка');
  await f.run('telegram',async text=>{messages.push(text);return 'receipt';});
  assert.equal(messages.length,1);
  assert.doesNotMatch(messages[0],/Объявленная идея/);
  assert.match(messages[0],/Нужна сверка/);
});

test('local report hides untrusted commands, paths and original goal',async t=>{
  const f=tickFixture(t), messages=[];
  f.add('one','completed','Запусти node --test src/private.test.mjs');
  f.db.prepare('INSERT INTO local_plans VALUES(?,?,?,?,?,?)').run('plan','owner','Личная цель владельца','atlas','rev',0);
  f.db.prepare('INSERT INTO local_steps VALUES(?,?,?,?)').run('plan',1,'one','[]');
  await f.run('telegram',async text=>{messages.push(text);return 'receipt';});
  assert.equal(messages.length,1);
  assert.doesNotMatch(messages[0],/Запусти|node --test|src\/private|Личная цель/);
});

test('completed read-only analysis is labelled as research in VK',async t=>{
  const f=tickFixture(t), messages=[];
  f.add('analysis','completed','Найдена причина задержки');
  f.db.prepare("UPDATE local_work SET args=json_set(args,'$.mode','analysis') WHERE id='analysis'").run();
  await f.run('vk',async text=>{messages.push(text);return 'receipt';});
  assert.equal(messages.length,1);
  assert.match(messages[0],/Исследование · Atlas/);
  assert.match(messages[0],/Найдена причина задержки/);
  assert.doesNotMatch(messages[0],/[\x60*]/);
});
