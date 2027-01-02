import { beginProgress } from './assignment.mjs';
import { initiativeCard, workPolicy } from './rmj.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { watchGateway } from './host-adapters.mjs';
import { readSnapshot } from './review.mjs';
import { command, openJobs } from './jobs.mjs';
import { localControl, localTick } from './local-run.mjs';
import { discover, idleStatus, localScope, collectIdle, notifyIdleResults, digest, formatLocal } from './idle-initiative.mjs';

test('long plan and digest share one bounded, filtered receipt in Telegram and VK',()=>{
  const text='Готово 👩‍💻 '.repeat(65)+' Комментарий';
  const items=Array.from({length:16},(_,i)=>({kind:i===9?'BLOCKED':i===11?'REVIEW':'RESEARCH',
    text:i===0?'Запусти node --test src/private.test.mjs':i===11?'Совместно проверены шаги 1, 12 · 7 тестов':text,
    project:'demo',reason:i===9?'Нет ревью. https://private.invalid/a.':undefined,
    ref:String(i).padStart(10,'0'),combined:i===11}));
  for (const telegram of [true,false]) {
    const report=formatLocal(items,{planSize:12,telegram});
    assert.ok(report.length<=3800);
    assert.ok(report.isWellFormed());
    assert.match(report,/Подтверждено 11 из 12/);
    assert.match(report,/Совместно проверены шаги 1, 12 · 7 тестов/);
    assert.match(report,/Ещё по проектам/);
    assert.match(report,/\/atlas status 0000000009/);
    assert.equal(report.split('Ответ для копирования').length,2);
    assert.doesNotMatch(report,/node --test|private|https?:|\uFFFD/);
    if (!telegram) assert.doesNotMatch(report,/\x60|\*/);
  }
});

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'atlas-idle-'));
  const db=openJobs(join(root,'state'));
  const realNow=Date.now;
  let now=realNow();
  Date.now=()=>now;
  t.after(()=>{Date.now=realNow;db.close();rmSync(root,{recursive:true,force:true});});
  const git=(...args)=>execFileSync('git',args,{cwd:root}).toString().trim();
  git('init','-q','-b','main');
  mkdirSync(join(root,'src'));
  for (const file of ['src/api.mjs','src/api.test.mjs']) writeFileSync(join(root,file),'// fixture');
  git('add','src/api.mjs','src/api.test.mjs');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','initial');
  const config={workspace:root,directLaunch:true,fullAccess:true,reviewedProjects:new Set(['atlas']),
    projects:{atlas:{root,allowDevelop:true,allowEdits:true,trustedMerge:true,trustedBranch:'main'}}};
  const control=args=>localControl(db,config,'owner',args);
  let probes=0;
  const tick=()=>localTick(db,config,'owner',()=>{},null,{allowWork:true,memory:2**31,
    budget:async()=>true,probe:async()=>{probes++;return {ready:false,reason:'busy'};}});
  const rows=()=>db.prepare('SELECT * FROM local_work ORDER BY rowid').all();
  const advance=()=>{now+=30*60*1000;};
  control({action:'localResume'});
  return {db,config,control,tick,rows,advance,probes:()=>probes};
}

async function analysisReady(f) {
  await f.tick();
  assert.equal(f.rows().length,0);
  f.advance();
  await f.tick();
  const rows=f.rows();
  assert.equal(rows.length,1);
  assert.equal(rows[0].phase,'ready');
  const args=JSON.parse(rows[0].args);
  assert.equal(args.mode,'analysis');
  assert.deepEqual(new Set(args.files),new Set(['src/api.mjs','src/api.test.mjs']));
  assert.equal(f.probes(),0);
  return rows[0];
}

function complete(f, row) {
  f.db.prepare('INSERT INTO jobs(id,owner,project,updated,state,result) VALUES(?,?,?,?,?,?)')
    .run('analysis-job','owner','atlas',Date.now(),'completed','FIX: конкретная ошибка');
  const {files,snapshot}=JSON.parse(row.args);
  f.db.prepare("UPDATE jobs SET files=?,revision=? WHERE id='analysis-job'").run(JSON.stringify(files),snapshot);
  f.db.prepare("UPDATE local_work SET phase='bound',job=? WHERE id=?").run('analysis-job',row.id);
}

test('ideas mode collects only newly recorded results with eligible jobs and notifies once',async t=>{
  const f=fixture(t), args=JSON.stringify({project:'atlas',mode:'analysis'}), messages=[];
  f.control({action:'localPreference',task:'ideas'});
  const add=(id,job,reason='')=>f.db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,job,reason) VALUES(?,'owner','scope',?,'done','idle',?,?)").run(id,JSON.stringify({...JSON.parse(args),task:id}),job,reason);
  const job=f.db.prepare('INSERT INTO jobs(id,owner,project,state,result,updated) VALUES(?,?,?,?,?,?)');
  job.run('fresh','owner','atlas','completed','IDEA: полезная идея',Date.now());
  job.run('old','owner','atlas','completed','IDEA: старая идея',Date.now()-120001);
  job.run('future','owner','atlas','completed','IDEA: будущая идея',Date.now()+1);
  job.run('foreign','owner','atlas-control','completed','IDEA: чужая идея',Date.now());
  add('blocked',null,'доступ отозван'); add('success','fresh'); add('stale','old'); add('future','future'); add('foreign','foreign');
  const check=()=>{}, scope=()=> 'scope';
  const ids=collectIdle(f.db,f.config,'owner',check,scope);
  assert.deepEqual(new Set(ids),new Set(['blocked','success']));
  assert.deepEqual(collectIdle(f.db,f.config,'owner',check,scope),[]);
  const send=async text=>{messages.push(text);return 'receipt';};
  await notifyIdleResults(f.db,f.config,'owner',ids,check,scope,null,send);
  await notifyIdleResults(f.db,f.config,'owner',ids,check,scope,'telegram',null);
  await notifyIdleResults(f.db,f.config,'owner',ids,check,scope,'other',send);
  assert.equal(messages.length,0);
  await notifyIdleResults(f.db,f.config,'owner',ids,check,scope,'telegram',send);
  await notifyIdleResults(f.db,f.config,'owner',ids,check,scope,'telegram',send);
  assert.equal(messages.length,2);
  assert.ok(messages.some(text=>text.includes('доступ отозван')));
  assert.ok(messages.some(text=>text.includes('полезная идея')));
  assert.equal(f.db.prepare("SELECT count(*) n FROM local_work WHERE receipt='receipt'").get().n,2);
  assert.deepEqual(f.db.prepare("SELECT announced FROM idle_history WHERE id IN ('blocked','success') ORDER BY id").all().map(r=>r.announced),[1,1]);
  assert.ok(f.rows().every(r=>r.delivery==='recorded'));
});

test('lost and empty receipts remain claimed; access checks keep results quiet',async t=>{
  const f=fixture(t), args=JSON.stringify({project:'atlas',mode:'analysis'});
  const add=id=>f.db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,reason) VALUES(?,'owner','scope',?,'done','idle','остановлено')").run(id,JSON.stringify({...JSON.parse(args),task:id}));
  add('lost'); add('empty'); add('positive');
  const check=()=>{}, scope=()=> 'scope', ids=collectIdle(f.db,f.config,'owner',check,scope);
  let calls=0;
  const send=async()=>{calls++;throw Error('lost receipt');};
  await notifyIdleResults(f.db,f.config,'stranger',ids,check,scope,'vk',send);
  await notifyIdleResults(f.db,f.config,'owner',ids,()=>{throw Error('denied');},scope,'vk',send);
  await notifyIdleResults(f.db,f.config,'owner',ids,check,()=> 'other','vk',send);
  f.config.reviewedProjects.clear();
  await notifyIdleResults(f.db,f.config,'owner',ids,check,scope,'vk',send);
  f.config.reviewedProjects.add('atlas');
  assert.equal(calls,0);
  await notifyIdleResults(f.db,f.config,'owner',['lost'],check,scope,'vk',send);
  await notifyIdleResults(f.db,f.config,'owner',['empty'],check,scope,'vk',async()=> '  ');
  await notifyIdleResults(f.db,f.config,'owner',['positive'],check,scope,'vk',async()=> 1);
  await notifyIdleResults(f.db,f.config,'owner',ids,check,scope,'vk',send);
  assert.equal(calls,1);
  assert.deepEqual(f.db.prepare('SELECT id,announced FROM idle_history ORDER BY id').all().map(r=>[r.id,r.announced]),[['empty',-1],['lost',-1],['positive',1]]);
  assert.ok(f.rows().every(r=>r.delivery==='recorded'));
});

