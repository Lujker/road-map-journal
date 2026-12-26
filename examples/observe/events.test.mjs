import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as clock from '../../scripts/roadctl.mjs';
import { allows } from './rmj.mjs';
import { openJobs } from './jobs.mjs';
import { syncEvents, listEvents, ackEvent, claimNotice, hasNotice, recordTurn, turnStats } from './events.mjs';
import { beginProgress } from './assignment.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'rmj-events-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let d = openJobs(root);
  t.after(() => d.close());
  const add = (owner, ref, state, created, updated = created) => {
    d.prepare(`INSERT INTO jobs(id,ref,owner,project,agent,task,files,revision,parent,created,updated,state,nonce,result,checkpoint,edit)
      VALUES(?,?,?,?,'glm','secret task','[]','',NULL,?,?,?,NULL,'secret result','','')`)
      .run(ref + ref + ref, ref, owner, 'atlas', created, updated, 'draft');
    d.prepare('UPDATE jobs SET state=? WHERE ref=?').run(state,ref);
  };
  return { d, add, root, reopen() { d.close(); return d = openJobs(root); } };
}

test('progress card claims once, edits stages and finalizes once', async t => {
  const {progressCard}=await import('./notify.mjs');
  const {d}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'secret',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  const log=[];
  let release;
  const gate=new Promise(resolve => { release=resolve; });
  const first=progressCard(d,'me',async (text,messageId) => { log.push([text,messageId]); await gate; return '123'; });
  await progressCard(d,'me',async () => { assert.fail('duplicate send'); });
  await progressCard(d,'other',async () => { assert.fail('foreign owner'); });
  release();
  await first;
  assert.equal(log.length,1);
  assert.match(log[0][0],/\*\*Ход поручения\*\*/);
  assert.doesNotMatch(log[0][0],/0\/0|secret/);
  const deliver=async (text,messageId) => { log.push([text,messageId]); return '123'; };
  await progressCard(d,'me',deliver);
  assert.equal(log.length,1);
  d.prepare("UPDATE assignment_runs SET state='waiting' WHERE assignment=?").run(id);
  await progressCard(d,'me',deliver);
  assert.match(log[1][0],/Ожидание/);
  assert.equal(log[1][1],'123');
  d.prepare("UPDATE assignment_progress SET state='closed', binding=NULL WHERE id=?").run(id);
  await progressCard(d,'me',deliver);
  assert.match(log[2][0],/Итог готов/);
  assert.doesNotMatch(log[2][0],/мин\./);
  d.prepare('UPDATE assignment_progress SET created=created+60000 WHERE id=?').run(id);
  await progressCard(d,'me',deliver);
  assert.equal(log.length,3);
});

test('sent open assignments distinguish questions from failures and update cards', async t => {
  const {progressCard}=await import('./notify.mjs');
  const {d}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'goal',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  const log=[];
  const deliver=async (text,messageId) => { log.push([text,messageId]); return '123'; };
  await progressCard(d,'me',deliver);
  d.prepare("UPDATE assignment_runs SET state='sent' WHERE assignment=?").run(id);
  await progressCard(d,'me',deliver);
  assert.match(log[1][0],/Требует внимания/);
  assert.equal(log[1][1],'123');
  d.prepare("INSERT INTO assignment_checklist VALUES(?,1,'blocked','blocked',?)").run(id,'Пробовал: проверку; Нужен владелец: Как поступить?');
  await progressCard(d,'me',deliver);
  assert.match(log[2][0],/Нужен ответ/);
  assert.equal(log[2][1],'123');
  d.prepare("UPDATE assignment_runs SET answer=? WHERE assignment=?").run('Сверка цели не удалась.',id);
  await progressCard(d,'me',deliver);
  assert.match(log[3][0],/Требует внимания/);
});

