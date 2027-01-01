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