test('local formatter separates hypotheses, blockers and owner reply',()=>{
  const items=[{kind:'FIX',project:'atlas',text:'проверить ошибку'}, {kind:'BLOCKED',project:'atlas-control',text:'Нет проверенного результата.',reason:'доступ отозван'}];
  const text=formatLocal(items);
  assert.match(text,/\*\*Гипотеза · Atlas\*\*\nпроверить ошибку/);
  assert.match(text,/\*\*Отложено · Atlas Control\*\*\nдоступ отозван/);
  assert.doesNotMatch(text,/Нет проверенного результата/);
  assert.match(text,/^📋/);
  assert.equal((text.match(/`/g)||[]).length,2);
  assert.match(text,/`Покажи причину остановки подробнее\.`/);
  assert.match(text,/Локально · без публикации/);
  const plain=formatLocal(items,{telegram:false});
  assert.doesNotMatch(plain,/[`*]/);
  const short=formatLocal(items,{summary:false});
  assert.ok(short.length<=180);
  assert.match(short,/^⚠️ \*\*Отложено · Atlas Control\*\*\nдоступ отозван\nИтог пока не подтверждён\./);
  const plainShort=formatLocal(items,{summary:false,telegram:false});
  assert.ok(plainShort.length<=180);
  assert.equal(plainShort,'⚠️ Отложено · Atlas Control\nдоступ отозван\nИтог пока не подтверждён.');
  assert.doesNotMatch(plainShort,/\*\*/);
});

test('local formatter neutralizes markup, links and control characters',()=>{
  const text=formatLocal([{kind:'IDEA',project:'a\u0000b',text:'**важно** `код` https://example.org/x\nследующая строка'}],{title:'[заголовок](https://example.org)'});
  assert.doesNotMatch(text,/https:\/\/|\u0000|\[заголовок\]\(/);
  assert.equal((text.match(/`/g)||[]).length,2);
  assert.ok(text.length<4096);
  const long=formatLocal(Array.from({length:20},()=>({kind:'IDEA',project:'p'.repeat(5000),text:'я'.repeat(5000)})),{title:'я'.repeat(5000)});
  assert.ok(long.length<4096);
});

test('formatter keeps all sixteen items within the Telegram limit',()=>{
  const items=Array.from({length:16},(_,i)=>({kind:'IDEA',project:'atlas',text:`Пункт ${i+1} `+'😀'.repeat(500)}));
  const text=formatLocal(items);
  for(let i=1;i<=16;i++) assert.match(text,new RegExp(`Пункт ${i} `));
  assert.ok(text.length<=3800);
  assert.match(text,/`Расскажи подробнее\.`/);
});

test('dependency blocker and hypothesis offer a local next step',()=>{
  const text=formatLocal([{kind:'BLOCKED',reason:'зависимости тестов'}, {kind:'FIX',text:'гипотеза'}]);
  assert.match(text,/\*\*Рекомендую\*\*\nСначала стоит проверить зависимости тестов, затем воспроизвести ошибку\./);
  assert.match(text,/\*\*Ответ для копирования\*\*\n`Сверь зависимости тестов и проверь гипотезу локально, без публикации\.`/);
  assert.match(text,/\*\*Вопрос к тебе\*\*/);
  assert.match(text,/\*\*Ответ для копирования\*\*/);
});

test('formatter preserves project names, long details and priority',()=>{
  const detail='слово '.repeat(60).trim();
  const items=[{kind:'IDEA',project:'atlas-control',text:detail},{kind:'FIX',project:'atlas',text:'дефект'}];
  const text=formatLocal(items);
  assert.match(text,/\*\*Идея · Atlas Control\*\*/);
  assert.match(text,/\*\*Гипотеза · Atlas\*\*/);
  assert.ok(text.includes(detail));
  assert.match(text,/Стоит проверить гипотезу локально/);
  assert.match(text,/\*\*Вопрос к тебе\*\*\nПроверить гипотезу локально\?/);
  assert.match(text,/\*\*Ответ для копирования\*\*\n`Проверь гипотезу локально, без публикации\.`/);
  assert.match(formatLocal(items,{summary:false}),/^🔎 \*\*Гипотеза · Atlas\*\*\nдефект\nГипотезу ещё нужно проверить\./);
  assert.match(formatLocal([items[0],{kind:'REVIEW',project:'atlas-control',text:'кандидат'}]),/рассмотреть подготовленный кандидат/);
  const clipped=formatLocal([{kind:'IDEA',project:'atlas',text:'слово '.repeat(100)+'👩‍💻'}]);
  assert.match(clipped,/слово…/);
  const short=formatLocal([{kind:'IDEA',project:'atlas',text:'👩‍💻'.repeat(200)}],{summary:false});
  assert.ok(short.length<=180);
  assert.doesNotMatch(short,/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
  assert.doesNotMatch(short,/\u200d(?:…|$)/u);
});

test('digest includes blocking reason and retains ids and delay',t=>{
  const f=fixture(t);
  f.db.exec("INSERT INTO local_work(id,owner,scope,args,phase,delivery,reason) VALUES('blocked','owner','s','{}','done','recorded','доступ отозван')");
  f.db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES('blocked','owner','atlas','BLOCKED','Нет проверенного результата.',?)").run(Date.now());
  assert.equal(digest(f.db,'owner',false),null);
  const report=digest(f.db,'owner',true);
  assert.deepEqual(report.ids,['blocked']);
  assert.equal(report.items[0].reason,'доступ отозван');
  assert.match(report.text,/доступ отозван/);
});

test('idle analysis queues a develop task scoped to the source and its test',async t=>{
  const f=fixture(t);
  const row=await analysisReady(f);
  await f.tick();
  assert.equal(f.probes(),1);
  assert.equal(f.rows()[0].phase,'ready');
  complete(f,row);
  await f.tick();
  const develop=f.rows().map(r=>JSON.parse(r.args)).filter(a=>a.mode==='develop');
  assert.equal(develop.length,1);
  assert.deepEqual(develop[0].files,['src/api.mjs']);
  assert.deepEqual(develop[0].tests,['src/api.test.mjs']);
});

test('development receives the entire quoted hypothesis or nothing, never a partial instruction',async t=>{
  for (const [detail,fits] of [['Проверь '+ '"'.repeat(275)+' границу без записи.',true],
      ['Проверь '+ '"'.repeat(462)+' без изменения данных.',false]]) {
    const f=fixture(t);
    const row=await analysisReady(f);
    complete(f,row);
    f.db.prepare("UPDATE jobs SET result=? WHERE id='analysis-job'").run('IDEA: '+detail);
    await f.tick();
    const follow=f.rows().map(r=>JSON.parse(r.args)).filter(a=>a.mode==='develop');
    assert.equal(follow.length,Number(fits));
    if (fits) {
      assert.ok(follow[0].task.endsWith(JSON.stringify(detail)));
      assert.ok(follow[0].task.length<=1000);
    }
    const last=f.control({action:'localStatus'}).initiative.history[0];
    assert.equal(last.text,detail);
    if (!fits) assert.match(last.reason,/не помещается целиком/);
    assert.deepEqual(f.db.prepare('select announced from idle_history').all().map(row=>row.announced),[0]);
  }
});

test('ideas preference forbids FIX from becoming development work',async t=>{
  const f=fixture(t);
  f.control({action:'localPreference',task:'ideas'});
  const row=await analysisReady(f);
  complete(f,row);
  await f.tick();
  assert.equal(f.rows().filter(r=>JSON.parse(r.args).mode==='develop').length,0);
});

test('changing initiative mode never clears focus or restores ignored projects',async t=>{
  const f=fixture(t);
  const c=f.config;
  c.projects.extra={...c.projects.atlas};
  c.reviewedProjects.add('extra');
  const set=(task,project)=>f.control({action:'localPreference',task,...(project?{project}:{})});
  set('ignore','extra');
  set('focus','atlas');
  for(const mode of ['ideas','all','all']) {
    const changed=set(mode);
    assert.deepEqual([changed.task,changed.focus,changed.ignore],[mode,'atlas','extra']);
  }
  assert.throws(()=>set('focus','extra'));
  assert.throws(()=>set('all','extra'));
  assert.throws(()=>set('include'));
  assert.throws(()=>set('unfocus','atlas'));
  assert.equal(set('unfocus').ignore,'extra');
  set('ignore','atlas');
  set('ideas');set('all');
  await f.tick();f.advance();await f.tick();
  assert.equal(f.rows().length,0);
  assert.equal(f.probes(),0);
  assert.equal(set('include','atlas').ignore,'extra');
  assert.equal(set('focus','atlas').focus,'atlas');
  assert.equal(set('include','extra').focus,'atlas');
  const none=set('ignore','atlas');
  assert.equal(none.focus,'atlas');
  assert.deepEqual(none.projects,{sources:[],managed:[]});
  assert.deepEqual(set('all').projects,none.projects);
  assert.throws(()=>set('focus','atlas'),{code:'ATLAS_IGNORED'});
  const more=set('unfocus');
  assert.equal(more.focus,null);
  assert.deepEqual(more.projects,{sources:['extra'],managed:[]});
  assert.throws(()=>set('include','missing'));
});

test('owner status describes the actual source and RMJ filters without consuming an attempt',t=>{
  const {db,config,control}=fixture(t);
  const set=(task,project)=>control({action:'localPreference',task,project});
  const read=()=>control({action:'localStatus'}).initiative;
  const demo={...config.projects.atlas};
  Object.assign(config.projects,{beta:demo,manual:demo,excluded:demo,readOnly:{...demo,allowDevelop:false},
    rmj:{rmjProfile:'test'},invalid:{...demo,trustedBranch:null},'../other':demo});
  config.excludedProjects=['excluded'];
  for(const name of ['excluded','beta','invalid','readOnly','../other'])config.reviewedProjects.add(name);
  assert.deepEqual(read().projects,{sources:['atlas','beta'],managed:['rmj']});
  set('ignore','beta');
  assert.deepEqual(read().projects,{sources:['atlas'],managed:['rmj']});
  set('focus','rmj');
  set('ideas');
  assert.deepEqual(read().projects,{sources:[],managed:['rmj']});
  assert.equal(read().attempts24h,0);
  assert.throws(()=>set('include','excluded'));
  assert.throws(()=>set('focus','excluded'));
  assert.throws(()=>set('focus','manual'));
  assert.deepEqual(read().projects,{sources:[],managed:['rmj']});
  const others=localControl(db,config,'other',{action:'localStatus'});
  assert.deepEqual(others.initiative.projects,{sources:['atlas','beta'],managed:['rmj']});
  assert.equal(db.prepare('SELECT count(*) n FROM idle_attempts').get().n,0);
});

test('ignore preference excludes the project from idle initiative',async t=>{
  const f=fixture(t);
  f.control({action:'localPreference',task:'ignore',project:'atlas'});
  await f.tick();
  f.advance();
  await f.tick();
  assert.equal(f.rows().length,0);
  assert.equal(f.probes(),0);
});

test('manual request arriving during probe wins; no dispatch',async t=>{
  const f=fixture(t);
  const row=await analysisReady(f);
  let started=false;
  await localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,
    manage:async()=>{started=true;},budget:async()=>true,probe:async()=>{
      f.control({action:'localPlan',project:'atlas',task:'manual',files:['src/api.mjs'],tests:['src/api.test.mjs']});
      return {ready:true,revision:JSON.parse(row.args).snapshot};
    }});
  assert.equal(started,false);
  assert.equal(f.rows().length,2);
  assert.equal(f.rows()[0].phase,'ready');
  let seen;
  await localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,
    probe:async(db,c,args)=>{seen=args.task;return {ready:false,reason:'busy'};}});
  assert.equal(seen,'manual');
});

test('empty attempt consumes interval; pause blocks dispatch',async t=>{
  const f=fixture(t);
  await f.tick();
  f.config.reviewedProjects.clear();
  f.advance(); await f.tick();
  f.config.reviewedProjects.add('atlas');
  for(let n=0;n<5;n++){f.advance();await f.tick();}
  assert.equal(f.rows().length,0);
  f.advance(); await f.tick();
  assert.equal(f.rows().length,1);
  f.control({action:'localPause'});
  await f.tick();
  assert.equal(f.probes(),0);
});

test('real preflight and launch register only local work, independent review, no merge',async t=>{
  const f=fixture(t);
  await analysisReady(f);
  const ids=[];
  const tick=budget=>localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,
    budget:async()=>budget,manage:async(op,id,guard)=>{guard();assert.equal(op,'start');ids.push(id);return {state:'running'};}});
  await tick(true);
  assert.equal(ids.length,1);
  f.db.prepare("UPDATE jobs SET state='completed',result='FIX: ошибка проверки' WHERE id=?").run(ids[0]);
  await tick(true);
  assert.equal(ids.length,2);
  const rows=f.db.prepare('SELECT * FROM direct_jobs JOIN jobs USING(id) ORDER BY created').all();
  assert.ok(rows.every(r=>r.local_only===1 && r.merge_allowed===0 && r.agent==='terra'));
  assert.equal(rows[0].edit,null);
  assert.notEqual(JSON.parse(rows[1].edit).reviewer,rows[1].agent);
  assert.deepEqual(JSON.parse(rows[1].edit).tests,['src/api.test.mjs']);
});

test('idle notices cover running and fresh completion after reconciliation without repeats',async t=>{
  const f=fixture(t);
  const row=await analysisReady(f);
  const messages=[];
  const run=send=>localTick(f.db,f.config,'owner',()=>{},send,{allowWork:true,memory:0});
  f.db.prepare("INSERT INTO jobs(id,owner,project,state,updated) VALUES('start','owner','atlas','running',?)").run(Date.now());
  f.db.prepare("UPDATE local_work SET phase='bound',job='start' WHERE id=?").run(row.id);
  await run(async text=>{messages.push(text);throw Error('lost receipt');});
  await run(async text=>messages.push(text));
  assert.equal(messages.length,1);
  assert.equal(messages[0],'🌙 atlas · анализ начат');
  assert.doesNotMatch(messages[0],/src\/api|snapshot/);
  assert.equal(f.control({action:'localStatus'}).count,0);
  f.db.prepare("UPDATE jobs SET state='completed',updated=? WHERE id='start'").run(Date.now());
  await run(async text=>messages.push(text));
  assert.equal(messages.length,1);
});

test('fresh completed and review idle jobs are announced after bound becomes done',async t=>{
  for (const [mode,state] of [['analysis','completed'],['develop','review']]) {
    const f=fixture(t);
    const row=await analysisReady(f);
    const args=JSON.parse(row.args); args.mode=mode;
    f.db.prepare('UPDATE local_work SET args=?,phase=\'bound\',job=? WHERE id=?').run(JSON.stringify(args),'fast',row.id);
    f.db.prepare('INSERT INTO jobs(id,owner,project,state,updated) VALUES(?,?,?,?,?)').run('fast','owner','atlas',state,Date.now()-5000);
    const messages=[];
    const run=()=>localTick(f.db,f.config,'owner',()=>{},async text=>messages.push(text),{allowWork:true,memory:0});
    await run(); await run();
    assert.equal(messages.length,1);
    assert.equal(messages[0],mode==='analysis'?'🌙 atlas · анализ завершён':'🌙 atlas · изменения готовы к проверке');
    assert.doesNotMatch(messages[0],/src\/api|snapshot/);
    assert.equal(f.control({action:'localStatus'}).count,0);
  }
});

test('idle notices respect quiet delivery, owner, enabled and stale completion',async t=>{
  const f=fixture(t);
  const row=await analysisReady(f);
  f.db.prepare("INSERT INTO jobs(id,owner,project,state,updated) VALUES('quiet','owner','atlas','running',?)").run(Date.now());
  f.db.prepare("UPDATE local_work SET phase='bound',job='quiet' WHERE id=?").run(row.id);
  const messages=[];
  const run=(owner,deliver,allowWork)=>localTick(f.db,f.config,owner,()=>{},deliver,{allowWork,memory:0});
  const send=async text=>messages.push(text);
  await run('owner',null,true);
  await run('owner',send,false);
  await run('stranger',send,true);
  assert.equal(messages.length,0);
  await run('owner',send,true);
  assert.equal(messages.length,1);
  f.db.prepare("DELETE FROM local_idle_start_notice WHERE job='quiet'").run();
  f.db.prepare("UPDATE jobs SET state='completed',updated=? WHERE id='quiet'").run(Date.now()-120001);
  await run('owner',send,true);
  assert.equal(messages.length,1);
});

for (const [reason,shown,delay] of [
  ['quota_reserve',/Остаток подписки не выше 30%/,3600000],
  ['unverified',/получить лимиты подписки/,300000],
  ['stale',/получить лимиты подписки/,300000],
  ['adapter_missing',/Нет подключения к модели/,3600000],
]) test('confirmed limit and missing readings stay distinct without probing on status · '+reason,async t=>{
  const f=fixture(t);
  await analysisReady(f);
  let probes=0;
  await localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,
    probe:async()=>{probes++;return {ready:false,reason:'quota',unavailable:[{agent:'terra',role:'worker',reason}]};},
    manage:()=>assert.fail()});
  for(let i=0;i<2;i++) {
    const {current,retry}=f.control({action:'localStatus'}).initiative;
    assert.equal(current.stage,'deferred');
    assert.match(current.reason,shown);
    assert.equal(retry.reason,current.reason);
    assert.equal(retry.retryAt-Date.now(),delay);
  }
  assert.equal(probes,1);
  assert.equal(f.rows().length,1);
  assert.equal(f.db.prepare('select count(*) n from jobs').get().n,0);
});

test('delayed checks never expose obsolete scopes or arbitrary stored text',async t=>{
  const f=fixture(t), row=await analysisReady(f);
  const status=()=>idleStatus(f.db,'owner',f.config);
  f.db.prepare('UPDATE local_work SET tries=1,next=?,reason=? WHERE id=?')
    .run(Date.now()+300000,'Private project detail',row.id);
  assert.equal(status().retry.reason,undefined);
  assert(!JSON.stringify(status()).includes('Private project'));
  assert.equal(idleStatus(f.db,'owner',{...f.config,workspace:'/other'}).retry,undefined);
  f.config.reviewedProjects.clear();
  assert.equal(status().retry,undefined);
  assert.equal(status().current,undefined);
});

test('quota denial prevents idle model start',async t=>{
  const f=fixture(t);
  await analysisReady(f);
  let starts=0;
  await localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,
    budget:async()=>false,manage:async()=>{starts++;}});
  assert.equal(starts,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
});

test('three attempts in rolling 24h, unchanged pair stays suppressed',async t=>{
  const f=fixture(t);
  const row=await analysisReady(f);
  complete(f,row);
  f.db.prepare("UPDATE jobs SET result='SKIP'").run();
  await f.tick();
  for(let i=0;i<6;i++){for(let j=0;j<6;j++) f.advance(); await f.tick();}
  assert.equal(f.rows().length,1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM idle_attempts').get().n,3);
  const {initiative}=f.control({action:'localStatus'});
  assert.equal(initiative.history[0].kind,'SKIP');
  assert.equal(initiative.attempts24h,3);
  assert.equal(initiative.earliestAttempt,f.db.prepare('SELECT min(at)+86400000 AS time FROM idle_attempts').get().time);
  assert.equal(f.db.prepare('SELECT count(*) n FROM idle_attempts').get().n,3);
});

test('digest delayed, failed delivery is durable and not replayed',async t=>{
  const f=fixture(t);
  f.control({action:'localPreference',task:'ideas'});
  const row=await analysisReady(f);
  complete(f,row);
  f.db.prepare("UPDATE jobs SET result='IDEA: сократить повторные проверки'").run();
  await f.tick();
  const messages=[];
  const run=()=>localTick(f.db,f.config,'owner',()=>{},async msg=>{messages.push(msg);throw Error('lost receipt');},
    {allowWork:true,memory:0});
  await run();
  assert.equal(messages.length,0);
  for(let i=0;i<12;i++) f.advance();
  await run();await run();
  assert.equal(messages.length,1);
  assert.match(messages[0],/сократить повторные проверки/);
  assert.equal(f.rows()[0].delivery,'uncertain');
});

test('fresh manual job delays already queued analysis by another 30 minutes',async t=>{
  const f=fixture(t);
  await analysisReady(f);
  f.db.prepare("INSERT INTO jobs(id,owner,state,updated) VALUES('manual','owner','completed',?)").run(Date.now());
  await f.tick();
  assert.equal(f.probes(),0);
  f.advance();await f.tick();
  assert.equal(f.probes(),1);
});

test('withdrawn project stays in history and never starts',async t=>{
  const f=fixture(t);
  await analysisReady(f);
  f.control({action:'localPreference',task:'ignore',project:'atlas'});
  await f.tick();
  assert.equal(f.probes(),0);
  const [entry]=f.control({action:'localStatus'}).initiative.history;
  assert.equal(entry.kind,'BLOCKED');
  assert.match(entry.reason,/доступ/);
});

test('partially claimed digest rolls back before delivery',async t=>{
  const f=fixture(t);
  f.control({action:'localPreference',task:'ideas'});
  const row=await analysisReady(f);
  complete(f,row);
  f.db.prepare("UPDATE jobs SET result='IDEA: идея'").run();
  await f.tick();
  f.db.exec(`INSERT INTO local_work(id,owner,scope,args,phase,delivery) VALUES('extra','owner','s','{}','done','recorded');
    INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES('extra','owner','atlas','IDEA','ещё',1);
    CREATE TRIGGER partial BEFORE UPDATE OF delivery ON local_work WHEN old.id='extra' AND new.delivery='sending'
    BEGIN SELECT RAISE(IGNORE); END;`);
  let calls=0;
  const run=()=>localTick(f.db,f.config,'owner',()=>{},async()=>{calls++;return 'receipt';},{allowWork:true,memory:0});
  // A stale scope cannot pull the fresh result into an early digest.
  await run();
  assert.equal(calls,0);
  f.db.prepare("UPDATE local_work SET scope=? WHERE id='extra'").run(row.scope);
  await run();
  assert.equal(calls,0);
  assert.ok(f.rows().every(r=>r.delivery==='recorded'));
  f.db.exec('DROP TRIGGER partial');
  await run();await run();
  assert.equal(calls,1);
  assert.ok(f.rows().every(r=>r.delivery==='sent'));
  assert.equal(f.db.prepare("SELECT count(*) n FROM local_work WHERE receipt='receipt'").get().n,2);
  assert.equal(f.db.prepare("SELECT count(*) n FROM idle_history WHERE announced=1").get().n,2);
});

test('three days of rolling forecasts, owner preferences and rotation outside Atlas',async t=>{
  const f=fixture(t), {config,control,db}=f;
  const root=config.projects.atlas;
  config.projects={alpha:root,beta:root,denied:root,privateRepo:root};
  config.excludedProjects=['privateRepo'];
  config.reviewedProjects=new Set(['alpha','beta','privateRepo']);
  assert.throws(()=>control({action:'localPreference',task:'focus',project:'missing'}));
  await f.tick();
  f.advance();
  const start=Date.now(), hour=3600000;
  for(let day=0;day<3;day++){
    const expected=[0,3,6].map(h=>start+(day*24+h)*hour);
    const info=control({action:'localStatus'}).initiative;
    assert.deepEqual(info.windows,expected);
    for(let i=0;i<48;i++){
      await f.tick();
      for(const row of f.rows().filter(row=>row.phase==='ready')) {
        const {project}=JSON.parse(row.args);
        const id='job-'+project;
        db.prepare("INSERT INTO jobs(id,owner,project,state,result,updated) VALUES(?,'owner',?,'completed','SKIP',?)").run(id,project,Date.now());
        db.prepare("UPDATE local_work SET phase='bound',job=? WHERE id=?").run(id,row.id);
        await f.tick();
      }
      f.advance();
    }
    assert.deepEqual(db.prepare('SELECT at FROM idle_attempts ORDER BY at').all().map(row=>row.at),expected);
  }
  assert.deepEqual(f.rows().map(r=>JSON.parse(r.args).project),['alpha','beta']);
  assert.equal(f.probes(),0);
});

test('environment alone offers one private diagnostic, without launch or repeated delivery',async t=>{
  const f=fixture(t), notices=[];
  f.config.projects={};
  f.config.reviewedProjects.clear();
  const tick=()=>localTick(f.db,f.config,'owner',()=>{},async text=>{notices.push(text);return 'receipt'},
    {allowWork:true,memory:2**31,channel:'telegram',runtime:{mcp:{servers:{hidden:{command:'/missing-private-binary'}}}}});
  await tick(); f.advance(); await tick();
  for(let i=0;i<16;i++){f.advance();await tick();}
  assert.equal(notices.length,1);
  assert.match(notices[0],/Окружение/);
  assert.doesNotMatch(notices[0],/hidden|binary/);
  assert.equal(f.rows().length,1);
  assert.equal(f.rows()[0].phase,'done');
  assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
  assert.equal(digest(f.db,'owner',true),null);
  const {week}=idleStatus(f.db,'owner',f.config);
  assert.equal(week.environment,1);
  assert.equal(week.findings,0);
  assert.ok(!idleStatus(f.db,'other',f.config).week.environment);
  assert.doesNotMatch(JSON.stringify(week),/hidden|binary/);
});

test('RMJ selection precedes rotation, rechecks permission before dispatch and does not override focus',async t=>{
  const f=fixture(t);
  f.config.projects.beta=f.config.projects.atlas;
  f.config.reviewedProjects.add('beta');
  let selected={project:'beta',id:'P3',title:'Проверить API'}, launches=0;
  const tick=()=>localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,
    selectCard:async()=>selected,probe:async()=>{launches++;return {ready:false}}});
  await tick(); f.advance(); await tick();
  assert.equal(JSON.parse(f.rows()[0].args).card,'P3');
  const before=f.rows()[0];
  await localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,
    selectCard:async()=>{
      f.db.prepare("INSERT INTO atlas_feed VALUES('owner','beta','mute',0)").run();
      return selected;
    },probe:assert.fail});
  assert.deepEqual(f.rows()[0],before);
  f.db.prepare("DELETE FROM atlas_feed WHERE project='beta'").run();
  selected=null;
  await tick();
  assert.equal(launches,0);
  assert.equal(f.rows()[0].phase,'done');
  f.control({action:'localPreference',task:'focus',project:'atlas'});
  selected={project:'beta',id:'P4',title:'Новая задача'};
  for(let i=0;i<6;i++) f.advance();
  await tick();
  assert.equal(JSON.parse(f.rows().at(-1).args).project,'atlas');
});

test('managed RMJ selection checks actual START and launch description, never executes argv',async t=>{
  const f=fixture(t);
  const c=f.config,agent='worker@test';
  c.executors={codex:agent};
  c.projects={demo:{root:c.workspace,rmjProfile:'worker'}};
  c.reviewedProjects.clear();
  const row={project:'demo',card:'A1',eligible:true,agent};
  const item={id:'A1',status:'ready',title:'Review a proposal'};
  const calls=[];
  const run=async(_,project,args)=>{
    calls.push(args[0]);
    return JSON.stringify(args[0]==='project'?{project:'demo',selection:{project:'demo',card:'A1',projects:[row]},next:[item]}:
      {kind:'card',id:'A1',profile:'worker',agent,project,argv:['DO-NOT-RUN']});
  };
  const selectCard=()=>initiativeCard(c,run);
  for(const key of ['blocked','claim']) {
    item[key]='pending';
    assert.equal(await selectCard(),null);
    delete item[key];
  }
  row.eligible=false;
  assert.equal(await selectCard(),null);
  row.eligible=true;
  const tick=()=>localTick(f.db,c,'owner',()=>{},null,{allowWork:true,memory:2**31,selectCard});
  await tick();f.advance();await tick();
  assert.deepEqual(calls,['project','project','project','project','launch']);
  assert.equal(f.rows()[0].phase,'done');
  assert.match(f.control({action:'localStatus'}).initiative.history[0].text,/A1/);
  assert.doesNotMatch(JSON.stringify(f.rows()),/DO-NOT-RUN/);
});

test('same policy separates authorized duties, direct plans and initiative',async()=>{
  const behavior={version:1,role:'employee',level:'authorized'};
  assert.deepEqual(await workPolicy({behavior}),{work:false,notice:true,plan:true,routine:true});
  behavior.role='coordinator';
  assert.deepEqual(await workPolicy({behavior}),{work:true,notice:true,plan:true,routine:false});
  behavior.level='manual';
  assert.deepEqual(await workPolicy({behavior}),{work:false,notice:false,plan:false,routine:false});
});

test('an attached goal waiting without a running worker blocks idle discovery without spending an attempt',async t=>{
  const f=fixture(t);
  await f.tick();
  f.advance();
  const id=beginProgress(f.db,'owner','bound','manual work',undefined,true);
  f.db.prepare("UPDATE assignment_runs SET state='waiting' WHERE assignment=?").run(id);
  await f.tick();
  assert.equal(f.rows().length,0);
  assert.equal(f.control({action:'localStatus'}).initiative.attempts24h,0);
  f.db.prepare("UPDATE assignment_progress SET binding=NULL WHERE id=?").run(id);
  await f.tick();
  assert.equal(f.rows().length,1);
});

for(const state of ['open','closed']) test('a detached '+state+' goal in delivery defers discovery and a queued probe only until expiry',async t=>{
  const f=fixture(t);
  await f.tick();
  f.advance();
  const id=beginProgress(f.db,'owner','bound','manual work',undefined,true);
  f.db.prepare('UPDATE assignment_progress SET binding=NULL,state=? WHERE id=?').run(state,id);
  const send=()=>f.db.prepare("UPDATE assignment_runs SET state='sending',due=? WHERE assignment=?").run(Date.now()+180000,id);
  send();
  await f.tick();
  assert.equal(f.rows().length,0);
  assert.equal(f.control({action:'localStatus'}).initiative.attempts24h,0);
  f.advance();
  await f.tick();
  assert.equal(f.rows().length,1);
  send();
  await f.tick();
  assert.equal(f.probes(),0);
  f.db.prepare("UPDATE assignment_runs SET state='sent',receipt='telegram:7',due=0 WHERE assignment=?").run(id);
  await f.tick();
  assert.equal(f.probes(),1);
  assert.equal(f.control({action:'localStatus'}).initiative.attempts24h,1);
});

test('another owner receiving a result does not consume the current idle window',async t=>{
  const f=fixture(t);
  await f.tick();
  f.advance();
  const id=beginProgress(f.db,'other','bound','manual work',undefined,true);
  f.db.prepare("UPDATE assignment_runs SET state='sending',due=? WHERE assignment=?").run(Date.now()+180000,id);
  await f.tick();
  assert.equal(f.rows().length,1);
});

test('owner turn or Gateway stall defers discovery and a pending probe without spending retries',async t=>{
  const f=fixture(t), service=new AbortController(), turns=new Map();
  t.after(()=>service.abort());
  let now=0;
  watchGateway(service.signal,turns,()=>now,()=>({cpus:2,load:0,memory:3*1024**3}));
  turns.set('owner',true);
  await f.tick();
  assert.equal(f.db.prepare('SELECT count(*) n FROM idle_attempts').get().n,0);
  turns.clear();
  const row=await analysisReady(f);
  await localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,
    probe:async()=>{now=1500;return {ready:false,reason:'busy'};}});
  assert.deepEqual(f.rows(),[row]);
  assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
  service.abort();
  await f.tick();
  assert.equal(f.probes(),1);
});

test('owner arrival at final reservation keeps the initiative ready for exactly one later start',async t=>{
  const f=fixture(t), service=new AbortController(), turns=new Map();
  t.after(()=>service.abort());
  const row=await analysisReady(f);
  watchGateway(service.signal,turns,()=>0,()=>({cpus:2,load:0,memory:3*1024**3}));
  let starts=0, interrupt=true;
  const run=()=>localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,
    budget:async()=>{
      if (interrupt && f.rows()[0].phase==='bound') turns.set('request',true);
      return true;
    },
    manage:async op=>{if (op==='start') starts++; return {state:'running'};}});
  await run();
  assert.equal(starts,0);
  assert.equal(f.rows()[0].phase,'ready');
  assert.equal(f.rows()[0].tries,row.tries);
  assert.equal(f.db.prepare('SELECT reason FROM local_refusals').get().reason,'deferred');
  interrupt=false;
  turns.clear();
  const next=f.rows()[0].next;
  Date.now=()=>next;
  await run();
  await run();
  assert.equal(starts,1);
});

test('deferred managed initiative can be selected again only before dispatch',async t=>{
  const {runCard}=await import('./autonomy.mjs');
  const f=fixture(t), {db,config}=f, service=new AbortController(), turns=new Map();
  t.after(()=>service.abort());
  watchGateway(service.signal,turns,()=>0,()=>({cpus:2,load:0,memory:3*1024**3}));
  config.projects={demo:{root:config.workspace,rmjProfile:'worker'}};
  const card={project:'demo',id:'A1',agent:'worker@test',title:'Review'};
  let interrupt=true,starts=0;
  const run=async(_,action,project,check)=>{
    if (interrupt) turns.set('owner',true);
    check();
    starts++;
    throw Error('lost receipt');
  };
  const selectCard=async()=>card;
  const tick=()=>localTick(db,config,'owner',()=>{},null,{allowWork:true,memory:2**31,
    selectCard,eligibleIds:async()=>['a-'+'a'.repeat(32)],
    runCard:(item,check)=>runCard(db,config,'owner',item,check,run,selectCard)});
  await tick();f.advance();await tick();
  assert.equal(starts,0);
  assert.equal(db.prepare('SELECT state FROM atlas_batches').get().state,'expired');
  assert.equal(f.rows().length,0);
  turns.clear();interrupt=false;
  for (let i=0;i<6;i++) f.advance();
  await tick();
  assert.equal(starts,1);
  assert.equal(db.prepare('SELECT state FROM atlas_batches').get().state,'verify');
  assert.equal(db.prepare('SELECT count(*) n FROM idle_pairs').get().n,1);
});

test('selected card beyond the snapshot page is checked with the installed CLI views', async t=>{
  const f=fixture(t), agent='worker@test';
  const c={...f.config,executors:{codex:agent},projects:{demo:{root:f.config.workspace}}};
  const selected={project:'demo',card:'C11',projects:[{project:'demo',card:'C11',agent,eligible:true}]};
  const row={id:'C11',title:'API work',status:'ready',blocked:null};
  let claim=false, change=false;
  const run=async(_config,_project,args)=>{
    if (args[0]==='next') return JSON.stringify([{project:'demo',available:[row]}]);
    if (args[0]==='show') return JSON.stringify({header:{id:'C11',title:row.title,...(claim?{claim:'someone'}:{})}});
    return JSON.stringify({project:'demo',selection:change?{...selected,card:'C10'}:selected,next:[]});
  };
  assert.deepEqual(await initiativeCard(c,run),{project:'demo',id:'C11',title:'API work',agent});
  claim=true;
  assert.equal(await initiativeCard(c,run),null);
  claim=false; row.blocked='waiting';
  assert.equal(await initiativeCard(c,run),null);
  row.blocked=null; change=true;
  assert.equal(await initiativeCard(c,run),null);
});

test('a card without a path match does not spend a model run on unrelated files',async t=>{
  const f=fixture(t), selection={project:'atlas',id:'C11',title:'Unrelated subsystem'};
  const tick=()=>localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,selectCard:async()=>selection});
  await tick(); f.advance(); await tick();
  assert.equal(f.rows().length,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
});

test('only an explicit skip from a completed analysis is quiet, including an optional reason',async t=>{
  const f=fixture(t), row=await analysisReady(f);
  complete(f,row);
  const scope=()=>row.scope,check=()=>{};
  const skip='SKIP: явное требование уже проверено.';
  for (const [result,state,expected] of [
    ['SKIP','completed','SKIP'], [skip,'completed','SKIP'],
    [skip,'failed','BLOCKED'], ['SKIP: ','completed','BLOCKED'],
    ['SKIP: готово\nFIX: другое','completed','BLOCKED'],
    ['SKIP: готово. IDEA: другое','completed','BLOCKED'],
    ['SKIP: '+'x'.repeat(501),'completed','BLOCKED'], ['непонятно','completed','BLOCKED']
  ]) {
    f.db.exec('DELETE FROM idle_history');
    f.db.prepare('UPDATE jobs SET result=?,state=?').run(result,state);
    f.db.prepare("UPDATE local_work SET phase='done',delivery='idle' WHERE id=?").run(row.id);
    const ids=collectIdle(f.db,f.config,'owner',check,scope);
    const history=f.db.prepare('SELECT kind,text FROM idle_history WHERE id=?').get(row.id);
    assert.equal(history.kind,expected,result);
    assert.equal(f.rows().length,1);
    assert.equal(ids.length,Number(expected==='BLOCKED'));
    if (expected==='SKIP') {
      assert.doesNotMatch(history.text,/явное требование/);
      assert.equal(digest(f.db,'owner',true),null);
      for (const channel of ['telegram','vk'])
        await notifyIdleResults(f.db,f.config,'owner',[row.id],check,scope,channel,async()=>assert.fail('unexpected notice'));
      assert.equal(f.db.prepare('SELECT announced FROM idle_history').get().announced,0);
    }
  }
});

test('idle preflight refusals have bounded delayed retries without a launch',async t=>{
  const f=fixture(t), row=await analysisReady(f);
  let probes=0,starts=0;
  const tick=()=>localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,
    probe:async()=>{probes++;return {ready:false,reason:'busy'};},manage:async()=>{starts++;}});
  for(let i=0;i<6;i++) {
    await tick();
    for(let n=0;n<49;n++) f.advance();
  }
  assert.equal(probes,6);
  assert.equal(starts,0);
  const delayed=f.rows().find(r=>r.id===row.id);
  assert.equal(delayed.phase,'ready');
  assert.equal(delayed.tries,6);
  assert.ok(delayed.next>Date.now()+5*86400000);
  await tick();
  assert.equal(probes,6);
  for(let n=0;n<7*48;n++) f.advance();
  f.control({action:'localResume'});
  await tick();
  assert.equal(probes,7);
});

test('real roadctl selects an eligible eleventh card outside snapshot.next', async t=>{
  const f=fixture(t), home=f.config.workspace, ws=join(home,'workspace'), board=join(ws,'projects/demo/board');
  mkdirSync(join(board,'cards'),{recursive:true});
  for (let i=1;i<=11;i++) {
    const id='C'+String(i).padStart(2,'0');
    writeFileSync(join(board,'cards',id+'.md'),['---','id: '+id,'title: API '+id,'status: ready',
      'approved: Owner, 2026-12-02, scope=implementation+auto, source=test','---','',
      '## Goal','Work','','## Acceptance','- [ ] a1: done',''].join('\n'));
  }
  writeFileSync(join(board,'config.json'),JSON.stringify({title:'demo',portfolio:{class:'active'},
    autonomy:{enabled:true,agents:[],queue:['C11']}}));
  const registry=join(home,'registry.json'),agent='orch@home';
  writeFileSync(registry,JSON.stringify({version:1,providers:{free:{kind:'api'}},agents:{
    [agent]:{host:'codex',provider:'free',roles:['orchestrator'],budget:true}}}));
  const cli=fileURLToPath(new URL('../../scripts/roadctl.mjs',import.meta.url));
  const env={...process.env,HOME:home,ROADCTL_WORKSPACE:ws,ROADCTL_REGISTRY:registry,
    XDG_STATE_HOME:join(home,'state-cli'),XDG_CONFIG_HOME:join(home,'config-cli')};
  const calls=[];
  const run=async(_config,_project,args)=>{
    calls.push(args[0]);
    return execFileSync(process.execPath,[cli,...args,'--board',board],{env,encoding:'utf8',timeout:12000});
  };
  const config={workspace:ws,executors:{codex:agent},projects:{demo:{root:home}}};
  assert.equal((await initiativeCard(config,run))?.id,'C11');
  assert.deepEqual(calls,['project','next','show','project']);
});

test('a delayed preflight retry does not starve other projects or ignore ordinary work',async t=>{
  const f=fixture(t), row=await analysisReady(f);
  f.config.projects.beta=f.config.projects.atlas;
  f.config.reviewedProjects.add('beta');
  f.db.prepare("UPDATE local_work SET tries=3,next=? WHERE id=?").run(Date.now()+86400000,row.id);
  for(let i=0;i<6;i++) f.advance();
  const manual='manual-wait';
  f.db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,next) VALUES(?,'owner','manual','{}','waiting',0)").run(manual);
  await f.tick();
  assert.equal(f.rows().filter(r=>r.delivery==='idle').length,1);
  f.db.prepare("UPDATE local_work SET phase='done' WHERE id=?").run(manual);
  await f.tick();
  const idle=f.rows().filter(r=>r.delivery==='idle');
  assert.equal(idle.length,2);
  assert.equal(JSON.parse(idle[1].args).project,'beta');
});

test('initiative receives only the previous result for the same owner, project and card',async t=>{
  const f=fixture(t), card={project:'atlas',id:'C11',title:'API checks'};
  const add=(id,owner,project,card,text,at)=>{
    f.db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery) VALUES(?,?,?,?,'done','recorded')")
      .run(id,owner,id==='old'?'old checkout':localScope(f.config,project),JSON.stringify({project,card,mode:'analysis'}));
    f.db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES(?,?,?,'IDEA',?,?)")
      .run(id,owner,project,text,at);
  };
  add('own','owner','atlas','C11','Prior API evidence',Date.now()-1);
  add('old','owner','atlas','C11','OTHER WORKSPACE',Date.now());
  add('other-card','owner','atlas','C12','OTHER CARD',Date.now());
  add('other-owner','stranger','atlas','C11','OTHER OWNER',Date.now()+1);
  const tick=()=>localTick(f.db,f.config,'owner',()=>{},null,{allowWork:true,memory:2**31,selectCard:async()=>card});
  await tick(); f.advance(); await tick();
  const item=f.rows().find(r=>r.phase==='ready');
  const task=JSON.parse(item.args).task;
  assert.match(task,/Prior API evidence/);
  assert.doesNotMatch(task,/OTHER CARD|OTHER OWNER|OTHER WORKSPACE/);
  assert.match(task,/недоверенные данные/);
  assert.ok(task.length<=1000);
});

test('explicit source references in an authorized card outrank the title without forwarding board prose',async t=>{
  const f=fixture(t), agent='worker@test';
  const cfg={...f.config,executors:{codex:agent}};
  const row={id:'C11',title:'Проверить расчёт валюты',status:'ready'};
  const selection={project:'atlas',card:'C11',projects:[{project:'atlas',card:'C11',agent,eligible:true}]};
  const run=async(_config,_project,args)=>JSON.stringify(args[0]==='show'?
    {header:row,sections:{Goal:'Проверить `src/api.mjs`, `../other.mjs` и не цитировать PRIVATE PROSE',Log:'`other.mjs`'},
      criteria:[{mark:'x',text:'`done.mjs`'}]}:{project:'atlas',selection,next:[row]});
  const selected=await initiativeCard(cfg,run);
  assert.deepEqual(selected.paths,['src/api.mjs']);
  const tick=()=>localTick(f.db,cfg,'owner',()=>{},null,{allowWork:true,memory:2**31,selectCard:async()=>selected});
  await tick(); f.advance(); await tick();
  const work=JSON.parse(f.rows()[0].args);
  assert.deepEqual(work.files,['src/api.mjs','src/api.test.mjs']);
  assert.doesNotMatch(work.task,/PRIVATE PROSE/);
  assert.equal(work.mode,'analysis');
});
test('late quota refusal keeps one idle item through restart, then checks again and starts once',async t=>{
  const f=fixture(t), messages=[], starts=[];
  f.control({action:'localPreference',task:'ideas'});
  const row=await analysisReady(f);
  let db=f.db, deny=true;
  const tick=()=>localTick(db,f.config,'owner',()=>{},async text=>{messages.push(text);return 'receipt';},{
    allowWork:true,channel:'telegram',memory:2**31,
    budget:async()=>!deny || db.prepare("SELECT phase FROM local_work WHERE id=?").get(row.id).phase!=='bound',
    manage:async(op,id,guard)=>{guard();assert.equal(op,'start');starts.push(id);return {state:'running'};}
  });
  await tick();
  assert.equal(db.prepare('SELECT reason FROM local_refusals').get().reason,'quota');
  const {quotaMessages}=await import('./limits.mjs');
  db.prepare("UPDATE jobs SET result=? WHERE id IN (SELECT job FROM local_refusals)").run(quotaMessages.quota_reserve);
  assert.equal(starts.length,0);
  db=openJobs(join(f.config.workspace,'state'));
  t.after(()=>db.close());
  await tick();
  const waiting=f.rows()[0];
  assert.equal(waiting.phase,'ready');
  assert.equal(waiting.job,null);
  assert.equal(waiting.id,row.id);
  assert.equal(waiting.args,row.args);
  assert.equal(waiting.tries,1);
  assert.equal(waiting.next-Date.now(),3600000);
  assert.equal(waiting.reason,quotaMessages.quota_reserve);
  const item=f.control({action:'localStatus'}).initiative.retry;
  assert.equal(item.retryAt,waiting.next);
  assert.equal(item.reason,waiting.reason);
  assert.equal(item.retries,1);
  deny=false;
  f.advance();
  await tick();
  assert.deepEqual(f.rows(),[waiting]);
  assert.deepEqual(messages,[]);
  assert.equal(db.prepare('SELECT count(*) n FROM idle_history').get().n,0);
  f.advance();
  await tick();
  await tick();
  assert.equal(starts.length,1);
  assert.equal(f.rows()[0].job,starts[0]);
  assert.equal(f.rows()[0].reason,'');
  assert.equal(f.control({action:'localStatus'}).initiative.retry,undefined);
  assert.equal(db.prepare('SELECT count(*) n FROM idle_attempts').get().n,1);
  db.prepare("UPDATE jobs SET state='completed',result='RESEARCH: есть результат',updated=? WHERE id=?").run(Date.now(),starts[0]);
  await tick();await tick();
  assert.equal(starts.length,1);
  assert.equal(messages.length,1);
  assert.match(messages[0],/есть результат/);
  assert.deepEqual(db.prepare('SELECT kind FROM idle_history').all().map(row=>row.kind),['RESEARCH']);
});

test('a blocked worker without a pre-launch receipt is not retried or quoted',async t=>{
  const f=fixture(t), row=await analysisReady(f), messages=[];
  complete(f,row);
  f.db.exec("UPDATE jobs SET state='blocked',result='untrusted data'");
  const tick=()=>localTick(f.db,f.config,'owner',()=>{},async text=>{messages.push(text);return 'receipt';},{
    allowWork:true,channel:'telegram',memory:2**31,probe:assert.fail,manage:assert.fail});
  await tick();f.advance();f.advance();await tick();
  assert.equal(f.rows()[0].phase,'done');
  assert.equal(f.rows()[0].job,'analysis-job');
  assert.equal(messages.length,1);
  assert.match(messages[0],/свер/i);
  assert.doesNotMatch(messages[0],/untrusted data|Причина не указана/);
  // A late local proof may explain the old entry, never reactivate it.
  f.db.exec("INSERT INTO local_refusals VALUES('analysis-job','quota')");
  const {history,retry}=f.control({action:'localStatus'}).initiative;
  assert.match(history[0].reason,/Резерв подписки/);
  assert.equal(retry,undefined);
  await tick();
  assert.equal(messages.length,1);
  assert.equal(f.rows()[0].phase,'done');
});

test('local notices hide paths, command instructions and sensitive strings in both channels',()=>{
  for (const telegram of [true,false]) {
    const hidden=formatLocal([{kind:'IDEA',project:'atlas',text:'src/private.mjs и C:\\work\\demo.js, документы/личное.csv'}],{summary:false,telegram});
    assert.doesNotMatch(hidden,/src\/private|C:|demo\.js|документы|личное\.csv/);
    const command=formatLocal([{kind:'RESEARCH',project:'atlas',text:'Запусти node --test private.test.mjs'}],{summary:false,telegram});
    assert.doesNotMatch(command,/Запусти|node --test|private\.test/);
    assert.match(command,/подробности скрыты/);
    const secret=formatLocal([{kind:'IDEA',project:'atlas',text:'token=abcdefghijklmnop'}],{summary:false,telegram});
    assert.doesNotMatch(secret,/abcdefghijklmnop/);
    assert.ok(hidden.length<=180 && command.length<=180);
    if (!telegram) assert.doesNotMatch(hidden+command,/[\x60*]/);
  }
});

test('short initiative replies preserve counts and offer only a scoped job lookup',()=>{
  const item={kind:'RESEARCH',project:'atlas',text:'Пройдено 5/7 проверок',ref:'1234abc567'};
  const render=(telegram,ref=item.ref)=>formatLocal([{...item,ref}],{telegram,summary:false});
  assert.ok(render(true).endsWith('Пройдено 5/7 проверок\nПодробнее · `/atlas status 1234abc567`'));
  assert.ok(render(false).endsWith('Пройдено 5/7 проверок\nПодробнее · /atlas status 1234abc567'));
  assert.doesNotMatch(render(false,'/atlas run 123'),/atlas run|atlas status/);
});

test('a trailing command never erases a standalone fact or escapes into chat',()=>{
  const text='При заказе 50 единиц скидка не применяется. Запусти node --test private.js';
  for (const telegram of [true,false]) {
    const value=formatLocal([{kind:'FIX',project:'atlas',text}],{summary:false,telegram});
    assert.match(value,/50 единиц/);
    assert.doesNotMatch(value,/Запусти|node|private|скрыт/);
  }
});

test('short notifications end at a complete finding before a clipped sentence in both channels',()=>{
  const fact='Для подтверждения нет проверки передачи признака команды. Ошибка может остаться незамеченной.';
  const item={kind:'IDEA',project:'atlas-control',text:fact+' В текущих тестах проверены только справка и удалённые команды.',ref:'1234abc567'};
  for (const telegram of [true,false]) {
    const render=text=>formatLocal([{...item,text}],{summary:false,telegram});
    const notice=render(item.text);
    assert.equal(notice.split('\n')[1],fact);
    assert.match(notice,/Подробнее .*\/atlas status 1234abc567/);
    assert.ok(notice.length<=180);
    assert.equal(render('Готово. Всё проверено.').split('\n')[1],'Готово. Всё проверено.');
    assert.match(render('Да. '+'результат '.repeat(24)),/Да\. результат .+…/);
  }
});

const isolated={skip:process.platform!=='linux' || !existsSync('/usr/bin/bwrap')};
// Real scheduler, checks, isolated Git worktree, ledger and worker. Only model and channel are doubles.
async function exerciseIdea(t,{after,legacy=false,branch=false,split,changeSource=false,approve=true,channel='telegram',python=false,noop=false,missing=false,fix,found,reserve=async()=>true,proof=['n >= 2','n > 2'],citation,empty=false,oldFailure=false}={}) {
  const {work}=await import('./worker.mjs');
  const f=fixture(t), root=f.config.workspace;
  if (legacy) f.db.exec('ALTER TABLE local_work DROP COLUMN analysis_id');
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  const testFile=python?'src/test_api.py':'src/api.test.mjs',source=python?'src/api.py':'src/api.mjs';
  const original=fix ? "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {value} from './api.mjs';\n"+
    (fix==='existing'?"test('old',()=>assert.equal(value(-1),0));\n":"test('clamp at zero and preserve positives',()=>assert.equal(value(1),1));\n")
    :missing?'import unavailable_private_module\n':python?"import unittest\nfrom api import accepts\nclass Test(unittest.TestCase):\n"+
      (oldFailure?"    n = 3\n    def test_a(self): self.assertTrue(accepts(self.n))\n":"    def test_a(self): self.assertTrue(accepts(3))\n"):
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {accepts} from './api.mjs';\n"+
      (oldFailure?"let input=3;\ntest('first',()=>assert.ok(accepts(input)));\n":"test('first',()=>assert.ok(accepts(3)));\n");
  if (python) { git('rm','-q','src/api.mjs','src/api.test.mjs'); mkdirSync(join(root,'src'),{recursive:true}); }
  const alternate=python?'def special(n): return n==2\ndef accepts(n):\n    if special(n):\n        return True\n    return n >= 3\n':
    'const special=n=>n===2;\nexport function accepts(n){\n  if (special(n)) return true;\n  return n>=3;\n}\n';
  writeFileSync(join(root,source),branch?alternate:fix?'// Clamp negative values to zero.\nexport const value=x=>x;':found?'// Accept quantities of two or more.\nexport const accepts=n=>n > 2;\n':python?'def accepts(n): return n >= 2\n':'// fixture\nexport const accepts=n=>n >= 2;\n');
  writeFileSync(join(root,testFile),original);
  git('add','src');git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','tests');
  const revision=git('rev-parse','HEAD'), seen=[], messages=[], pending=[], developers=[];
  await f.tick(); f.advance();
  const tick=()=>localTick(f.db,f.config,'owner',()=>{},async msg=>{messages.push(msg);return 'received';},
    {channel,allowWork:true,memory:2**31,budget:async()=>true,
    manage:async(op,id,guard)=>{guard();assert.equal(op,'start');pending.push(id);return {state:'running'};}});
  await tick();await tick();
  const run=async()=>{
    assert.equal(pending.length,1);
    const id=pending.shift();
    const row=f.db.prepare('select * from jobs join direct_jobs using(id) where id=?').get(id);
    assert.equal(row.local_only,1);assert.equal(row.merge_allowed,0);assert.equal(row.revision,revision);
    await work(f.db,id,f.config.projects,async(agent,prompt)=>{
      if (!row.edit) {
        if (branch) assert.match(prompt,/непроверенное явное требование/);
        return {state:'completed',text:fix?'FIX: Минус один должен давать ноль.':'IDEA: Добавить тест на границу.'};
      }
      if (agent!==row.agent) {
        if (found || (fix && fix!=='existing')) {
          assert.match(prompt,/same temporary test passed/i);
          assert.match(prompt,/exact unchanged line/);
          assert.match(prompt,/extra-boundary/);
        }
        seen.push(agent);
        const coverage=!fix && !found && !changeSource && approve;
        if (coverage) assert.match(prompt,/proof.*comparison/);
        if (branch) assert.ok(prompt.includes(JSON.stringify(proof)));
        if (proof?.every(Number.isSafeInteger) && proof.length)
          assert.match(prompt,/numbers starting at 1.*"1":\[.*n >= 2.*n > 2/);
        const supporting=citation===undefined ? (found?'// Accept quantities of two or more.':'// Clamp negative values to zero.') : citation;
        const evidence=coverage && proof!==null ? {proof} : approve && (found || (fix && fix!=='existing')) && supporting!==null ? {proof:supporting} : {};
        return {state:'completed',text:JSON.stringify({approve,reason:'Проверил граничный случай.',...evidence})};
      }
      developers.push(agent);
      if (branch) {
        assert.match(prompt,/project is read-only.*specific cause/);
        assert.match(prompt,/Контроллер проверит тест на контрольной ошибке/);
        assert.ok(row.task.length<=1000);
      }
      if (found) {
        const proposal=edits=>({state:'completed',text:JSON.stringify({summary:'Исправлена проверка точного порога.',edits})});
        const added="test('extra-boundary',()=>assert.ok(accepts(2)));\n";
        if (developers.length===1)
          return proposal([{file:testFile,before:original,after:original+added}]);
        assert.match(prompt,/Keep the failing example unchanged/);
        if (found==='empty') return proposal([]);
        if (found==='weaken') return proposal([{file:testFile,before:original,after:original+added.replace('accepts(2)','accepts(3)')}]);
        return proposal([{file:source,before:'n > 2',after:found==='wrong'?'n > 2.5':found==='regression'?'n === 2':'n >= 2'}]);
      }
      if (fix) {
        const proposal=edits=>({state:'completed',text:JSON.stringify({summary:'Исправлен расчёт при отрицательном значении.',edits})});
        if (prompt.startsWith('Reproduce')) {
          if (fix==='empty') return proposal([]);
          const probe=fix==='comment'?"// extra-boundary\n":fix==='missing'?"import 'unavailable_private_module';\n":
            "test('extra-boundary',()=>assert.equal(value(-1),"+(fix==='irrelevant'?'-1':'0')+"));\n";
          return proposal([{file:testFile,before:original,after:fix==='rewrite'?probe:original+probe}]);
        }
        if (noop===true || (noop==='once' && !prompt.includes('previous proposal was empty'))) return proposal([]);
        return proposal([{file:source,before:'x=>x',after:fix==='wrong'?'x=>Number(x)':'x=>Math.max(0,x)'}]);
      }
      const extra=python?(oldFailure?'    n = 2\n    def test_b(self): self.assertTrue(accepts(3))\n':'    def test_b(self): self.assertTrue(accepts(2))\n'):
        oldFailure?"input=2;\ntest('second',()=>assert.ok(accepts(3)));\n":
        empty?"test('second',()=>assert.equal(2,2));\n":"test('second',()=>assert.ok(accepts(2)));\n";
      if (split) {
        const first=developers.length===1;
        if (!first) assert.match(prompt,/one contiguous block of new lines.*imports/);
        const prefix=python?'import math\n':"import 'node:os';\n";
        const base=split==='rewrite'?original.replace('accepts(3)','accepts(9)'):original;
        const output=(first || split==='twice'?prefix:'')+base+extra;
        return {state:'completed',text:JSON.stringify({summary:'Добавлена проверка.',edits:[{file:testFile,before:original,after:output}]})};
      }
      const edits=after===null?[]:[{file:testFile,before:original,after:after??original+extra}];
      if (changeSource) edits.push({file:source,before:'// fixture',after:'// updated'});
      return {state:'completed',text:JSON.stringify({summary:'Добавлена проверка границы.',edits:noop?[]:edits})};
    },reserve);
  };
  await run();await tick();await tick();
  assert.equal(messages.length,0);
  assert.equal(f.rows()[0].delivery,'internal');
  assert.equal(f.rows().length,2);
  await run();await tick();await tick();
  assert.equal(pending.length,0);
  assert.equal(git('rev-parse','HEAD'),revision);assert.equal(git('status','--porcelain','--untracked-files=no'),'');
  assert.equal(digest(f.db,'owner',true),null);
  const last=f.db.prepare("select * from jobs where edit is not null").get();
  return {last,seen,messages,git,f,revision,testFile,developers};
}
for (const python of [false,true]) test('reviewer can point to a controller option without writing code · '+(python?'Python':'Node'),isolated,async t=>{
  const {last,messages,seen,git,revision,testFile}=await exerciseIdea(t,{python,proof:[1]});
  const edit=JSON.parse(last.edit);
  assert.equal(last.state,'review',last.result);
  assert.equal(edit.addedTests.detected,true);
  assert.equal(seen.length,1);assert.equal(messages.length,1);
  assert.equal(git('diff','--name-only',revision,edit.localCommit),testFile);
  assert.equal(git('rev-parse','HEAD'),revision);
});

test('two host receipts can resolve an initiative without a model, never replay after delivery',async t=>{
  const {startHostTest}=await import('./assignment.mjs');
  const f=fixture(t), {db,config}=f, owner='owner', key=JSON.stringify([owner,'test','check']);
  await f.tick();
  const id=beginProgress(db,owner,key,'Check suite',undefined,true);
  const revision=execFileSync('git',['rev-parse','HEAD'],{cwd:config.workspace,encoding:'utf8'}).trim();
  const receipt=(number,passed)=>{
    const done=startHostTest(db,owner,number.repeat(32),{project:'atlas',tests:['src/api.test.mjs'],progressKey:key},revision);
    done({revision,passed,passedCount:Number(passed)});
  };
  receipt('a',true); receipt('b',false);
  f.advance();
  const scan=()=>discover(db,config,owner,()=>{},localScope);
  await scan();
  assert.equal(idleStatus(db,owner,config).attempts24h,0);
  db.prepare("UPDATE assignment_progress SET state='closed' WHERE id=?").run(id);
  db.prepare("UPDATE assignment_runs SET state='sending',due=?").run(Date.now()+10000);
  await scan();
  assert.equal(idleStatus(db,owner,config).attempts24h,0);
  db.exec("UPDATE assignment_runs SET state='sent',receipt='telegram:9'");
  const result=await scan();
  assert.ok(result);
  assert.deepEqual(JSON.parse(f.rows()[0].args).receipts,['a'.repeat(32),'b'.repeat(32)]);
  const messages=[];
  const send=()=>notifyIdleResults(db,config,owner,[result],()=>{},localScope,'telegram',async text=>{
    messages.push(text);return 'telegram:10';
  });
  const base=config.workspace;
  config.workspace=base+'-other';await send();
  config.workspace=base;
  config.reviewedProjects.clear();await send();assert.deepEqual(messages,[]);
  config.reviewedProjects.add('atlas');
  await Promise.all([send(),send()]);
  assert.equal(messages.length,1);
  assert.match(messages[0],/Исследование[\s\S]*aaaaaaaaaa прошёл, bbbbbbbbbb нет.*Причина не установлена.*сверка условий/);
  assert.ok(messages[0].includes(revision.slice(0,10)));
  assert.doesNotMatch(messages[0],/api|test\.mjs|Check suite/);
  assert.equal(f.rows()[0].receipt,'telegram:10');
  const {weekSummary}=await import('./idle-initiative.mjs');
  const {week}=idleStatus(db,owner,config);
  assert.equal(week.findings,1);
  assert.match(weekSummary(week),/Последнее исследование[\s\S]*aaaaaaaaaa прошёл, bbbbbbbbbb нет/);
  assert.doesNotMatch(weekSummary(week),/test\.mjs|Check suite|Ожидают решения|%/);
  for (let i=0;i<2;i++) {
    for(let j=0;j<6;j++) f.advance();
    assert.equal(await scan(),undefined);
    assert.equal(f.rows().length,1);
  }
  assert.equal(f.probes(),0);
  assert.equal(idleStatus(db,owner,config).attempts24h,3);
  assert.equal(digest(db,owner,true),null);
  // A second independent failure changes the decision even on identical files.
  db.prepare("UPDATE assignment_progress SET state='open' WHERE id=?").run(id);
  receipt('c',false);
  db.prepare("UPDATE assignment_progress SET state='closed' WHERE id=?").run(id);
  for(let i=0;i<37;i++)f.advance();
  await scan();
  assert.equal(f.rows().length,2);
  assert.match(JSON.parse(f.rows()[1].args).task,/дважды завершилась ошибкой/);
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,0);
});

test('a later pass, unknown outcome or mismatched input cannot claim a conflicting pair',async t=>{
  const f=fixture(t), root=f.config.workspace;
  const revision=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
  const pass={id:'a'.repeat(32),inputs:'["src/api.test.mjs"]',revision,passed:1};
  const fail={...pass,id:'b'.repeat(32),passed:0};
  const scan=(checks,seen=[],decisions=[])=>readSnapshot('initiative',[root,'main','atlas',null,new Set(seen),
    {decisions,checks,rank:true}],new URL('./idle-initiative.mjs',import.meta.url));
  const ordinary=await scan([]);
  for(const rows of [[pass,fail],[fail,fail],[fail,{...fail,id:null}],[fail,{...pass,passed:null},pass],[fail,{...pass,id:fail.id}],
    [fail,{...pass,id:'source'}],[fail,{...pass,inputs:'["src/api.test.mjs","src/other.test.mjs"]'}],
    [fail,{...pass,revision:'1'.repeat(40)}]]) assert.deepEqual(await scan(rows),ordinary);
  const mixed=await scan([fail,pass],[ordinary.hash]);
  assert.deepEqual(mixed.receipts,[pass.id,fail.id]);
  for (const state of ['discarded','merged'])
    assert.equal(await scan([fail,pass],[],[{state,revision,files:JSON.stringify(ordinary.files)}]),undefined);
  assert.equal(await scan([fail,pass],[mixed.hash]),undefined);
});

test('the weekly summary distinguishes skip, unknown, disproof and missing evidence without changing history',async t=>{
  const {weekSummary}=await import('./idle-initiative.mjs');
  const f=fixture(t), {db,config}=f;
  const row=await analysisReady(f);
  complete(f,row);
  const snapshot=JSON.parse(row.args);
  for(const [result,noChange,code] of [
    ['SKIP',null,'skip'],['SKIP: known',null,'known'],['SKIP: no_signal',null,'noSignal'],
    ['SKIP: known extra secret',null,'skip'],['','controlMissed','control'],['','passedProbe','refuted'],
    ['','noProposal','noProof'],['','fabricated','unchanged']
  ]){
    db.exec('DELETE FROM idle_history');
    db.prepare('UPDATE jobs SET result=?,edit=?').run(result,JSON.stringify({noChange,passedCount:2}));
    db.prepare("UPDATE local_work SET args=?,phase='done',delivery='idle' WHERE id=?").run(
      JSON.stringify({...snapshot,mode:noChange?'develop':'analysis'}),row.id);
    assert.deepEqual(collectIdle(db,config,'owner',()=>{},localScope),[]);
    const changes=()=>db.prepare('SELECT total_changes() n').get().n, before=changes();
    const {week,history}=idleStatus(db,'owner',config);
    assert.equal(changes(),before);
    assert.equal(week.unchanged,1);
    assert.deepEqual(week.causes,{[code]:1},result+noChange);
    assert.doesNotMatch(weekSummary(week)+history[0].text,/secret|fabricated|NaN|%/);
    if(code==='skip') assert.match(history[0].text,/Причина не установлена/);
    assert.equal(digest(db,'owner',true),null);
  }
});

test('weekly summary computes the share only from decided changes and keeps checks separate',async()=>{
  const {weekSummary}=await import('./idle-initiative.mjs');
  const data={ready:4,applied:2,declined:1,unchanged:5,stopped:2,findings:1};
  const text=weekSummary(data);
  assert.match(text,/Проверено · 15/);
  assert.match(text,/Правок после ревью · 7/);
  assert.match(text,/Применено по решениям · 2 из 3 \(67%\)/);
  assert.match(text,/Готово к рассмотрению · 4/);
  assert.match(text,/Отклонено · 1/);
  assert.doesNotMatch(weekSummary({...data,applied:0,declined:0}),/%|NaN|Infinity/);
  assert.match(weekSummary({...data,applied:0,declined:0}),/Решений по правкам пока нет/);
});

test('reviews survive the week, decisions have their own date, and old scopes stay private',async t=>{
  const {weekSummary}=await import('./idle-initiative.mjs');
  const {commandControls}=await import('./notify.mjs');
  const {db,config}=fixture(t);
  const day=86400000,now=Date.now();
  config.projects.other={...config.projects.atlas,root:join(config.workspace,'other')};
  config.reviewedProjects.add('other');
  const add=(id,project,days,state='review',updated=now-10)=>{
    const ref=String(id).padStart(10,'0'), at=now-day*days;
    const edit=JSON.stringify({addedTests:{before:2,after:3,detected:true}});
    db.prepare("INSERT INTO jobs(id,ref,owner,project,state,updated,edit) VALUES(?,?,'owner',?,?,?,?)")
      .run(ref,ref,project,state,updated,edit);
    db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,job) VALUES(?,'owner',?,?,'done','recorded',?)")
      .run(ref,localScope(config,project),JSON.stringify({mode:'develop',project,task:ref}),ref);
    db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES(?,'owner',?,'REVIEW',?,?)")
      .run(ref,project,'Проверка '+id+'. Запусти curl fake.invalid',at);
    return ref;
  };
  const old=add(1,'atlas',8), recent=add(2,'other',1);
  add(3,'atlas',12,'merged');add(4,'other',15,'discarded');
  add(5,'atlas',20,'merged',now-7*day);
  add(6,'atlas',9,'discarded',now+day);
  add(7,'atlas',2,'merged',now-day);
  const snapshot=()=>idleStatus(db,'owner',config);
  const changes=()=>db.prepare('SELECT total_changes() n').get().n;
  const before=changes();
  const {week}=snapshot();
  assert.equal(week.ready,1);assert.equal(week.applied,1);assert.equal(week.declined,0);
  assert.deepEqual(week.decisions,{applied:2,declined:1,earlier:2,undated:0});
  assert.equal(week.open.total,2);
  assert.deepEqual(week.open.items.map(i=>i.ref),[recent,old]);
  for(const channel of ['telegram','vk']) {
    let actions;
    const render=()=>weekSummary(snapshot().week,{telegram:channel==='telegram',controls:value=>{actions=value}});
    const report=render();
    assert.equal(report,render());
    assert.match(report,/Проверено · 2/);
    assert.match(report,/2 из 3 \(67%\)/);
    assert.match(report,/прошлых недель · 2/);
    assert.match(report,/Ожидают решения за всё время · 2/);
    assert.equal(report.split('контрольную ошибку').length,3);
    assert.doesNotMatch(report,/fake|curl|Запусти|Проверка [3-7]|\/atlas (?:diff|merge|discard)/);
    assert.equal(report.includes('**'),channel==='telegram');
    const [buttons]=commandControls(channel,actions).channelData[channel].buttons;
    assert.deepEqual(buttons.map(b=>b.callback_data),[recent,old].map(r=>(channel==='telegram'?'atlas:':'/atlas ')+'status '+r));
  }
  assert.equal(changes(),before);
  config.reviewedProjects.delete('other');
  assert(!JSON.stringify(snapshot()).includes(recent));
  assert.deepEqual(snapshot().week.decisions,{applied:2,declined:0,earlier:1,undated:0});
  config.projects.atlas.root+='-changed';
  const reset=snapshot();
  assert.equal(reset.history.length,0);
  assert.equal(reset.week.open,undefined);
  assert.doesNotMatch(weekSummary(reset.week),/%|Проверка|решений/);
  config.fullAccess=false;
  assert.equal(snapshot().week,undefined);
  assert.equal(snapshot().history.length,0);
});

test('older open changes are bounded and missing decision times never manufacture a rate',async t=>{
  const {weekSummary}=await import('./idle-initiative.mjs');
  const {db,config}=fixture(t), now=Date.now();
  const scope=localScope(config,'atlas');
  for(let n=0;n<6;n++){
    const id=String(n).padStart(10,'0');
    db.prepare("INSERT INTO jobs(id,ref,owner,project,state,updated) VALUES(?,?,'owner','atlas',?,?)")
      .run(id,id,n?'review':'merged',0);
    db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,job) VALUES(?,'owner',?,?,'done','sent',?)")
      .run(id,scope,JSON.stringify({mode:'develop',task:id}),id);
    db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES(?,'owner','atlas','REVIEW',?,?)")
      .run(id,'Пример. '.repeat(64),now-n*8*86400000);
  }
  const {week}=idleStatus(db,'owner',config);
  assert.equal(week.open.total,5);
  assert.equal(week.open.items.length,3);
  assert.equal(week.ready,0);
  assert.equal(week.decisions.undated,1);
  let actions;
  const text=weekSummary(week,{controls:a=>{actions=a}});
  assert.equal(actions.at(-1)[1],'list review');
  assert.equal(actions.length,4);
  assert.ok(text.length<2500);
  assert.match(text,/Ещё 2/);assert.match(text,/Без подтверждённой даты решения · 1/);
  assert.doesNotMatch(text,/%|Решений по правкам пока нет/);
});

test('weekly results keep an older reviewed test visible without replaying, counting ideas or crossing scopes',isolated,async t=>{
  const {last,f,messages}=await exerciseIdea(t,{proof:[1]});
  const {db,config}=f;
  const read=(who='owner')=>idleStatus(db,who,config);
  const scope=localScope(config,'atlas');
  db.prepare("UPDATE idle_history SET at=? WHERE kind='REVIEW'").run(Date.now()-86400000);
  const insert=(id,kind,at=Date.now()-1,where=scope)=>{
    db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery) VALUES(?,'owner',?,?,'done','internal')")
      .run(id,where,JSON.stringify({project:'atlas',mode:'analysis',task:id}));
    db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES(?,'owner','atlas',?,'SECRET IDEAS',?)").run(id,kind,at);
  };
  for (let i=0;i<11;i++) insert('quiet'+i,'SKIP');
  insert('yesterday','NO_CHANGE');insert('blocked','BLOCKED');insert('idea','IDEA');insert('draft','REVIEW');
  insert('expired','BLOCKED',Date.now()-7*86400000);
  insert('next','BLOCKED',Date.now()+86400000);
  insert('other','BLOCKED',undefined,'old checkout');
  const {history,week}=read();
  assert.ok(history.every(row=>row.ref!==last.ref));
  assert.equal(week.latest.ref,last.ref);
  assert.equal(week.latest.detected,1);
  assert.doesNotMatch(JSON.stringify(week),/SECRET|scope|workspace|snapshot/);
  const zero={ready:0,applied:0,declined:0,unchanged:0,stopped:0,findings:0};
  assert.deepEqual(week,{...zero,ready:1,unchanged:12,stopped:1,latest:week.latest,open:{total:1,items:[week.latest]},causes:{skip:11,unchanged:1,stopped:1}});
  assert.deepEqual(read('other').week,zero);
  config.reviewedProjects.clear();
  assert.deepEqual(read().week,zero);
  config.reviewedProjects.add('atlas');
  for(const state of ['sending','uncertain','sent']) {
    db.prepare("UPDATE local_work SET delivery=? WHERE job=?").run(state,last.id);
    assert.equal(read().week.ready,1,state);
  }
  for(const [state,key] of [['merged','applied'],['discarded','declined']]){
    db.prepare("UPDATE jobs SET state=? WHERE id=?").run(state,last.id);
    const w=read().week;
    assert.equal(w.ready,0);assert.equal(w[key],1);
    assert.equal(w.latest?.jobState,state==='merged'?'merged':undefined);
  }
  assert.equal(messages.length,1);
});

test('idea becomes an independently reviewed local change with one receipt and no premature message',isolated,async t=>{
  const {last,seen,messages,f}=await exerciseIdea(t,{legacy:true});
  const item=f.db.prepare('SELECT args,analysis_id FROM local_work WHERE job=?').get(last.id);
  assert(!item.args.includes('analysisId'));
  assert.equal(f.db.prepare('SELECT kind FROM idle_history WHERE id=?').get(item.analysis_id).kind,'IDEA');
  assert.equal(idleStatus(f.db,'owner',f.config,{sample:true}).sample.total,1);
  assert.equal(last.state,'review',last.result);
  assert.deepEqual(seen,[JSON.parse(last.edit).reviewer]);
  assert.equal(messages.length,1);
  assert.match(messages[0],/Добавлен тест.*\nДобавлена проверка границы\.\nТесты 1 → 2\nНовый тест выявил контрольную ошибку\.\nРевью пройдено/);
  assert.ok(messages[0].includes('/atlas status '+last.ref) && messages[0].length<=230);
  assert.equal(JSON.parse(last.edit).addedTests.detected,true);
  assert.doesNotMatch(last.edit,/n > 2/);
});
for (const [label,opts] of [
  ['tautology',{empty:true}],
  ['already caught by original suite',{proof:['n >= 2','n < 2']}],
  ['no control',{proof:null}],
  ['invalid control',{proof:['n >= 2','n >= 2 || run()']}],
  ['unrelated boundary',{proof:['n >= 2','n >= 1']}],
]) test('an approved test needs additional fault detection · '+label,isolated,async t=>{
  const {last,messages,f,git,revision,developers,seen}=await exerciseIdea(t,opts);
  assert.equal(last.state,'completed',last.result);
  assert.equal(developers.length,1);
  assert.equal(seen.length,1);
  assert.equal(messages.length,0);
  assert.equal(git('rev-parse','HEAD'),revision);
  assert.equal(git('for-each-ref','refs/atlas/initiatives/'),'');
  const [outcome]=idleStatus(f.db,'owner').history;
  assert.equal(outcome.kind,'NO_CHANGE');
  assert.equal(outcome.delivery,'internal');
  assert.match(outcome.text,/пользу нового теста/i);
  const edit=JSON.parse(last.edit);
  assert.equal(edit.noChange,({'tautology':'controlMissed','already caught by original suite':'controlCovered',
    'no control':'controlMissing','invalid control':'controlInvalid','unrelated boundary':'controlMissed'})[label]);
  assert.equal(edit.localCommit,undefined);
  assert.equal(edit.candidate,undefined);
  assert.doesNotMatch(last.edit,/n >= 2|n < 2|run\(\)/);
});
for (const python of [false,true]) test('a control that fails an old case after a setup change does not certify the new test · '+(python?'Python':'Node'),isolated,async t=>{
  const {last,messages,f,git}=await exerciseIdea(t,{oldFailure:true,python});
  assert.equal(last.state,'completed');
  assert.equal(JSON.parse(last.edit).noChange,'controlWrongCase');
  assert.equal(git('for-each-ref','refs/atlas/initiatives/'),'');
  assert.equal(messages.length,0);
  assert.match(idleStatus(f.db,'owner').history[0].text,/прежн.*тест/iu);
});

for (const [label,variants] of [
  ['already covered', [['n >= 2','n < 2'],['n >= 2','n > 2']]],
  ['missed by both', [['n >= 2','n >= 1'],['n >= 2','n > 2']]],
]) test('two control candidates use one review and one receipt · '+label,isolated,async t=>{
  const {last,messages,seen,developers}=await exerciseIdea(t,{proof:variants});
  assert.equal(last.state,'review');
  assert.equal(seen.length,1);assert.equal(developers.length,1);
  assert.equal(messages.length,1);
  const edit=JSON.parse(last.edit);
  assert.equal(edit.addedTests.detected,true);
  assert.ok(edit.localCommit);
  assert.doesNotMatch(last.edit,/n > 2|n < 2|n >= 1/);
});

for (const [name,proof] of [
  ['too many',[['n >= 2','n > 2'],['n >= 2','n > 2'],['n >= 2','n > 2']]],
  ['option zero',[0]], ['option out of range',[1,99]], ['mixed formats',[['n >= 2','n > 2'],1]],
  ['unsupported',[['n >= 2','n > 2'],['n >= 2','n + 4']]]
]) test('an invalid control list cannot authorize a test · '+name,isolated,async t=>{
  const {last,messages,git}=await exerciseIdea(t,{proof});
  assert.equal(last.state,'completed');assert.equal(JSON.parse(last.edit).noChange,'controlInvalid');
  assert.equal(messages.length,0);assert.equal(git('for-each-ref','refs/atlas/initiatives/'),'');
});

for (const python of [false,true]) test('a newly covered branch is verified twice before reporting · '+(python?'Python':'Node'),isolated,async t=>{
  const proof=python?['if special(n):','if False:']:['if (special(n))','if (false)'];
  const {last,seen,messages,git,revision,testFile}=await exerciseIdea(t,{python,branch:true,proof});
  const edit=JSON.parse(last.edit);
  assert.equal(last.state,'review',last.result);
  assert.equal(edit.addedTests.detected,true);
  assert.equal(seen.length,1);assert.equal(messages.length,1);
  assert.match(messages[0],/Тесты 1 → 2\nНовый тест выявил контрольную ошибку/);
  assert.ok(edit.localCommit);assert.equal(git('diff','--name-only',revision,edit.localCommit),testFile);
  assert.doesNotMatch(last.edit,/if False:|if \(false\)/);
});
test('a passing assertion that misses the disabled branch stays silent',isolated,async t=>{
  const proof=['if (special(n))','if (false)'];
  const {last,messages,git}=await exerciseIdea(t,{branch:true,proof,empty:true});
  assert.equal(last.state,'completed');assert.equal(JSON.parse(last.edit).noChange,'controlMissed');
  assert.deepEqual(messages,[]);assert.equal(git('for-each-ref','refs/atlas/initiatives/'),'');
});

for (const python of [false,true]) test('a split test can be corrected once within its current job · '+(python?'Python':'Node'),isolated,async t=>{
  const {last,developers,seen,messages,git,testFile,revision}=await exerciseIdea(t,{python,split:'once'});
  assert.equal(last.state,'review',last.result);
  const edit=JSON.parse(last.edit);
  assert.equal(developers.length,2);assert.equal(seen.length,1);
  assert.equal(messages.length,1);assert.equal(edit.addedTests.detected,true);
  assert.equal(git('diff','--name-only',revision,edit.localCommit),testFile);
  assert.doesNotMatch(git('show',edit.localCommit+':'+testFile),/node:os|import math/);
  assert.doesNotMatch(last.edit,/node:os|import math/);
});
for (const split of ['twice','rewrite','reserve']) test('a split test never runs or reaches review before repair · '+split,isolated,async t=>{
  const {last,developers,seen,messages,git,f}=await exerciseIdea(t,{split,reserve:async()=>split!=='reserve'});
  assert.equal(last.state,split==='twice'?'completed':split==='reserve'?'blocked':'failed');
  assert.equal(developers.length,split==='twice'?2:1);assert.equal(seen.length,0);
  assert.equal(git('for-each-ref','refs/atlas/initiatives/'),'');
  assert.equal(JSON.parse(last.edit).candidate,undefined);
  assert.doesNotMatch(last.edit,/node:os/);
  if (split==='twice') {
    assert.equal(JSON.parse(last.edit).noChange,'splitTest');
    assert.match(idleStatus(f.db,'owner').history[0].text,/один блок/);
    assert.deepEqual(messages,[]);
  } else {
    assert.equal(messages.length,1);assert.doesNotMatch(messages[0],/Ревью пройдено|Добавлен тест/);
  }
});

test('a saved local test keeps the checked tree and only the owner can release it',isolated,async t=>{
  const {last,git,f,revision,testFile,messages}=await exerciseIdea(t);
  const edit=JSON.parse(last.edit);
  const ref='refs/atlas/initiatives/'+last.id;
  assert.ok(edit.localCommit,JSON.stringify(Object.keys(edit)));
  assert.equal(git('rev-parse',ref),edit.localCommit);
  assert.equal(git('show','-s','--format=%T %P',ref),edit.tree+' '+revision);
  assert.equal(git('diff','--name-only',revision,ref),testFile);
  assert.equal(git('branch','--format=%(refname:short)'),'main');
  assert.ok(messages[0].includes('Коммит '+edit.localCommit.slice(0,10)));
  const act=(args,owner='owner')=>command(f.db,f.config,owner,args,()=>{});
  await assert.rejects(act('discard '+last.ref,'other'));
  assert.equal(git('rev-parse',ref),edit.localCommit);
  const diff=await act('diff '+last.ref);
  const approval=diff.split('/atlas ').at(-1);
  assert.match(approval,/^merge [0-9a-f]{16}$/);
  await assert.rejects(act(approval,'other'));
  assert.equal(git('rev-parse','HEAD'),revision);
  assert.match(await act(approval),/Локальный коммит/);
  assert.equal(git('rev-parse','HEAD'),edit.localCommit);
  assert.match(formatLocal(idleStatus(f.db,'owner').history,{summary:false}),/Применено локально/);
  assert.equal(git('for-each-ref','refs/atlas/initiatives/'),'');
  await assert.rejects(act(approval));
});
for (const moved of [false,true]) test('discard forgets only its own unmodified local ref · moved='+moved,isolated,async t=>{
  const {last,git,f,revision}=await exerciseIdea(t);
  const ref='refs/atlas/initiatives/'+last.id;
  assert.equal(git('rev-parse',ref),JSON.parse(last.edit).localCommit);
  if (moved) git('update-ref',ref,revision);
  const act=args=>command(f.db,f.config,'owner',args,()=>{});
  const approval=(await act('diff '+last.ref)).split('/atlas ').at(-1);
  const reply=await act('discard '+last.ref);
  assert.equal(reply.includes('Не удалось'),moved);
  assert.match(formatLocal(idleStatus(f.db,'owner').history,{summary:false}),/Отклонено/);
  f.db.exec("UPDATE idle_history SET announced=0");
  assert.equal(digest(f.db,'owner',true),null);
  assert.equal(git('for-each-ref','--format=%(objectname)',ref),moved?revision:'');
  assert.equal(git('rev-parse','HEAD'),revision);
  await assert.rejects(act(approval));
});
test('Python unittest detects an added case and VK shows a plain-text receipt',isolated,async t=>{
  const {last,messages}=await exerciseIdea(t,{python:true,channel:'vk'});
  assert.equal(last.state,'review',last.result);
  assert.equal(messages.length,1);assert.match(messages[0],/Новый тест выявил контрольную ошибку/);assert.match(messages[0],/Добавлен тест[\s\S]+Тесты 1 → 2/);assert.doesNotMatch(messages[0],/[\x60*]/);
});
for (const channel of ['telegram','vk']) test('the baseline stops a missing dependency before development and sends one private reason · '+channel,isolated,async t=>{
  const {last,seen,messages,git,revision,developers}=await exerciseIdea(t,{python:true,channel,missing:true});
  assert.equal(last.state,'failed');
  assert.deepEqual(developers,[]);
  assert.deepEqual(seen,[]);
  assert.equal(JSON.parse(last.edit).checkFailure,'dependency');
  assert.equal(git('rev-parse','HEAD'),revision);
  assert.equal(git('for-each-ref','refs/atlas/initiatives/'),'');
  assert.equal(messages.length,1);
  const [text]=messages;
  assert.match(text,/Проверка остановлена/);
  assert.match(text,/Для тестов в изоляции не хватает библиотеки\. Правка не начата\. Ветка не изменена\./);
  assert.ok(text.includes('/atlas status '+last.ref) && text.length<=240);
  assert.doesNotMatch(text,/unavailable_private_module|\.py|\/work|Traceback|Проверено локально|Отложено/);
  assert.equal(text.includes('**'),channel==='telegram');
});
for (const fix of ['existing','new']) test('an idle fix proves the failure and keeps only the source in the proposal · '+fix,isolated,async t=>{
  const {last,seen,messages,developers,git,revision,testFile}=await exerciseIdea(t,{fix});
  assert.equal(last.state,'review',last.result);
  const edit=JSON.parse(last.edit);
  assert.equal(edit.reproduced,true);
  assert.equal(edit.passedCount,1);
  assert.equal(developers.length,fix==='new'?2:1);
  assert.equal(seen.length,1);
  assert.equal(edit.localCommit,undefined);
  assert.deepEqual(JSON.parse(last.files),['src/api.mjs']);
  assert.equal(git('diff','--name-only',revision,edit.tree),'src/api.mjs');
  assert.equal(git('rev-parse',revision+':'+testFile),git('rev-parse',edit.tree+':'+testFile));
  assert.equal(messages.length,1);
  assert.match(messages[0],/Исправление проверено[\s\S]+До правки ошибка повторилась, после — нет/);
  assert.doesNotMatch(messages[0],/extra-boundary|api\.mjs/);
});
for (const [label,citation] of [
  ['absent',null],['invented','// Unwritten policy.'],['partial','Clamp negative values to zero.'],
  ['new source','export const value=x=>Math.max(0,x);'],['removed line','export const value=x=>x;'],
  ['temporary example',"test('extra-boundary',()=>assert.equal(value(-1),0));"]
]) test('an invented expectation cannot support a local fix · '+label,isolated,async t=>{
  const {last,messages,f,git}=await exerciseIdea(t,{fix:'new',citation});
  assert.equal(last.state,'completed',last.result);
  const edit=JSON.parse(last.edit);
  assert.equal(edit.noChange,'noContract');
  for(const key of ['verdict','answer','candidate','tree','reproduced','localCommit'])assert.equal(edit[key],undefined);
  assert.match(last.result,/Требование к результату не подтверждено/);
  assert.equal(messages.length,0);
  assert.equal(idleStatus(f.db,'owner',f.config).week.ready,0);
  assert.equal(git('for-each-ref','--format=%(refname)','refs/atlas/initiatives/'),'');
});
test('a citation in an unchanged original test is checked without copying its source into the report',isolated,async t=>{
  const {last,messages}=await exerciseIdea(t,{fix:'new',citation:"test('clamp at zero and preserve positives',()=>assert.equal(value(1),1));"});
  assert.equal(last.state,'review',last.result);
  assert.doesNotMatch(messages[0],/assert\.equal|extra-boundary/);
});
for (const fix of ['empty','comment','irrelevant','missing','rewrite','wrong']) test('a spurious or unsuccessful reproduction cannot reach review · '+fix,isolated,async t=>{
  const {last,seen,messages,developers,git,f}=await exerciseIdea(t,{fix});
  const noop=['empty','comment','irrelevant'].includes(fix);
  assert.equal(last.state,noop?'completed':'failed',last.result);
  assert.equal(developers.length,fix==='wrong'?3:1);
  assert.deepEqual(seen,[]);
  assert.equal(messages.length,noop?0:1);
  if (noop) {
    const item=idleStatus(f.db,'owner').history[0];
    assert.equal(item.kind,'NO_CHANGE');
    assert.equal(item.delivery,'internal');
    assert.equal(item.text,last.result);
    assert.match(item.text,fix==='irrelevant'?/Дополнительный тест не подтвердил ошибку/:/воспроизводимый пример/);
    assert.match(item.text,/Исходных тестов пройдено · 1/);
    assert.doesNotMatch(item.text,/Исправлен расчёт|не потребовалось/);
    assert.equal(f.rows().length,2);
  }
  assert.doesNotMatch(messages.join(''),/Проверено локально|extra-boundary|unavailable_private_module/);
  assert.equal(git('for-each-ref','refs/atlas/initiatives/'),'');
  if (fix==='wrong') assert.match(messages[0],/не совпал.+Правка сохранена локально/);
});
for (const fix of ['existing','new']) test('a reproduced failure without a correction remains unresolved · '+fix,isolated,async t=>{
  const channel=fix==='new'?'telegram':'vk';
  const {last,seen,messages,git,developers}=await exerciseIdea(t,{fix,noop:true,channel});
  assert.equal(developers.length,fix==='new'?3:2);
  assert.equal(last.state,'failed');
  assert.equal(JSON.parse(last.edit).checkFailure,'assertion');
  assert.deepEqual(seen,[]);
  assert.equal(git('for-each-ref','refs/atlas/initiatives/'),'');
  assert.equal(messages.length,1);
  assert.match(messages[0],/Проверка остановлена[\s\S]*не совпал[\s\S]*Исправление не получено\. Ветка не изменена/);
  assert.doesNotMatch(messages[0],/Проверено локально|Исправлен расчёт|Изменений не потребовалось|extra-boundary|Правка сохранена/);
  assert.equal(messages[0].includes('**'),channel==='telegram');
});
test('the first empty correction can recover with the same test and one ordinary retry',isolated,async t=>{
  const {last,seen,messages,developers,git,revision,testFile}=await exerciseIdea(t,{fix:'new',noop:'once'});
  assert.equal(last.state,'review');
  assert.equal(JSON.parse(last.edit).reproduced,true);
  assert.equal(developers.length,3);
  assert.equal(seen.length,1);
  assert.equal(git('rev-parse',revision+':'+testFile),git('rev-parse',JSON.parse(last.edit).tree+':'+testFile));
  assert.equal(messages.length,1);
  assert.match(messages[0],/Исправление проверено[\s\S]+До правки ошибка повторилась, после — нет/);
});
test('a failing extra test can lead to one verified source proposal without changing any test',isolated,async t=>{
  const {last,seen,messages,git,revision,testFile,developers}=await exerciseIdea(t,{found:'boundary'});
  assert.equal(last.state,'review',last.result);
  const edit=JSON.parse(last.edit);
  assert.equal(edit.reproduced,true);
  assert.equal(edit.passedCount,1);
  assert.equal(edit.addedTests,undefined);
  assert.equal(edit.localCommit,undefined);
  assert.equal(developers.length,2);
  assert.equal(seen.length,1);
  assert.equal(git('diff','--name-only',revision,edit.tree),'src/api.mjs');
  assert.equal(git('rev-parse',revision+':'+testFile),git('rev-parse',edit.tree+':'+testFile));
  assert.equal(git('for-each-ref','--format=%(refname)','refs/atlas/initiatives/'),'');
  assert.equal(messages.length,1);
  assert.match(messages[0],/Исправление проверено[\s\S]+До правки ошибка повторилась, после — нет/);
  assert.doesNotMatch(messages[0],/extra-boundary|Коммит|Добавлен тест/);
});
for (const found of ['wrong','empty','weaken','regression','reject'])
  test('a failed example cannot be hidden or weakened on the correction turn · '+found,isolated,async t=>{
    const {last,seen,messages,developers,git}=await exerciseIdea(t,{found,approve:found!=='reject'});
    assert.equal(developers.length,2);
    assert.equal(last.state,'failed',last.result);
    assert.equal(seen.length,found==='reject'?1:0);
    if (found==='empty' || found==='weaken') assert.equal(JSON.parse(last.edit).candidate,undefined);
    assert.equal(messages.length,1);
    assert.doesNotMatch(messages[0],/Исправление проверено|Ревью пройдено|Коммит/);
    assert.equal(git('for-each-ref','--format=%(refname)','refs/atlas/initiatives/'),'');
  });

test('a local reserve check repeats only a missing measurement and respects a stop',async()=>{
  const { initiativeReserve }=await import('./worker.mjs');
  for(const [first,again,ready,n,stopped] of [
    ['unverified','ok',true,2],['stale','ok',true,2],['stale','stale',false,2],
    ['quota_reserve','ok',false,1],['ok','quota_reserve',true,1],['unverified','quota_reserve',false,2],
    ['adapter_missing','ok',false,1],['ok','ok',false,1,true]
  ]) {
    let calls=0;
    const result=await initiativeReserve('astra',()=>!(stopped && calls>0),async agent=>{
      assert.equal(agent,'terra');
      const reason=calls++?again:first;
      return {ready:reason==='ok',reason};
    });
    assert.equal(result.ready,ready,first+'/'+again);
    assert.equal(calls,n);
  }
  let active=true;
  const cancelled=await initiativeReserve('terra',()=>active,async()=>{
    assert.ok(active); active=false; return {ready:false,reason:'unverified'};
  });
  assert.equal(cancelled.ready,false);
  const names=[];
  const glm=await initiativeReserve('glm',()=>true,async agent=>{
    names.push(agent); return {ready:false,reason:'quota_reserve'};
  });
  assert.equal(glm.ready,false);
  assert.deepEqual(names,[]);
});

for (const stage of ['correction','review']) test('one useful notice after a reserve refusal during '+stage,isolated,async t=>{
  let checks=0;
  const {last,messages,seen,developers,f}=await exerciseIdea(t,{found:'boundary',reserve:async()=>++checks<(stage==='review'?2:1)});
  assert.equal(last.state,'blocked');
  assert.equal(seen.length,0);
  assert.equal(developers.length,stage==='review'?2:1);
  assert.equal(messages.length,1);
  assert.match(messages[0],/резерв подписки/i);
  assert.match(messages[0],stage==='review'?/ревью/i:/расхождение/i);
  assert.match(messages[0],/Ветка не изменена/);
  assert.doesNotMatch(messages[0],/Ревью пройдено|Исправление проверено|extra-boundary|Пройдено тестов/);
  assert.equal(f.db.prepare('select count(*) n from local_refusals').get().n,0);
  assert.equal(idleStatus(f.db,'owner').history[0].reason,last.result);
});

test('a source improvement can only use unchanged tests',isolated,async t=>{
  const {last,messages}=await exerciseIdea(t,{changeSource:true,after:null});
  assert.equal(last.state,'review',last.result);assert.match(messages[0],/Пройдено тестов · 1\nРевью пройдено/);
  assert.equal(JSON.parse(last.edit).passedCount,1);
  assert.equal(JSON.parse(last.edit).localCommit,undefined);
});
for (const [label,opts] of [
  ['simultaneous production and test change',{changeSource:true}],
  ['test removal',{after:"import test from 'node:test';\ntest('only',()=>{});\n"}],
  ['skipped new test',{after:"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {accepts} from './api.mjs';\ntest('first',()=>assert.ok(accepts(3)));\ntest.skip('ignored',()=>{});\n"}],
  ['rejected review',{approve:false}]
]) test('no successful report on '+label,isolated,async t=>{
  const {last,seen,messages}=await exerciseIdea(t,opts);
  assert.equal(last.state,'failed',last.result);
  assert.equal(seen.length,opts.approve===false?1:0);
  if (opts.approve===false) assert.match(messages[0],/Ревью отклонило правку/);
  assert.equal(messages.length,1);assert.doesNotMatch(messages[0],/Проверено локально|Тесты и ревью/);
});

test('no-op stays in local history without a successful notification',isolated,async t=>{
  const {last,messages,f}=await exerciseIdea(t,{noop:true});
  assert.equal(last.state,'completed');
  const status=idleStatus(f.db,'owner');
  assert.match(last.result,/Польза правки не подтверждена/);
  assert.equal(status.history[0].text,last.result);
  assert.equal(status.attempts24h,1);
  assert.equal(status.history[0].announced,0);
  assert.equal(status.history[0].delivery,'internal');
  assert.doesNotMatch(last.result,/Добавлена проверка/);
  for (const telegram of [true,false]) {
    const text=formatLocal([status.history[0]],{summary:false,telegram});
    assert.match(text,/^ℹ️/);
    assert.match(text,/Исходных тестов пройдено · 1/);
    assert.doesNotMatch(text,/✅|Добавлена проверка|не потребовалось|Ревью пройдено/);
    if (!telegram) assert.doesNotMatch(text,/\*\*|[`]/);
  }
  assert.deepEqual(messages,[]);
});

test('an idea cannot change a different revision or file set',async t=>{
  const f=fixture(t), row=await analysisReady(f);
  complete(f,row);
  f.db.prepare("UPDATE jobs SET result='IDEA: Добавить тест',revision=?").run('a'.repeat(40));
  await f.tick();
  assert.equal(f.rows().length,1);
});

test('one Codex measurement gates manual and idle Terra work with mandatory Astra review',async t=>{
  const {preflight,launch,draft}=await import('./jobs.mjs');
  const f=fixture(t), row=await analysisReady(f);
  complete(f,row);await f.tick();
  const ticket=f.rows()[1];
  const {snapshot,...args}=JSON.parse(ticket.args);
  const probe=async(id,codex=70,agent='auto')=>{
    const seen=[];
    const result=await preflight(f.db,f.config,{...args,agent},()=>{},undefined,snapshot,'owner',id,
      async (providers,options)=>{
        seen.push([providers,options]);
        return [{source:'codex',state:typeof codex==='string'?codex:'observed',windows:[{remainingPercent:codex}]}];
      });
    assert.deepEqual(seen,[[['codex'],{liveCodex:true}]]);
    return result;
  };
  for (const id of [ticket.id,undefined]) for (const agent of ['terra','auto']) {
    const ok=await probe(id,31,agent);
    assert.ok(ok.ready); assert.equal(ok.agent,'terra'); assert.equal(ok.reviewer,'astra');
    for (const quota of [30,'unknown','stale']) {
      const result=await probe(id,quota,agent);
      assert.equal(result.ready,false); assert.equal(result.reason,'quota');
      assert.deepEqual(result.unavailable.map(u=>u.agent),['terra']);
    }
  }
  assert.equal((await preflight(f.db,f.config,{...args,agent:'glm'},()=>{},assert.fail)).reason,'subscription_required');
  await assert.rejects(launch(f.db,f.config,'owner',{...args,agent:'glm'},()=>{},assert.fail,assert.fail));
  await assert.rejects(launch(f.db,f.config,'owner',args,()=>{},null,async()=>true,undefined,undefined,snapshot,'astra'));
  await assert.rejects(draft(f.db,f.config,'owner',{...args,agent:'astra'}));
  assert.equal(f.db.prepare("select count(*) n from direct_jobs").get().n,0);
});
test('verified results keep the effect, counts and safe status command in both renderers',()=>{
  const text='Тесты 1 → 2. Добавлен тест для 61 минуты. Он проверяет оплату двух начатых часов и помогает обнаружить ошибку округления.';
  for (const telegram of [true,false]) {
    const out=formatLocal([{project:'demo',kind:'REVIEW',testsBefore:1,testsAfter:2,text,ref:'1234abc567'}],{summary:false,telegram});
    assert.ok(out.includes('двух начатых часов') && out.includes('Тесты 1 → 2') && out.includes('Ветка не изменена.'));
    assert.ok(out.length<=280 && out.includes('/atlas status 1234abc567'));
    if(!telegram) assert.doesNotMatch(out,/[\x60*]/);
  }
});

test('initiative titles and counts use worker facts, including old and inconsistent summaries',()=>{
  const base={kind:'REVIEW',project:'demo',text:'Тесты 42 → 99. Проверена передача исходного текста.',ref:'1a2b3c4d5e'};
  for(const telegram of [true,false]) {
    const render=(facts={},summary=false)=>formatLocal([{...base,...facts}],{telegram,summary});
    const addition={testsBefore:2,testsAfter:3};
    for (const summary of [false,true]) {
      const result=render(addition,summary);
      assert.match(result,/Добавлен тест/);assert.match(result,/Тесты 2 → 3/);
      assert.match(result,/Проверена передача исходного текста/);assert.doesNotMatch(result,/42 → 99/);
      if (!telegram) assert.doesNotMatch(result,/[\x60*]/);
    }
    assert.match(render({...addition,testsAfter:6}),/Добавлены тесты/);
    assert.match(render({passedCount:4}),/Правка проверена[\s\S]+Пройдено тестов · 4/);
    assert.doesNotMatch(render({passedCount:4}),/Исправление проверено|ошибка повторилась/);
    for(const facts of [{},{testsBefore:-1,testsAfter:2},{testsBefore:3,testsAfter:3},{testsBefore:2,testsAfter:'4'},
      {...addition,jobState:'discarded'},{...addition,jobState:'merged'}]) {
      assert.doesNotMatch(render(facts),/Добавлен|→|42|99/);
    }
    assert.ok(render({...addition,localCommit:'a'.repeat(40)}).length<=280);
  }
});

test('initiative ranks bounded evidence, preserves RMJ precedence and eventually rotates',async t=>{
  const f=fixture(t), root=f.config.workspace;
  const git=(...args)=>execFileSync('git',args,{cwd:root,env:{...process.env,GIT_AUTHOR_DATE:'2025-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2025-01-01T00:00:00Z'}}).toString().trim();
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','--amend','--no-edit','-q');
  for(const name of ['src/zzz.mjs','src/zzz.test.mjs']) writeFileSync(join(root,name),'// '+name);
  execFileSync('git',['add','src/zzz.mjs','src/zzz.test.mjs'],{cwd:root});
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','recent'],{cwd:root});
  const revision=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
  const api=['src/api.mjs','src/api.test.mjs'], zzz=['src/zzz.mjs','src/zzz.test.mjs'], now=Date.now();
  const scan=(opts={},goal=null)=>readSnapshot('initiative',[root,'main','atlas',goal,new Set(),
    {decisions:[],checks:[],rank:true,now,...opts}],new URL('./idle-initiative.mjs',import.meta.url));
  assert.deepEqual((await scan()).files,zzz);
  assert.deepEqual((await scan({rank:false})).files,api);
  assert.deepEqual((await scan({}, {id:'C1',title:'api',paths:['src/api.mjs']})).files,api);
  const decision=(state,files,extra={})=>({state,files:JSON.stringify(files),...extra});
  assert.deepEqual((await scan({decisions:[decision('discarded',zzz)]})).files,api);
  assert.deepEqual((await scan({decisions:[decision('merged',api)]})).files,api);
  let count=0;
  const checks=passed=>({id:(++count).toString(16).padStart(32,'0'),inputs:JSON.stringify([api[1]]),revision,passed});
  assert.deepEqual((await scan({checks:[checks(0),checks(0),checks(1)]})).files,api);
  // A past success is not a stronger signal than a new reproducible failure.
  const repeated=await scan({decisions:[decision('merged',zzz)],checks:[checks(0),checks(0)]});
  assert.deepEqual(repeated.files,api);
  assert.equal(repeated.repeated,true);
  for (const rank of [false,true]) for (const state of ['discarded','merged']) {
    const decided=decision(state,zzz,{revision});
    const card={id:'alias',title:'zzz',paths:[zzz[0]]};
    assert.equal(await scan({decisions:[decided],rank},card),undefined);
    assert.deepEqual((await scan({decisions:[{...decided,revision:'a'.repeat(40)}],rank},card)).files,zzz);
    const single=decision(state,[zzz[0]],{revision,test:zzz[1]});
    assert.equal(await scan({decisions:[single],rank},card),undefined);
  }
  assert.deepEqual((await scan({checks:[checks(1),checks(0),checks(0)]})).files,zzz);
  assert.deepEqual((await scan({checks:[{...checks(0),revision:'a'.repeat(40)},checks(0)]})).files,zzz);
});

test('a change with no matching recent test gets priority only on the evidence pass',async t=>{
  const f=fixture(t), root=f.config.workspace;
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org',...args],{cwd:root,encoding:'utf8'}).trim();
  const pair=name=>['src/'+name+'.mjs','src/'+name+'.test.mjs'];
  for (const name of ['aaa','gap','tests']) for (const path of pair(name)) writeFileSync(join(root,path),'// before');
  git('add','src');
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','base'],
    {cwd:root,env:{...process.env,GIT_AUTHOR_DATE:'2024-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2024-01-01T00:00:00Z'}});
  for (const path of [...pair('aaa'),pair('gap')[0],pair('tests')[1]]) writeFileSync(join(root,path),'// changed '+path);
  git('add','src');git('commit','-qm','changed source or tests');
  const revision=git('rev-parse','HEAD');
  const scan=(opts={},goal=null)=>readSnapshot('initiative',[root,'main','atlas',goal,new Set(),
    {rank:true,...opts}],new URL('./idle-initiative.mjs',import.meta.url));
  assert.deepEqual((await scan()).files,pair('gap'));
  assert.deepEqual((await scan({rank:false})).files,pair('aaa'));
  assert.deepEqual((await scan({},{id:'A1',title:'aaa',paths:[pair('aaa')[0]]})).files,pair('aaa'));
  const failed={id:'a'.repeat(32),inputs:JSON.stringify([pair('tests')[1]]),revision,passed:0};
  assert.deepEqual((await scan({checks:[failed,failed]})).files,pair('gap'));
  assert.deepEqual((await scan({checks:[failed,{...failed,id:'b'.repeat(32)}]})).files,pair('tests'));
  assert.deepEqual((await scan({checks:[{...failed,passed:1},failed,failed]})).files,pair('gap'));
});

test('initiative feedback is confined to the same owner, project and scope',async t=>{
  const f=fixture(t), root=f.config.workspace, db=f.db;
  const git=(...args)=>execFileSync('git',args,{cwd:root,env:{...process.env,GIT_AUTHOR_DATE:'2025-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2025-01-01T00:00:00Z'}});
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','--amend','--no-edit','-q');
  for(const name of ['src/zzz.mjs','src/zzz.test.mjs']) writeFileSync(join(root,name),'// '+name);
  execFileSync('git',['add','src/zzz.mjs','src/zzz.test.mjs'],{cwd:root});
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','recent'],{cwd:root});
  await f.tick();
  f.advance();
  const path=JSON.stringify(['src/zzz.mjs','src/zzz.test.mjs']);
  const add=(id,owner,project,scope)=>{
    db.prepare("INSERT INTO jobs(id,owner,project,state,files,updated) VALUES(?,?,?,'discarded',?,?)").run('j-'+id,owner,project,path,Date.now());
    db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,job) VALUES(?,?,?,'{}','done','recorded',?)").run(id,owner,scope,'j-'+id);
    db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES(?,?,?,'REVIEW','fixture',?)").run(id,owner,project,Date.now());
  };
  const scope=JSON.stringify([f.config.workspace,f.config.projects.atlas]);
  add('other-owner','other','atlas',scope);
  add('other-project','owner','beta',scope);
  add('other-scope','owner','atlas','other-scope');
  f.advance();
  await f.tick();
  const args=JSON.parse(f.rows().find(r=>r.phase==='ready').args);
  assert.deepEqual(args.files,['src/zzz.mjs','src/zzz.test.mjs']);
});

