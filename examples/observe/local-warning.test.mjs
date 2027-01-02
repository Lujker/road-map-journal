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

function fixture(t,channel='telegram',activity=false) {
  const root=mkdtempSync(join(tmpdir(),'atlas-warning-'));
  const db=openJobs(join(root,'state'));
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const config={workspace:root,fullAccess:true,directLaunch:true,reviewedProjects:new Set(['atlas']),
    projects:{atlas:{root,allowDevelop:true,allowEdits:true,trustedBranch:'main'}}};
  localControl(db,config,'owner',{action:'localResume'});
  const scope=JSON.stringify([config.workspace,config.projects.atlas]);
  const messages=[];
  const send=async text=>{messages.push(text);return 'receipt';};
  const tick=deliver=>localTick(db,config,'owner',()=>{},deliver,{allowWork:true,memory:0,channel,activity});
  const add=(id,delivery='idle',mode='analysis')=>{
    db.prepare('INSERT INTO jobs(id,owner,project,state,updated) VALUES(?,?,?,?,?)').run('job-'+id,'owner','atlas','running',Date.now());
    db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,job) VALUES(?,?,?,?,'bound',?,?)")
      .run(id,'owner',scope,JSON.stringify({project:'atlas',mode,task:id}),delivery,'job-'+id);
  };
  const complete=id=>db.prepare("UPDATE jobs SET state='completed',result='IDEA: полезная идея',updated=? WHERE id=?").run(Date.now(),'job-'+id);
  const ideas=()=>localControl(db,config,'owner',{action:'localPreference',task:'ideas'});
  return {db,config,scope,messages,send,tick,add,complete,ideas};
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

import { leaseDecision } from './local-run.mjs';
import { localState, replyToReport } from './local-lease.mjs';
import { commandControls } from './notify.mjs';

test('прямой ответ на отдельную инициативу продлевает срок один раз',async t=>{
  const f=fixture(t);
  f.ideas();
  f.add('direct');
  f.complete('direct');
  await f.tick(async text=>{
    assert.match(text,/Ответ до .*МСК → \+7/);
    return 'telegram:42';
  });
  const reply=()=>replyToReport(f.db,'owner',{senderId:'7',from:'7',messageId:'43',replyToId:'42'},
    {channelId:'telegram',conversationId:'7'});
  assert.equal(reply(),true);
  assert.equal(reply(),false);
  assert.equal(localState(f.db,'owner').generation,2);
});

for (const choice of ['renew','pause','expired']) test('отдельное напоминание без работ и отчётов · '+choice,async t=>{
  const f=fixture(t);
  const set=ms=>f.db.prepare('UPDATE local_leases SET expires=?').run(Date.now()+ms);
  const sent=[];
  const send=async (text,actions)=>{
    sent.push({text,controls:commandControls('telegram',actions)});
    return 'telegram:51';
  };
  set(25*3600000);
  await f.tick(send);
  assert.equal(sent.length,0);
  set(23*3600000);
  await f.tick(null);
  await f.tick(send);
  await f.tick(send);
  assert.equal(sent.length,1);
  assert.match(sent[0].text,/истекает .*МСК/);
  assert.deepEqual(sent[0].controls.channelData.telegram.buttons[0].map(b=>b.callback_data),
    ['atlas:lease renew 1','atlas:lease pause 1']);
  const click=(key,id=51)=>leaseDecision(f.db,'owner','lease '+key+' 1',id);
  assert.match(click('renew',52),/недействительно/);
  if (choice==='expired') {
    set(-1);
    await f.tick(send);
    assert.equal(localState(f.db,'owner').reason,'expired');
    assert.match(click('renew'),/недействительно/);
    assert.match(sent[1].text,/ОСТАНОВЛЕНА/);
  } else {
    const now=Date.now();
    const reply=click(choice);
    const state=localState(f.db,'owner');
    if (choice==='renew') {
      assert.match(reply,/продлена.*МСК/);
      assert.ok(state.expires>=now+7*86400000);
      assert.equal(state.generation,2);
    } else assert.equal(state.state,'paused');
    assert.match(click('pause'),/недействительно/);
    assert.match(click('renew'),/недействительно/);
    assert.deepEqual(localState(f.db,'owner'),state);
  }
});

