import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as clock from '../../scripts/roadctl.mjs';
import { allows, copyHints } from './rmj.mjs';
import { openJobs } from './jobs.mjs';
import { channelStatus, syncEvents, listEvents, ackEvent, claimNotice, hasNotice, recordTurn, turnStats } from './events.mjs';
import { beginProgress } from './assignment.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'rmj-events-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let d = openJobs(root);
  t.after(() => d.close());
  const add = (owner, ref, state, created, updated = created) => {
    d.prepare(`INSERT INTO jobs(id,ref,owner,project,agent,task,files,revision,parent,created,updated,state,nonce,result,checkpoint,edit)
      VALUES(?,?,?,?,'terra','secret task','[]','',NULL,?,?,?,NULL,'secret result','','')`)
      .run(ref + ref + ref, ref, owner, 'atlas', created, updated, 'draft');
    d.prepare('UPDATE jobs SET state=? WHERE ref=?').run(state,ref);
  };
  return { d, add, root, reopen() { d.close(); return d = openJobs(root); } };
}

test('attention groups only confirmed relationships and the last page survives reopening',async t=>{
  const {attentionText,commandControls,isButton}=await import('./notify.mjs');
  const f=fixture(t), {d,add}=f, session='agent:main:telegram:direct:7';
  const ask=(db=d,page=1,controls)=>attentionText(db,'me',session,true,page,controls);
  assert.match(ask(),/участие не требуется/);
  const goal=(id,chat=session)=>beginProgress(d,'me',JSON.stringify(['me',chat,id]),'PRIVATE same',undefined,true);
  const first=goal('one'),second=goal('two'),foreign=goal('other','elsewhere');
  const ref=n=>n.toString(16).padStart(10,'0');
  for(let n=1;n<=19;n++)add('me',ref(n),n===3?'verify':'review',n);
  add('other',ref(20),'review',100);
  const link=(id,n,key=ref(n))=>d.prepare('INSERT INTO assignment_jobs VALUES(?,?,?,?)').run(id,ref(n).repeat(3),key,'atlas');
  link(first,3);link(first,4);link(foreign,5);link(second,6,ref(1));
  // 19 reviews, two grouped under one goal, one elsewhere, second goal
  // has an invalid link. The task titles are deliberately identical.
  const before=d.prepare('SELECT total_changes() n').get().n;
  const pages=Array.from({length:6},(_,i)=>ask(d,i+1,actions=>{
    for(const channel of ['telegram','vk']){
      const [buttons]=commandControls(channel,actions).channelData[channel].buttons;
      assert.ok(buttons.length<=3);
      for(const b of buttons) assert.ok(isButton(b.callback_data.replace(/^(atlas:|\/atlas )/,'')));
    }
  }));
  assert.match(pages[0],/^⚠️ Сверьте результат записи/);
  assert.match(pages[0],/Всего · 18.*1 из 6/);
  assert.match(pages[5],/Назад · \/atlas attention 5/);
  assert.match(ask(d,20),/Последняя страница · \/atlas attention 6/);
  const all=pages.join('\n');
  for(const key of [ref(3),ref(6),ref(19),second]) assert.equal(all.split(key).length,2,key);
  for(const hidden of ['PRIVATE','secret',foreign,ref(4),ref(5),ref(20)]) assert.ok(!all.includes(hidden),hidden);
  assert.equal(d.prepare('SELECT total_changes() n').get().n,before);
  assert.equal(ask(f.reopen(),6),pages[5]);
  for (const bad of ['attention 0','attention 00','attention 5 stop','attention -1','attention 1.5','open 0'])
    assert.equal(isButton(bad),false,bad);
});

test('attention separates an owner question, a runner wait and a missing delivery receipt',async t=>{
  const {attentionText,resultText}=await import('./notify.mjs');
  const {d}=fixture(t);
  const begin=chat=>beginProgress(d,'me',JSON.stringify(['me',chat,'r']),'PRIVATE',undefined,true,{criteria:['one','two']});
  const read=chat=>attentionText(d,'me',chat);
  const wait=begin('wait'), q=begin('question'), lost=begin('lost');
  assert.match(read('wait'),/Работа продолжается.*\n.*Отвечать не нужно/);
  d.prepare("UPDATE assignment_runs SET state='waiting',delay_reason='receipt',due=? WHERE assignment=?").run(Date.now()+60000,wait);
  assert.match(read('wait'),/подтверждение запуска.*отвечать не нужно/);
  assert.doesNotMatch(read('wait'),/продолжай|нужен ваш ответ/iu);
  d.prepare("UPDATE assignment_progress SET binding=NULL WHERE id=?").run(q);
  d.prepare("UPDATE assignment_runs SET state='sent',answer='Какой проект выбрать?',receipt='telegram:7' WHERE assignment=?").run(q);
  assert.ok(read('question').includes('Открыть вопрос · /atlas result '+q));
  assert.equal(read('question').split(q).length,2);
  assert.doesNotMatch(read('question'),/проект|PRIVATE/);
  assert.match(resultText(d,'me',{session:'question',id:q}),/Какой проект/);
  d.prepare("UPDATE assignment_progress SET binding=NULL,state='closed' WHERE id=?").run(lost);
  const settle=(state,receipt=null)=>d.prepare("UPDATE assignment_runs SET state=?,receipt=?,answer='PRIVATE' WHERE assignment=?").run(state,receipt,lost);
  settle('complete');assert.match(read('lost'),/Итог готов[\s\S]*ещё не подтверждена/);
  settle('sending');assert.match(read('lost'),/Жду подтверждения доставки/);
  settle('uncertain');assert.match(read('lost'),/историю диалога[\s\S]+Повторно не отправляю/);
  settle('sent','telegram:8');assert.match(read('lost'),/Итог проверен|итог проверен/);
  assert.ok(read('lost').includes('Открыть итог · /atlas result '+lost));
  assert.doesNotMatch(read('lost'),/PRIVATE|Повторно/);
  assert.match(read('unrelated'),/участие не требуется/);
});

test('history and reviews use the same private snapshot, with no probes, edits or acknowledgements', async t=>{
  const {add,reopen}=fixture(t);
  const {command,jobList}=await import('./jobs.mjs');
  const {isButton,commandControls}=await import('./notify.mjs');
  const ref=n=>n.toString(16).padStart(10,'0');
  // Seventeen early decisions, one recent decision and an older unsettled process.
  for (let n=1;n<=178;n++) add('me',ref(n),n===3?'verify':n<=17 || n===178?'review':
    n===176?'running':n===177?'draft':'done',1,179-n);
  add('other',ref(179),'review',2);
  const d=reopen();
  d.prepare("UPDATE jobs SET agent='private',project=?,edit='not JSON' WHERE ref=?").run('private\n/atlas stop '+ref(179),ref(175));
  const snapshot=()=>d.prepare('SELECT total_changes() n').get().n;
  const before=snapshot();
  const ids=text=>[...text.matchAll(/\/atlas status ([a-f0-9]{10})/g)].map(m=>m[1]);
  const all=Array.from({length:178},(_,i)=>ref(178-i));
  const decisions=[ref(3),ref(178),...all.slice(-17).filter(id=>id!==ref(3))];
  for (const [request,want] of [['list',all],['list review',decisions]]) {
    const pages=Math.ceil(want.length/10);
    const got=[];
    for (let p=1;p<=pages;p++) {
      let actions;
      const text=await command(d,{},'me',request+' '+p,()=>{},()=>assert.fail('service probe'),undefined,false,a=>{actions=a});
      assert.ok(text.includes('Страница '+p+' из '+pages));
      if (p===1) assert.equal(text,jobList(d,'me',request));
      assert.doesNotMatch(text,/private|secret|stop|discard|apply|\/atlas diff|undefined/);
      assert.ok(text.length<2000);
      if (request==='list' && p===1) assert.match(text,/Срок истёк[\s\S]+В работе[\s\S]+скрыто/);
      got.push(...ids(text));
      const nav=actions.map(([,value])=>value);
      assert.equal(nav.includes(request+' '+(p+1)),p<pages);
      assert.equal(nav.includes(request+' '+(p-1)),p>1);
      assert.ok(nav.includes(request==='list'?'list review':'list'));
      for (const channel of ['telegram','vk']) {
        const shown=copyHints({text},channel).text;
        const buttons=commandControls(channel,actions).channelData[channel].buttons[0];
        assert.deepEqual(buttons.map(b=>b.callback_data),nav.map(arg=>(channel==='telegram'?'atlas:':'/atlas ')+arg));
        for (const arg of nav) {
          const quote=channel==='telegram'?'\x60':'';
          assert.ok(shown.includes(quote+'/atlas '+arg+quote));
        }
      }
    }
    assert.deepEqual(got,want);
  }
  assert.match(jobList(d,'me','list review 3'),/Последняя страница · \/atlas list review 2/);
  assert.match(jobList(d,'empty','list review'),/ничего не ждёт проверки/);
  for (const bad of ['list 0','list 02','list -1','list 1 review','list review 2 apply','list review\n2','list 9999999999']) {
    assert.equal(isButton(bad),false);
    assert.deepEqual(ids(jobList(d,'me',bad)),[]);
  }
  assert.equal(snapshot(),before);
  d.exec("UPDATE jobs SET state='discarded' WHERE owner='me' AND state='review'");
  assert.match(jobList(d,'me','list review 2'),/Такой страницы нет/);
  assert.deepEqual(ids(jobList(d,'me','list review')),[ref(3)]);
});