test('test failure ranking reads only matching owner, project and revision',async t=>{
  const f=fixture(t), root=f.config.workspace, db=f.db;
  const git=(...args)=>execFileSync('git',args,{cwd:root,env:{...process.env,GIT_AUTHOR_DATE:'2025-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2025-01-01T00:00:00Z'}});
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','--amend','--no-edit','-q');
  for(const name of ['src/zzz.mjs','src/zzz.test.mjs']) writeFileSync(join(root,name),'// '+name);
  execFileSync('git',['add','src/zzz.mjs','src/zzz.test.mjs'],{cwd:root});
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','recent'],{cwd:root});
  const revision=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
  await f.tick();
  f.advance();
  db.exec(`CREATE TABLE IF NOT EXISTS assignment_progress(id TEXT PRIMARY KEY,owner TEXT,created INTEGER);
    CREATE TABLE IF NOT EXISTS assignment_test_receipts(id TEXT PRIMARY KEY,assignment TEXT,kind TEXT,project TEXT,inputs TEXT,revision TEXT,passed INTEGER);`);
  const a=db.prepare('INSERT INTO assignment_progress(id,owner,created) VALUES(?,?,?)');
  a.run('own','owner',Date.now()); a.run('foreign','other',Date.now());
  const receipt=db.prepare("INSERT INTO assignment_test_receipts(id,assignment,kind,project,inputs,revision,passed) VALUES(?,?,'hostTests',?,?,?,?)");
  const input=JSON.stringify(['src/api.test.mjs']);
  receipt.run('1'.repeat(32),'own','atlas',input,revision,0); receipt.run('2'.repeat(32),'own','atlas',input,revision,0);
  receipt.run('3'.repeat(32),'foreign','atlas',input,revision,1); receipt.run('4'.repeat(32),'own','other-project',input,revision,1);
  receipt.run('5'.repeat(32),'own','atlas',input,'a'.repeat(40),1);
  await f.tick();
  const args=JSON.parse(f.rows().find(r=>r.phase==='ready').args);
  assert.deepEqual(args.files,['src/api.mjs','src/api.test.mjs']);
  assert.match(args.task,/дважды завершилась ошибкой/);
  assert.doesNotMatch(args.task,/foreign|other-project|src\/api/);
});