test('неподтверждённая отправка не продлевает срок и не дублируется',async t=>{
  const f=fixture(t);
  f.db.prepare('UPDATE local_leases SET expires=?').run(Date.now()+3600000);
  const before=localState(f.db,'owner');
  let calls=0;
  const fail=async()=>{calls++;throw Error()};
  await f.tick(fail);
  await f.tick(fail);
  assert.equal(calls,1);
  assert.deepEqual(localState(f.db,'owner'),before);
  assert.match(leaseDecision(f.db,'owner','lease renew 1',51),/недействительно/);
});

import { activityDetails } from './idle-initiative.mjs';

for (const [result,mode,label] of [
  ['SKIP: no_signal','analysis','Анализ без предложения'],
  ['IDEA: Проверить границу диапазона.','analysis','Идея для проверки'],
  ['FIX: Возможна потеря строки.','analysis','Возможная ошибка'],
  ['RESEARCH: Проверены условия.','analysis','Результат анализа'],
  ['secret raw draft','develop','Без правок']
]) test('Telegram · краткий итог и уточнение после тишины · '+label,async t=>{
  const f=fixture(t,'telegram',true);
  f.add('quiet','idle',mode);
  f.complete('quiet');
  f.db.prepare("UPDATE jobs SET result=? WHERE id='job-quiet'").run(result);
  await f.tick(null);
  f.db.exec("UPDATE activity_start SET at=at-86400000");
  const sent=[];
  const send=async(text,actions)=>{sent.push({text,actions});return 'telegram:42'};
  await f.tick(send);
  await f.tick(send);
  assert.equal(sent.length,1);
  assert.ok(sent[0].text.includes(label),sent[0].text);
  assert.ok(sent[0].text.length<320);
  assert.equal(sent[0].actions[0][1],'activity');
  assert.doesNotMatch(sent[0].text,/secret raw draft/);
  assert.equal(localState(f.db,'owner').count,1);
  const details=activityDetails(f.db,'owner',f.config,42);
  assert.match(details,/atlas/);
  assert.doesNotMatch(details,/secret raw draft/);
  assert.equal(activityDetails(f.db,'other',f.config,42),undefined);
  assert.equal(activityDetails(f.db,'owner',f.config,43),undefined);
  f.config.reviewedProjects.clear();
  assert.equal(activityDetails(f.db,'owner',f.config,42),undefined);
});

test('Telegram · старые записи не рассылаются, ответ на идею видит её итог',async t=>{
  const f=fixture(t,'telegram',true);
  f.add('old');
  f.complete('old');
  f.ideas();
  const run=deliver=>localTick(f.db,f.config,'owner',()=>{},deliver,{allowWork:true,memory:0,channel:'telegram'});
  await run(null);
  f.db.exec("UPDATE idle_history SET at=at-86400000");
  const sent=[];
  const send=async text=>{sent.push(text);return 'telegram:'+sent.length};
  await f.tick(send);
  assert.equal(sent.length,0);
  f.db.exec("DELETE FROM idle_preferences");
  f.add('new');
  f.complete('new');
  await f.tick(send);
  f.add('check','idle','develop');
  f.db.exec("UPDATE local_work SET analysis_id='new' WHERE id='check'");
  assert.match(activityDetails(f.db,'owner',f.config,1),/Проверка в очереди|Проверка начата/);
  f.complete('check');
  f.db.exec("UPDATE jobs SET result='secret raw draft' WHERE id='job-check'");
  await f.tick(send);
  assert.equal(sent.length,2);
  assert.match(sent[1],/полезная идея/);
  assert.match(activityDetails(f.db,'owner',f.config,1),/Итог проверки/);
  assert.match(activityDetails(f.db,'owner',f.config,2),/Гипотеза · полезная идея/);
});

test('Telegram · потерянная квитанция не вызывает повтор уведомления',async t=>{
  const f=fixture(t,'telegram',true);
  f.add('lost');
  f.complete('lost');
  let calls=0;
  const fail=async()=>{calls++;throw Error('unknown')};
  await f.tick(fail);
  await f.tick(fail);
  assert.equal(calls,1);
  assert.equal(localState(f.db,'owner').count,0);
});