test('private queue puts unresolved results before new arrivals, with counts scoped to this chat', t=>{
  const {d,add,reopen}=fixture(t);
  assert.equal(channelStatus(d,'me',true),undefined);
  add('other','9999999999','verify',90);
  add('me','1000000000','review',1);
  add('me','2000000000','verify',2);
  for (let n=3;n<=6;n++) add('me',n+'000000000','queued',n);
  add('me','7000000000','completed',7);
  const db=reopen();
  const status=channelStatus(db,'me',true);
  assert.equal(status,channelStatus(db,'me'));
  assert.match(status,/Задания в этом диалоге · 6\nТребуют проверки · 2/);
  assert.deepEqual([...status.matchAll(/status (\d+)/g)].map(m=>m[1]),['2000000000','1000000000','6000000000']);
  assert.match(status,/На проверку · \/atlas list review/);
  assert.match(status,/Все задания · \/atlas list/);
  const commands=status.split('\n').filter(line=>line.startsWith('/atlas status'));
  assert.equal(commands.length,3);
  assert.match(status,/выключены\n\/atlas watch on$/);
  for(const cmd of commands) {
    assert.match(cmd,/^\/atlas status [a-f0-9]{10}$/);
    assert.ok(copyHints({text:status},'telegram').text.includes('\n`'+cmd+'`\n'));
  }
  assert.equal(copyHints({text:status},'vk').text,status);
  assert.doesNotMatch(status,/9999999999|7000000000|secret|[\x60*]/);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE state='verify'").get().n,2);
  const single=channelStatus(db,'other');
  assert.match(single,/Нужна проверка результата/);
  assert.doesNotMatch(single,/Требуют|1000000000|2000000000/);
});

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

test('all pending positions are visible on request even before the first result',async t=>{
  const {sessionProgress}=await import('./notify.mjs');
  for(const size of [1,5,6,40]) {
    const {d}=fixture(t),k=JSON.stringify(['me','chat','run']);
    beginProgress(d,'me',k,'private goal',undefined,true,{criteria:Array.from({length:size},(_,i)=>'private '+i)});
    const read=()=>sessionProgress(d,'me','chat');
    const before=d.prepare('SELECT total_changes() n').get().n;
    const line=read().split('\n').find(s=>s.startsWith('Осталось проверить'));
    const marks=['№1','№2','№3','№4','№5'].slice(0,size);
    assert.equal(line,'Осталось проверить · '+marks.join(', ')+(size>5?' и ещё '+(size-5):''));
    assert.ok(read().includes('Готово 0/'+size+' по плану'));
    assert.doesNotMatch(read(),/private|№6/);
    assert(!sessionProgress(d,'me','other'));
    assert.equal(d.prepare('SELECT total_changes() n').get().n,before);
  }
});

test('direct updates retain live browser checks during reload without extra background edits',async t=>{
  const {sessionProgress,progressCard}=await import('./notify.mjs');
  const {startBrowserCheck}=await import('./assignment.mjs');
  for (const channel of ['telegram','vk']) {
    const {d}=fixture(t),k=JSON.stringify(['me','chat','run']),scope='c'.repeat(24);
    beginProgress(d,'me',k,'В браузере добавь private и проверь после перезагрузки',undefined,true,
      {criteria:['private 1','private 2']},Date.now()-84000);
    startBrowserCheck(d,'me',k,{action:'click'},scope)({url:'https://test.example/private',ok:true,verified:true},scope);
    let count=1;
    const activity=key=>key===k?{webPages:1,webChecks:count}:undefined;
    const sent=[];
    const tick=()=>progressCard(d,'me',async text=>{sent.push(text);return '72'},()=>true,channel,activity);
    await tick();
    const read=()=>sessionProgress(d,'me','chat',Date.now(),true,activity);
    assert.match(read(),/Осталось проверить · №1, №2/);
    assert.match(read(),/Осталось сверить страницу после перезагрузки/);
    assert.match(read(),/За этот ход проверено условий · 1/);
    assert.equal(read().match(/🌐/gu).length,1);
    count=3; await tick();
    assert.match(read(),/За этот ход проверено условий · 3/);
    assert.doesNotMatch(read(),/private|test\.example|c{24}/);
    assert.doesNotMatch(sessionProgress(d,'me','chat'),/проверено условий/);
    assert.equal(sent.length,1);
    assert.doesNotMatch(sent[0],/№1|проверено условий|private/);
  }
});