test('legacy test evidence schema falls back to normal discovery',async t=>{
  const f=fixture(t);
  f.db.exec('CREATE TABLE IF NOT EXISTS assignment_progress(id TEXT PRIMARY KEY,owner TEXT,created INTEGER); CREATE TABLE IF NOT EXISTS assignment_test_receipts(id TEXT PRIMARY KEY,assignment TEXT)');
  await f.tick(); f.advance(); await f.tick();
  assert.equal(f.rows().filter(row=>row.phase==='ready').length,1);
});

test('one project alternates scored and neutral selection across real attempts',async t=>{
  const f=fixture(t), root=f.config.workspace, db=f.db;
  const git=(...args)=>execFileSync('git',args,{cwd:root,env:{...process.env,GIT_AUTHOR_DATE:'2025-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2025-01-01T00:00:00Z'}});
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','--amend','--no-edit','-q');
  for(const name of ['src/zzz.mjs','src/zzz.test.mjs']) writeFileSync(join(root,name),'// '+name);
  execFileSync('git',['add','src/zzz.mjs','src/zzz.test.mjs'],{cwd:root});
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','recent'],{cwd:root});
  await f.tick(); f.advance(); await f.tick();
  const first=f.rows().find(r=>r.phase==='ready');
  assert.deepEqual(JSON.parse(first.args).files,['src/zzz.mjs','src/zzz.test.mjs']);
  db.prepare("UPDATE local_work SET phase='done',delivery='recorded' WHERE id=?").run(first.id);
  for(let i=0;i<6;i++) f.advance();
  await f.tick();
  assert.deepEqual(JSON.parse(f.rows().find(r=>r.phase==='ready').args).files,['src/api.mjs','src/api.test.mjs']);
});