test('Telegram · короткое ревью сохраняет проверенные числа и кнопки решения',async t=>{
  const f=fixture(t,'telegram',true);
  await f.tick(null);
  f.add('review','idle','develop');
  f.db.exec(`UPDATE jobs SET state='review',ref='a123456789',edit='{"passedCount":8,"detected":true}' WHERE id='job-review';
    UPDATE local_work SET phase='done',delivery='recorded' WHERE id='review'`);
  f.db.prepare("INSERT INTO idle_history VALUES('review','owner','atlas','REVIEW','Проверено округление.',0,?)").run(Date.now());
  const sent=[];
  await f.tick(async(text,actions)=>{sent.push({text,actions});return 'telegram:98'});
  assert.equal(sent.length,1);
  assert.match(sent[0].text,/Пройдено тестов · 8/);
  assert.deepEqual(sent[0].actions.map(a=>a[1]),['activity','diff a123456789','discard a123456789']);
  assert.match(activityDetails(f.db,'owner',f.config,98),/Пройдено тестов · 8/);
});

import {feedControl,notifyIdleResults,resourcePlan,notifyHealth,previewIdeas,feedHealth} from './idle-initiative.mjs';

function feedFixture(t) {
  const f=fixture(t,'telegram',true), {db,config}=f;
  db.exec("CREATE TABLE activity_start(owner TEXT PRIMARY KEY,at INTEGER); INSERT INTO activity_start VALUES('owner',0)");
  const at=Date.UTC(2027,0,3,11);
  const control=(text,time=at)=>feedControl(db,'owner',config,text,time);
  const record=(id,kind='IDEA',when=at-86400000)=>{
    f.add(id);
    f.complete(id);
    db.prepare("UPDATE local_work SET delivery='recorded',phase='done' WHERE id=?").run(id);
    db.prepare('INSERT INTO idle_history VALUES(?,?,?,?,?,0,?)').run(id,'owner','atlas',kind,'Проверено '+id,when);
    if (kind==='REVIEW') db.prepare("UPDATE jobs SET state='review',ref='123456789a' WHERE id=?").run('job-'+id);
  };
  const publish=async(deliver=f.send)=>notifyIdleResults(db,config,'owner',[],()=>{},()=>f.scope,'telegram',deliver,null,true);
  return {...f,at,record,publish,control};
}

test('daily combines outcomes once, receipt survives, consent loss blocks history',async t=>{
  const f=feedFixture(t);
  t.mock.method(Date,'now',()=>f.at);
  f.record('one');f.record('two','REVIEW');
  assert.match(f.control('feed'),/все итоги/);
  f.control('feed daily');
  const sent=[];
  const deliver=async text=>{sent.push(text);return 'telegram:87'};
  await f.publish(deliver);await f.publish(deliver);
  assert.equal(sent.length,1);
  assert.match(sent[0],/итогов 2 · решений 1/);
  assert.match(f.control('history 2 atlas'),/receipt 87/);
  assert.match(f.control('history 2027-01-02 atlas'),/receipt 87/);
  assert.doesNotMatch(f.control('history 2027-01-03'),/receipt 87/);
  assert.throws(()=>f.control('history 2026-02-31'));
  assert.match(activityDetails(f.db,'owner',f.config,87),/Проверено one/);
  assert.match(f.control('week'),/7 дней/);
  f.config.reviewedProjects.clear();
  assert.doesNotMatch(f.control('history 2'),/Проверено/);
  assert.throws(()=>f.control('history 2 atlas'));
});

test('daily waits until the next morning and never replays an uncertain delivery',async t=>{
  const f=feedFixture(t);
  let now=f.at-6*3600000;
  t.mock.method(Date,'now',()=>now);
  f.record('day');f.control('feed daily');
  let calls=0;
  const lost=async()=>{calls++;throw Error('lost')};
  await f.publish(lost);assert.equal(calls,0);
  now=f.at;
  await f.publish(lost);await f.publish(lost);assert.equal(calls,1);
  assert.deepEqual(feedHealth(f.db,'owner',f.config,now).active,['delivery']);
});