test('live progress shows positions of unfinished steps, caps long lists and skips the final review',async t=>{
  const {sessionProgress}=await import('./notify.mjs');
  const {d}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'untrusted',undefined,true);
  for(let i=1;i<=13;i++) d.prepare('INSERT INTO assignment_checklist VALUES(?,?,?,?,NULL)').run(id,i,'secret'+i,i===2?'done':'pending');
  d.prepare('INSERT INTO assignment_goal_reviews(assignment,item) VALUES(?,?)').run(id,4);
  const text=sessionProgress(d,'me','s');
  assert.match(text,/Готово 1\/12/);
  assert.match(text,/Осталось проверить · №1, №3, №4, №5, №6 и ещё 6/);
  assert.doesNotMatch(text,/untrusted|secret|№2|№7|●/);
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
  assert.match(log[0][0],/●◐○×  Готово 1\/4 по плану · Частично 1 · Заблокировано 1/);
  assert.doesNotMatch(log[0][0],/secret|Осталось проверить/);
  const {sessionProgress}=await import('./notify.mjs');
  const current=()=>sessionProgress(d,'me','s');
  assert.match(current(),/Осталось проверить · №2, №3/);
  assert.doesNotMatch(current(),/secret|№4|three/);
  d.prepare("UPDATE assignment_checklist SET evidence='more secret' WHERE assignment=? AND item=3").run(id);
  await progressCard(d,'me',deliver);
  assert.match(log[1][0],/Готово 1\/4 по плану · Частично 2 · Заблокировано 1/);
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
  assert.match(log[0][0],/Исполнитель задания · Terra/);
  assert.match(log[0][0],/Начало .* МСК/);
  const {sessionProgress}=await import('./notify.mjs');
  const current=sessionProgress(d,'me','s');
  assert.match(current,/Анализ[\s\S]*Прошло меньше минуты/);
  assert.doesNotMatch(current,/secret|foreign|own/);
  assert.equal(sessionProgress(d,'me','unrelated'),'');
  assert.equal(sessionProgress(d,'other','s'),'');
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

test('progress card rechecks checklist after an asynchronous guard', async t => {
  const {progressCard}=await import('./notify.mjs');
  const {d}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'secret goal',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  d.prepare("INSERT INTO assignment_checklist VALUES(?,1,'private','pending',NULL)").run(id);
  let release;
  const gate=new Promise(resolve => { release=resolve; });
  const sent=[];
  const pending=progressCard(d,'me',async text => {sent.push(text);return '123';},()=>gate);
  d.prepare("UPDATE assignment_checklist SET outcome='done',evidence='private' WHERE assignment=?").run(id);
  release(true);
  await pending;
  assert.equal(sent.length,0);
  await progressCard(d,'me',async text => {sent.push(text);return '123';});
  assert.equal(sent.length,1);
  assert.match(sent[0],/Готово 1\/1/);
  assert.doesNotMatch(sent[0],/secret|private/);
});

test('progress card rechecks executor role after an asynchronous guard', async t => {
  const {progressCard}=await import('./notify.mjs');
  const {d,add}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'secret goal',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  add('me','own','running',Date.now());
  d.prepare("INSERT INTO assignment_jobs VALUES(?,'ownownown','own','atlas')").run(id);
  d.exec('CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY, owner TEXT, job TEXT, duration INTEGER, role TEXT)');
  d.prepare('INSERT INTO calls(owner,job,duration,role) VALUES(?,?,NULL,?)').run('me','ownownown','analysis');
  let release;
  const gate=new Promise(resolve => { release=resolve; });
  const sent=[];
  const pending=progressCard(d,'me',async text => {sent.push(text);return '123';},()=>gate);
  d.prepare('INSERT INTO calls(owner,job,duration,role) VALUES(?,?,NULL,?)').run('me','ownownown','review');
  release(true);
  await pending;
  assert.equal(sent.length,0);
  await progressCard(d,'me',async text => {sent.push(text);return '123';});
  assert.equal(sent.length,1);
  assert.match(sent[0],/Независимое ревью/);
  assert.doesNotMatch(sent[0],/secret|own/);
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
    return {stdout:JSON.stringify({action:args[2],handledBy:'plugin',channel:'telegram',dryRun:false,messageId:'42',payload:{ok:true,chatId:7,messageId:42}})};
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
  assert.match(d.prepare('SELECT rendered FROM progress_cards').get().rendered,/Ожидание/);
  d.prepare("UPDATE assignment_runs SET state='checking' WHERE assignment=?").run(id);
  await tick(async()=>{ cfg.channels.telegram.allowFrom=[]; return true; });
  assert.equal(calls.length,2);
});

test('only a locally cancelled first handoff may release an unsent card',async t=>{
  const {notify}=await import('./notify.mjs');
  const {ownerKey}=await import('./index.mjs');
  const cfg={commands:{ownerAllowFrom:['telegram:7']},channels:{telegram:{allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}}};
  const owner=ownerKey(cfg,'telegram','7'),binding=JSON.stringify([owner,'chat','run']);
  for (const mode of ['progress','wrapped','before','after','cancelled','revoked']) {
    const {d,root}=fixture(t);
    const id=beginProgress(d,owner,binding,'secret',undefined,true,{criteria:['one','two']},Date.now()-84000);
    let allowed=true,calls=0,sends=0,cli=0;
    const run=()=>notify(()=>cfg,ownerKey,new AbortController().signal,undefined,root,()=>true,{
      exec:async()=>{cli++;throw Error('no fallback')},access:()=>allowed,
      outbound:{loadAdapter:async()=>({sendText:async ctx=>{
        if (++calls===1) {
          if (mode==='before') throw Error('Progress expired');
          if (mode==='after') {ctx.assertDirectAdapterHandoff();sends++;}
          if (mode==='revoked') allowed=false;
          if (mode==='cancelled') d.prepare("UPDATE assignment_progress SET state='archived',binding=NULL WHERE id=?").run(id);
          d.prepare("UPDATE assignment_checklist SET outcome='done' WHERE assignment=? AND item=1").run(id);
          try {ctx.assertDirectAdapterHandoff();}
          catch(error) {if(mode==='wrapped') throw Error(error.message);throw error;}
          throw Error('stale status allowed');
        }
        ctx.assertDirectAdapterHandoff();
        sends++;
        assert.match(ctx.text,/Готово 1\/2/);
        return {messageId:'41',channel:'telegram',target:{kind:'chat',id:'7'}};
      }})}
    });
    await run();
    await Promise.all([run(),run()]);
    const card=d.prepare('SELECT message_id,rendered FROM progress_cards').get();
    assert.equal(calls,mode==='progress'?2:1,mode);
    assert.equal(sends,['after','progress'].includes(mode)?1:0,mode);
    assert.equal(cli,0);
    if(mode==='progress') {assert.equal(card.message_id,'41');assert.match(card.rendered,/Готово 1\/2/);}
    else if(mode==='revoked'||mode==='cancelled') assert(!card,mode);
    else assert.equal(card.message_id,null,mode);
  }
});

for (const state of ['ok','stale','denied','ambiguous','foreign']) test('direct progress handoff · '+state, async t => {
  const {notify}=await import('./notify.mjs');
  const {ownerKey}=await import('./index.mjs');
  const cfg={commands:{ownerAllowFrom:['telegram:7']},channels:{telegram:{allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}}};
  const owner=ownerKey(cfg,'telegram','7'), {d,root}=fixture(t);
  const binding=JSON.stringify([owner,'s','r']);
  const id=beginProgress(d,owner,binding,'secret',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  let authorized=true, calls=0, sent=0, cli=0;
  const opts={access:(_db,o,b)=>authorized && o===owner && b===binding,
    exec:async()=>{cli++;throw Error('no fallback');},
    outbound:{async loadAdapter(channel) {
      assert.equal(channel,'telegram');
      return {sendText:async ctx=>{
        calls++;
        assert.equal(ctx.cfg,cfg);assert.equal(ctx.to,'7');assert.equal(ctx.silent,true);
        assert.ok(!ctx.signal.aborted && !ctx.text.includes('secret'));
        if(state==='stale') d.prepare("UPDATE assignment_runs SET state='sent' WHERE assignment=?").run(id);
        if(state==='denied') authorized=false;
        ctx.assertDirectAdapterHandoff();
        sent++;
        if(state==='ambiguous') throw Error('lost receipt');
        return {messageId:'41',channel,target:{kind:'chat',id:state==='foreign'?'8':'7'}};
      }};
    }}};
  const tick=()=>notify(()=>cfg,ownerKey,new AbortController().signal,undefined,root,()=>true,opts);
  await tick();await tick();
  assert.equal(calls,1);
  assert.equal(sent,['stale','denied'].includes(state)?0:1);
  assert.equal(cli,0);
  assert.equal(d.prepare('SELECT message_id FROM progress_cards').get()?.message_id??null,state==='ok'?'41':null);
});

test('first automatic card never trails completed work during final review', async t=>{
  const {progressCard,sessionProgress}=await import('./notify.mjs');
  const {d}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','chat','run']),'private',undefined,true,{criteria:['one','two']});
  d.exec("UPDATE assignment_progress SET created=0;UPDATE assignment_checklist SET outcome='done' WHERE item=1");
  d.prepare("INSERT INTO assignment_goal_reviews(assignment,item) VALUES(?,2)").run(id);
  const out=[];
  await progressCard(d,'me',async msg=>{out.push(msg);return '74';});
  assert.deepEqual(out,[]);
  assert.match(sessionProgress(d,'me','chat'),/Сверяю итог/);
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
  add(owner,'abc1def123','limit',Date.now()+1);
  await tick();
  await tick();
  assert.deepEqual(notices,[['telegram','7','🔔 События заданий\n⏳ Достигнут лимит · `/atlas status abc1def123`']]);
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
  add(owner,'1111111111','blocked',now-2000);
  add(owner,'2222222222','failed',now-1000);
  const notices = [];
  const deliver = async (_channel,_target,text) => { notices.push(text); throw Error(); };
  const tick = allow => notify(()=>cfg,ownerKey,new AbortController().signal,deliver,root,allow);
  const config = {behavior:{version:1, role:'assistant', level:'suggest', quietHours:'fri 22:00-08:00 tz=Europe/Moscow'}};
  const at = iso => tick(() => allows(config, 'notice', Date.parse(iso), clock));
  await at('2026-12-18T19:00:00Z');
  await at('2026-12-19T04:59:59Z');
  assert.equal(notices.length,0);
  await at('2026-12-19T05:00:00Z');
  assert.deepEqual(notices,['🔔 События заданий\n⛔ Заблокировано · `/atlas status 1111111111`\n❌ Ошибка · `/atlas status 2222222222`']);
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


test('metrics keep failures, holds, slow turns and missing receipts visible without revealing work or calling a model',async t=>{
  const {metricsText,confirmedReceipt}=await import('./events.mjs');
  const {localSchema}=await import('./local-run.mjs');
  const {d,add}=fixture(t);
  const read=(who='me',limits)=>metricsText(d,who,'Telegram · привязан   VK · нет привязки',limits);
  const before=read();
  assert.match(before,/нет замеров/);
  assert.match(before,/Очередь · 0/);
  assert.doesNotMatch(before,/⚠/);
  localSchema(d);
  for(const v of [null,undefined,{},false,[],NaN,Infinity,-1,0,'','  ','0','a\nb']) assert.throws(()=>confirmedReceipt(v));
  for(const v of [1,'2','telegram:71','vk:29']) assert.equal(confirmedReceipt(v),String(v));
  const id=beginProgress(d,'me',JSON.stringify(['me','secret dialog','r']),'secret goal',undefined,true);
  d.prepare("UPDATE assignment_runs SET state='held' WHERE assignment=?").run(id);
  d.prepare("INSERT INTO assignment_checklist VALUES(?,1,'sensitive','blocked','secret question?')").run(id);
  d.prepare("INSERT INTO assignment_test_receipts(id,assignment,kind,passed) VALUES('t',?,'hostTests',0)").run(id);
  d.prepare("INSERT INTO calls(owner,model,started,duration,result) VALUES('me','private model',?,20,'failed')").run(Date.now());
  d.exec("INSERT INTO local_work(id,owner,scope,args,phase,delivery) VALUES('z','me','private','{}','done','uncertain')");
  add('me','private','verify',Date.now());
  for(let i=1;i<=20;i++)recordTurn(d,'me','secret-'+i,{initial:'quick',mode:'quick',started:0,finished:i,calls:0});
  const summary=read('me',[{agent:'terra',ready:true},{agent:'glm',ready:false,reason:'quota_reserve'}]);
  assert.match(summary,/медиана 10 мс · 95% до 19 мс/);
  assert.match(summary,/Очередь · 1.*Нужна проверка · 1/);
  assert.match(summary,/\/atlas list review/);
  assert.match(summary,/На паузе · 1/);
  assert.match(summary,/С блокировкой · 1/);
  assert.match(summary,/ошибок 1/);
  assert.match(summary,/последний вызов не завершён успешно/);
  assert.match(summary,/Terra · лимит доступен/);
  assert.doesNotMatch(summary,/GLM/);
  assert.match(read('me',[{agent:'terra',reason:'quota_reserve'}]),/Terra · сохранён резерв/);
  assert.match(summary,/Доставка без подтверждения · записей 1/);
  assert.match(read('me',[{agent:'terra',reason:'unverified'}]),/лимит не подтверждён/);
  assert.doesNotMatch(summary,/secret|private|sensitive|undefined|NaN/);
  assert.ok(!summary.includes(id));
  assert.equal(read('other'),before);
});

test('metrics distinguish active reports, lost replies and an exact late receipt after detachment',async t=>{
  const {metricsText}=await import('./events.mjs');
  const {localSchema}=await import('./local-run.mjs');
  const {registerConsent,pendingDelivery}=await import('./assignment.mjs');
  const {d,root}=fixture(t), hooks={};
  localSchema(d);
  const key=JSON.stringify(['me','private','run']);
  const id=beginProgress(d,'me',key,'private goal',undefined,true);
  d.prepare("UPDATE assignment_progress SET binding=NULL,state='closed' WHERE id=?").run(id);
  d.prepare("UPDATE assignment_runs SET state='sending',due=? WHERE assignment=?").run(Date.now()+180000,id);
  pendingDelivery(d,key,'private result');
  const insert=d.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,next) VALUES(?,?,'private','{}','done','sending',?)");
  insert.run('one','me',Date.now()+120000);
  insert.run('two','other',0);
  const count=()=>d.prepare('SELECT total_changes() n').get().n;
  const before=count(), read=()=>metricsText(d,'me','Telegram');
  assert.match(read(),/Жду подтверждения доставки · записей 2/);
  assert.doesNotMatch(read(),/без подтверждения|private/);
  assert.equal(count(),before);
  d.exec("UPDATE local_work SET next=0;UPDATE assignment_runs SET due=0");
  assert.doesNotMatch(read(),/Жду подтверждения/);
  assert.match(read(),/Доставка без подтверждения · записей 2/);
  registerConsent({on:(name,fn)=>{hooks[name]=fn}},()=>openJobs(root));
  const delivered=content=>hooks.message_sent({success:true,content,messageId:8},{channelId:'telegram',sessionKey:'private',runId:'run'});
  delivered('different');
  assert.match(read(),/Доставка без подтверждения · записей 2/);
  delivered('private result');
  assert.match(read(),/Доставка без подтверждения · записей 1/);
  d.exec("UPDATE local_work SET delivery='sent',receipt='telegram:9' WHERE owner='me'");
  assert.doesNotMatch(read(),/Доставка без подтверждения|Жду подтверждения|private/);
  assert.equal(d.prepare('SELECT receipt FROM assignment_runs').get().receipt,'telegram:8');
});

test('turn metrics deduplicate bindings, isolate owners and retain no binding', t => {
  const {d}=fixture(t);
  const turn={initial:'chat',mode:'persistent',started:100,finished:300,calls:2,waitMs:110};
  recordTurn(d,'me','secret binding',turn);
  recordTurn(d,'me','secret binding',{...turn,calls:8,waitMs:160});
  recordTurn(d,'me','secret binding',turn);
  recordTurn(d,'other','secret binding',turn);
  assert.deepEqual(turnStats(d,'me').map(x => ({...x})),
    [{mode:'persistent',turns:1,avgMs:200,avgCalls:2,avgWaitMs:160,promotions:1,p50Ms:200,p95Ms:200}]);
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
test('edits require a successful receipt for this operation, peer and message',async()=>{
  const {deliveryId}=await import('./notify.mjs');
  const ok={action:'edit',channel:'telegram',dryRun:false,handledBy:'plugin',messageId:'123',payload:{ok:true,messageId:123,chatId:'7'}};
  const parse=patch=>deliveryId('telegram','7',{stdout:JSON.stringify({...ok,...patch})},'123');
  assert.equal(parse({}),'telegram:123');
  for (const patch of [{action:'send'},{channel:'vk'},{dryRun:true},{messageId:'124'},{handledBy:null},
      {payload:{}},...[{ok:false},{messageId:124},{chatId:'8'},{deliveryStatus:'partial_failed'}].map(p=>({payload:{...ok.payload,...p}}))])
    assert.throws(()=>parse(patch));
  assert.throws(()=>deliveryId('telegram','7',{stdout:''},'123'));
});

test('one quiet card survives long waits and links only to a saved result',async t=>{
  const {progressCard,sessionProgress}=await import('./notify.mjs');
  const {d,reopen}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'secret',undefined,true);
  const sent=[];
  const deliver=async (text,msg)=>{sent.push({text,msg});return '9';};
  await progressCard(d,'me',deliver);
  assert.equal(sent.length,0);
  const insert=d.prepare('INSERT INTO assignment_checklist VALUES(?,?,?,?,?)');
  for (let n=1;n<=4;n++) insert.run(id,n,'secret'+n,n<3?'done':'pending',null);
  const now=Date.now();
  t.mock.method(Date,'now',()=>now+30500);
  await progressCard(d,'me',deliver);
  assert.match(sent[0].text,/●●○○  Готово 2\/4/);
  assert.doesNotMatch(sent[0].text,/secret|result/);
  Date.now.mock.mockImplementation(()=>now+3900000);
  await progressCard(d,'me',deliver);
  assert.equal(sent.length,1);
  assert.match(sessionProgress(d,'me','s'),/Прошло 1 ч 5 мин\./);
  d.exec("UPDATE assignment_checklist SET outcome='done'; UPDATE assignment_progress SET state='closed',binding=NULL; UPDATE assignment_runs SET state='complete',answer='secret'");
  await progressCard(d,'me',deliver);
  assert.equal(sent.length,2);
  assert.equal(sent[1].msg,'9');
  assert.ok(sent[1].text.endsWith('Открыть итог · `/atlas result '+id+'`'));
  assert.doesNotMatch(sent[1].text,/secret|Начало/);
  const next=reopen();
  await progressCard(next,'me',deliver);
  next.prepare("UPDATE progress_cards SET rendered=?,attempted=?").run(...Array(2).fill('📋 **Ход поручения**\nИтог готов · Готово 4/4'));
  await progressCard(next,'me',deliver);
  assert.equal(sent.length,2);
});

function lostAnswer(t,goal='closed') {
  const fix=fixture(t),{d}=fix;
  const key=JSON.stringify(['me','chat','run']);
  const id=beginProgress(d,'me',key,'private request',undefined,true,{criteria:['private criterion']});
  d.exec("UPDATE assignment_checklist SET outcome='done';UPDATE assignment_runs SET state='uncertain',answer='private answer'");
  d.prepare("UPDATE assignment_progress SET state=?,binding=NULL WHERE id=?").run(goal,id);
  const mark=(at=Date.now(),binding=key)=>d.prepare('INSERT OR REPLACE INTO assignment_delivery VALUES(?,?,?)').run(binding,'digest',at);
  return {...fix,id,key,mark};
}

for (const channel of ['telegram','vk']) test(channel+' · a lost final receipt before the first card leaves one private retrieval hint',async t=>{
  const {progressCard}=await import('./notify.mjs');
  const {d,reopen,id,mark}=lostAnswer(t),sent=[];
  const tick=(db,allow=true)=>progressCard(db,'me',async (text,mid)=>{sent.push({text,mid});return '44'},()=>allow,channel);
  mark();
  await tick(d,false);assert.equal(sent.length,0);
  await tick(d);await tick(reopen());
  assert.equal(sent.length,1);
  assert.equal(sent[0].mid,undefined);
  assert.match(sent[0].text,/Итог готов[\s\S]*Доставка не подтверждена/);
  assert.ok(sent[0].text.includes('/atlas result '+id));
  assert.ok(sent[0].text.includes('Покажи последний итог'));
  assert.doesNotMatch(sent[0].text,/private|digest/);
  if(channel==='vk') assert.doesNotMatch(sent[0].text,/[*`]/);
});

test('a late receipt, superseding goal, absent evidence or the wrong binding must suppress a new recovery hint',async t=>{
  const {progressCard}=await import('./notify.mjs');
  const {d,key,mark,id}=lostAnswer(t);
  const sent=[];
  const tick=(guard,owner='me')=>progressCard(d,owner,async msg=>{sent.push(msg);return '44'},guard);
  await tick();
  mark(Date.now(),JSON.stringify(['other','chat','run']));await tick();
  mark(Date.now()-3600001);await tick();
  mark(Date.now()+60000);await tick();
  mark();await tick(undefined,'other');
  for(const state of ['sent','sending','complete','paused']) {
    d.prepare('UPDATE assignment_runs SET state=? WHERE assignment=?').run(state,id);
    await tick();
  }
  d.exec("UPDATE assignment_runs SET state='uncertain'");
  let guarded=0;
  await tick(()=>{guarded++;d.exec("UPDATE assignment_runs SET receipt='telegram:9',state='sent'");return true});
  assert.equal(guarded,1);
  d.exec("UPDATE assignment_runs SET state='uncertain'");
  await tick();
  d.exec("UPDATE assignment_runs SET receipt=NULL");
  const next=beginProgress(d,'me',JSON.stringify(['me','chat','next']),'other',undefined,true);
  await tick();
  d.prepare("UPDATE assignment_progress SET state='archived',binding=NULL WHERE id=?").run(next);
  await tick();
  assert.equal(sent.length,0);
  assert.equal(d.prepare('SELECT binding FROM assignment_runs WHERE assignment=?').get(id).binding,key);
});

test('an unknown hint delivery is not repeated and a question is not presented as verified',async t=>{
  const {progressCard}=await import('./notify.mjs');
  const {d,reopen,mark}=lostAnswer(t,'open');
  mark();
  const sent=[];
  const tick=db=>progressCard(db,'me',async msg=>{sent.push(msg);throw Error('lost receipt')});
  await tick(d);await tick(reopen());
  assert.equal(sent.length,1);
  assert.match(sent[0],/Доставка не подтверждена/);
  assert.doesNotMatch(sent[0],/private|Итог готов/);
});

test('late changes to final delivery edit only a known Telegram card with its own answer link',async t=>{
  const {progressCard}=await import('./notify.mjs');
  const {d,reopen}=fixture(t),seen=[];
  const id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'private',undefined,true,{criteria:['private']});
  d.exec("UPDATE assignment_progress SET created=0");
  const tick=db=>progressCard(db,'me',async (text,msg)=>{seen.push({text,msg});return '246'});
  await tick(d);
  d.exec("UPDATE assignment_checklist SET outcome='done'; UPDATE assignment_progress SET binding=NULL,state='closed'; UPDATE assignment_runs SET state='complete',answer='private'");
  await tick(d);
  assert.equal(seen.length,2);
  assert.ok(seen[1].text.includes('/atlas result '+id));
  const db=reopen();
  db.exec("UPDATE assignment_runs SET state='uncertain'");
  await tick(db);await tick(db);
  assert.equal(seen.length,3);
  assert.match(seen[2].text,/Итог готов[\s\S]*Доставка не подтверждена/);
  db.exec("UPDATE assignment_runs SET state='sent',receipt='telegram:123'");
  await tick(db);await tick(db);
  assert.equal(seen.length,4);
  assert.equal(seen[3].text,seen[1].text);
  for(const {msg,text} of seen.slice(1)) {
    assert.equal(msg,'246');
    assert.doesNotMatch(text,/private|telegram:123/);
  }
  db.exec("UPDATE assignment_runs SET state='uncertain',receipt=NULL");
  const legacy='📋 **Ход поручения**\nИтог готов';
  db.prepare("UPDATE progress_cards SET rendered=?,attempted=?").run(legacy,legacy);
  await tick(db);
  assert.equal(seen.length,4);
});

test('VK notices are opt-in, plain, scoped, and skip Telegram progress edits',async t=>{
  const {notify}=await import('./notify.mjs');
  const {ownerKey}=await import('./rmj.mjs');
  const {d,add,root}=fixture(t);
  const cfg={commands:{ownerAllowFrom:['vk:7']},channels:{vk:{allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}}};
  const owner=ownerKey(cfg,'vk','7'),sent=[];
  const tick=()=>notify(()=>cfg,ownerKey,new AbortController().signal,async (channel,id,text)=>sent.push([channel,id,text]),root,()=>true,
    {exec:()=>sent.push('unexpected edit')});
  beginProgress(d,owner,JSON.stringify([owner,'s','r']),'secret',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  add(owner,'1111111111','failed',Date.now()-4000);
  await tick();
  assert.equal(sent.length,0);
  d.prepare('INSERT INTO watches VALUES(?,?)').run(owner,Date.now()-2000);
  add(owner,'123456789a','review',Date.now()-1000);
  add('other','123456789b','blocked',Date.now());
  await tick(); await tick();
  assert.deepEqual(sent,[['vk','7','🔔 События заданий\n🔎 Ожидает проверки · /atlas status 123456789a']]);
});

test('final verification is a stage and does not change the number of requested criteria',async t=>{
  const {sessionProgress,progressCard}=await import('./notify.mjs');
  const {d}=fixture(t),id=beginProgress(d,'me',JSON.stringify(['me','s','r']),'secret goal',undefined,true);
  d.exec('UPDATE assignment_progress SET created=0');
  const add=d.prepare('INSERT INTO assignment_checklist VALUES(?,?,?,?,?)');
  const cards=[];
  const deliver=async (text,mid)=>{cards.push([text,mid]);return '123';};
  add.run(id,1,'goal','pending',null);
  await progressCard(d,'me',deliver);
  d.prepare("UPDATE assignment_checklist SET outcome='done', evidence='proof' WHERE assignment=?").run(id);
  add.run(id,2,'hidden review','pending',null);
  d.prepare('INSERT INTO assignment_goal_reviews VALUES(?,2)').run(id);
  const status=sessionProgress(d,'me','s');
  assert.match(status,/Сверяю итог с исходной целью[\s\S]*Готово 1\/1/);
  await progressCard(d,'me',deliver);
  assert.match(cards[1][0],/Сверяю итог с исходной целью[\s\S]*Готово 1\/1/);
  d.exec("UPDATE assignment_runs SET state='waiting'");
  assert.match(sessionProgress(d,'me','s'),/Ожидание · итоговая сверка ещё не завершена/);
  d.exec("UPDATE assignment_checklist SET outcome='done';UPDATE assignment_progress SET state='closed',binding=NULL;UPDATE assignment_runs SET state='complete',answer='ok'");
  await progressCard(d,'me',deliver);
  assert.deepEqual(cards.map(c=>c[1]),[undefined,'123','123']);
  assert.match(cards[2][0],/Итог готов · цель проверена[\s\S]*Готово 1\/1/);
  assert.doesNotMatch(cards.join(' '),/1\/2|2\/2|hidden|secret/);
});

test('progress counts test runs without exposing paths, evidence or a different assignment',async t=>{
  const {progressCard,sessionProgress}=await import('./notify.mjs');
  const {d}=fixture(t),sent=[];
  const id=beginProgress(d,'me',JSON.stringify(['me','chat','run']),'private',undefined,true,{criteria:['private']});
  const insert=d.prepare("INSERT INTO assignment_test_receipts(id,assignment,kind,project,inputs,revision,passed) VALUES(?,?,'hostTests','demo','private-file','rev',?)");
  d.exec('UPDATE assignment_progress SET created=0');
  insert.run('other','unrelated',1);
  assert.doesNotMatch(sessionProgress(d,'me','chat'),/Запуски тестов/);
  insert.run('a',id,1);insert.run('b',id,0);insert.run('c',id,null);
  const runs='Запуски тестов · успешно 1 · с ошибкой 1 · без итога 1';
  const live=sessionProgress(d,'me','chat',59999);
  assert.ok(live.includes(runs));
  assert.match(live,/меньше минуты/);
  assert.equal(sessionProgress(d,'other','chat'),'');
  assert.equal(sessionProgress(d,'me','other'),'');
  const send=async (text,prior)=>{sent.push({text,prior});return '9'};
  await progressCard(d,'me',send);
  assert.ok(sent[0].text.includes(runs));
  await progressCard(d,'me',send);
  assert.equal(sent.length,1);
  d.exec("UPDATE assignment_test_receipts SET passed=1 WHERE id='c'");
  await progressCard(d,'me',send);
  assert.equal(sent[1].prior,'9');
  assert.match(sent[1].text,/Запуски тестов · успешно 2 · с ошибкой 1/);
  assert.doesNotMatch(sent[1].text,/без итога/);
  assert.doesNotMatch(live+sent.map(v=>v.text).join(' '),/private|demo|unrelated/);
  const retry=d.prepare("UPDATE assignment_runs SET state='waiting',delay_reason='unverified',due=?");
  for (const delay of [60000,-1000,120000]) {
    retry.run(Date.now()+delay);
    await progressCard(d,'me',send);
  }
  assert.equal(sent.length,3);
  assert.match(sent[2].text,/повторю проверку автоматически/);
  assert.match(sessionProgress(d,'me','chat'),/проверка не раньше/);
});

test('a planned run shows one early private progress card and stays quiet without changes', async t=>{
  const {progressCard,sessionProgress}=await import('./notify.mjs');
  const {d}=fixture(t),sent=[];
  const id=beginProgress(d,'me',JSON.stringify(['me','chat','run']),'private',undefined,true,{criteria:['secret','another']});
  const tick=()=>progressCard(d,'me',async (text,msg)=>{sent.push({text,msg});return '9'});
  await tick();
  assert.equal(sent.length,0);
  d.prepare('UPDATE assignment_progress SET created=? WHERE id=?').run(Date.now()-16000,id);
  await tick(); await tick();
  assert.equal(sent.length,1);
  assert.match(sent[0].text,/План готов[\s\S]*0\/2/);
  assert.match(sessionProgress(d,'me','chat'),/План готов[\s\S]*0\/2/);
  assert.doesNotMatch(sent[0].text,/private|secret|another/);
  d.prepare("UPDATE assignment_checklist SET evidence='secret result' WHERE assignment=? AND item=1").run(id);
  await tick();
  assert.equal(sent[1].msg,'9');
  assert.match(sent[1].text,/Частично 1/);
  assert.doesNotMatch(sent[1].text,/План готов|secret/);
});

test('only a substantial plan earns an earlier first update on the existing tick',async t=>{
  const {progressCard}=await import('./notify.mjs');
  const {d}=fixture(t);
  for (const [channel,early,usual] of [['telegram',5000,15000],['vk',30000,60000]]) {
    for (const size of [0,1,2]) {
      const owner=channel+size, sent=[];
      const id=beginProgress(d,owner,JSON.stringify([owner,'chat','run']),'private',undefined,true,
        size?{criteria:['private','another'].slice(0,size)}:undefined);
      const tick=async age=>{
        d.prepare('UPDATE assignment_progress SET created=? WHERE id=?').run(Date.now()-age,id);
        await progressCard(d,owner,async (text,msg,fresh)=>{
          assert.equal(msg,undefined);assert(fresh());sent.push(text);return '9';
        },()=>true,channel);
      };
      await tick(early-1000);
      assert.equal(sent.length,0);
      await tick(early+1000);
      assert.equal(sent.length,Number(size===2));
      if (size===2) {
        assert.match(sent[0],/Готово 0\/2/);
        assert.doesNotMatch(sent[0],/private|another/);
      } else {
        await tick(usual+1000);
        assert.equal(sent.length,1);
      }
    }
  }
});

test('VK sends one timestamped checkpoint for opted-in long tasks without repeated edits',async t=>{
  const {notify}=await import('./notify.mjs');
  const {ownerKey}=await import('./rmj.mjs');
  const {d,root}=fixture(t),cfg={commands:{ownerAllowFrom:['vk:7']},channels:{vk:{allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}}};
  const owner=ownerKey(cfg,'vk','7'),sent=[];
  const id=beginProgress(d,owner,JSON.stringify([owner,'s','r']),'secret goal',undefined,true);
  d.prepare("INSERT INTO assignment_checklist VALUES(?,1,'private','pending',NULL)").run(id);
  const tick=(access=()=>true)=>notify(()=>cfg,ownerKey,new AbortController().signal,async(channel,target,text)=>{
    sent.push([channel,target,text]);
    return {stdout:JSON.stringify({channel,action:'send',dryRun:false,messageId:'9',payload:{chatId:target}})};
  },root,()=>true,{access,exec:assert.fail});
  d.exec('UPDATE assignment_progress SET created=0');
  await tick();
  d.prepare('INSERT INTO watches VALUES(?,?)').run(owner,Date.now());
  await tick(()=>false);
  await tick(async()=>{d.exec('DELETE FROM watches');return true;});
  d.prepare('INSERT INTO watches VALUES(?,?)').run(owner,Date.now());
  d.prepare('UPDATE assignment_progress SET created=?').run(Date.now()-35000);
  await tick();
  assert.equal(sent.length,0);
  d.prepare('UPDATE assignment_progress SET created=?').run(Date.now()-61000);
  cfg.channels.vk.streaming={mode:'progress'};
  await tick();
  assert.equal(sent.length,0);
  delete cfg.channels.vk.streaming;
  await tick(async()=>{cfg.channels.vk.streaming={mode:'progress'};return true;});
  assert.equal(sent.length,0);
  delete cfg.channels.vk.streaming;
  await tick();
  d.exec("UPDATE assignment_checklist SET outcome='done',evidence='private'");
  await tick(); await tick();
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].slice(0,2),['vk','7']);
  assert.match(sent[0][2],/Ход поручения на \d+:\d+ МСК[\s\S]*Готово 0\/1[\s\S]*\/atlas now/);
  assert.doesNotMatch(sent[0][2],/secret|private|[\x60*]/);
  assert.equal(d.prepare('SELECT message_id FROM progress_cards WHERE assignment=?').get(id).message_id,'9');
});

test('open goals keep delivery, blockers and finished work separate across restart, without disclosing content',async t=>{
  const {openGoalsText}=await import('./notify.mjs');
  const {d,reopen}=fixture(t);
  const chat='agent:main:telegram:direct:7';
  const ask=(db=d,session=chat,personal=true,page=1)=>openGoalsText(db,'me',session,personal,page);
  assert.match(ask(),/нет незавершённых/);
  const add=(name,owner='me',session=chat,run=true)=>beginProgress(d,owner,JSON.stringify([owner,session,name]),
    'PRIVATE details',undefined,run,{criteria:['PRIVATE one','PRIVATE two']});
  const question=add('question'),unverified=add('answer'),blocked=add('blocked','me',chat,false);
  const lost=add('lost','me',chat,false),unknown=add('unknown'),paused=add('pause');
  d.prepare("UPDATE assignment_runs SET state='sent',receipt='PRIVATE receipt',answer='PRIVATE?' WHERE assignment=?").run(question);
  d.prepare("UPDATE assignment_runs SET state='sent',receipt='PRIVATE receipt',answer='PRIVATE.' WHERE assignment=?").run(unverified);
  d.prepare("UPDATE assignment_runs SET state='paused' WHERE assignment=?").run(paused);
  d.prepare("UPDATE assignment_runs SET state='uncertain',answer='PRIVATE' WHERE assignment=?").run(unknown);
  d.prepare("UPDATE assignment_checklist SET outcome='blocked',evidence='PRIVATE' WHERE assignment=? AND item=1").run(blocked);
  d.prepare("UPDATE assignment_checklist SET outcome='done' WHERE assignment=? AND item=1").run(unverified);
  d.exec('UPDATE assignment_progress SET binding=NULL');
  const active=add('active'),foreign=add('foreign','other'),elsewhere=add('elsewhere','me','elsewhere');
  const archived=add('archived'),closed=add('closed');
  d.prepare("UPDATE assignment_progress SET state='archived' WHERE id=?").run(archived);
  d.prepare("UPDATE assignment_progress SET state='closed' WHERE id=?").run(closed);
  const corrupt=add('corrupt');
  d.prepare("UPDATE assignment_runs SET binding='not-json' WHERE assignment=?").run(corrupt);
  const before=()=>d.prepare('SELECT total_changes() n').get().n;
  const n=before();
  d.exec('PRAGMA query_only=ON');
  const report=ask();
  assert.equal(ask(),report);
  assert.equal(before(),n);
  assert.match(report,/Незавершённые поручения · 7/);
  for(const id of [question,unverified,blocked,lost,unknown,paused,active]) assert.ok(report.includes(id));
  for(const id of [foreign,elsewhere,corrupt,archived,closed,'PRIVATE']) assert.ok(!report.includes(id));
  assert.match(report,/Нужен ответ/);
  assert.ok(report.includes('/atlas result '+question));
  assert.match(report,/1\/2.*Отправлено · итог не проверен/);
  assert.match(report,/Нет записи запуска/);
  assert.match(report,/Заблокировано · 1/);
  assert.match(report,/Доставка не подтверждена/);
  assert.match(report,/В работе/);
  assert.match(report,/пауза|приостановлен/);
  assert.ok(!ask(d,chat,false).includes(lost));
  assert.match(ask(d,'unrelated',false),/нет незавершённых/);
  assert.ok(!ask(d,'elsewhere',false).includes(question));
  assert.equal(ask(reopen()),report);
});

test('an explicit result request recovers a legacy question but never the attempt, a secret or a superseded question',async t=>{
  const {openGoalsText,resultText}=await import('./notify.mjs');
  const {d}=fixture(t),key=JSON.stringify(['me','chat','lost']);
  const id=beginProgress(d,'me',key,'PRIVATE task',undefined,true,{criteria:['one','two']});
  const get=(owner='me')=>resultText(d,owner,{id});
  const question='Какой из двух проектов выбрать?';
  d.prepare("UPDATE assignment_checklist SET outcome='blocked',evidence=? WHERE item=1")
    .run('Пробовал: PRIVATE; Нужен владелец: '+question);
  d.prepare("UPDATE assignment_checklist SET outcome='blocked',evidence=? WHERE item=2")
    .run('Пробовал: PRIVATE; Нужен владелец: password=PRIVATE123456789?');
  d.exec("UPDATE assignment_runs SET state='sent',receipt='ok'");
  assert.ok(!get().includes(question));
  d.exec('UPDATE assignment_progress SET binding=NULL');
  assert.ok(openGoalsText(d,'me','chat').includes('/atlas result '+id));
  assert.ok(get().includes(question));
  assert.doesNotMatch(get(),/PRIVATE|Итог проверен|Отправка подтверждена/);
  assert.ok(!get('other').includes(question));
  d.exec("UPDATE assignment_progress SET state='archived'");
  assert.ok(!get().includes(question));
});

test('open goals bound page size and quarantine unknown operations even when an answer was sent',async t=>{
  const {openGoalsText}=await import('./notify.mjs');
  const {d}=fixture(t),ids=[];
  for(let i=0;i<10;i++) ids.push(beginProgress(d,'me',JSON.stringify(['me','chat',i]),'PRIVATE',undefined,true));
  d.exec("UPDATE assignment_progress SET binding=NULL; UPDATE assignment_runs SET state='sent',receipt='ok',answer='PRIVATE'");
  d.prepare("INSERT INTO assignment_launches(assignment,fingerprint) VALUES(?,'PRIVATE')").run(ids[9]);
  d.prepare("UPDATE assignment_runs SET web=? WHERE assignment=?").run(JSON.stringify({pending:{x:'uncertain'}}),ids[8]);
  const page=n=>openGoalsText(d,'me','chat',false,n);
  const first=page(1),last=page(2);
  assert.equal(first.match(/Исход действия неизвестен/g)?.length,2);
  assert.ok(first.includes('/atlas open 2'));
  assert.ok(first.includes(ids[9])&&!first.includes(ids[0]));
  assert.ok(last.includes(ids[0])&&!last.includes(ids[9]));
  assert.ok(!last.includes('/atlas open 3'));
  assert.ok(first.length<3000);
  assert.doesNotMatch(first,/PRIVATE|повторите|запустить заново/i);
  assert.match(page(3),/Страница недоступна/);
});

test('a late progress query can name only the last confirmed result of this owner and session', async t=>{
  const {sessionProgress}=await import('./notify.mjs');
  const {d,reopen}=fixture(t),key=JSON.stringify(['me','chat','run']),now=Date.now();
  const id=beginProgress(d,'me',key,'private text',undefined,true,{criteria:['do not disclose']});
  const get=(db=d,at=now)=>sessionProgress(db,'me','chat',at,true);
  d.exec("UPDATE assignment_progress SET binding=NULL,state='closed';UPDATE assignment_runs SET state='sent',answer='private answer',receipt='telegram:123'");
  const metrics={initial:'chat',mode:'persistent',started:now-6000,finished:now,calls:9};
  recordTurn(d,'other',key,metrics);
  assert.equal(get(),'');
  recordTurn(d,'me',key,metrics);
  assert.equal(get(),'');
  d.exec("UPDATE assignment_checklist SET outcome='done'");
  const recent=get();
  assert.match(recent,/Последнее поручение[\s\S]*Итог готов/);
  assert.ok(recent.includes('/atlas result '+id));
  assert.doesNotMatch(recent,/private|disclose|\b123\b/);
  assert.equal(sessionProgress(d,'me','chat',now),'');
  assert.equal(sessionProgress(d,'me','elsewhere',now,true),'');
  assert.equal(sessionProgress(d,'other','chat',now,true),'');
  assert.equal(get(d,now-1),'');
  assert.equal(get(d,now+300001),'');
  d.exec("UPDATE assignment_runs SET receipt=NULL");
  assert.equal(get(),'');
  d.exec("UPDATE assignment_runs SET receipt='telegram:123',state='uncertain'");
  assert.equal(get(),'');
  d.exec("UPDATE assignment_runs SET state='sent',answer=''");
  assert.equal(get(),'');
  d.exec("UPDATE assignment_runs SET answer='private answer'");
  const db=reopen();
  assert.equal(get(db),recent);
  const next=beginProgress(db,'me',JSON.stringify(['me','chat','later']),'other',undefined,true);
  db.prepare('UPDATE assignment_progress SET created=? WHERE id=?').run(now-3000,next);
  assert.ok(get(db).includes(next));
  assert.ok(!get(db).includes(id));
  db.prepare("UPDATE assignment_runs SET state='question' WHERE assignment=?").run(next);
  assert.equal(get(db),'');
});

test('cards report confirmed case totals separately from launches, even on an upgrade', async t=>{
  const {sessionProgress,progressCard}=await import('./notify.mjs');
  const {d}=fixture(t);
  const id=beginProgress(d,'me',JSON.stringify(['me','chat','run']),'private',undefined,true,{criteria:['secret']});
  d.exec("UPDATE assignment_progress SET created=0;UPDATE assignment_checklist SET outcome='done'");
  const add=d.prepare("INSERT INTO assignment_test_receipts(id,assignment,kind,project,inputs,revision,passed,passed_count) VALUES(?,?,'hostTests','demo','private-file','rev',?,?)");
  add.run('first',id,1,19);
  assert.match(sessionProgress(d,'me','chat'),/✓ 19 тестов за 1 запуск(?![а-я])/);
  add.run('second',id,1,5);
  assert.match(sessionProgress(d,'me','chat'),/✓ 24 теста за 2 запуска/);
  add.run('failed',id,0,42);
  add.run('foreign','another',1,101);
  d.exec("UPDATE assignment_test_receipts SET skipped_count=CASE id WHEN 'first' THEN 1 WHEN 'second' THEN 2 ELSE 33001 END");
  const current=()=>sessionProgress(d,'me','chat');
  assert.match(current(),/впереди итоговая сверка[\s\S]*успешно 2 · с ошибкой 1[\s\S]*Пройдено тестов в успешных запусках · 24/);
  assert.doesNotMatch(current(),/private|secret/);
  const vk=[];
  await progressCard(d,'me',async msg=>{vk.push(msg);return '345';},()=>true,'vk');
  assert.equal(vk.length,1);
  assert.match(vk[0],/в успешных запусках · 24/);
  for(const text of [current(),vk[0]]) {
    assert.match(text,/Не засчитано · 3\b/);
    // A task ID or local timestamp can contain two adjacent digits.
    assert.doesNotMatch(text,/private|secret|\b33001\b/);
  }
  d.exec('ALTER TABLE assignment_test_receipts DROP COLUMN skipped_count');
  assert.match(current(),/в успешных запусках · 24/);
  assert.doesNotMatch(current(),/Не засчитано/);
  add.run('missing',id,1,null);
  assert.doesNotMatch(current(),/Пройдено тестов/);
  d.exec('ALTER TABLE assignment_test_receipts DROP COLUMN passed_count');
  assert.match(current(),/успешно 3 · с ошибкой 1/);
  assert.doesNotMatch(current(),/Пройдено тестов/);
});

test('the current chat keeps its next action after a question, pause or lost delivery; only a saved answer gets a link',async t=>{
  const {sessionProgress}=await import('./notify.mjs');
  const {d,reopen}=fixture(t),key=JSON.stringify(['me','chat','run']);
  const id=beginProgress(d,'me',key,'private goal',undefined,true,{criteria:['private criterion']});
  const state=(name,answer=null,receipt=null)=>d.prepare('UPDATE assignment_runs SET state=?,answer=?,receipt=?').run(name,answer,receipt);
  const progress=(db=d,chat='chat',owner='me')=>sessionProgress(db,owner,chat,Date.now(),true);
  d.exec("UPDATE assignment_progress SET binding=NULL");
  state('paused');
  assert.match(progress(),/приостановлен[\s\S]*возобнов/i);
  assert.doesNotMatch(progress(),/итог готов|result|private/i);
  state('local_resumed');
  assert.match(progress(),/локальный план/);
  state('sent','Какой private вариант выбрать?','telegram:325');
  assert.match(progress(),/Нужен ответ/);
  assert.ok(progress().includes('/atlas result '+id));
  assert.doesNotMatch(progress(),/private|\b325\b|готово к проверке/i);
  assert.equal(progress(d,'elsewhere'),'');
  assert.equal(progress(d,'chat','other'),'');
  state('sent','private ошибка','telegram:326');
  assert.match(progress(),/Требует внимания/);
  assert.doesNotMatch(progress(),/Итог готов|проверен|private/i);
  state('uncertain','private вопрос?');
  assert.match(progress(),/Нужен ответ[\s\S]*Доставка не подтверждена/);
  state('uncertain','private отчёт');
  d.exec("UPDATE assignment_progress SET state='closed'");
  assert.equal(progress(),'','a missing proof cannot look complete');
  d.exec("UPDATE assignment_checklist SET outcome='done'");
  const saved=progress();
  assert.match(saved,/Итог готов[\s\S]*Доставка не подтверждена[\s\S]*Покажи последний итог[\s\S]*Открыть итог/);
  assert.doesNotMatch(saved,/private|повторю/);
  assert.equal(progress(reopen()),saved);
});

test('browser research shows one durable progress line in both channel formats',async t=>{
  const {sessionProgress,progressCard}=await import('./notify.mjs');
  const {startBrowserCheck}=await import('./assignment.mjs');
  for (const channel of ['telegram','vk']) {
    const {d,reopen}=fixture(t),key=JSON.stringify(['me','chat','run']),scope='a'.repeat(24);
    beginProgress(d,'me',key,'В браузере найди два источника и дай ссылки',undefined,true,{criteria:['private']},Date.now()-85000);
    const check=(db,url)=>startBrowserCheck(db,'me',key,{action:'open'},scope)({url,ok:true,verified:true},scope);
    check(d,'https://test.example/private');
    const sent=[];
    const activity=()=>({webPages:3,webChecks:4});
    await progressCard(d,'me',async(text,ref)=>{sent.push({text,ref});return '71'},()=>true,channel,activity);
    assert.equal(sent.length,1,channel);
    const {text}=sent[0];
    assert.match(text,/Проверено страниц · 1 из 2/);
    assert.equal(text.match(/🌐/gu).length,1);
    assert.doesNotMatch(text,/private|example|aaaa/);
    const db=reopen();
    check(db,'https://test.example/another');
    const status=sessionProgress(db,'me','chat',Date.now(),true,activity);
    assert.match(status,/Проверено страниц · 2 из 2/);
    assert.equal(status.match(/🌐/gu).length,1);
    assert.doesNotMatch(status,/private|example|aaaa/);
  }
});
test('one line reports distinct refreshed documents in either chat after reopening the database',async t=>{
  const {sessionProgress,progressCard}=await import('./notify.mjs');
  const {startBrowserCheck}=await import('./assignment.mjs');
  for(const channel of ['telegram','vk']) {
    const {d,reopen}=fixture(t),key=JSON.stringify(['me','chat','run']);
    beginProgress(d,'me',key,'В браузере найди два источника и перезагрузи оба.',undefined,true,{criteria:['private']},Date.now()-85000);
    const check=(db,name,action)=>{
      const tab=name.repeat(24),url='https://test.example/'+name;
      startBrowserCheck(db,'me',key,{action,url},tab)({url,ok:true,verified:true},tab);
    };
    check(d,'a','reload');
    check(d,'b','open');
    const sent=[];
    await progressCard(d,'me',async text=>{sent.push(text);return '72'},()=>true,channel);
    assert.equal(sent.length,1);
    assert.match(sent[0],/После перезагрузки · 1 из 2/);
    const db=reopen();
    check(db,'b','reload');
    const status=sessionProgress(db,'me','chat');
    assert.match(status,/После перезагрузки · 2 из 2/);
    assert.equal(status.match(/🌐/gu).length,1);
    assert.doesNotMatch(status,/private|example|aaaa|bbbb/);
  }
});
test('browser status survives restart without exposing page values or treating an old check as current',async t=>{
  const {sessionProgress,progressCard}=await import('./notify.mjs');
  const {startBrowserCheck,checklist,finishGoal}=await import('./assignment.mjs');
  const {d,reopen}=fixture(t),key=JSON.stringify(['me','chat','run']),scope='b'.repeat(24);
  const id=beginProgress(d,'me',key,'В браузере добавь private и проверь после перезагрузки',undefined,true,{criteria:['private']},Date.now()-85000);
  const web=(db,action)=>startBrowserCheck(db,'me',key,{action},scope)({url:'https://test.example/private',ok:true,verified:true},scope);
  web(d,'click');
  const sent=[];
  const tick=db=>progressCard(db,'me',async(text,ref)=>{sent.push({text,ref});return '71'});
  await tick(d);
  assert.match(sent[0].text,/Осталось сверить страницу/);
  web(d,'reload');
  const db=reopen();
  const status=()=>sessionProgress(db,'me','chat');
  assert.match(status(),/проверено после перезагрузки/);
  assert.doesNotMatch(status(),/example|private|bbbb/);
  assert.ok(!sessionProgress(db,'other','chat'));
  web(db,'click');
  assert.doesNotMatch(status(),/проверено после/);
  web(db,'reload');
  checklist(db,'me',key,{item:1,outcome:'done',evidence:'Проверено содержимое страницы'});
  const check=finishGoal(db,'me',key);
  checklist(db,'me',key,{item:check.item.item,outcome:'done',evidence:'Выполнены все пункты'});
  assert.equal(finishGoal(db,'me',key,undefined,false,'Проверено содержимое страницы.').closed,true);
  await tick(db);
  await tick(db);
  assert.equal(sent.length,2);
  assert.equal(sent[1].ref,'71');
  assert.match(sent[1].text,/Итог готов[\s\S]*Временная вкладка · проверено после перезагрузки/);
  assert.ok(sent[1].text.includes('/atlas result '+id));
  assert.doesNotMatch(sent[1].text,/example|private|bbbb/);
});

test('reading activity belongs to a single binding; a running isolated check is not a lost receipt',async t=>{
  const {sessionProgress,progressCard}=await import('./notify.mjs');
  const {d}=fixture(t),k=JSON.stringify(['me','chat','r']),start=Date.now()-22000;
  const id=beginProgress(d,'me',k,'private',undefined,true,{criteria:['private requirement']},start);
  const web=key=>key===k ? {webPages:2,webChecks:3} : undefined;
  assert.match(sessionProgress(d,'me','chat',Date.now(),true,web),/Проверяю страницы[\s\S]*🌐 Страниц · 2 · проверено условий · 3/);
  assert.doesNotMatch(sessionProgress(d,'me','chat'),/🌐|проверено условий/);
  const reads=key=>key===k ? {files:2,pages:4} : undefined;
  const status=()=>sessionProgress(d,'me','chat',Date.now(),true,reads);
  assert.equal(d.prepare('SELECT created FROM assignment_progress').get().created,start);
  assert.match(status(),/Изучаю материалы[\s\S]*Открыто файлов · 2 · фрагментов · 4/);
  assert.ok(status().endsWith('Код поручения · '+id));
  assert.doesNotMatch(sessionProgress(d,'me','chat'),/файлов/);
  const out=[];
  const tick=()=>progressCard(d,'me',async text=>{out.push(text);return '37'},()=>true,'telegram',reads);
  await tick();
  assert.equal(out.length,1);
  assert.match(out[0],/Открыто файлов · 2/);
  assert.match(out[0],/Изучаю материалы/);
  assert.doesNotMatch(out[0],/Код поручения|фрагментов|private/);
  d.prepare("INSERT INTO assignment_test_receipts(id,assignment,kind,project,inputs,revision) VALUES('x',?,'hostTests','demo','private file','private revision')").run(id);
  d.exec("INSERT INTO host_operation VALUES(1,'other','x','hostTests',1,'0','old')");
  assert.match(status(),/без итога 1/);
  d.exec("UPDATE host_operation SET owner='me'");
  assert.match(status(),/Запущена изолированная проверка/);
  assert.doesNotMatch(status(),/без итога|пройден|private|успешно/i);
  await tick();
  assert.match(out[1],/Запущена изолированная проверка/);
  d.exec("DELETE FROM host_operation");
  assert.match(status(),/без итога 1/);
});

test('a malformed owner binding cannot surface even an active count or mask a later pause',async t=>{
  const {sessionProgress}=await import('./notify.mjs');
  const {d}=fixture(t);
  beginProgress(d,'me',JSON.stringify(['other','chat','r']),'private',undefined,true);
  assert.equal(sessionProgress(d,'me','chat',Date.now(),true),'');
});

test('the first plan notice is bound to one live Telegram turn and shares the normal delivery claim',async t=>{
  const {notify,telegramPlanMs}=await import('./notify.mjs');
  const {ownerKey}=await import('./index.mjs');
  assert.ok(telegramPlanMs>3000 && telegramPlanMs<5000);
  const channel={allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'};
  const cfg={commands:{ownerAllowFrom:['telegram:7','vk:7']},channels:{telegram:channel,vk:channel}};
  const owner=ownerKey(cfg,'telegram','7'),binding=JSON.stringify([owner,'mine','one']);
  for(const mode of ['now','late','lost','stop','silent','revoke','disabled','single','ended','unrelated','duplicate']){
    const {d,root}=fixture(t);
    const id=beginProgress(d,owner,binding,mode==='silent'?'Работай без уведомлений':'PRIVATE',undefined,true,
      {criteria:mode==='single'?['one']:['one','two']});
    const second=JSON.stringify([owner,'other','two']);
    beginProgress(d,owner,second,'PRIVATE',undefined,true,{criteria:['one','two']});
    d.exec('UPDATE assignment_progress SET created=0');
    d.prepare('UPDATE assignment_progress SET created=? WHERE id=?').run(Date.now()-telegramPlanMs-20,id);
    if(mode==='ended')d.prepare("UPDATE assignment_runs SET state='sent' WHERE assignment=?").run(id);
    let allowed=true,active=true;
    const calls=[],fail=()=>{calls.push('wrong path');throw Error('wrong path')};
    const run=()=>notify(()=>cfg,ownerKey,new AbortController().signal,fail,root,()=>mode!=='disabled',{
      first:{owner,binding:mode==='unrelated'?'other':binding,current:()=>active},access:()=>allowed,exec:fail,
      outbound:{loadAdapter:async()=>({sendText:async ctx=>{
        if(mode==='stop')active=false;
        if(mode==='revoke')allowed=false;
        if(mode==='late')d.prepare("UPDATE assignment_progress SET state='closed' WHERE id=?").run(id);
        ctx.assertDirectAdapterHandoff();
        calls.push(ctx.text);
        if(mode==='lost')throw Error('unknown');
        return {messageId:'12',channel:'telegram',target:{kind:'chat',id:'7'}};
      }})}
    });
    await Promise.all([run(),run()]);
    if(mode==='duplicate')d.prepare("UPDATE assignment_checklist SET outcome='done' WHERE assignment=? AND item=1").run(id);
    await run();
    const expected=['now','lost','duplicate'].includes(mode);
    assert.equal(calls.length,Number(expected),mode);
    if(expected)assert.match(calls[0],/Готово 0\/2/);
    const rows=d.prepare('SELECT assignment FROM progress_cards').all();
    assert.deepEqual(rows.map(r=>r.assignment),expected?[id]:[],mode);
  }
});

test('attention distinguishes an initiative, binds each review by reference and hides a revoked scope',async t=>{
  const {attentionText}=await import('./notify.mjs');
  const {localSchema}=await import('./local-run.mjs');
  const {localScope,checkInitiativeResult}=await import('./idle-initiative.mjs');
  const {d,add}=fixture(t);
  const config={fullAccess:true,directLaunch:true,workspace:'/lab',reviewedProjects:new Set(['atlas']),
    projects:{atlas:{allowEdits:true,allowDevelop:true,trustedBranch:'main'}}};
  localSchema(d);
  const ref='aa123ba456';
  add('me',ref,'review',2);
  add('me','ab11111111','review',1);
  d.prepare("INSERT INTO local_work(id,job,owner,args,scope) VALUES('w',?,'me','{}',?)").run(ref.repeat(3),localScope(config,'atlas'));
  d.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES('w','me','atlas','REVIEW','PRIVATE',1)").run();
  const read=()=>{let choices;const text=attentionText(d,'me','chat',true,1,x=>{choices=x},config);return {text,choices}};
  const before=read();
  assert.match(before.text,/Инициатив[аы]/);
  assert.match(before.text,/\/atlas status ab11111111/);
  assert.doesNotMatch(before.text,/PRIVATE|\/lab|secret/);
  assert.equal(before.choices[0][1],'status '+ref);
  for(let i=0;i<5;i++)add('me','cc1111111'+i,'review',i+10);
  assert.equal(read().text.match(/\/atlas status/g).length,3);
  assert.equal(before.choices[0][1],'status '+ref);
  checkInitiativeResult(d,'me',config,ref);
  config.reviewedProjects.clear();
  assert.throws(()=>checkInitiativeResult(d,'me',config,ref));
  d.exec("UPDATE jobs SET state='discarded' WHERE ref LIKE 'cc%'");
  assert.doesNotMatch(read().text,/Инициатив|aa123ba456/);
});