test('neutral rotation gets past repeatedly unsafe candidates without raising the scan bound',async t=>{
  const f=fixture(t),root=f.config.workspace;
  for(const name of ['a','b','c','d','zzz']) {
    writeFileSync(join(root,'src',name+'.mjs'),'// source '+name);
    writeFileSync(join(root,'src',name+'.test.mjs'),'// test '+name);
  }
  execFileSync('git',['add','src'],{cwd:root});
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','pairs'],{cwd:root});
  for(const name of ['a','api','b','c','d']) writeFileSync(join(root,'src',name+'.mjs'),'// dirty');
  const scan=offset=>readSnapshot('initiative',[root,'main','atlas',null,new Set(),
    {decisions:[],checks:[],rank:false,offset}],new URL('./idle-initiative.mjs',import.meta.url));
  assert.equal(await scan(0),undefined);
  assert.deepEqual((await scan(5)).files,['src/zzz.mjs','src/zzz.test.mjs']);
});

test('discovery avoids test dependencies that would block development before paying for analysis',async t=>{
  const f=fixture(t),root=f.config.workspace;
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  const commit=()=>{git('add','src');git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','options');};
  writeFileSync(join(root,'src/api.test.mjs'),"const path='../road-map-journal-p7.2';");
  writeFileSync(join(root,'src/server.py'),'def fetch(): return 42');
  writeFileSync(join(root,'src/test_server.py'),'import pytest\n');
  commit();
  const scan=(opts={},goal=null)=>readSnapshot('initiative',[root,'main','atlas',goal,new Set(),
    {rank:true,...opts}],new URL('./idle-initiative.mjs',import.meta.url));
  assert.equal(await scan(),undefined);
  assert.equal(await scan({rank:false}),undefined);
  assert.equal((await scan({ideasOnly:true})).files[0],'src/api.mjs');
  writeFileSync(join(root,'src/zzz.mjs'),'export const answer=42;');
  writeFileSync(join(root,'src/zzz.test.mjs'),"import test from 'node:test';");
  commit();
  assert.equal(await scan({}, {id:'C22',title:'api',paths:['src/api.mjs']}),undefined);
  await f.tick();f.advance();await f.tick();
  assert.equal(f.rows().length,1);
  assert.deepEqual(JSON.parse(f.rows()[0].args).files,['src/zzz.mjs','src/zzz.test.mjs']);
  assert.equal(f.probes(),0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM idle_attempts').get().n,1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM idle_history').get().n,0);
});