test('decision mode never floods old notices after switching back',async t=>{
  const f=feedFixture(t);
  f.record('quiet');f.record('pending','REVIEW');
  f.control('feed decisions');
  await f.publish();f.control('feed all');await f.publish();
  assert.equal(f.messages.length,1);
  assert.match(f.control('history 7'),/quiet/);
  assert.equal(f.db.prepare("SELECT announced FROM idle_history WHERE id='quiet'").get().announced,0);
});

test('feedback is scoped, expires and cannot approve a proposal',async t=>{
  const f=feedFixture(t);
  f.record('pending','REVIEW');
  f.control('feedback later atlas 1');
  const preview=now=>previewIdeas(f.db,'owner',f.config,now)[0];
  assert.ok(preview(f.at).held);
  assert.ok(!preview(f.at+86400000).held);
  for(const k of ['useful','less','mute','priority']) {
    f.control('feedback '+k+' atlas'+(k==='priority'?' 2':''));
    assert.equal(preview(f.at).choice,k);
  }
  assert.match(f.control('ideas'),/ожидают решения/);
  f.control('feedback forget atlas');
  assert.equal(preview(f.at).choice,undefined);
  for(const bad of ['feedback priority atlas 0','feedback mute other','feedback apply atlas','feed push','history 31']) assert.throws(()=>f.control(bad));
  f.control('later 123456789a 2');
  const deliver=now=>notifyHealth(f.db,'owner',f.config,()=>{},f.send,now);
  await deliver(f.at);assert.equal(f.messages.length,0);
  await deliver(f.at+2*86400000);await deliver(f.at+3*86400000);
  assert.equal(f.messages.length,1);
  assert.equal(f.db.prepare("SELECT state FROM jobs WHERE ref='123456789a'").get().state,'review');
});

test('diagnostic transitions send one warning and one recovery',async t=>{
  const f=feedFixture(t);
  f.add('slow');
  f.db.prepare('UPDATE jobs SET updated=?').run(f.at-7200001);
  const tick=n=>notifyHealth(f.db,'owner',f.config,()=>{},f.send,f.at+n);
  await tick(0);await tick(1);
  f.complete('slow');
  await tick(2);await tick(3);
  assert.equal(f.messages.length,2);
  assert.match(f.messages[0],/двух часов/);
  assert.match(f.messages[1],/Сигнал снят/);
});

test('resource preview does not suggest a disabled fallback even if old data says ready',()=>{
  const text=resourcePlan([{agent:'terra',ready:false},{agent:'glm',ready:true,windows:[{remainingPercent:54}]}]);
  assert.match(text,/остаток неизвестен/);
  assert.doesNotMatch(text,/glm/i);
  assert.match(text,/Анализ отложен/);
  assert.match(resourcePlan([{agent:'terra',ready:true}]),/terra, независимое ревью astra/);
  assert.match(text,/независимое ревью/);
});

test('muted project retains queued work and does not displace independent projects',async t=>{
  const f=feedFixture(t);
  f.add('queued');
  f.db.exec("UPDATE local_work SET phase='ready',job=NULL; UPDATE jobs SET state='completed'");
  f.control('feedback mute atlas');
  await localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,selectCard:async()=>null,probe:assert.fail});
  assert.equal(f.db.prepare("SELECT phase FROM local_work WHERE id='queued'").get().phase,'ready');
  f.config.projects.other={...f.config.projects.atlas};
  f.config.reviewedProjects.add('other');
  const list=previewIdeas(f.db,'owner',f.config,f.at);
  assert.equal(list[0].project,'other');
  assert.equal(list[1].held,true);
  f.control('feedback forget atlas');
  assert.ok(previewIdeas(f.db,'owner',f.config,f.at).every(r=>!r.held));
});