test('progress card separates partial evidence from completed items and updates the count', async t => {
  const {progressCard}=await import('./notify.mjs');
  const {d}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'secret goal',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  const insert=d.prepare('INSERT INTO assignment_checklist VALUES(?,?,?,?,?)');
  insert.run(id,1,'secret title','done','secret evidence');
  insert.run(id,2,'two','pending','secret evidence');
  insert.run(id,3,'three','pending',null);
  insert.run(id,4,'four','blocked','secret evidence');
  const log=[];
  const deliver=async (text,messageId) => { log.push([text,messageId]); return '123'; };
  await progressCard(d,'me',deliver);
  assert.match(log[0][0],/Готово 1\/4 · Частично 1 · Заблокировано 1/);
  assert.doesNotMatch(log[0][0],/secret/);
  d.prepare("UPDATE assignment_checklist SET evidence='more secret' WHERE assignment=? AND item=3").run(id);
  await progressCard(d,'me',deliver);
  assert.match(log[1][0],/Готово 1\/4 · Частично 2 · Заблокировано 1/);
  assert.equal(log[1][1],'123');
  d.prepare("UPDATE assignment_checklist SET outcome='done' WHERE assignment=?").run(id);
  await progressCard(d,'me',deliver);
  assert.match(log[2][0],/Готово 4\/4/);
  assert.doesNotMatch(log[2][0],/Частично|Заблокировано/);
});

test('progress card uses only linked owner jobs and edits when the role changes', async t => {
  const {progressCard}=await import('./notify.mjs');
  const {d,add}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'secret',undefined,true);
  d.prepare('UPDATE assignment_progress SET created=? WHERE id=?').run(Date.now()-31000,id);
  const now=Date.now();
  add('me','own','running',now);
  add('other','foreign','applying',now+1);
  d.prepare("INSERT INTO assignment_jobs VALUES(?,'ownownown','own','atlas')").run(id);
  d.prepare("INSERT INTO assignment_jobs VALUES(?,'foreignforeignforeign','foreign','atlas')").run(id);
  d.exec('CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY, owner TEXT, job TEXT, duration INTEGER, role TEXT)');
  d.prepare('INSERT INTO calls(owner,job,duration,role) VALUES(?,?,NULL,?)').run('me','ownownown','analysis');
  const log=[];
  const deliver=async (text,messageId) => { log.push([text,messageId]); return '123'; };
  await progressCard(d,'me',deliver);
  assert.match(log[0][0],/Анализ/);
  assert.match(log[0][0],/меньше минуты/);
  assert.doesNotMatch(log[0][0],/Применяю правки|foreign|own|running/);
  d.prepare('INSERT INTO calls(owner,job,duration,role) VALUES(?,?,NULL,?)').run('me','ownownown','review');
  await progressCard(d,'me',deliver);
  assert.match(log[1][0],/Независимое ревью/);
  assert.equal(log[1][1],'123');
});

test('progress card rechecks state after an asynchronous guard', async t => {
  const {progressCard}=await import('./notify.mjs');
  const {d}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'secret',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  let release;
  const gate=new Promise(resolve => { release=resolve; });
  let calls=0;
  const pending=progressCard(d,'me',async () => { calls++; return '123'; },() => gate);
  d.prepare("UPDATE assignment_runs SET state='stopped' WHERE assignment=?").run(id);
  release(true);
  await pending;
  assert.equal(calls,0);
  assert.equal(d.prepare('SELECT count(*) AS n FROM progress_cards').get().n,0);
});