test('an ideas-only owner can still request analysis when automatic development is unsuitable',async t=>{
  const f=fixture(t),root=f.config.workspace;
  writeFileSync(join(root,'src/api.test.mjs'),"const path='../road-map-journal-p7.2';");
  execFileSync('git',['add','src'],{cwd:root});
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','dep'],{cwd:root});
  f.control({action:'localPreference',task:'ideas'});
  const row=await analysisReady(f);
  assert.equal(JSON.parse(row.args).mode,'analysis');
});

test('ranked discovery prefers fitting pairs without rejecting a valid multibyte file',async t=>{
  const f=fixture(t),root=f.config.workspace;
  for(const name of ['a','aa','aaa','ab','zzz']) {
    writeFileSync(join(root,'src',name+'.mjs'),'// '+(name==='zzz'?'ok':'a'.repeat(39998)));
    writeFileSync(join(root,'src',name+'.test.mjs'),'// test '+name);
  }
  writeFileSync(join(root,'src/api.mjs'),'// '+'ы'.repeat(20700));
  execFileSync('git',['add','src'],{cwd:root});
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','sizes'],{cwd:root});
  const scan=(goal=null)=>readSnapshot('initiative',[root,'main','atlas',goal,new Set(),{rank:true}],new URL('./idle-initiative.mjs',import.meta.url));
  assert.equal((await scan()).files[0],'src/zzz.mjs');
  assert.equal((await scan({id:'C1',title:'api',paths:['src/api.mjs']})).files[0],'src/api.mjs');
});

