import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { beginProgress, discoverProgress, trackLaunch, linkLaunch, linkLocalPlan, endProgress, detachRuns, checklist } from './assignment.mjs';
import { request, decide, approved, revokeAll, revokeOwner, finishGoal, registerConsent, amendGoal, initialMode, quickTopic, ownerMessage } from './assignment.mjs';

test('local plans survive restart, remain owner scoped and gate finish', () => {
  const dir=mkdtempSync('/tmp/atlas-local-progress-'), path=join(dir,'db');
  let db;
  try {
    db=new DatabaseSync(path);
    db.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT);
      CREATE TABLE local_plans(id TEXT PRIMARY KEY, owner TEXT NOT NULL);
      CREATE TABLE local_steps(plan TEXT, position INTEGER, work TEXT UNIQUE, PRIMARY KEY(plan,position));
      CREATE TABLE local_work(id TEXT PRIMARY KEY, owner TEXT NOT NULL, phase TEXT);
      CREATE TABLE local_leases(owner TEXT PRIMARY KEY, state TEXT, expires INTEGER);`);
    const key=JSON.stringify(['owner','s','run']);
    const grant=request(db,key,'goal'); decide(db,key,grant.id,true);
    const id=beginProgress(db,'owner',key,'goal');
    db.exec("INSERT INTO local_plans VALUES('plan','owner'),('foreign','other'); INSERT INTO local_work VALUES('work','owner','ready'); INSERT INTO local_steps VALUES('plan',1,'work');");
    linkLocalPlan(db,'other',key,'plan');
    linkLocalPlan(db,'owner',key,'foreign');
    linkLocalPlan(db,'owner','missing','plan');
    assert.deepEqual(discoverProgress(db,'owner')[0].plans,[]);
    db.exec('BEGIN');
    linkLocalPlan(db,'owner',key,'plan');
    linkLocalPlan(db,'owner',key,'plan');
    db.exec('COMMIT');
    assert.equal(db.prepare('SELECT count(*) AS n FROM assignment_local_plans').get().n,1);
    db.prepare("INSERT INTO local_leases VALUES('owner','active',?)").run(Date.now()+3600000);
    db.close();
    db=new DatabaseSync(path);
    assert.deepEqual(discoverProgress(db,'owner')[0].plans,[{id:'plan',unfinished:1}]);
    assert.deepEqual(discoverProgress(db,'other'),[]);
    assert.deepEqual(finishGoal(db,'owner',key),{closed:false,next:'wait',plan:'plan'});
    assert.equal(approved(db,key),true);
    db.prepare("UPDATE local_leases SET expires=? WHERE owner='owner'").run(Date.now()+60000);
    db.exec("UPDATE local_work SET phase='bound' WHERE id='work'");
    assert.deepEqual(finishGoal(db,'owner',key),{closed:false,next:'wait',plan:'plan'});
    db.exec("UPDATE local_work SET phase='ready' WHERE id='work'");
    assert.deepEqual(finishGoal(db,'owner',key),{closed:false,next:'blocked'});
    assert.equal(approved(db,key),false);
    assert.equal(discoverProgress(db,'owner')[0].attached,false);
    const resumed=JSON.stringify(['owner','s','resumed']);
    const resumedGrant=request(db,resumed,'goal'); decide(db,resumed,resumedGrant.id,true);
    beginProgress(db,'owner',resumed,'goal',id);
    db.exec("UPDATE local_leases SET state='paused' WHERE owner='owner'");
    assert.deepEqual(finishGoal(db,'owner',resumed),{closed:false,next:'blocked'});
    assert.equal(approved(db,resumed),false);
    assert.equal(discoverProgress(db,'owner')[0].attached,false);
    const fresh=JSON.stringify(['owner','s','fresh']);
    const next=request(db,fresh,'goal'); decide(db,fresh,next.id,true);
    beginProgress(db,'owner',fresh,'goal',id);
    db.exec("UPDATE local_leases SET state='active',expires=0 WHERE owner='owner'");
    assert.deepEqual(finishGoal(db,'owner',fresh),{closed:false,next:'blocked'});
    const last=JSON.stringify(['owner','s','last']);
    const finalGrant=request(db,last,'goal'); decide(db,last,finalGrant.id,true);
    beginProgress(db,'owner',last,'goal',id);
    db.exec("UPDATE local_work SET phase='done' WHERE id='work'");
    assert.deepEqual(discoverProgress(db,'owner')[0].plans,[{id:'plan',unfinished:0}]);
    checklist(db,'owner',last,{criteria:['one'],item:1,outcome:'done',evidence:'commit abc1234'});
    const review=finishGoal(db,'owner',last);
    assert.equal(review.next,'continue');
    assert.match(review.item.title,/goal/);
    assert.deepEqual(finishGoal(db,'owner',last),review);
    checklist(db,'owner',last,{item:review.item.item,outcome:'done',evidence:'Исходная цель проверена'});
    db.exec("INSERT INTO local_plans VALUES('second','owner'); INSERT INTO local_work VALUES('work2','owner','done'); INSERT INTO local_steps VALUES('second',1,'work2');");
    linkLocalPlan(db,'owner',last,'second');
    const reopened=finishGoal(db,'owner',last);
    assert.equal(reopened.next,'continue');
    assert.equal(reopened.item.item,review.item.item);
    assert.equal(reopened.item.evidence,null);
    checklist(db,'owner',last,{item:review.item.item,outcome:'done',evidence:'Цель сверена после второго плана'});
    assert.deepEqual(finishGoal(db,'owner',last),{closed:true,next:'ready'});
    assert.deepEqual(discoverProgress(db,'owner'),[]);
  } finally { if (db) db.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('a direct persistent browser goal cannot leak an ungrounded final after a missing begin',t=>{
  const dir=mkdtempSync('/tmp/atlas-browser-goal-'), path=join(dir,'db');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const open=()=>new DatabaseSync(path), hooks={}, owner='telegram:7';
  const ctx={sessionKey:'s',runId:'run',trigger:'user',senderId:'7',channel:'telegram'};
  const key=JSON.stringify([owner,ctx.sessionKey,ctx.runId]);
  let turn;
  const goal='В браузере открой страницу, добавь две записи и проверь после перезагрузки.';
  registerConsent({on:(name,fn)=>{hooks[name]=fn},runtime:{config:{current:()=>({})}}},open,
    (_,channel,id)=>channel==='telegram'&&id==='7'?owner:null,()=>true,()=>false,undefined,undefined,()=>turn);
  const event={lastAssistantMessage:'Всё готово'};
  for (const extra of [{isGroup:true},{senderIsOwner:false},{abortSignal:{aborted:true}},{senderId:'8'}]) {
    turn={key,goal,initial:'persistent'};
    hooks.before_agent_finalize(event,{...ctx,...extra});
    assert.ok(!turn.registered);
  }
  turn={key,goal,initial:'persistent'};
  const response=hooks.before_agent_finalize(event,ctx);
  assert.match(response.retry.instruction,/hostBrowser/);
  assert.equal(turn.registered,true);
  assert.equal(hooks.before_agent_finalize(event,ctx).action,'revise');
  for(const kind of ['block','final'])
    assert.equal(hooks.reply_payload_sending({kind,payload:{text:event.lastAssistantMessage}},ctx)?.cancel,true);
  const db=open();
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM assignment_progress').get().n,1);
    assert.ok(beginProgress(db,owner,key,goal,undefined,true,{criteria:['Проверить страницу']}));
    assert.equal(db.prepare('SELECT count(*) n FROM assignment_progress').get().n,1);
  } finally {db.close();}
});

test('finalize revises only an authorized run with exactly bound progress', () => {
  const dir=mkdtempSync('/tmp/atlas-finalize-'), path=join(dir,'db');
  try {
    const open=()=>new DatabaseSync(path), handlers={};
    let full=false, denied=false, allow=['telegram:7','vk:7'];
    const config=()=>({commands:{ownerAllowFrom:allow}});
    const identify=(cfg,channel,sender)=>cfg.commands.ownerAllowFrom.includes(`${channel}:${sender}`)?`${channel}:${sender}`:null;
    registerConsent({on:(name,fn)=>{handlers[name]=fn},runtime:{config:{current:config}}},open,identify,()=>full,()=>denied);
    const ctx={sessionKey:'s',runId:'run'};
    const owner='telegram:7', key=JSON.stringify([owner,'s','run']);
    let db=open();
    const grant=request(db,key,'goal'); decide(db,key,grant.id,true);
    beginProgress(db,owner,key,'goal'); db.close();
    const finalize=handlers.before_agent_finalize, result=finalize({},ctx);
    assert.equal(result.action,'revise');
    assert.ok(result.reason);
    assert.equal(result.retry.idempotencyKey,'atlas-goal');
    assert.equal(result.retry.maxAttempts,3);
    assert.match(result.retry.instruction,/checklist/);
    assert.match(result.retry.instruction,/end/);
    assert.equal(finalize({}, {...ctx,channelId:'telegram'}).action,'revise');
    assert.equal(finalize({}, {...ctx,trigger:'user'}).action,'revise');
    assert.equal(finalize({}, {...ctx,requester:{channel:'telegram',senderId:'7'}}).action,'revise');
    assert.equal(finalize({}, {...ctx,requester:{channel:'telegram',senderId:'8'}}),undefined);
    for (const changed of [{runId:'other'},{sessionKey:'other'},{channelId:'vk'},{trigger:'cron'},{abortSignal:{aborted:true}}]) assert.equal(finalize({}, {...ctx,...changed}),undefined);
    assert.equal(finalize({stopHookActive:true},ctx).action,'revise');
    assert.equal(finalize({},{...ctx,stopHookActive:true}).action,'revise');
    allow=[]; assert.equal(finalize({},ctx),undefined); allow=['telegram:7','vk:7'];
    denied=true; assert.equal(finalize({},ctx),undefined); denied=false;
    db=open(); const otherKey=JSON.stringify(['vk:7','s','run']); beginProgress(db,'vk:7',otherKey,'other'); db.close();
    assert.equal(finalize({},ctx),undefined);
    assert.equal(finalize({}, {...ctx,channelId:'telegram'}).action,'revise');
    db=open(); endProgress(db,'vk:7',otherKey); endProgress(db,owner,key); db.close();
    assert.equal(finalize({},ctx),undefined);
    db=open(); beginProgress(db,owner,key,'goal'); db.prepare("UPDATE assignments SET state='closed' WHERE id=?").run(grant.id); db.close();
    assert.equal(finalize({},ctx),undefined);
    full=true; assert.equal(finalize({},ctx).action,'revise');
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('finishGoal requires a successful terminal job or a verified successor and scopes grant closure', () => {
  for (const state of ['merged','completed','review','discarded','stopped','superseded','limit','expired']) {
    const db=new DatabaseSync(':memory:');
    db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT)');
    const key=JSON.stringify(['owner','s',state]);
    const grant=request(db,key,'goal'); decide(db,key,grant.id,true);
    const id=beginProgress(db,'owner',key,'goal');
    checklist(db,'owner',key,{criteria:['one'],item:1,outcome:'done',evidence:'commit abc1234'});
    db.prepare('INSERT INTO jobs VALUES(?,?,?,?,?)').run('j','r','p','owner',state);
    db.prepare('INSERT INTO assignment_jobs VALUES(?,?,?,?)').run(id,'j','r','p');
    if (!['merged','completed','review'].includes(state)) {
      const problem=finishGoal(db,'owner',key);
      assert.equal(problem.next,'inspect');
      assert.equal(problem.ref,'r');
      assert.equal(approved(db,key),true);
      assert.equal(discoverProgress(db,'owner')[0].attached,true);
      db.exec("UPDATE jobs SET state='completed'");
    }
    const review=finishGoal(db,'owner',key);
    checklist(db,'owner',key,{item:review.item.item,outcome:'done',evidence:'commit abc1234'});
    assert.deepEqual(finishGoal(db,'owner',key),{closed:true,next:'ready'});
    db.close();
  }
  const db=new DatabaseSync(':memory:');
  const key=JSON.stringify(['owner','s','run']);
  const grant=request(db,key,'goal'); decide(db,key,grant.id,true);
  const id=beginProgress(db,'owner',key,'goal');
  detachRuns(db,['run']);
  assert.deepEqual(finishGoal(db,'owner',key,id),{closed:false,next:'inspect'});
  assert.equal(approved(db,key),true);
  assert.deepEqual(finishGoal(db,'owner',key),{closed:true,next:'ready'});
  assert.deepEqual(finishGoal(db,'owner',key),{closed:false,next:'inspect'});
  db.close();
});

test('finishGoal guards progress and preserves consent until completion or blocking', () => {
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT)');
  const key=JSON.stringify(['owner','s','run']);
  const grant=request(db,key,'goal'); decide(db,key,grant.id,true);
  const id=beginProgress(db,'owner',key,'goal');
  assert.deepEqual(finishGoal(db,'owner',key),{closed:false,next:'plan'});
  checklist(db,'owner',key,{criteria:['one','two']});
  assert.equal(finishGoal(db,'owner',key).item.item,1);
  db.prepare("INSERT INTO assignment_launches VALUES(?, 'uncertain', NULL, NULL)").run(id);
  assert.deepEqual(finishGoal(db,'owner',key),{closed:false,next:'inspect'});
  db.prepare('DELETE FROM assignment_launches WHERE assignment=?').run(id);
  db.exec("INSERT INTO jobs VALUES('job','ref','p','owner','running')");
  db.prepare("INSERT INTO assignment_jobs VALUES(?,'job','ref','p')").run(id);
  assert.deepEqual(finishGoal(db,'owner',key),{closed:false,next:'wait'});
  db.exec("DELETE FROM jobs WHERE id='job'");
  assert.deepEqual(finishGoal(db,'owner',key),{closed:false,next:'inspect'});
  assert.equal(approved(db,key),true);
  db.prepare('DELETE FROM assignment_jobs WHERE assignment=?').run(id);
  checklist(db,'owner',key,{item:1,outcome:'blocked',evidence:'waiting'});
  assert.equal(finishGoal(db,'owner',key).next,'continue');
  checklist(db,'owner',key,{item:2,outcome:'done',evidence:'commit abc1234'});
  assert.equal(finishGoal(db,'owner',key).next,'continue');
  checklist(db,'owner',key,{item:1,outcome:'blocked',evidence:'Пробовал: проверить доступ; Нужен владелец: кто предоставит доступ?'});
  assert.deepEqual(finishGoal(db,'owner',key),{closed:false,next:'blocked'});
  assert.equal(approved(db,key),false);
  assert.equal(discoverProgress(db,'owner')[0].attached,false);
  assert.deepEqual(finishGoal(db,'owner',key,id),{closed:false,next:'inspect'});
  const fresh=JSON.stringify(['owner','s','fresh']);
  const next=request(db,fresh,'goal'); decide(db,fresh,next.id,true);
  beginProgress(db,'owner',fresh,'goal',id);
  checklist(db,'owner',fresh,{item:1,outcome:'done',evidence:'fixed in commit abc1234'});
  const review=finishGoal(db,'owner',fresh);
  checklist(db,'owner',fresh,{item:review.item.item,outcome:'done',evidence:'commit abc1234'});
  db.exec("CREATE TRIGGER fail_finish BEFORE UPDATE OF state ON assignments WHEN NEW.state='closed' BEGIN SELECT RAISE(ABORT,'fail'); END");
  assert.throws(()=>finishGoal(db,'owner',fresh));
  assert.equal(approved(db,fresh),true);
  assert.equal(discoverProgress(db,'owner')[0].attached,true);
  db.exec('DROP TRIGGER fail_finish');
  assert.deepEqual(finishGoal(db,'owner',fresh),{closed:true,next:'ready'});
  assert.equal(approved(db,fresh),false);
  assert.deepEqual(discoverProgress(db,'owner'),[]);
  db.close();
});

test('progress survives restart and rebinds without transferring consent', () => {
  const dir=mkdtempSync('/tmp/atlas-progress-'), path=join(dir,'db');
  try {
    let db=new DatabaseSync(path);
    db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT)');
    const old=JSON.stringify(['owner','session','old']), fresh=JSON.stringify(['owner','session','fresh']);
    const consent=request(db,old,'goal'); decide(db,old,consent.id,true);
    const id=beginProgress(db,'owner',old,'goal');
    assert.equal(beginProgress(db,'owner',old,'goal'),id);
    const launch={project:'demo',agent:'terra',task:'goal'};
    const tracked=trackLaunch(db,'owner',old,launch);
    assert.equal(tracked.replay,false);
    assert.equal(discoverProgress(db,'owner')[0].uncertain,0);
    assert.equal(trackLaunch(db,'owner',old,launch).replay,false);
    db.exec("BEGIN; INSERT INTO jobs VALUES('job','abc','demo','owner','running'); COMMIT");
    assert.equal(linkLaunch(db,tracked,'abc'),true);
    assert.equal(linkLaunch(db,tracked,'abc'),false);
    assert.equal(discoverProgress(db,'owner')[0].uncertain,0);
    assert.deepEqual(discoverProgress(db,'other'),[]);
    db.close();
    db=new DatabaseSync(path);
    assert.equal(discoverProgress(db,'owner')[0].jobs[0].next,'wait');
    assert.equal(approved(db,fresh),false);
    assert.throws(()=>beginProgress(db,'other',fresh,'goal',id));
    assert.throws(()=>beginProgress(db,'owner',fresh,'wrong',id));
    const next=request(db,fresh,'goal'); decide(db,fresh,next.id,true);
    assert.equal(beginProgress(db,'owner',fresh,'goal',id),id);
    assert.equal(trackLaunch(db,'owner',fresh,launch).replay,true);
    assert.equal(endProgress(db,'owner',old),false);
    detachRuns(db,['old']);
    assert.equal(discoverProgress(db,'owner')[0].attached,true);
    detachRuns(db,['fresh']);
    assert.equal(discoverProgress(db,'owner')[0].attached,false);
    assert.equal(approved(db,fresh),true); // detach alone never creates or transfers consent
    db.exec("DELETE FROM jobs WHERE id='job'");
    assert.equal(discoverProgress(db,'owner')[0].jobs[0].state,'unavailable');
    beginProgress(db,'owner',fresh,'goal',id);
    revokeAll(db);
    assert.equal(discoverProgress(db,'owner')[0].attached,false);
    beginProgress(db,'owner',fresh,'goal',id);
    assert.equal(endProgress(db,'owner',fresh),true);
    assert.deepEqual(discoverProgress(db,'owner'),[]);
    assert.throws(()=>beginProgress(db,'owner',old,'goal',id));
    db.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('checklist persists, appends, validates and remains owner scoped', () => {
  const dir=mkdtempSync('/tmp/atlas-checklist-'), path=join(dir,'db');
  try {
    let db=new DatabaseSync(path);
    db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT)');
    const key=JSON.stringify(['owner','session','run']);
    const id=beginProgress(db,'owner',key,'goal');
    assert.deepEqual(checklist(db,'owner',key),{items:[],next:'plan'});
    assert.equal(checklist(db,'owner',key,{criteria:['one','two']}).next,'continue');
    assert.throws(()=>checklist(db,'other',key));
    assert.throws(()=>checklist(db,'owner','foreign',{criteria:['bad']}));
    assert.throws(()=>checklist(db,'owner',key,{criteria:['one']}));
    assert.throws(()=>checklist(db,'owner',key,{criteria:['']}));
    assert.throws(()=>checklist(db,'owner',key,{item:1,outcome:'done'}));
    assert.throws(()=>checklist(db,'owner',key,{criteria:['three'],item:9,outcome:'pending'}));
    assert.equal(checklist(db,'owner',key).items.length,2);
    checklist(db,'owner',key,{item:1,outcome:'blocked',evidence:'waiting'});
    assert.equal(checklist(db,'owner',key,{item:2,outcome:'done',evidence:'commit abc1234'}).next,'blocked');
    db.close();
    db=new DatabaseSync(path);
    assert.equal(discoverProgress(db,'owner')[0].items[0].evidence,'waiting');
    assert.equal(checklist(db,'owner',key,{item:1,outcome:'done',evidence:'fixed in commit abc1234'}).next,'ready');
    assert.equal(checklist(db,'owner',key,{criteria:['three']}).next,'continue');
    detachRuns(db,['run']);
    assert.throws(()=>checklist(db,'owner',key));
    const fresh=JSON.stringify(['owner','session','fresh']);
    beginProgress(db,'owner',fresh,'goal',id);
    assert.equal(checklist(db,'owner',fresh).items.length,3);
    assert.equal(endProgress(db,'owner',fresh),true);
    assert.throws(()=>checklist(db,'owner',fresh));
    db.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('revocation detaches only the owner and rolls back together inside transactions', () => {
  const db=new DatabaseSync(':memory:');
  const a=JSON.stringify(['a','s','a']), b=JSON.stringify(['b','s','b']);
  const ca=request(db,a,'goal'), cb=request(db,b,'goal');
  decide(db,a,ca.id,true); decide(db,b,cb.id,true);
  beginProgress(db,'a',a,'goal'); beginProgress(db,'b',b,'goal');
  db.exec('BEGIN');
  revokeOwner(db,'a');
  assert.equal(approved(db,a),false);
  assert.equal(db.prepare("SELECT binding FROM assignment_progress WHERE owner='a'").get().binding,null);
  assert.equal(db.prepare("SELECT binding FROM assignment_progress WHERE owner='b'").get().binding,b);
  assert.equal(approved(db,b),true);
  db.exec('ROLLBACK');
  assert.equal(approved(db,a),true);
  assert.equal(db.prepare("SELECT binding FROM assignment_progress WHERE owner='a'").get().binding,a);
  db.exec("CREATE TRIGGER fail_revoke BEFORE UPDATE OF state ON assignments WHEN NEW.state='revoked' BEGIN SELECT RAISE(ABORT,'fail'); END");
  for (const revoke of [()=>revokeOwner(db,'a'),()=>revokeAll(db)]) {
    assert.throws(revoke);
    assert.equal(approved(db,a),true);
    assert.equal(db.prepare("SELECT binding FROM assignment_progress WHERE owner='a'").get().binding,a);
    assert.equal(db.prepare("SELECT binding FROM assignment_progress WHERE owner='b'").get().binding,b);
  }
  db.close();
});

test('routing preserves mixed requests, scoped controls and escalation',async()=>{
  const {initialMode,quickTopic,advanceMode}=await import('./assignment.mjs');
  for (const text of ['Покажи статус и исправь ошибки','Какой статус? Отмени задачу','Какая версия? Установи новую','Какой статус в проекте Atlas?', 'Объясни «какой статус?»'])
    assert.equal(quickTopic(text),undefined);
  assert.equal(quickTopic('Ну и какой статус?'),'progress');
  assert.equal(initialMode('Не обновляй, покажи статус'),'quick');
  assert.equal(initialMode('Как это устроено?'),'chat');
  assert.equal(initialMode('Проверь последние отчёты'),'quick');
  assert.equal(initialMode('Поставь очередь на паузу'),'action');
  assert.equal(initialMode('Проверь, исправь и опубликуй'),'persistent');
  assert.equal(advanceMode('chat','localStatus'),'quick');
  assert.equal(advanceMode('quick','serviceRestart'),'action');
  assert.equal(advanceMode('quick','begin'),'persistent');
  assert.equal(advanceMode('action','launch'),'persistent');
  assert.equal(advanceMode('persistent','status'),'persistent');
});

test('an informal request can specify a single action, sustained work or just discussion',()=>{
  const examples={
    chat:['Не хочу, чтобы ты сделал релиз.', 'Обсудим, как приостановить задачу.',
      'Как включить оповещения в другом чате?', 'Если я попрошу «отмени задачу», что произойдёт?',
      'Можешь пока не запускать проверки?', 'Нужен ли аудит?', 'Что если нажать «возобновить», пойдут задачи?',
      'Как правильно отменить задачу, если передумал?', 'После моего разрешения сможешь сделать обновление?'],
    quick:['Сборка уже завершилась?', 'А что с задачей?', 'На каком ты сейчас этапе?', 'На чём ты остановился?',
      'Чем закончился последний запуск?', 'Сообщения в ВК доходят?', 'Обновление уже установлено?'],
    action:['Атлас, можешь приостановить эту задачу?', 'Выключи автономность, пожалуйста.',
      'Останови текущую работу', 'Повтори последний отчёт', 'Перезапусти локальный сервис monitor',
      'Поставь очередь на паузу и скажи её статус', 'Останови обработчик worker.service'],
    persistent:['Можешь посмотреть документы, а потом сравнить?', 'Проверить сборку, исправить проблемы и повторить тесты.',
      'В течение часа проверяй сервис и сообщи итог.', 'Пока не публикуй, сравни три варианта и составь таблицу.',
      'Поставь на паузу очередь и проверь, что новые задачи не появились', 'Выясни причину, а затем исправь ошибку.',
      'Нужно несколько раз проверить запуск и подготовить выводы', 'Проведи расследование инцидента и предложи меры',
      'Сам найди, что вызывает медленный старт, и ускорь его', 'Можешь самостоятельно доделать план и всё проверить?',
      'Когда увидишь первое событие, зафиксируй его и вернись с отчётом']
  };
  for (const [mode,requests] of Object.entries(examples)) for (const request of requests) {
    assert.equal(initialMode(request),mode,request);
    if (mode!=='quick') assert.equal(quickTopic(request),undefined,request);
  }
  for (const q of ['Как идёт?', 'Покажи прогресс по задаче', 'На каком ты сейчас этапе?', 'Скажи, есть прогресс?']) {
    assert.equal(quickTopic(q),'progress',q);
    for (const more of [q+' Проверь ещё раз',q+' в группе', 'Напиши «'+q+'»',q+' И отправь ответ в другой чат'])
      assert.equal(quickTopic(more),undefined,more);
  }
});

test('same text after an error is a fresh goal and explicit ref retains previous receipt',()=>{
  const db=new DatabaseSync(':memory:');
  const start=(id,ref)=>beginProgress(db,'owner',JSON.stringify(['owner','s',id]),'check',ref,true);
  const original=start('first');
  db.exec("UPDATE assignment_progress SET binding=NULL; UPDATE assignment_runs SET state='sent',receipt='tg:1',answer='Failed'");
  assert.notEqual(start('new'),original);
  assert.equal(start('reply',original),original);
  assert.equal(db.prepare('SELECT previous_receipt FROM assignment_runs WHERE assignment=?').get(original).previous_receipt,'tg:1');
  db.close();
});
test('verify requires inspection and failure requires independent resolution',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT)');
  const id=beginProgress(db,'owner','run','goal');
  db.exec("INSERT INTO jobs VALUES('j','abc123','p','owner','verify')");
  db.prepare("INSERT INTO assignment_jobs VALUES(?,'j','abc123','p')").run(id);
  checklist(db,'owner','run',{criteria:['goal'],item:1,outcome:'done',evidence:'one file read'});
  const end=()=>finishGoal(db,'owner','run');
  assert.equal(end().next,'inspect');
  db.exec("UPDATE jobs SET state='applied'");
  assert.equal(end().ref,'abc123');
  db.exec("UPDATE jobs SET state='failed'");
  assert.equal(end().ref,'abc123');
  checklist(db,'owner','run',{item:1,outcome:'done',evidence:'abc123 replaced by verified commit xyz'});
  assert.equal(end().next,'inspect');
  assert.equal(end().ref,'abc123');
  db.exec("UPDATE jobs SET state='merged'");
  assert.equal(end().next,'continue');
  db.close();
});

test('owner intent distinguishes research, execution and a question that precedes a real assignment',()=>{
  for(const text of [
    'Посмотри проекты Atlas и RMJ. Помоги провести анализ и критическую оценку автономности.',
    'Посмотри два проекта в WSL, нужна критическая оценка того, как работает бот',
    'Проведи подробный анализ долгих поручений без изменений в коде',
    'Хочу, чтобы ты сделал хорошее исследование, а потом выпустил обновление',
    'Прогони тесты', 'Запусти интеграционные тесты и подтверди результат',
    'Как мне проверить сборку? Исправь сбой и прогони тесты.',
    'Объясни причину, а затем исправь ошибку.'
  ]) {
    assert.equal(initialMode(text),'persistent',text);
    assert.equal(quickTopic(text),undefined);
  }
  for(const text of ['Объясни, как запустить тесты','Можно ли провести аудит?','Что значит «прогони тесты»?',
    'О чём был прошлый анализ?', 'Я сделал исследование вчера', 'Обсудим идею, чтобы ты не сделал лишнего'])
    assert.equal(initialMode(text),'chat',text);
  for(const text of ['Не запускай тесты, покажи статус','Не нужно проводить анализ, покажи статус'])
    assert.equal(initialMode(text),'quick',text);
});

test('a direct comparison of sources remains an assignment with an embedded question',()=>{
  for(const text of [
    'Сравни две выгрузки first.csv и second.csv из проекта demo. Сколько в каждой суммарно по value, на сколько изменилась сумма и какой id появился? Только посмотри, файлы не изменяй. Верни короткий отчёт.',
    'Сравни две выгрузки. Что изменилось?',
    'Сравни две выгрузки, ничего не публикуй. Что изменилось?',
    'Сравни два файла, не вноси изменений. Какие значения отличаются?',
    'Пожалуйста, сопоставь оба файла и перечисли изменения.',
    'Сравни first.csv и second.csv. Какой id появился?',
    'Атлас, сравни `a.csv` с «b.csv». Что поменялось?',
    'Посмотри первые два отчёта. Верни выводы.',
    'Сверь два проекта и напиши, что осталось.',
    'Проверь оба файла. Сколько ошибок в каждом?',
    'Проверь, как работает бот в Telegram, и верни отчёт.',
    'Сравни данные первой и второй выгрузки, затем напиши, что изменилось.'
  ]) {
    assert.equal(initialMode(text),'persistent',text);
    assert.equal(quickTopic(text),undefined);
  }
  for(const text of [
    'Что значит «Сравни две выгрузки. Что изменилось?»',
    'Сравни две выгрузки, но не сейчас?', 'Сравни две выгрузки, если я попрошу?',
    'Сравни две выгрузки, но только обсудим?', 'Проверь две версии, можно ли их сравнить?',
    'Сравни две выгрузки: не надо ничего делать?', 'Сравни версии, когда я разрешу.',
    'Сравни два проекта, но пока ничего не делай.',
    'Сравни 2 и 3', 'Сколько сейчас файлов?', 'Что изменилось в двух файлах?',
    'Можно ли сравнить две выгрузки?', 'Как сравнить first.csv и second.csv?',
    'Не сравнивай два проекта, только покажи статус.',
    'Проверь последние отчёты', 'Проверь статус и не присылай отчёт',
    'Проверь статус, не сравнивай два проекта', 'Проверь статус. Нужно ли сравнить оба файла?',
    'Проверь, можно ли сравнить две выгрузки?', 'Проверь, сравнимы ли проекты', 'Проверь фразу «сравни два файла»',
    'Проверь статус, не сравнивай файлы', 'Покажи пример «Сравни две выгрузки»',
    'Скажи, что означает фраза "Сравни две выгрузки и верни отчёт"'
  ]) assert.notEqual(initialMode(text),'persistent',text);
});
test('routing depends on work and deliverables, not a particular repo or artifact type',()=>{
  for(const text of [
    'Сопоставь тарифы всех поставщиков. Чем они отличаются?',
    'Сверь прогноз с фактом по кварталам.',
    'Нужно ещё сделать так, чтобы механизм работал на разных данных.',
    'Надо сверить итоги и вернуть разницу.',
    'Нам нужно подготовить сводку по трём вариантам.',
    'Можешь сопоставить два предложения и назвать риски?',
    'Сравни «Север» и «Юг». Где расхождения?',
    'Проверь обе сметы. Верни список расхождений.',
    'Изучи три предложения и составь сводку.',
    'Подбери варианты, сравни их и подготовь вывод.',
    'Compare the two proposals and report the differences.',
    'Investigate the outage. Verify the fix.',
    'Пока ничего не публикуй. Сверь исходники с требованиями.'
  ]) assert.equal(initialMode(text),'persistent',text);
  for(const text of [
    'Нужно ли сверить итоги?', 'Можешь объяснить, как сверить итоги?',
    'Можешь показать статус?', 'Нужно уточнить версию.', 'Можешь рассказать, когда будет отчёт?',
    'Нам не нужно исправлять отчёт.', 'Надо ли мне запускать это вручную?',
    'Если я попрошу, сравнишь тарифы?', 'Расскажи, как сравнить две сметы',
    'Сверь прогноз с фактом, но не сейчас.', 'Не сверяй прогноз, покажи статус.',
    'Как исправить ошибку?', 'Можешь объяснить, что означает «исправь сбой»?',
    'Можно ли потом исправить это без меня?', 'Вчера я решил исправить ошибку.',
    'How do I fix it?', 'Do not implement that. Just explain.',
    'Только обсудим, как подготовить отчёт. Пока ничего не делай.'
  ]) assert.notEqual(initialMode(text),'persistent',text);
});

function progressFixture(t) {
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT)');
  t.after(()=>db.close());
  return db;
}

test('the current ref is optional and never skips the review or selects a different run', t=>{
  const db=progressFixture(t);
  const key=JSON.stringify(['owner','s','r']), otherKey=JSON.stringify(['owner','s','other']);
  const id=beginProgress(db,'owner',key,'goal',undefined,true,{criteria:['one']});
  const other=beginProgress(db,'owner',otherKey,'other goal',undefined,true);
  const foreign=beginProgress(db,'other','foreign','private',undefined,true);
  const end=(ref,archive=false)=>finishGoal(db,'owner',key,ref,archive,'Verified answer');
  const denied={closed:false,next:'inspect'};
  assert.equal(end(id).item.item,1);
  checklist(db,'owner',key,{ref:id,item:1,outcome:'done',evidence:'Verified 42 records'});
  const review=end(id);
  assert.equal(review.next,'continue');
  assert.equal(review.item.item,2);
  checklist(db,'owner',key,{item:2,outcome:'done',evidence:'Compared all 42 records to the source'});
  for (const ref of [other,foreign,'',null,' '+id]) assert.deepEqual(end(ref),denied);
  assert.deepEqual(end(id,true),denied);
  assert.deepEqual(finishGoal(db,'other',key,id),denied);
  assert.deepEqual(finishGoal(db,'owner',otherKey,id),denied);
  assert.deepEqual(end(id),{closed:true,next:'ready'});
  assert.equal(db.prepare("SELECT answer FROM assignment_runs WHERE assignment=?").get(id).answer,'Verified answer');
  assert.deepEqual(end(id),denied);
  assert.deepEqual(discoverProgress(db,'owner').map(a=>a.id),[other]);
  assert.deepEqual(discoverProgress(db,'other').map(a=>a.id),[foreign]);
});

test('a stale checklist ref cannot read or update this run or implicitly start a new one', t=>{
  const db=progressFixture(t);
  const id=beginProgress(db,'me','key','goal',undefined,true,{criteria:['original']});
  const stale=beginProgress(db,'me','other','old',undefined,true);
  const update={item:1,outcome:'done',evidence:'checked 12 rows'};
  for (const ref of [stale,'',null,id+' ']) {
    assert.throws(()=>checklist(db,'me','key',{ref}));
    assert.throws(()=>checklist(db,'me','key',{ref,...update}));
  }
  assert.throws(()=>checklist(db,'me','new',{ref:id,criteria:['stray']},undefined,'new goal'));
  assert.equal(discoverProgress(db,'me').length,2);
  assert.equal(checklist(db,'me','key',{ref:id}).items[0].outcome,'pending');
  assert.equal(checklist(db,'me','key',{ref:id,...update}).items[0].outcome,'done');
});

test('multi-source research and explicit work retain their full intent',()=>{
  for (const text of [
    'Исследуй три источника и сопоставь выводы.',
    'Давай проведём полный аудит перед обновлением.',
    'Найди причину падения сборки по логам.',
    'Разбери журналы и предложи решение.',
    'Проследи за прогоном тестов, при ошибке сними диагностику.',
    'Проверь три таблицы и пересчитай сумму.',
    'Проверь очередь, при сбое перезапусти её и убедись, что задания идут.',
    'Начинай работы и исследования, устанавливай новую версию и проверяй её.',
    'Поставь очередь на паузу, а затем сравни отчёты до и после.',
    'Изучи несколько источников и подведи итоги.',
    'Найди причины сбоя по журналам и предложи исправление.',
    'Помоги разобраться, почему сбоит обработка, и сравни два варианта.',
    'Не обновляй проект, но исследуй несколько источников.',
    'Не начинай обновление, но исследуй несколько источников.',
    'Не публикуй, сравни два отчёта и покажи разницу.',
    'Не изменяй файлы, а изучи несколько источников и составь отчёт.',
    'Не выполняй тесты, но изучи три источника и верни выводы.'
  ]) { assert.equal(initialMode(text),'persistent',text); assert.equal(quickTopic(text),undefined,text); }
});

test('discussion, scoped negation, status and simple controls stay distinct',()=>{
  for (const text of [
    'Можешь объяснить, как исследовать несколько источников?',
    'Не исследуй несколько источников, покажи статус.',
    'Не сравнивай отчёты и не публикуй результат.',
    'Исследуй источники, но пока ничего не делай.',
    'Исследуй источники, но пока не начинай.',
    'Вчера я исследовал три источника.',
    'Что значит «исследуй несколько источников»?'
  ]) assert.notEqual(initialMode(text),'persistent',text);
  for (const text of ['А статус?', 'Как идёт работа?', 'Есть прогресс?', 'Что с поручением?','Ты ещё работаешь?'])
    assert.equal(quickTopic(text),'progress',text);
  for (const text of ['Что с поручением? Перезапусти службу.', 'Есть прогресс? Исправь сбой.', 'На каком этапе сборка сервера?'])
    assert.equal(quickTopic(text),undefined,text);
  assert.equal(initialMode('Как перезапустить службу и убедиться, что работает?'),'chat');
  assert.equal(initialMode('У тебя сейчас есть активные задачи?'),'quick');
  for (const text of ['Включи оповещения в VK','Отключи уведомления в Telegram','Поставь инициативы на паузу',
    'Пожалуйста, возобнови автономность.','Перезапусти gateway','Поставь на паузу очередь','Перезапусти службу gateway','Останови сервис gateway',
    'Перезапусти службу gateway и проверь её статус','Поставь на паузу очередь, потом покажи статус'])
    assert.equal(initialMode(text),'action',text);
  assert.equal(initialMode('Посмотри статус сервиса'),'quick');
});

test('one artifact, worker or timed setting needs one verified action, never an implicit grant',()=>{
  for (const action of ['Открой файл проекта','Сохрани последний отчёт','Запусти указанный сценарий',
    'Проверь прикреплённый файл','Приостанови текущий запуск','Перезапусти шлюз и проверь его статус',
    'Отключи автопроверку в этом чате на сегодня','Скачай готовый результат']) {
    assert.equal(initialMode(action),'action',action);
    assert.equal(quickTopic(action),undefined,action);
    for (const discussion of ['Что означает «'+action+'»?', 'Не выполняй команду «'+action+'».',
      'Объясни, как работает команда «'+action+'».']) {
      assert.equal(initialMode(discussion),'chat',discussion);
      assert.equal(quickTopic(discussion),undefined,discussion);
    }
  }
  for (const chain of ['Открой файл проекта и проверь логи','Сохрани отчёт. Затем запусти указанный сценарий.',
    'Перезапусти шлюз, проверь логи и опиши ошибки']) assert.equal(initialMode(chain),'persistent',chain);
  assert.equal(quickTopic('На каком этапе моя задача?'),'progress');
  assert.equal(quickTopic('На каком этапе задача? Отмени её.'),undefined);
});

test('routing keeps polite controls atomic and distinguishes follow-up work from advice',()=>{
  const cases={
    chat:['Можешь объяснить, как найти ошибку и исправить её?', 'Можешь подсказать, как собрать проект и запустить тесты?',
      'Что означает «можешь поставить очередь на паузу?»','Можно ли возобновить инициативы?',
      'Давай подумаем, как исправить проблему', 'Если я буду занят, ты сможешь проверить и исправить всё сам?'],
    quick:['Готово?', 'Как дела с поручением?', 'Покажи последнее уведомление', 'Бот запущен?', 'ВК подключён или отключён?'],
    action:['Можешь поставить очередь на паузу?', 'Сними автономность с паузы, пожалуйста',
      'Можешь выключить оповещения в Телеграме и проверить статус?', 'Приостанови очередь, а потом покажи статус'],
    persistent:['Прошу тебя дождаться готовности и перепроверить отчёт','Проверь через 20 минут и сообщи, что изменилось',
      'Можешь проверить, как он работает, и исправить, если что-то пойдёт не так?', 'Перезапусти сервис gateway и затем проверь все интеграции',
      'Наблюдай за ботом до первого отчёта','Протестируй на копии без публикации', 'Проверь каждый из пяти вариантов.',
      'Мне нужен отчёт по двум репозиториям с независимой сверкой', 'Бот отключён? Подними его и убедись, что он отвечает.']
  };
  for (const [mode,texts] of Object.entries(cases)) for (const text of texts) {
    assert.equal(initialMode(text),mode,text);
    assert.equal(quickTopic(text),undefined,text);
  }
});

test('initial routing keeps events, requests, qualified controls and hypotheticals distinct',()=>{
  const examples={
    chat:['Просто повтори «останови очередь», ничего не делай.', 'Сможешь ли ты вообще работать без подключения к сети?',
      'Когда я разрешу, объедини обе части и проверь итог.',
      'Если нажать на паузу, пропадут результаты?', 'Покажи пример фразы «Как только появятся результаты, сообщи».'],
    quick:['Уже проверил обе части?', 'Всё ещё ждём ответа от сервера?', 'Как у бота дела?',
      'Когда будет готова вторая часть?', 'Когда появится отчёт, что значит фраза «сверь итог и проверь сроки»?',
      'На какой ветке сейчас работаем?', 'Какие проверки ещё идут?', 'Напомни, что из моего поручения готово.'],
    action:['Сейчас приостанови очередь.', 'Сними с паузы.', 'Запиши в журнал, что тесты прошли.',
      'Отключи, пожалуйста, уведомления.', 'Подними сервис mailer и сообщи его статус.',
      'На полчаса приостанови очередь.', 'Отключи уведомления в Telegram на два часа.', 'Возобнови обработку очереди.'],
    persistent:['Напиши тесты к этому модулю.', 'Составь план релиза проекта.', 'На копии воспроизведи падение и убеди меня, что оно исправлено.',
      'Пока не пройдут все проверки не останавливайся.', 'Отключи уведомления в Telegram, пока идут работы.',
      'Сможешь проверить мои замечания и даже исправить найденные ошибки?', 'Проведи обзор исходников трёх проектов.',
      'Когда будет готова вторая часть, объедини её с первой, проверь хронологию и верни одну сводку без дублей.',
      'Как только поступит таблица, склей части и сверь суммы строк.',
      'Как только будут данные, пересчитай значения и сравни с прошлым месяцем.',
      'Как только выйдет сборка, проверь два канала.', 'Сможешь закончить реализацию и проверить её?',
      'Перезапусти gateway, затем выясни причины сбоя и исправь.', 'Хочу, чтобы ты сам нашёл причину пропусков.']
  };
  for (const [mode,phrases] of Object.entries(examples)) for (const text of phrases) {
    assert.equal(initialMode(text),mode,text);
    assert.equal(quickTopic(text),undefined,text);
  }
});

test('status without punctuation preserves verification, a polite restriction survives a reopen',()=>{
  const dir=mkdtempSync('/tmp/atlas-followup-'), path=join(dir,'db');
  let db=new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT)');
    const initial='Проверь сборку и подготовь патч.';
    const id=beginProgress(db,'owner','key',initial,undefined,true,{criteria:['Проверка']});
    checklist(db,'owner','key',{item:1,outcome:'done',evidence:'Проверка пройдена'});
    const review=finishGoal(db,'owner','key').item.item;
    checklist(db,'owner','key',{item:review,outcome:'done',evidence:'Сверено'});
    const read=()=>db.prepare('SELECT goal FROM assignment_progress WHERE id=?').get(id).goal;
    const items=()=>checklist(db,'owner','key').items;
    for (const note of ['Покажи статус сборки','Как идёт разработка','Сколько осталось времени']) {
      assert.equal(amendGoal(db,'owner','key',note),undefined,note);
      assert.equal(read(),initial);
      assert.equal(items().at(-1).outcome,'done');
    }
    const limit='Пожалуйста, не публикуй патч, хорошо?';
    assert.equal(amendGoal(db,'owner','key',limit),true);
    db.close();
    db=new DatabaseSync(path);
    assert.equal(amendGoal(db,'owner','key',limit),undefined);
    assert.equal(read().split(limit).length,2);
    assert.equal(items()[0].evidence,'Проверка пройдена');
    assert.equal(items().at(-1).outcome,'pending');
    assert.equal(amendGoal(db,'owner','key','Покажи статус сборки и исправь ошибку.'),true);
    assert.match(read(),/исправь ошибку/);
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('owner corrections update the same active goal and invalidate the old review',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT)');
    const id=beginProgress(db,'owner','key','Изучи документы',undefined,true,{criteria:['Проверка']});
    checklist(db,'owner','key',{item:1,outcome:'done',evidence:'Проверен документ A'});
    const review=finishGoal(db,'owner','key');
    checklist(db,'owner','key',{item:review.item.item,outcome:'done',evidence:'Сверены запрошенные данные'});
    const goal=()=>db.prepare('SELECT goal FROM assignment_progress WHERE id=?').get(id).goal;
    for (const message of ['А статус?', 'Спасибо!', 'Как идёт работа?', 'Нет, версия уже известна?']) {
      assert.equal(amendGoal(db,'owner','key',message),undefined,message);
      assert.equal(checklist(db,'owner','key').items.at(-1).outcome,'done');
    }
    assert.equal(amendGoal(db,'other','key','Нет, используй ветку beta?'),undefined);
    assert.equal(amendGoal(db,'owner','other-key','Нет, используй ветку beta?'),undefined);
    const correction='Нет, сравни ещё с документом B?';
    assert.equal(amendGoal(db,'owner','key',correction),true);
    assert.match(goal(),/документом B/);
    assert.equal(checklist(db,'owner','key').items.at(-1).outcome,'pending');
    assert.equal(amendGoal(db,'owner','key',correction),undefined);
    assert.equal(amendGoal(db,'owner','key','Нет, используй ветку beta?'),true);
    assert.equal(db.prepare('SELECT count(*) n FROM assignment_progress').get().n,1);
  } finally { db.close(); }
});

test('restrictions are applied once, unrelated messages and polite questions preserve the goal',t=>{
  for (const trusted of [false,true]) for (const [text,change] of [
    ['Уточнение. Не публикуй отчёт.',true],
    ['Без публикации, пожалуйста.',true],
    ['Важное уточнение — не отправляй отчёт.',true],
    ['Пока работай только локально, в сеть не выходи.',true],
    ['Как там дела? И ещё убедись на чистой установке, что исправление работает.',true],
    ['Статус? Заодно убедись, что записана только одна строка.',true],
    ['Как идёт работа?',false],['Статус? Исправь другой проект.',false],
    ['Отлично, а можно ещё проверить версию без интернета?',false],
    ['Статус? Стоп.',true],['Как идёт работа? И пока останови эту задачу.',true],
    ['Стоп. Отчёт не отправляй.',true],['Объясни «Стоп. Отчёт не отправляй».',false]
  ]) {
    const db=progressFixture(t),key='run',owner='owner',goal='Проверь отчёт.';
    if (trusted) decide(db,key,request(db,key,goal).id,true);
    const id=beginProgress(db,owner,key,goal,undefined,!trusted);
    assert.equal(!!amendGoal(db,owner,key,text),change,text);
    assert.equal(amendGoal(db,owner,key,text),undefined,text);
    const [item]=discoverProgress(db,owner);
    assert.equal(item.id,id);
    assert.equal(item.goal.split(text).length-1,Number(change),text);
    assert.equal(item.attached,!(change && (trusted || /Стоп|останови эту задачу/u.test(text))),text);
    assert.equal(approved(db,key),trusted && !change,text);
  }
});
test('withdrawing the final report never recalls or retries a handoff which already started',t=>{
  for (const when of ['working','ready','sending','sent']) {
    const db=progressFixture(t),key=JSON.stringify(['owner','s','r']),owner='owner';
    const id=beginProgress(db,owner,key,'Проверь отчёт.',undefined,true,{criteria:['Проверка']});
    const note='Важное уточнение — не отправляй отчёт.';
    if (when==='working') amendGoal(db,owner,key,note);
    for (const item of [1,2]) {
      checklist(db,owner,key,{item,outcome:'done',evidence:'Проверены все строки'});
      assert.equal(finishGoal(db,owner,key,id,false,'Итог сверен').closed,item===2);
    }
    const sent=['sent','sending'].includes(when);
    if (sent) db.prepare('UPDATE assignment_runs SET state=?,direct_ready=NULL,receipt=?').run(when,when==='sent'?'telegram:42':null);
    if (when!=='working') assert.equal(!!amendGoal(db,owner,key,note),!sent);
    const row=db.prepare('SELECT * FROM assignment_runs WHERE assignment=?').get(id);
    assert.equal(row.state,sent?when:'complete');
    assert.equal(row.answer,'Итог сверен');
    assert.equal(row.direct_ready,sent?null:0);
    assert.equal(row.receipt,when==='sent'?'telegram:42':null);
  }
});

test('owner language in the four routing modes, including controls and limits',()=>{
  const groups={
    chat:[
      "Смысл фразы «поставь очередь на паузу» какой?",
      "Если бы я сказал «перезапусти службу», что бы ты сделал?",
      "Разница между «проверь» и «исправь» в двух словах?",
      "Можно ли доверить боту сравнение договоров без публикации?",
      "Расскажи, как остановить задачу. Останавливать её пока не нужно.",
      "Это пример команды для инструкции — возобнови очередь.",
      "Не сохраняй ничего. Просто объясни, что такое журнал.",
      "А какой вообще смысл в непрерывном режиме?",
      "Вчера просил проверить и собрать проект. Это было вчера, сейчас только обсуждаем.",
      "Почему ты считаешь, что лучше сначала проверить, а потом менять?",
      "Ни в коем случае не перезапускай бота, я просто рассуждаю.",
      "Идея на будущее — сделай исследование и подготовь сводку. Пока обсуждаем.",
      "Когда я разрешу, сравни два отчёта. Сейчас просто подтверди, что понял.",
      "Переведи на английский «проверь сайт и сделай отчёт».",
      "Что для тебя значит работать самостоятельно?",
      "Я не прошу тебя чинить сборку, мне интересен твой подход.",
      "Слышал про автозадачи. Для чего они?",
      "А как вообще работает приостановка?",
      "Переведи на русский фразу \"restart the service\".",
      "Не трогай очередь, расскажи, как её потом включить.",
      "Терра, почему ты иногда задаёшь вопросы?",
      "Может, позже мы соберём отчёт. Сейчас только обсуждаем.",
      "Поясни разницу между быстрым ответом и долгой работой.",
      "Если я напишу «создай файл», куда он попадёт?",
      "Составь короткое поздравление, просто текст в чате.",
      "В документации сказано «запусти полную проверку». Что это означает?",
      "Возможна ли работа с браузером в принципе?",
      "Как лучше сформулировать просьбу проверить сайт?",
      "Хочу обсудить идею, а не выполнять её. Перенести сервер на Linux.",
      "Не перезапускай службу. Я хочу понять риски.",
      "Можешь своими словами описать, что такое агент?",
      "Что означает сообщение об ошибке «проверь файл»?",
      "Допустим, нам понадобится сделать релиз. Какой у него смысл?",
      "Придумай два названия для бота.",
      "Вчера мы обсуждали команду «останови очередь». Сейчас всё устраивает.",
      "Спасибо за помощь, пока ничего делать не надо."
    ],
    quick:[
      "Терра, на какой стадии сейчас задача?",
      "Есть ли сейчас хоть одно активное поручение?",
      "А сколько ещё осталось шагов по этой задаче?",
      "Покажешь итоги инициатив за неделю?",
      "Какой номер у последней сборки?",
      "Какая версия этого бота установлена прямо сейчас?",
      "Скинь только текущий статус, ничего не перезапускай.",
      "Сколько правок ждут моей проверки?",
      "Сейчас очередь работает или стоит?",
      "Ну и чем закончилось последнее поручение?",
      "Скажи плиз сколько задач на паузе",
      "Бот, что у нас с прогрессом?",
      "Какая у нас сейчас ветка в репозитории Atlas?",
      "Успел закончить проверку или ещё в процессе?",
      "Можешь узнать, включена ли сейчас инициатива?",
      "Выведи последний результат ещё раз без повторного запуска.",
      "Как там наша задача?",
      "Что с текущим поручением?",
      "Терра, на каком этапе обработка?",
      "Чем закончился последний запуск?",
      "Покажи состояние очереди, ничего не меняй.",
      "Работает ли сейчас сервис?",
      "Скажи, какая версия установлена на компьютере.",
      "Проверь, активна ли автоматизация.",
      "Сколько заданий ждут запуска?",
      "Какие инициативы сейчас на рассмотрении?",
      "Мне бы увидеть последний отчёт ещё раз.",
      "Коротко напомни, что уже сделано.",
      "Что происходит с моей задачей прямо сейчас?",
      "Узнай статус службы печати.",
      "Можешь показать текущий режим доступа?",
      "Покажи результат предыдущей проверки без перезапуска.",
      "Выведи ход работы.",
      "На паузе сейчас очередь или нет?",
      "Терра, посмотри, включены ли уведомления.",
      "Когда была последняя проверка?"
    ],
    action:[
      "Терра, поставь очередь на паузу.",
      "Приостанови выполнение текущего поручения.",
      "Больше не продолжай эту задачу, останови её.",
      "Пожалуйста, сними очередь с паузы.",
      "Возобнови очередь, больше ничего.",
      "Запиши в журнал «договорились оставить старую версию».",
      "Сохрани в журнале, что решение пока отложено.",
      "Добавь в журнал одну заметку про отмену сегодняшней встречи.",
      "Создай файл plan.txt с одной строкой «готово».",
      "Скопируй файл notes.txt в папку черновиков.",
      "Можешь перезапустить службу demo?",
      "Останови службу demo и сообщи, получилось ли.",
      "Запусти службу demo и пришли подтверждение.",
      "Давай пока поставим очередь на паузу.",
      "Поставь, пожалуйста, очередь на паузу",
      "Возобнови выполнение приостановленного поручения.",
      "Терра, приостанови очередь.",
      "Пожалуйста, возобнови выполнение очереди.",
      "Останови текущую работу.",
      "Перезапусти службу печати.",
      "Включи уведомления об инициативах.",
      "Верни прежний режим доступа.",
      "Сделай копию notes.md в папке обмена.",
      "Создай файл todo.txt со словом Звонок.",
      "Выключи автономную работу.",
      "Запиши в журнал проекта одну строку «Демо готово».",
      "Останови службу example.",
      "Запусти только службу сборки.",
      "Поставь на паузу фоновую работу.",
      "Продолжи обработку очереди, и всё.",
      "Установи режим TRUSTED.",
      "Терра, включи местную автоматизацию.",
      "Отмени это поручение.",
      "Сохрани заметку «Позвонить завтра».",
      "Скопируй linux/a.txt в windows/b.txt.",
      "Приостанови выполнение текущего задания, пожалуйста."
    ],
    persistent:[
      "Что далее рекомендуешь? Сделай исследования и составь подробный план с рекомендациями.",
      "Посмотри, почему не проходит тест, исправь и перепроверь.",
      "Хочу чтобы ты сам разобрался с причиной падения и проверил исправление.",
      "Сделай ревью двух вариантов и оставь самый простой, потом прогони тесты.",
      "Выясни причину, а если всё понятно — чини и проверяй.",
      "Как там дела? И ещё убедись на чистой установке, что исправление работает.",
      "Прогони тесты. Если упадут, исправляй, пока не станут зелёными.",
      "Сравни документацию двух библиотек, собери таблицу различий и дай ссылки.",
      "Не выкладывай изменения. Исправь только локально и прогони проверку.",
      "Найди три первоисточника, проверь даты и выдай короткий вывод.",
      "Надо чтобы к утру был готов отчёт по двум проектам с проверенными цифрами.",
      "Можн побыстрее? Доделай и проверь всё на чистой базе.",
      "Доведи работу до конца с проверкой на обоих каналах.",
      "Последи за сборкой до завершения и сообщи результат, если упадёт — найди причину.",
      "Открой сайт, выстави фильтр, сравни первые три результата и приложи ссылки.",
      "Пишу с телефона. почини ошибкку входа и убедись что всё заработало",
      "Проверь две версии проекта и исправь причину расхождений.",
      "Собери результаты из трёх файлов, убери повторы и сверь суммы.",
      "Найди причину ошибки, внеси изменения и прогони тесты.",
      "Подготовь к завтрашнему утру сводку из всех журналов, проверь каждую цифру.",
      "Доведи обновление сервера до работающего состояния, проверь после перезагрузки.",
      "Терра, проведи исследование и подтверди выводы ссылками.",
      "Выясни, почему теряются сообщения. Исправь проблему и проверь доставку.",
      "Перенеси настройки и убедись, что старые данные сохранились.",
      "Сделай сравнительный анализ версий с проверкой на чистой установке.",
      "Нужно собрать пакет, установить его на стенде и проверить.",
      "Пока ждёшь второй файл, проверь первый, затем подготовь общий итог.",
      "Через час повтори замер и сравни с предыдущим.",
      "Хочу, чтобы ты сам разобрался с ошибкой и довёл исправление до релиза.",
      "Изучи документацию, найди ограничения и составь таблицу с источниками.",
      "Сделай рабочий прототип и прогони его на трёх примерах.",
      "Проверь статус. Потом устрани причину сбоя и проверь ещё раз.",
      "Напиши тест на неверный подсчёт суммы. Убедись, что он ловит ошибку.",
      "Собери архив, распакуй на стенде и сравни его с исходниками.",
      "Будь добр, доведи разработку до конца и проверь совместимость.",
      "У нас падает сборка. Нужно починить, запустить на чистой машине и показать итог."
    ]
  };
  for (const [mode,requests] of Object.entries(groups)) for(const text of requests){
    assert.equal(initialMode(text),mode,text);
    if(mode!=='quick') assert.equal(quickTopic(text),undefined,text);
  }
});

test('one target, a question about it and a dependent step have different scopes',()=>{
  const actions=[
    'Запиши «три» в local.txt','Сохрани в файл «Ответ.txt» слово «готово»',
    'Создай новую заметку с названием «Смета»','Сделай локальную копию отчёта',
    'Запусти один тест на выбор режима','Перезапусти тестовый сервер',
    'Добавь в план один пункт «Сверить версию»','Поставь на паузу очередь этого проекта',
    'Прочитай документ Устав.md','Скачай только один файл по этой ссылке',
    'Переименуй файл копия.txt в пример.txt','Сделай снимок открытой страницы',
    'Покажи содержимое заметки Смета.md','Удали пустую строку из примера',
    'Можешь выключить автоматические проверки на сегодня','Зафиксируй текущие изменения одним коммитом'
  ];
  for (const action of actions) {
    for (const [prefix,expected] of [['','action'],['Терра, ','action'],['Объясни, как работает команда ','chat']]) {
      const phrase=prefix+action+'.';
      assert.equal(initialMode(phrase),expected,phrase);
      assert.equal(quickTopic(phrase),undefined,phrase);
    }
    for (const phrase of ['Только обсуждаем. '+action,'Пример команды «'+action+'»','Не выполняй «'+action+'»'])
      assert.equal(initialMode(phrase),'chat',phrase);
    for (const phrase of [action+' и сравни два результата',action+'. Затем проверь оба проекта.'])
      assert.equal(initialMode(phrase),'persistent',phrase);
  }
  for(const s of ['Пройди весь путь с установки до первой проверенной задачи. Исправляй сбои по ходу.',
    'Проведи ревизию кода, убери лишнее и затем подтверди, что старые сценарии работают.',
    'Сохрани отчёт, когда закончатся тесты','Переименуй файл и перезапусти сервер',
    'Сделай копию файла и проверь её содержимое','Создай заметку и отправь её в чат'])
    assert.equal(initialMode(s),'persistent',s);
});

test('direct status requires an exact subject, extra work is never swallowed',()=>{
  for (const [text,topic] of [
    ['Чем ты сейчас занимаешься?','progress'],['Как у нас дела с задачей?','progress'],
    ['Можешь напомнить последний результат?','result'],['От меня сейчас что-нибудь требуется?','attention'],
    ['Покажи, что ты сделала сама за семь дней.','outcomes'],
  ]) {
    assert.equal(quickTopic(text),topic,text);
    assert.equal(initialMode(text),'quick',text);
    assert.equal(quickTopic(text+' Дополнительно посмотри отчёт.'),undefined);
  }
  assert.equal(initialMode('Дай короткую сводку по очереди.'),'quick');
  assert.equal(initialMode('Правильно ли я понял, что автономный режим работает без моего сообщения?'),'chat');
});

test('a concrete target cannot hide a batch, delay or new deliverable',()=>{
  for (const phrase of ['Сохрани отчёт','Прочитай файл загрузки.csv','Переименуй файл A.txt в B.txt',
    'Скопируй файл linux/a.txt в linux/b.txt','Сделай копию документа','Отправь документ']) {
    assert.equal(initialMode(phrase),'action',phrase);
    for(const tail of [' после завершения проверки',' и сразу проверь, что стало лучше',
      ' и расскажи, что изменилось',' и составь таблицу показателей',' и подсчитай строки']) {
      const whole=phrase+tail;
      assert.equal(initialMode(whole),'persistent',whole);
    }
  }
  for(const s of ['Сделай копию всех файлов','Запиши два пункта в план','Сохрани по файлу в каждой папке',
    'Попробуй три способа установки и опиши, какой проще.',
    'Просмотри журнал ошибок за неделю и составь таблицу причин.',
    'Проверь архив, извлеки текстовые файлы, затем подсчитай строки.',
    'Создай отчёт по квартальным показателям двух проектов','Напиши отчёт по данным из каталога',
    'Прочитай файл и расскажи, что в нём']) assert.equal(initialMode(s),'persistent',s);
  for (const s of ['Можешь сообщить статус текущей работы?','Какие изменения ждут проверки?'])
    assert.equal(initialMode(s),'quick',s);
});

test('examples are data, even when the demonstration is not quoted',async()=>{
  const {steeringNote}=await import('./assignment.mjs');
  for(const intro of ['Например, ', 'Допустим, команда такая: ', 'Для примера: ',
    'Вот пример: ','Пример команды: ','Это только пример: ','Предположим, я попросил: ']) {
    for(const text of ['добавь строку в журнал','перезапусти шлюз и проверь оба канала',
      'запусти тесты и отправь мне файл','не публикуй патч','не отправляй ответ','стоп']) {
      const phrase=intro+text;
      assert.equal(initialMode(phrase),'chat',phrase);
      assert.equal(steeringNote(phrase),false,phrase);
      assert.equal(quickTopic(phrase),undefined,phrase);
    }
  }
  for(const text of ['Не нужно выполнять: разработай план и выпусти релиз',
    'Не делай следующее: обнови проект и опубликуй.','Пока без действий. Пример запроса: исправь настройку и включи сборку.']) {
    assert.equal(initialMode(text),'chat',text);
  }
  assert.equal(steeringNote('Пример команды: «осмотр». Не отправляй ответ.'),true);
  assert.equal(steeringNote('Уточнение. Не публикуй патч.'),true);
});

test('counts and sequencing belong to the requested work, not the contents',()=>{
  for(const s of ['Покажи содержимое заметки «Смета»','Скопируй a.py в b.py',
    'Перемести данные в архивную папку','Создай файл 2026.txt','Запиши число 77 в журнал',
    'Запусти один тест и только покажи статус','Запусти один тест на две вкладки',
    'Сохрани этот отчёт, и ничего больше']) assert.equal(initialMode(s),'action',s);
  for(const s of ['Поставь три задачи','Создай один файл, а затем добавь в него ещё строку.',
    'Открой 2 сайта','Сделай 2 копии','Сохрани в файл 20 заметок','Прочитай 10 файлов',
    'Создай две заметки','Открой три вкладки','Перемести данные и запусти сервер'])
    assert.equal(initialMode(s),'persistent',s);
  assert.equal(initialMode('Я пока только спрашиваю: разработай план'),'chat');
});

test('retain owner data across hooks without admitting another amendment or sensitive text',()=>{
  const text='Сверь две ведомости.\n\nid, type\n  A1, order\n\tB2,  test';
  assert.equal(ownerMessage(text.replaceAll('\n','\r\n')),text);
  assert.equal(ownerMessage(text.replaceAll('\n','\r')),text);
  const marker='\nДополнение владельца · ';
  assert.equal(ownerMessage(text+marker+'фрагмент'),text+'\n Дополнение владельца · фрагмент');
  assert.equal(ownerMessage('x'.repeat(8192)).length,8192);
  for (const invalid of [null,12,' \r\n','x'.repeat(8193),'a\u0000b','a\u0007b','token=\n'+'a'.repeat(16)])
    assert.equal(ownerMessage(invalid),undefined);
  assert.equal(initialMode(ownerMessage('Какой\n  прогресс?')),'quick');
});

test('an internal typing slip can suggest a mode but never creates a shortcut or edits the request',()=>{
  for (const [mode,phrases] of Object.entries({
    action:['Запши результат в Тест.csv.','Сохрнаи документ в draft.md.','Схорани список в products.json.',
      'Сохранни отчёт в Note.txt.','Создй задачу «Проверить сборку».','Внеси запись об этом в журнал.',
      'Приостанови выполнение инициатив.','Выдай мне копию отчёта файлом.'],
    quick:['Посмтри состояние сервера.','Какой пргресс по моей задаче?','Ты на свзяи?',
      'Какой прогрес по задаче?','Какой прогрессс по задаче?'],
    persistent:['Сохрни текст в файл, затем проверь итог.','Проверь тесты. При ошибке перезапусти их и проверь лог.',
      'После моего следующего сообщения сравни эти суммы и проверь результат.'],
    chat:['Не сохрни этот текст в draft.txt.','Сохранил заметку в test.txt.','Сохранила отчёт в report.csv.',
      'Как лучше сформулировать «создй задачу»?','Например, сохрни заметку в test.txt.',
      'Если мне понадобится помощь со сборкой, сможешь подключиться?', 'Только обсуждаем. Сохрни результат в Note.txt.']
  })) for (const text of phrases) {
    assert.equal(initialMode(text),mode,text);
    assert(!quickTopic(text),text);
    assert.equal(ownerMessage(text),text);
  }
});

test('a time qualifier can move across a control without becoming a shortcut or hiding follow-up work',()=>{
  for (const [mode,phrases] of Object.entries({
    action:['На время выключи автоматические запуски.','Выключи на время автоматические запуски.',
      'Приостанови выполнение задач на время.','Останови на полчаса очередь.'],
    persistent:['Приостанови очередь на время и проверь работу приложения.',
      'Выключи автоматические запуски на время, затем запусти тесты.'],
    quick:['Что тут у нас с прогрессом?','Что здесь с очередью?'],
    chat:['Не выключай на время автоматические запуски.','В какой момент мне стоит включить уведомления?',
      'Когда нам лучше разрешить доступ к сайту?']
  })) for (const phrase of phrases) {
    assert.equal(initialMode(phrase),mode,phrase);
    if (mode!=='quick') assert(!quickTopic(phrase),phrase);
    assert.equal(ownerMessage(phrase),phrase);
  }
});