test('notify sends and edits Telegram progress without a watch and respects revoked permission', async t => {
  const {notify}=await import('./notify.mjs');
  const {ownerKey}=await import('./index.mjs');
  const cfg={commands:{ownerAllowFrom:['telegram:7']},channels:{telegram:{allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}}};
  const owner=ownerKey(cfg,'telegram','7');
  const {d,root}=fixture(t);
  const binding=JSON.stringify(['me','s','r']);
  const id=beginProgress(d,owner,binding,'secret',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  const calls=[];
  const exec=async (_file,args,options) => {
    calls.push({args,options});
    return {stdout:JSON.stringify({action:'send',channel:'telegram',dryRun:false,messageId:'42',payload:{chatId:7,messageId:42}})};
  };
  const opts={access:(_db,o,b)=>o===owner && b===binding,exec};
  const controller=new AbortController();
  const tick=allow=>notify(()=>cfg,ownerKey,controller.signal,undefined,root,allow,opts);
  await tick(()=>false);
  assert.equal(calls.length,0);
  await tick(()=>true);
  assert.deepEqual(calls[0].args.slice(1,3),['message','send']);
  assert.ok(calls[0].args.includes('--silent'));
  assert.equal(calls[0].options.signal,controller.signal);
  d.prepare("UPDATE assignment_runs SET state='waiting' WHERE assignment=?").run(id);
  await tick(()=>true);
  assert.deepEqual(calls[1].args.slice(1,3),['message','edit']);
  assert.equal(calls[1].args[calls[1].args.indexOf('--message-id')+1],'42');
  d.prepare("UPDATE assignment_runs SET state='checking' WHERE assignment=?").run(id);
  await tick(async()=>{ cfg.channels.telegram.allowFrom=[]; return true; });
  assert.equal(calls.length,2);
});

test('lost progress card send is never repeated', async t => {
  const {progressCard}=await import('./notify.mjs');
  const {d}=fixture(t);
  beginProgress(d,'me',JSON.stringify(['me','s','r']),'secret',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  let calls=0;
  const deliver=async () => { calls++; throw Error('lost response'); };
  await progressCard(d,'me',deliver);
  await progressCard(d,'me',deliver);
  assert.equal(calls,1);
});

test('expired edit can be replaced without a second send and ignores its late response', async t => {
  const {progressCard}=await import('./notify.mjs');
  const {d}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'secret',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  let sends=0, release;
  await progressCard(d,'me',async (_text,messageId) => { assert.equal(messageId,undefined); sends++; return '123'; });
  d.prepare("UPDATE assignment_runs SET state='waiting' WHERE assignment=?").run(id);
  const gate=new Promise(resolve => { release=resolve; });
  const old=progressCard(d,'me',async (_text,messageId) => { assert.equal(messageId,'123'); await gate; return '123'; });
  await new Promise(resolve => setImmediate(resolve));
  d.prepare('UPDATE progress_cards SET busy=1 WHERE assignment=?').run(id);
  d.prepare("UPDATE assignment_runs SET state='checking' WHERE assignment=?").run(id);
  await progressCard(d,'me',async (text,messageId) => { assert.equal(messageId,'123'); assert.match(text,/Проверка/); return '123'; });
  release();
  await old;
  const card=d.prepare('SELECT * FROM progress_cards WHERE assignment=?').get(id);
  assert.match(card.rendered,/Проверка/);
  assert.equal(card.busy,0);
  assert.equal(sends,1);
});

test('lost send remains claimed after hours and invalid ids are never delivered', async t => {
  const {progressCard}=await import('./notify.mjs');
  const {d}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'secret',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  let calls=0;
  await progressCard(d,'me',async () => { calls++; throw Error('lost'); });
  d.prepare('UPDATE progress_cards SET busy=1 WHERE assignment=?').run(id);
  d.prepare("UPDATE assignment_runs SET state='waiting' WHERE assignment=?").run(id);
  await progressCard(d,'me',async () => { calls++; });
  assert.equal(calls,1);
  d.prepare("UPDATE progress_cards SET message_id='bad', busy=0 WHERE assignment=?").run(id);
  await progressCard(d,'me',async () => { calls++; });
  assert.equal(calls,1);
});

test('persistent job transitions stay in the journal without a second message',t=>{
  const {d,add}=fixture(t), now=Date.now();
  d.exec("INSERT INTO watches VALUES('me',0)");
  const id=beginProgress(d,'me',JSON.stringify(['me','s','run']),'goal',undefined,true);
  add('me','abc','running',now);
  d.prepare("INSERT INTO assignment_jobs VALUES(?,'abcabcabc','abc','atlas')").run(id);
  d.exec("UPDATE jobs SET state='review' WHERE ref='abc'");
  assert.equal(hasNotice(d,'me'),false);
  assert.equal(listEvents(d,'me')[0].ref,'abc');
  add('me','xyz','failed',now);
  assert.deepEqual(claimNotice(d,'me').map(e=>e.ref),['xyz']);
});

test('only significant states of this owner are recorded, listed newest first without owner or task text', t => {
  const now = Date.now();
  const { d, add } = fixture(t);
  add('me', 'reviewjob', 'review', now - 5000);
  add('me', 'blockedjob', 'blocked', now - 4000);
  add('me', 'runningjob', 'running', now - 3000);
  add('other', 'foreignjob', 'failed', now - 2000);
  syncEvents(d, 'me');
  const events = listEvents(d, 'me');
  assert.deepEqual(events.map(e => [e.ref, e.state]).sort(), [['blockedjob', 'blocked'], ['reviewjob', 'review']]);
  for (const event of events) assert.deepEqual(Object.keys(event).sort(), ['at', 'id', 'project', 'ref', 'state']);
});

test('repeated syncs dedupe by job and state even when a diff view touches jobs.updated', t => {
  const now = Date.now();
  const { d, add } = fixture(t);
  add('me', 'reviewjob', 'review', now - 5000);
  syncEvents(d, 'me');
  const first = listEvents(d, 'me');
  d.prepare('UPDATE jobs SET updated=? WHERE ref=?').run(now, 'reviewjob');
  syncEvents(d, 'me');
  assert.deepEqual(listEvents(d, 'me'), first);
});

test('a state change hides the stale event; review after refresh counts as a new event', t => {
  const now = Date.now();
  const { d, add } = fixture(t);
  add('me', 'reviewjob', 'review', now - 5000);
  syncEvents(d, 'me');
  const [reviewed] = listEvents(d, 'me');
  d.prepare("UPDATE jobs SET state='merged' WHERE ref=?").run('reviewjob');
  syncEvents(d, 'me');
  const [merged] = listEvents(d, 'me');
  assert.equal(merged.state, 'merged');
  assert.notEqual(merged.id, reviewed.id);
  assert.equal(listEvents(d, 'me').length, 1);
  d.prepare("UPDATE jobs SET state='draft',created=?,nonce=NULL WHERE ref=?").run(now, 'reviewjob');
  syncEvents(d, 'me');
  assert.deepEqual(listEvents(d, 'me'), []);
  d.prepare("UPDATE jobs SET state='review' WHERE ref=?").run('reviewjob');
  syncEvents(d, 'me');
  const [again] = listEvents(d, 'me');
  assert.equal(again.state, 'review');
  assert.notEqual(again.id, reviewed.id);
});

test('ack removes exactly one event of this owner; retention and cap bound the table', t => {
  const now = Date.now();
  const { d, add } = fixture(t);
  add('me', 'reviewjob', 'review', now - 5000);
  syncEvents(d, 'me');
  const [event] = listEvents(d, 'me');
  assert.equal(ackEvent(d, 'other', event.id), false);
  assert.equal(ackEvent(d, 'me', event.id), true);
  assert.equal(ackEvent(d, 'me', event.id), false);
  assert.deepEqual(listEvents(d, 'me'), []);
  syncEvents(d, 'me');
  assert.deepEqual(listEvents(d, 'me'), []);
  add('me','old','failed',now - 8*86400000);
  for (let i=0;i<25;i++) add('me','job'+i,'blocked',now+i);
  syncEvents(d, 'me');
  assert.equal(d.prepare('SELECT count(*) AS n FROM events').get().n,20);
  assert.equal(listEvents(d,'me').length,10);
});

test('read state survives reopening and a diff view', t => {
  const {d,add,reopen} = fixture(t);
  add('me','r','review',Date.now());
  ackEvent(d,'me',listEvents(d,'me')[0].id);
  const next = reopen();
  next.exec("UPDATE jobs SET updated=updated+5 WHERE ref='r'");
  syncEvents(next,'me');
  assert.deepEqual(listEvents(next,'me'),[]);
});

test('notifications require explicit consent, keep inbox on delivery failure and never replay', async t => {
  const {notify} = await import('./notify.mjs');
  const {ownerKey} = await import('./index.mjs');
  const {eventCommand} = await import('./events.mjs');
  const cfg = {commands:{ownerAllowFrom:['telegram:7']}, channels:{telegram:{
    allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}}};
  const owner = ownerKey(cfg,'telegram','7');
  const {d,add,root} = fixture(t);
  const notices = [];
  const tick = () => notify(()=>cfg,ownerKey,new AbortController().signal,async (channel,id,text) => {
    notices.push([channel,id,text]); throw Error();
  },root);
  add(owner,'old','blocked',Date.now()-10000);
  await tick();
  eventCommand(d,owner,'watch','on');
  await tick();
  assert.equal(notices.length,0);
  add(owner,'ref1','limit',Date.now()+1);
  await tick();
  await tick();
  assert.deepEqual(notices,[['telegram','7','Атлас · limit · `/atlas status ref1`']]);
  assert.equal(listEvents(d,owner).length,2);
  add(owner,'ref2','blocked',Date.now()+2);
  cfg.channels.telegram.allowFrom = [];
  await tick();
  cfg.channels.telegram.allowFrom = ['7'];
  eventCommand(d,owner,'watch','off');
  await tick();
  assert.equal(notices.length,1);
});

test('digest claims only current unread subscribed owner events and does not replay after restart', async t => {
  const {notify} = await import('./notify.mjs');
  const {ownerKey} = await import('./index.mjs');
  const cfg = {commands:{ownerAllowFrom:['telegram:7']}, channels:{telegram:{
    allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}}};
  const owner = ownerKey(cfg,'telegram','7');
  const {d,add,root,reopen} = fixture(t);
  const now = Date.now();
  d.prepare('INSERT INTO watches VALUES(?,?)').run(owner,now-10000);
  add(owner,'before','blocked',now-11000);
  add(owner,'expired','blocked',now-8*86400000);
  add('other','foreign','failed',now-1000);
  add(owner,'read','review',now-3000);
  ackEvent(d,owner,listEvents(d,owner).find(e => e.ref === 'read').id);
  add(owner,'first','blocked',now-2000);
  add(owner,'second','failed',now-1000);
  const notices = [];
  const deliver = async (_channel,_target,text) => { notices.push(text); throw Error(); };
  const tick = allow => notify(()=>cfg,ownerKey,new AbortController().signal,deliver,root,allow);
  const config = {behavior:{version:1, role:'assistant', level:'suggest', quietHours:'fri 22:00-08:00 tz=Europe/Moscow'}};
  const at = iso => tick(() => allows(config, 'notice', Date.parse(iso), clock));
  await at('2026-12-18T19:00:00Z');
  await at('2026-12-19T04:59:59Z');
  assert.equal(notices.length,0);
  await at('2026-12-19T05:00:00Z');
  assert.deepEqual(notices,['Атлас · события:\nblocked · `/atlas status first`\nfailed · `/atlas status second`']);
  reopen();
  await tick(() => assert.fail('idle tick must skip permission lookup and write claim'));
  assert.equal(notices.length,1);
});

test('concurrent ticks claim once and recheck consent and abort after async permission', async t => {
  const {notify} = await import('./notify.mjs');
  const {ownerKey} = await import('./index.mjs');
  const cfg = {commands:{ownerAllowFrom:['telegram:7']}, channels:{telegram:{
    allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}}};
  const owner = ownerKey(cfg,'telegram','7');
  const {d,add,root} = fixture(t);
  d.prepare('INSERT INTO watches VALUES(?,?)').run(owner,Date.now()-10000);
  add(owner,'first','blocked',Date.now());
  add(owner,'second','failed',Date.now());
  const notices = [];
  const controller = new AbortController();
  const tick = allow => notify(()=>cfg,ownerKey,controller.signal,async (_c,_t,text) => notices.push(text),root,allow);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const pending = tick(() => gate);
  await tick(() => true);
  release(true);
  await pending;
  assert.equal(notices.length,1);
  add(owner,'third','review',Date.now()+1);
  await tick(async () => { cfg.channels.telegram.allowFrom = []; return true; });
  cfg.channels.telegram.allowFrom = ['7'];
  assert.equal(notices.length,1);
  await tick(async () => { d.prepare('DELETE FROM watches WHERE owner=?').run(owner); return true; });
  assert.equal(notices.length,1);
  d.prepare('INSERT INTO watches VALUES(?,?)').run(owner,Date.now()-10000);
  await tick(async () => { controller.abort(); return true; });
  assert.equal(notices.length,1);
  await notify(()=>cfg,ownerKey,new AbortController().signal,async (_c,_t,text) => notices.push(text),root);
  assert.equal(notices.length,2);
});


test('turn metrics deduplicate bindings, isolate owners and retain no binding', t => {
  const {d}=fixture(t);
  const turn={initial:'chat',mode:'persistent',started:100,finished:300,calls:2,waitMs:110};
  recordTurn(d,'me','secret binding',turn);
  recordTurn(d,'me','secret binding',{...turn,calls:8,waitMs:160});
  recordTurn(d,'me','secret binding',turn);
  recordTurn(d,'other','secret binding',turn);
  assert.deepEqual(turnStats(d,'me').map(x => ({...x})),
    [{mode:'persistent',turns:1,avgMs:200,avgCalls:2,avgWaitMs:160,promotions:1}]);
  assert.equal(turnStats(d,'other')[0].turns,1);
  assert.equal(turnStats(d,'other')[0].avgWaitMs,110);
  assert.doesNotMatch(JSON.stringify(d.prepare('SELECT * FROM turn_metrics').all()),/secret binding/);
  assert.throws(() => recordTurn(d,'me','bad',{...turn,finished:99}));
  for (let i=0;i<1001;i++) recordTurn(d,'me',String(i),{...turn,finished:301+i});
  assert.equal(d.prepare('SELECT count(*) AS n FROM turn_metrics WHERE owner=?').get('me').n,1000);
});

test('the progress card explains a delayed check and removes the hint on recovery',async t=>{
  const {progressCard}=await import('./notify.mjs');
  const {d}=fixture(t),sent=[];
  const id=beginProgress(d,'me',JSON.stringify(['me','private','run']),'private',undefined,true);
  const wake=()=>progressCard(d,'me',async (text,msg)=>{sent.push({text,msg});return '9'});
  d.exec('UPDATE assignment_progress SET created=0');
  d.prepare("UPDATE assignment_runs SET state='waiting',delay_reason='quota_reserve',due=?").run(Date.now()+3600000);
  await wake(); await wake();
  assert.equal(sent.length,1);
  assert.match(sent[0].text,/резерв подписки.*не раньше.*МСК.*отвечать не нужно/);
  assert.doesNotMatch(sent[0].text,/private/);
  d.exec("UPDATE assignment_runs SET delay_reason='private'");
  await wake();
  assert.equal(sent[1].msg,'9');
  assert.doesNotMatch(sent[1].text,/не раньше|private/);
  d.exec(`CREATE TABLE local_work(id,phase,tries,next,reason,owner);
    CREATE TABLE local_steps(plan,work); INSERT INTO local_steps VALUES('plan','w');`);
  d.prepare("INSERT INTO assignment_local_plans VALUES(?,'plan')").run(id);
  d.prepare("INSERT INTO local_work VALUES('w','ready',1,?,'Исполнитель занят. private','me')").run(Date.now()+60000);
  await wake();
  assert.match(sent[2].text,/Жду исполнителя/);
  assert.doesNotMatch(sent[2].text,/private/);
  d.exec("UPDATE local_work SET phase='bound'");
  await wake();
  assert.doesNotMatch(sent[3].text,/Жду исполнителя/);
});