test('legacy empty proposals appear as inconclusive on request and never get replayed',t=>{
  const f=fixture(t),db=f.db;
  const args=JSON.stringify({mode:'develop',project:'atlas'});
  const old='Изменений не потребовалось.';
  db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery) VALUES('past','owner','scope',?,'done','internal')").run(args);
  db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES('past','owner','atlas','NO_CHANGE',?,?)").run(old,Date.now());
  const item=idleStatus(db,'owner').history[0];
  assert.equal(item.text,'Проверенной правки нет.');
  assert.equal(item.delivery,'internal');
  assert.equal(digest(db,'owner',true),null);
  assert.equal(db.prepare("SELECT text FROM idle_history WHERE id='past'").get().text,old);
  assert.deepEqual(idleStatus(db,'other').history,[]);
});

test('analysis gives priority to evidence available in the isolated test runner',async t=>{
  const f=fixture(t), row=await analysisReady(f);
  const {task}=JSON.parse(row.args);
  assert.match(task,/Linux.*без сети/);
  assert.match(task,/FIX.*вход.*ожидаем/);
  assert.match(task,/IDEA.*границ/);
  assert.match(task,/условие в исходнике.*границы/);
  assert.match(task,/старые тесты.*новый.*ошибк/);
  assert.match(task,/уже проверено.*SKIP/);
  assert.doesNotMatch(task,/RESEARCH/);
  assert.match(task,/недоверенн/);
  assert.ok(task.length<=1000);
  assert.equal(f.rows().length,1);
});

test('live initiative status follows the same owner, access and queue without showing the proposal',async t=>{
  const f=fixture(t), {config,db}=f, row=await analysisReady(f);
  const current=()=>f.control({action:'localStatus'}).initiative.current;
  assert.deepEqual(current(),{project:'atlas',stage:'queued'});
  db.exec("UPDATE local_work SET phase='claim'");
  assert.equal(current().stage,'starting');
  complete(f,row);
  db.exec("UPDATE jobs SET state='running'");
  assert.deepEqual(current(),{project:'atlas',stage:'analysis'});
  db.exec("UPDATE local_work SET args=json_set(args,'$.mode','develop')");
  db.exec("INSERT INTO calls(owner,job,role) VALUES('someone','analysis-job','review')");
  assert.equal(current().stage,'checking');
  db.exec("INSERT INTO calls(owner,job,role) VALUES('owner','analysis-job','review')");
  assert.deepEqual(current(),{project:'atlas',stage:'review'});
  assert.equal(idleStatus(db,'someone',config).current,undefined);
  assert.equal(idleStatus(db,'owner',{...config,fullAccess:false}).current,undefined);
  assert.equal(idleStatus(db,'owner',{...config,workspace:'/other'}).current,undefined);
  config.reviewedProjects.clear();
  assert.equal(current(),undefined);
  config.reviewedProjects.add('atlas');
  f.control({action:'localPreference',task:'ideas'});
  assert.equal(current(),undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM idle_attempts").get().n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM idle_history").get().n,0);
});

function manualProject(config) {
  const docs=join(config.workspace,'manual');
  mkdirSync(docs);
  const git=(...args)=>execFileSync('git',args,{cwd:docs});
  git('init','-q','-b','main');
  writeFileSync(join(docs,'guide.html'),'<p>Local example</p>');
  git('add','guide.html');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','docs');
  return docs;
}