test('persistent capacity and refusal signals survive a restart and stop after clearance',async t=>{
  const f=feedFixture(t);
  const {quotaMessages}=await import('./limits.mjs');
  f.add('retry');
  f.db.prepare("UPDATE local_work SET phase='ready',job=NULL,tries=3,next=?,reason=?").run(f.at+30000,Object.values(quotaMessages)[0]);
  const tick=(db,at)=>notifyHealth(db,'owner',f.config,()=>{},f.send,at);
  await tick(f.db,f.at);
  const again=openJobs(join(f.config.workspace,'state'));
  try {
    await tick(again,f.at+1);
    assert.equal(f.messages.length,1);
    assert.match(f.messages[0],/отказы запуска/);
    assert.match(f.messages[0],/лимита/);
    assert.match(f.messages[0],/МСК/);
    again.exec("UPDATE local_work SET phase='done'");
    await tick(again,f.at+2);await tick(again,f.at+3);
    assert.equal(f.messages.length,2);
  } finally {again.close();}
});

test('old review overlap is rechecked without consuming or launching the pending job',async t=>{
  const {idleStatus,refusalReasons}=await import('./idle-initiative.mjs');
  const f=feedFixture(t);
  f.add('queued');
  f.db.prepare("UPDATE local_work SET phase='ready',job=NULL,tries=5,reason=?,args=json_set(args,'$.files',json(?))")
    .run(refusalReasons.pending,'["one.mjs","two.test.mjs"]');
  f.db.exec(`UPDATE jobs SET state='review',files='["two.test.mjs"]'`);
  assert.ok(feedHealth(f.db,'owner',f.config).active.includes('refused'));
  f.db.exec("UPDATE jobs SET state='discarded'");
  assert.match(idleStatus(f.db,'owner',f.config).current.reason,/снято/);
  assert.deepEqual(feedHealth(f.db,'owner',f.config).active,[]);
  assert.equal(f.db.prepare('SELECT phase FROM local_work').get().phase,'ready');
});

test('topic settings filter only matching findings and expire without touching review or lease',async t=>{
  const f=feedFixture(t);
  let now=f.at;
  t.mock.method(Date,'now',()=>now);
  f.record('one');f.record('two','REVIEW');f.record('three','NO_CHANGE');
  const lease=()=>f.db.prepare('SELECT * FROM local_leases').all();
  const before=lease();
  const score=()=>previewIdeas(f.db,'owner',f.config,now)[0].score;
  const orig=score();
  f.control('feedback useful atlas:ideas');assert.equal(score(),orig+1);
  f.control('feedback less atlas:ideas');assert.equal(score(),orig-1);
  f.control('feedback mute atlas:ideas');
  f.control('feedback later atlas:checks 1');
  assert.match(f.control('feedback'),/atlas:ideas/);
  assert.throws(()=>f.control('feedback mute atlas:review'));
  assert.throws(()=>f.control('feedback mute atlas:ideas:extra'));
  assert.throws(()=>f.control('feedback priority atlas:ideas 2'));
  assert.throws(()=>f.control('feedback mute unknown:checks'));
  await f.publish();assert.equal(f.messages.length,1);
  assert.equal(f.db.prepare("SELECT announced FROM idle_history WHERE kind='REVIEW'").get().announced,1);
  now+=86400000;
  await f.publish();assert.equal(f.messages.length,2);
  assert.equal(f.db.prepare("SELECT announced FROM idle_history WHERE kind='IDEA'").get().announced,0);
  f.control('feedback forget atlas:ideas',now);
  assert.doesNotMatch(f.control('feedback',now),/atlas:ideas/);
  assert.deepEqual(lease(),before);
});

for(const failure of ['empty','reject']) test('uncertain reminder warns once, never replays · '+failure,async t=>{
  const f=feedFixture(t);
  f.record('pending','REVIEW');
  f.control('later 123456789a 0');
  let attempts=0;
  await notifyHealth(f.db,'owner',f.config,()=>{},async()=>{attempts++;if(failure==='reject')throw Error();return '';},f.at);
  assert.equal(attempts,1);
  assert.deepEqual(feedHealth(f.db,'owner',f.config,f.at+300001).active,['delivery']);
  for(const n of [300001,600001])await notifyHealth(f.db,'owner',f.config,()=>{},f.send,f.at+n);
  assert.equal(f.messages.length,1);
  assert.match(f.messages[0],/Обнаружено/);
  assert.match(f.control('history 7'),/pending/);
});