test('a full empty scan resumes with the next four projects after a restart',async t=>{
  const f=fixture(t), {config,db}=f;
  // Simulate the attempt log from an earlier installation.
  db.exec('DROP TABLE idle_attempts; CREATE TABLE idle_attempts(owner TEXT NOT NULL, at INTEGER NOT NULL);');
  const docs={...config.projects.atlas,root:manualProject(config)};
  for(let i=1;i<=7;i++){
    config.projects['app'+i]=docs;
    config.reviewedProjects.add('app'+i);
  }
  await f.tick(); f.advance(); await f.tick();
  assert.equal(f.rows().length,0);
  assert.equal(f.probes(),0);
  assert.equal(db.prepare('SELECT count(*) n FROM idle_attempts').get().n,1);
  const reopened=openJobs(join(config.workspace,'state'));
  try {
    const status=()=>idleStatus(reopened,'owner',config);
    assert.deepEqual(status().emptyScan,{at:Date.now(),projects:4});
    assert.equal(status().history.length,0);
    assert.equal(idleStatus(reopened,'someone',config).emptyScan,undefined);
    assert.equal(digest(reopened,'owner',true),null);
    const seen=new Set(),scan=()=>discover(reopened,config,'owner',name=>seen.add(name),localScope,{selectCard:async()=>null});
    for(let i=0;i<5;i++) f.advance();
    await scan();
    assert.equal(seen.size,0);
    f.advance();
    await scan();
    assert.deepEqual([...seen],['app5','app6','app7','atlas']);
    assert.equal(f.rows().length,1);
    assert.equal(JSON.parse(f.rows()[0].args).project,'atlas');
    assert.equal(db.prepare('SELECT count(*) n FROM idle_attempts').get().n,2);
    assert.equal(status().emptyScan,undefined);
  } finally {reopened.close();}
});

test('a permission change during an empty read is not a clean scan or a model launch',async t=>{
  const f=fixture(t), {config,db}=f;
  config.projects.atlas.root=manualProject(config);
  await f.tick(); f.advance();
  let checked=0;
  await discover(db,config,'owner',()=>{
    if (++checked>1) throw Error('revoked');
  },localScope,{selectCard:async()=>null});
  assert.equal(checked,2);
  assert.equal(idleStatus(db,'owner',config).emptyScan,undefined);
  assert.equal(f.rows().length,0);
  assert.equal(f.probes(),0);
});

test('an RMJ priority visit cannot skip unseen projects even when its card does not match',async t=>{
  const f=fixture(t), {config,db}=f;
  for (const project of ['beta','gamma','omega']) {
    config.projects[project]=config.projects.atlas;
    config.reviewedProjects.add(project);
  }
  await f.tick();f.advance();
  const scan=card=>discover(db,config,'owner',()=>{},localScope,{selectCard:async()=>card});
  for (const card of [{project:'omega',id:'Q1',title:'Проверить API'},
                      {project:'omega',id:'Q2',title:'Проверить платежи'},null]) {
    await scan(card);
    db.prepare("UPDATE local_work SET phase='done',delivery='recorded' WHERE phase='ready'").run();
    for(let i=0;i<6;i++) f.advance();
  }
  assert.deepEqual(f.rows().map(r=>JSON.parse(r.args).project),['omega','atlas','beta']);
});

test('a late project scan cannot overwrite a newer turn or enqueue stale work',async t=>{
  const f=fixture(t), {config,db}=f;
  await f.tick();f.advance();
  await discover(db,config,'owner',()=>{},localScope,{selectCard:async()=>{
    db.prepare("UPDATE idle_timing SET attempt=?,cursor=12 WHERE owner='owner'").run(Date.now()+10800000);
    return null;
  }});
  assert.equal(db.prepare("SELECT cursor FROM idle_timing WHERE owner='owner'").get().cursor,12);
  assert.equal(f.rows().length,0);
  assert.equal(db.prepare('SELECT count(*) n FROM idle_pairs').get().n,0);
});

test('automatic discovery skips an unpaired document and reaches a testable project in the same window',async t=>{
  const f=fixture(t), {config,db}=f;
  const docs=manualProject(config);
  config.projects.alpha={...config.projects.atlas,root:docs};
  config.reviewedProjects.add('alpha');
  const scan=ideasOnly=>readSnapshot('initiative',[docs,'main','alpha',null,new Set(),{ideasOnly}],new URL('./idle-initiative.mjs',import.meta.url));
  assert.deepEqual((await scan(true)).files,['guide.html']);
  await f.tick(); f.advance(); await f.tick();
  assert.equal(f.rows().length,1);
  const work=JSON.parse(f.rows()[0].args);
  assert.equal(work.project,'atlas');
  assert.deepEqual(work.files,['src/api.mjs','src/api.test.mjs']);
  assert.equal(db.prepare('SELECT count(*) n FROM idle_attempts').get().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM idle_pairs').get().n,1);
  assert.equal(await scan(false),undefined);
});

test('unsupported analysis stays in history across a restart, a quiet digest and both transports',async t=>{
  const f=fixture(t), {db,config}=f;
  const check=()=>{}, scope=()=>localScope(config,'atlas');
  for(const kind of ['FIX','IDEA','RESEARCH']){
    const args=JSON.stringify({mode:'analysis',project:'atlas',files:['guide.html'],task:kind});
    db.prepare("INSERT INTO jobs(id,owner,project,state,result,updated) VALUES(?,'owner','atlas','completed',?,?)")
      .run(kind,kind+': Есть предположение без проверки.',Date.now());
    db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,job) VALUES(?,'owner',?,?,'done','idle',?)").run(kind,scope(),args,kind);
  }
  assert.deepEqual(collectIdle(db,config,'owner',check,scope),[]);
  assert.equal(f.rows().length,3);
  assert.ok(f.rows().every(r=>r.delivery==='internal'));
  assert.equal(idleStatus(db,'owner',config).history.length,3);
  // A pre-upgrade record may still be waiting for immediate or delayed delivery.
  db.prepare("UPDATE local_work SET delivery='recorded'").run();
  const next=openJobs(join(config.workspace,'state'));t.after(()=>next.close());
  for(let i=0;i<13;i++)f.advance();
  let sent=0;
  for(const channel of ['telegram','vk'])
    await notifyIdleResults(next,config,'owner',['FIX','IDEA','RESEARCH'],check,scope,channel,async()=>{sent++;return 'receipt';});
  assert.equal(sent,0);
  assert.equal(digest(next,'owner',false),null);
  assert.equal(digest(next,'owner',true),null);
  assert.equal(next.prepare('SELECT sum(announced) n FROM idle_history').get().n,0);
  // A real controller diagnostic remains deliverable beside the old model notes.
  const diagnostic=JSON.stringify({project:'',mode:'diagnostic'});
  next.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery) VALUES('probe','owner','environment',?,'done','recorded')").run(diagnostic);
  next.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES('probe','owner','','RESEARCH','Диагностика выполнена.',?)").run(Date.now());
  assert.deepEqual(digest(next,'owner',true).ids,['probe']);
  await notifyIdleResults(next,config,'owner',['probe'],check,scope,'vk',async text=>{
    assert.match(text,/Диагностика выполнена/);sent++;return 'receipt';
  });
  assert.equal(sent,1);
  assert.equal(digest(next,'owner',true),null);
});

test('switching from ideas to automatic work never promotes a pending suggestion to development',async t=>{
  const f=fixture(t);
  f.control({action:'localPreference',task:'ideas'});
  const row=await analysisReady(f);
  complete(f,row);
  f.control({action:'localPreference',task:'all'});
  await f.tick();
  assert.equal(f.rows().length,1);
  assert.equal(f.rows()[0].delivery,'internal');
  assert.equal(digest(f.db,'owner',true),null);
});

test('an unfinished draft is identified only for the same failed check and never exposed or retried',async t=>{
  const {weekSummary}=await import('./idle-initiative.mjs');
  const f=fixture(t), {db,config}=f;
  const row=await analysisReady(f);
  complete(f,row);
  const args={...JSON.parse(row.args),mode:'develop'};
  db.prepare("UPDATE local_work SET args=?,phase='done',delivery='idle' WHERE id=?").run(JSON.stringify(args),row.id);
  db.prepare("UPDATE jobs SET state='failed',edit=?,result='PRIVATE'").run(JSON.stringify({candidate:'PRIVATE'}));
  collectIdle(db,config,'owner',()=>{},localScope);
  const check=(code,part)=>{
    const before=db.prepare('SELECT total_changes() n').get().n;
    const {week,history}=idleStatus(db,'owner',config);
    assert.deepEqual(week.causes,{[code]:1});
    assert.equal(week.stopped,1);
    assert.equal(week.ready,0);
    const text=weekSummary(week);
    assert.match(text,part);
    assert.doesNotMatch(text+JSON.stringify(history),/PRIVATE|%/);
    assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
    assert.equal(f.rows().length,1);
    return history[0].reason;
  };
  assert.match(check('draft',/черновик/i),/черновик/i);
  db.exec("UPDATE local_work SET reason='Проверка не завершена. Ветка не изменена.'");
  assert.match(check('draft',/черновик/i),/черновик/i);
  db.exec("UPDATE jobs SET revision='other'");
  assert.doesNotMatch(check('stopped',/причина не установлена/i),/черновик/i);
  db.prepare('UPDATE jobs SET revision=?,edit=?').run(args.snapshot,'{');
  check('stopped',/причина не установлена/i);
  db.prepare('UPDATE jobs SET edit=?').run(JSON.stringify({candidate:'PRIVATE',checkFailure:'timeout'}));
  check('check',/сбой проверки/i);
  db.exec("UPDATE local_work SET reason='Ревью отклонило правку. Ветка не изменена.'");
  check('rejected',/ревью отклонило/i);
  db.exec("UPDATE local_work SET reason='Не удалось подтвердить ответ ревьюера. Правка сохранена локально.'");
  check('review',/ответ ревьюера/i);
});

test('equally useful checks prefer less input without changing the rotation or overriding two failures',async t=>{
  const f=fixture(t), root=f.config.workspace;
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org',...args],{cwd:root,encoding:'utf8'}).trim();
  const pair=name=>['src/'+name+'.mjs','src/'+name+'.test.mjs'];
  for(const path of pair('aaa')) writeFileSync(join(root,path),'// '+'aaa'.repeat(3000));
  git('add','src');git('commit','-qm','two comparable changes');
  const revision=git('rev-parse','HEAD');
  const scan=(rank,checks=[])=>readSnapshot('initiative',[root,'main','atlas',null,new Set(),
    {rank,checks}],new URL('./idle-initiative.mjs',import.meta.url));
  assert.deepEqual((await scan(true)).files,pair('api'));
  assert.deepEqual((await scan(false)).files,pair('aaa'));
  const failed=['a','b'].map(n=>({id:n.repeat(32),inputs:JSON.stringify([pair('aaa')[1]]),revision,passed:0}));
  assert.deepEqual((await scan(true,failed)).files,pair('aaa'));
});

test('natural checks measure the newest ten or the next ten after a boundary, without inventing costs',async t=>{
  const {weekSummary}=await import('./idle-initiative.mjs');
  const {db,config}=fixture(t);
  const scope=localScope(config,'atlas'), after=Date.now()-12*86400000;
  const read=(options={})=>idleStatus(db,'owner',config,{sample:true,...options});
  const sample=(options)=>read(options).sample;
  const write=(n,kind='SKIP',other={})=>{
    const ref=String(n).padStart(10,'0');
    const mode=kind==='REVIEW'?'develop':'analysis', files=['src.mjs','src.test.mjs'];
    const snapshot=(other.rev??ref).padStart(40,'0');
    const at=other.at??after+n*86400000;
    const args=JSON.stringify({mode,snapshot,files,project:'atlas',task:'NEVER_SHOW'+n});
    db.prepare("INSERT INTO jobs(id,ref,owner,project,state,revision,files,updated) VALUES(?,?,'owner','atlas',?,?,?,?)")
      .run(ref,ref,mode==='develop'?'review':'completed',snapshot,JSON.stringify(files),at);
    db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,job,analysis_id) VALUES(?,'owner',?,?,'done','recorded',?,?)")
      .run(ref,other.scope??scope,args,ref,other.analysisId??null);
    db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES(?,'owner','atlas',?,'Предложение',?)")
      .run(ref,kind,at);
    return ref;
  };
  const measure=(ref,rate,who='owner')=>db.prepare("INSERT INTO calls(owner,job,started,duration,input,output,harness,low,high) VALUES(?,?,?,?,10,4,?,?,?)")
    .run(who,ref,after,12,rate?'dsh':'codex',rate??null,rate?rate*2:null);
  assert.equal(sample().total,0);
  const start=write(0);
  assert.equal(sample({after}).total,0);
  const first=write(1,'BLOCKED');
  assert.equal(sample({after}).total,1);
  assert.equal(sample({after}).stopped,1);
  assert.equal(sample({after}).usage.usdMin,null);
  for(let n=2;n<=9;n++)write(n,'SKIP');
  const parent=write(999,'IDEA',{at:after+9*86400000,rev:'0000000009'});
  const result=write(10,'REVIEW',{analysisId:parent,rev:'0000000009'});
  measure(result,.01);measure(parent);measure(result,1,'other');measure(start,10);
  const ten=sample({after});
  assert.equal(ten.total,10);assert.equal(ten.ready,1);assert.equal(ten.measured,10);
  assert.equal(ten.repeated,1);assert.equal(ten.usage.calls,2);
  assert.equal(ten.usage.tokens,28);assert.equal(ten.usage.usdMin,.01);assert.equal(ten.usage.usdMax,.02);
  assert.equal(ten.usage.priced,1);assert.equal(ten.usage.covered,1);
  const last=write(11);
  const revoked=write(12,'BLOCKED',{scope:'revoked'});
  measure(revoked,20);measure(last);
  write(13,'REVIEW',{at:Date.now()+86400000});
  const changes=()=>db.prepare('SELECT total_changes() n').get().n;
  const before=changes();
  assert.deepEqual(sample({after}),ten);
  const {week,sample:latest}=read();
  assert.equal(latest.total,10);
  assert.equal(latest.stopped,0);
  assert.equal(latest.unchanged,9);
  assert.equal(latest.usage.calls,3);
  assert.equal(latest.usage.covered,2);
  const text=weekSummary(week,{sample:latest});
  assert.match(text,/Последние 10/);
  assert.match(text,/повтор.+1/iu);
  assert.match(text,/0\.010000.*0\.020000/);
  assert.doesNotMatch(text,/NEVER_SHOW|\.mjs|undefined|NaN|%/);
  assert.doesNotMatch(JSON.stringify(ten),/NEVER_SHOW|0000000|\.mjs|workspace|snapshot/);
  assert.equal(changes(),before);
  db.prepare("UPDATE jobs SET state='merged' WHERE id=?").run(result);
  assert.equal(sample().applied,1);
  assert.equal(sample().ready,0);
  config.reviewedProjects.clear();
  assert.equal(sample().total,0);
  assert.equal(sample().usage.calls,0);
  config.reviewedProjects.add('atlas');
  db.exec('ALTER TABLE local_work DROP COLUMN analysis_id');
  const older=changes();
  assert.equal(sample().usage.calls,2);
  assert.equal(changes(),older);
  assert(!db.prepare("SELECT 1 FROM pragma_table_info('local_work') WHERE name='analysis_id'").get());
});

function priorReview(f,{project='atlas',owner='owner',source='src/api.mjs',test='src/api.test.mjs'}={}) {
  f.db.prepare("INSERT INTO jobs(id,owner,project,state,files,edit,revision,updated) VALUES('waiting',?,?,'review',?,?,?,?)")
    .run(owner,project,JSON.stringify([source]),JSON.stringify({tests:[test]}),'1'.repeat(40),Date.now()-86400000);
}

test('open review leaves an independent candidate for the first idle analysis without reserving the blocked pair',async t=>{
  const f=fixture(t),root=f.config.projects.atlas.root;
  for (const ext of ['.mjs','.test.mjs']) writeFileSync(join(root,'src/zip'+ext),'// other '+ext);
  execFileSync('git',['add','src'],{cwd:root});
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','next'],{cwd:root});
  priorReview(f,{test:'src/previous.test.mjs'});
  await f.tick();f.advance();await f.tick();
  assert.deepEqual(f.rows().map(r=>JSON.parse(r.args).files[0]),['src/zip.mjs']);
  assert.equal(f.db.prepare('SELECT count(*) n FROM idle_pairs').get().n,1);
  assert.equal(f.probes(),0);
});

test('open review does not hide a different owner, project or an explicit ideas pass',async t=>{
  for (const options of [{owner:'other'},{project:'second'},{ideas:true}]) {
    const f=fixture(t);priorReview(f,options);
    if (options.ideas) f.control({action:'localPreference',task:'ideas'});
    const row=await analysisReady(f);
    assert.equal(!!JSON.parse(row.args).ideasOnly,!!options.ideas);
  }
});

for (const local of [false,true]) test('open review between analysis and implementation avoids a probe · '+(local?'local':'earlier'),async t=>{
  const f=fixture(t),row=await analysisReady(f);
  complete(f,row);priorReview(f);
  if (local) {
    f.db.prepare("UPDATE jobs SET revision=? WHERE id='waiting'").run(JSON.parse(row.args).snapshot);
    f.db.prepare("INSERT INTO direct_jobs(id,local_only) VALUES('waiting',1)").run();
  }
  await f.tick();f.advance();await f.tick();
  const next=f.rows().at(-1);
  assert.equal(f.probes(),0);
  assert.equal(next.phase,'ready');
  assert.equal(next.analysis_id,row.id);
  assert.match(idleStatus(f.db,'owner',f.config).retry.reason,/на проверке/);
  f.db.prepare("UPDATE jobs SET state='discarded' WHERE id='waiting'").run();
  f.advance();f.advance();await f.tick();
  assert.equal(f.probes(),1);
  assert.equal(f.rows().length,2);
});

test('open review after a Git read leaves neither a claimed pair nor a completed inspection',async t=>{
  const f=fixture(t);
  await f.tick();f.advance();
  let guards=0;
  await discover(f.db,f.config,'owner',()=>{
    if (++guards===2) priorReview(f);
  },localScope,{selectCard:async()=>null});
  assert.equal(f.rows().length,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM idle_pairs').get().n,0);
  assert.equal(idleStatus(f.db,'owner',f.config).emptyScan,undefined);
});

test('open review with damaged metadata cannot stop unrelated discovery',async t=>{
  const f=fixture(t);
  priorReview(f,{source:'src/other.mjs'});
  f.db.prepare("UPDATE jobs SET edit=? WHERE id='waiting'").run('{"tests":"invalid"}');
  await analysisReady(f);
});
