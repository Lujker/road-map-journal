import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { draft, openJobs } from './jobs.mjs';
import { awayControl, awayPhrase, localControl, localSchema, localTick } from './local-run.mjs';
import { awayRun, localPermission, localState, pauseLocal } from './local-lease.mjs';
import * as roadctl from '../../scripts/roadctl.mjs';
import { awayBoard, boardCard, syncRoad } from './journal.mjs';
import { copyHints } from './rmj.mjs';
import { commandControls, isButton } from './notify.mjs';
import { idleStatus, refillAway } from './idle-initiative.mjs';
import { beginProgress } from './assignment.mjs';
import { work, localWorkerAllowed } from './worker.mjs';

function fixture(t, n=1) {
  const dir=mkdtempSync(join(tmpdir(),'atlas-away-'));
  const root=join(dir,'demo'), workspace=join(dir,'workspace'), state=join(dir,'state');
  mkdirSync(root); mkdirSync(workspace);
  const git=(...args)=>execFileSync('git',args,{cwd:root,env:{PATH:'/usr/bin:/bin',HOME:dir,GIT_CONFIG_NOSYSTEM:'1'}}).toString().trim();
  const commit=()=>{ git('add','.');git('-c','user.name=Atlas','-c','user.email=test@localhost','commit','-qm','demo'); };
  git('init','-q','-b','main','--template=');
  for (let i=0;i<n;i++) {
    writeFileSync(join(root,'sum'+i+'.mjs'),'export const sum = (x,y=0) => x + y + '+i+';\n');
    writeFileSync(join(root,'sum'+i+'.test.mjs'),"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {sum} from './sum"+i+".mjs';\ntest('add',()=>assert.equal(sum(2,3),"+(5+i)+"));\n");
  }
  commit();
  const p={root,allowDevelop:true,allowEdits:true,trustedMerge:true,trustedBranch:'main'};
  const config={workspace,directLaunch:true,fullAccess:true,reviewedProjects:new Set(['demo']),projects:{demo:p}};
  let db=openJobs(state);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  localSchema(db);
  const grant=owner=>db.prepare("INSERT OR REPLACE INTO host_pilot(owner,instance,boot,issued,token,scope) VALUES(?,'test','test',?,?,'owner-v1:test')").run(owner,Date.now(),crypto.randomUUID());
  grant('owner');
  const control=(command,owner='owner',channel='telegram')=>awayControl(db,()=>config,owner,command,channel,awayBoard,()=>{});
  const preview=()=>control('away plan demo').actions[0][1];
  const start=()=>control(preview());
  const board=join(workspace,'projects','demo','board');
  const active=()=>awayRun(db,'owner');
  const restart=()=>{db.close(); db=openJobs(state);return db;};
  return {dir,root,config,p,board,git,commit,control,preview,start,grant,active,restart,get db(){return db;}};
}

test('only an exact owner request opens a preview and both channels retain a usable confirmation',t=>{
  for (const text of ['Что такое поработай без меня?', 'добавь режим «поработай без меня»', 'поработай без меня\nнад demo', 'не поработай без меня', 'Поработай без меня и отправь всё', 'Поработай без меня над ../host', 'стоп?'])
    assert.equal(awayPhrase(text),undefined,text);
  assert.equal(awayPhrase('Поработай без меня над проектом demo!'),'away plan demo');
  assert.equal(awayPhrase('Поработай без меня'),'away choose');
  assert.equal(awayPhrase('Статус работы без меня?'),'away');
  assert.equal(awayPhrase('Остановись'),'away stop');
  for (const name of ['«Поработай без меня»','„Поработай без меня“','"поработай без меня"'])
    assert.equal(awayPhrase('Выключи режим '+name+', пожалуйста!'),'away stop');
  assert.equal(awayPhrase('Пожалуйста, поработай без меня над demo.'),'away plan demo');
  for (const text of ['Не останавливай работу без меня','Что значит «Выключи режим поработай без меня»?',
    'Поработай без меня до утра','Поработай без меня, но только час','Заверши работу без меня','Выключи режим доступа'])
    assert.equal(awayPhrase(text),undefined);
  const f=fixture(t);
  const preview=f.control(awayPhrase('Поработай без меня'));
  assert.equal(f.active().state,'pending');
  assert.equal(existsSync(f.board),false);
  assert.equal(localState(f.db,'owner').state,'off');
  assert.match(preview.text,/Создам личную доску/);
  const start=preview.actions[0][1];
  assert.equal(start,f.preview());
  assert.equal(isButton('away start'),false);
  assert.equal(isButton('away plan demo'),false);
  for (const channel of ['telegram','vk']) {
    const buttons=commandControls(channel,preview.actions).channelData[channel].buttons[0];
    assert.equal(buttons.length,2);
    assert.ok(buttons.every(b=>Buffer.byteLength(b.callback_data)<64));
    const text=copyHints(preview,channel).text;
    assert.ok(text.includes(channel==='telegram'?'\x60/atlas '+start+'\x60':'/atlas '+start));
  }
  assert.equal(f.control('away start 0123456789abcdef').actions,undefined);
  assert.equal(f.active().state,'pending');
  f.grant('other');
  assert.match(f.control(start,'other').text,/устарело/);
  assert.match(f.control(start).text,/Работа без меня/);
  f.restart();
  assert.equal(f.active().state,'active');
  assert.equal(localState(f.db,'owner').state,'off');
  assert.equal(f.control(start).actions[1][1],preview.actions[1][1]);
  assert.equal(localControl(f.db,f.config,'owner',{action:'localStatus'}).away.project,'demo');
  f.control(preview.actions[1][1]);
  assert.equal(f.active(),undefined);
  assert.match(f.control(start).text,/устарело/);
  f.start();
  f.control(preview.actions[1][1]);
  assert.equal(f.active().state,'active');
  assert.equal(localState(f.db,'owner').state,'off');
});

test('cancelling a preview never claims a completed run or discloses a previous result',t=>{
  const f=fixture(t);
  const preview=f.control('away choose');
  const stop=preview.actions[1][1];
  assert.match(f.control(stop).text,/не начиналась/);
  assert.match(f.control(stop).text,/уже не активна/);
  assert.equal(f.active(),undefined);
  assert.equal(existsSync(f.board),false);
  assert.equal(f.db.prepare('SELECT count(*) n FROM local_work').get().n,0);
});

test('a missing profile after a confirmed stop cannot undo it or reveal the project',t=>{
  const f=fixture(t);
  f.start();
  let stoppedFirst=false;
  const stopped=awayControl(f.db,()=>{
    stoppedFirst=!f.active();
    throw Error('profile offline');
  },'owner','away stop','telegram',awayBoard,()=>{});
  assert.equal(stoppedFirst,true);
  assert.match(stopped.text,/остановлена/);
  assert.doesNotMatch(stopped.text,/demo|AW\.|Карточек/);
  assert.equal(f.active(),undefined);
});

test('preview is tied to time, project policy, exact scope and grant, no implicit approval',t=>{
  const f=fixture(t);
  const old=f.preview();
  f.db.exec('UPDATE away_runs SET created=created-600001');
  assert.match(f.control(old).text,/устарело/);
  const replacement=f.preview();
  f.grant('owner');
  assert.match(f.control(replacement).text,/устарело/);
  const next=f.preview();
  f.p.trustedBranch='other';
  assert.match(f.control(next).text,/устарело/);
  f.p.trustedBranch='main';
  f.config.reviewedProjects.clear();
  assert.match(f.control('away plan demo').text,/недоступен/);
  f.config.reviewedProjects.add('demo');
  const key=f.preview();
  localControl(f.db,f.config,'owner',{action:'localPreference',task:'ideas'});
  assert.match(f.control(key).text,/устарело/);
  assert.equal(f.active(),undefined);
  assert.equal(existsSync(f.board),false);
});

test('series permission lasts beyond a week only for its own rows and cannot revive after pause',t=>{
  const f=fixture(t);
  f.start();
  const run=f.active();
  const now=Date.now()+10*86400000;
  const row={away:run.id,scope:run.scope,args:'{"project":"demo"}',phase:'bound'};
  assert.ok(localPermission(f.db,'owner',row,now));
  assert.equal(localPermission(f.db,'owner',{...row,scope:''},now),false);
  assert.equal(localPermission(f.db,'owner',{...row,away:undefined},now),false);
  f.db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,job,delivery,away) VALUES('w','owner',?,?,'bound','j','idle',?)").run(row.scope,row.args,run.id);
  const job={id:'j',owner:'owner',project:'demo'};
  assert.ok(localWorkerAllowed(f.db,job,f.config,now,true));
  pauseLocal(f.db,'owner');
  assert.equal(localWorkerAllowed(f.db,job,f.config,now),false);
  assert.equal(f.active(),undefined);
  localControl(f.db,f.config,'owner',{action:'localResume'});
  assert.equal(localPermission(f.db,'owner',row),false);
  assert.equal(f.db.prepare("SELECT phase FROM local_work").get().phase,'done');
});

async function channelProbe() {
  const {default:plugin}=await import('./index.mjs');
  const {default:assert}=await import('node:assert/strict');
  const {readFileSync}=await import('node:fs');
  const {openJobs}=await import('./jobs.mjs');
  const {awayRun}=await import('./local-lease.mjs');
  const {maintain}=await import('./autonomy.mjs');
  const {discoverProjects}=await import('./projects.mjs');
  const {ownerKey}=await import('./rmj.mjs');
  const config=JSON.parse(readFileSync('.openclaw/openclaw.json'));
  const load=()=>discoverProjects(JSON.parse(readFileSync('local.json')));
  const cycle=()=>maintain(load,()=>config,new AbortController().signal);
  let command,buttons;
  const hooks={};
  plugin.register({registerTool(){},on(name,cb){hooks[name]=cb;},
    registerCommand(c){if(c.name==='atlas')command=c;},registerInteractiveHandler(c){buttons=c;},
    runtime:{config:{current:()=>config}}});
  const db=openJobs();
  try {
    for (const channel of ['telegram','vk']) {
      const owner=ownerKey(config,channel,'7');
      const run=()=>awayRun(db,owner);
      const base={channelId:channel,conversationId:'7',senderId:'7',sessionKey:'agent:main:'+channel+':direct:7',messageId:'101'};
      const ask=(content,extra={},ev={})=>hooks.before_dispatch({content,...ev},{...base,...extra});
      const cmd=(args,extra={})=>command.handler({...base,config,isAuthorizedSender:true,assertOwnerCurrent(){},args,...extra});
      assert.equal(await ask('Как работает режим «Поработай без меня»?'),undefined);
      assert.equal(await ask('Стоп'),undefined);
      const plan='Поработай без меня над demo';
      for (const extra of [{isGroup:true},{replyToId:'7'},{isForwarded:true},{conversationId:'8'},{senderId:'9'},{threadId:3}])
        assert.equal(await ask(plan,extra),undefined);
      assert.equal(run(),undefined);
      assert.equal(await ask('Терра, поработай над demo, пока меня нет!',{isForwarded:true}),undefined);
      assert.equal(run(),undefined);
      const preview=await ask('Терра, поработай над demo, пока меня нет!');
      assert.match(preview.text,/Подберу/);
      const data=preview.channelData[channel].buttons[0][0].callback_data;
      const start=data.replace(/^(atlas:|\/atlas )/,'');
      assert.equal(run().state,'pending');
      for (const extra of [{isGroup:true},{assertOwnerCurrent:undefined},{conversationId:'8'},{threadId:3},
        {senderId:'9'},{isForwarded:true},{replyToId:'1'},{assertOwnerCurrent(){throw Error();}}]) {
        await cmd(start,extra);
        assert.equal(run().state,'pending');
      }
      if (channel==='telegram') {
        const replies=[];
        const tap=(chatId)=>buttons.handler({channel,accountId:'default',callbackId:'cb',conversationId:'7',senderId:'7',
          auth:{isAuthorizedSender:true},callback:{payload:start,namespace:'atlas',chatId,messageId:13},
          respond:{reply:async r=>replies.push(r),clearButtons:async()=>{}}});
        await tap('8');
        assert.equal(run().state,'pending');
        await tap('7');
        assert.match(replies[0].text,/Подбираю/);
      } else {
        const reply=await cmd(start);
        assert.match(reply.text,/Подбираю/);
        assert.doesNotMatch(reply.text,/[\x60*]/);
      }
      assert.equal(run().state,'active');
      assert.match((await ask('Статус работы без меня?',{messageId:'102'})).text,/Работа без меня/);
      // Exercise the scheduled owner path with a known exhausted window,
      // including roadctl's normal per-installation import, without a model.
      await cycle();
      const scheduled=await cmd('away');
      assert.match(scheduled.text,/отложено 1/);
      assert.match(scheduled.text,/30%/);
      assert.match(scheduled.text,/МСК/);
      assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,0);
      assert.equal(db.prepare("SELECT count(*) n FROM local_work WHERE away=? AND phase='ready'").get(run().id).n,1);
      const board=()=>readFileSync('workspace/projects/demo/board/BOARD.md','utf8');
      assert.match(board(),/AW\.[a-f0-9]+.* — ready/);
      assert.doesNotMatch(board(),/ — doing/);
      const read=await ask('Что ты успела сделать, пока меня не было?',{messageId:'107'});
      assert.match(read.text,/Завершённых карточек пока нет/);
      assert.equal(await ask('Стоп, я вернулась!',{messageId:'108',isForwarded:true}),undefined);
      assert.equal(run().state,'active');
      const stop=()=>ask('Стоп, я вернулась!',{messageId:'109'});
      assert.match((await stop()).text,/остановлена/);
      await cycle();
      assert.doesNotMatch(board(),/ — (ready|doing)/);
      assert.equal(run(),undefined);
      assert.match((await cmd(start)).text,/устарело/);
      // The same exhausted subscription must not prevent a real hostTests
      // run. Stop after the result and before any scheduled notifications.
      if ((await import('node:fs')).existsSync('/usr/bin/bwrap')) {
        await cmd('away plan suite');
        await cmd('away start '+run().id);
        await cycle();
        assert.equal(db.prepare("SELECT count(*) n FROM host_audit WHERE owner=? AND action='hostTests' AND outcome='ok'").get(owner).n,1);
        assert.equal(db.prepare("SELECT count(*) n FROM host_operation").get().n,0);
        const ended=await ask('Остановись',{messageId:'104'});
        assert.match(ended.text,/без правок 1/);
        await cycle();
        assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,0);
        assert.equal(db.prepare('SELECT count(*) n FROM calls').get().n,0);
      }
      await cmd('away plan demo');
      await cmd('away start '+run().id);
      await stop();
      assert.equal(run().state,'active');
      await cmd('mode trusted');
      assert.equal(run(),undefined);
    }
  } finally { db.close(); }
}

test('direct Telegram and VK previews, callback, replay, stop and downgrade use no model', {skip:process.platform!=='linux'||process.getuid()===0},t=>{
  const {dir,root,config}=fixture(t);
  for (const file of readdirSync(import.meta.dirname)) {
    if (file==='openclaw.plugin.json' || file.endsWith('.mjs') && !file.endsWith('.test.mjs'))
      copyFileSync(join(import.meta.dirname,file),join(dir,file));
  }
  mkdirSync(join(dir,'.openclaw'));
  const account={allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'};
  writeFileSync(join(dir,'.openclaw/openclaw.json'),JSON.stringify({channels:{telegram:account,vk:account},
    commands:{ownerAllowFrom:['telegram:7','vk:7']},tools:{elevated:{enabled:false}}}));
  const suite=join(dir,'suite');
  mkdirSync(suite);
  const git=(...args)=>execFileSync('git',args,{cwd:suite,env:{HOME:dir,PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1'}});
  git('init','-q','-b','main','--template=');
  writeFileSync(join(suite,'flow.test.mjs'),"import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('flow',()=>assert.ok(true));\n");
  git('add','.');git('-c','user.name=Atlas','-c','user.email=test@localhost','commit','-qm','suite');
  writeFileSync(join(dir,'local.json'),JSON.stringify({workspace:config.workspace,directLaunch:true,
    projects:{demo:{root,allowEdits:true,allowDevelop:true},suite:{root:suite,allowEdits:true,allowDevelop:true}}}));
  const store=join(dir,'.local/share/road-map-journal');
  mkdirSync(store,{recursive:true});
  writeFileSync(join(store,'roadctl.mjs'),
    'export * from '+JSON.stringify(import.meta.resolve('../../scripts/roadctl.mjs'))+';\n'+
    "export async function probeProvider(){return {provider:'codex',state:'known',measured_at:new Date().toISOString(),"+
    "windows:[{name:'seven_day',used_percent:95,resets_at:new Date(Date.now()+36*3600000).toISOString()}]}}");
  const node=(...args)=>execFileSync(process.execPath,args,{cwd:dir,env:{HOME:dir,PATH:'/usr/bin:/bin'},stdio:'pipe',timeout:15000});
  for (const channel of ['telegram','vk']) node('host-access.mjs','full-access',channel);
  try { node('--input-type=module','-e','await ('+channelProbe.toString()+')()'); }
  catch(e) { throw Error(e.stderr.toString().slice(-1100)); }
});

function roadFixture(t) {
  const f=fixture(t);
  f.start();
  const run=f.active(), id=crypto.randomUUID();
  const start=Date.now();
  const add=key=>f.db.prepare("INSERT INTO local_work(id,owner,scope,args,away,road,delivery) VALUES(?,'owner',?,?,?,?, 'idle')")
    .run(key,run.scope,JSON.stringify({project:'demo',mode:'analysis',probe:key}),run.id,JSON.stringify({created:start}));
  add(id);
  const file=key=>join(f.board,'cards',boardCard(key)+'-atlas.md');
  const get=key=>f.db.prepare('SELECT road FROM local_work WHERE id=?').get(key).road;
  const revision=f.git('rev-parse','HEAD');
  const update=(patch={},guard=()=>{},key=id)=>syncRoad(f.db,f.config,run,[{id:key,road:get(key),
    source:'sum0.mjs',test:'sum0.test.mjs',revision,...patch}],guard,roadctl);
  const check=()=>{
    const b=roadctl.loadBoard(f.board);
    assert.deepEqual(roadctl.lint(b).filter(x=>x.level==='error'),[]);
    assert.equal(roadctl.generateBoard(b),readFileSync(join(f.board,'BOARD.md'),'utf8'));
    return b.cards;
  };
  return {f,run,id,file,add,update,check,get,start};
}

test('standard RMJ card before work, after interrupted index write and after independent review',async t=>{
  const {f,run,id,file,update,check,get,start}=roadFixture(t);
  await update();
  assert.equal(check()[0].header.status,'ready');
  assert.match(readFileSync(file(id),'utf8'),/sum0\.test\.mjs/);
  const original=readFileSync(file(id),'utf8');
  await update();
  assert.equal(readFileSync(file(id),'utf8'),original);
  let interrupted=false;
  await assert.rejects(update({started:start},()=>{
    if (readFileSync(file(id),'utf8').includes('status: doing')) {
      interrupted=true;
      throw Error('crash');
    }
  }),/crash/);
  assert.ok(interrupted);
  f.restart();
  await update({started:start});
  const doing=check();
  assert.equal(doing.length,1);
  assert.equal(doing[0].header.status,'doing');
  assert.equal(doing[0].header.accepted,undefined);
  await update({outcome:'REVIEW',ref:'1234567890',tests:'Тесты 1 → 2.',finished:start+500});
  const [review]=check();
  assert.equal(review.header.status,'review');
  assert.equal(review.header.owner_acceptance,'required');
  assert.equal(review.header.accepted,undefined);
  assert.equal(review.criteria[0].mark,'x');
  assert.match(review.sections.Handoff,/1234567890/);
  assert.equal(get(id),'closed');
  assert.equal(f.git('status','--porcelain'),'');
  assert.equal(run.board,awayBoard(f.config,'demo'));
});

test('owner edits, substituted cards and foreign controls fail closed before work',async t=>{
  const {f,id,file,update}=roadFixture(t);
  await update();
  const target=file(id);
  const initial=readFileSync(target,'utf8');
  const edited=initial+'\nМоя запись\n';
  writeFileSync(target,edited);
  await assert.rejects(update({started:Date.now()}),/Roadmap changed/);
  assert.equal(readFileSync(target,'utf8'),edited);
  rmSync(target);
  const victim=join(f.dir,'outside');
  writeFileSync(victim,initial);
  symlinkSync(victim,target);
  await assert.rejects(update({started:Date.now()}),/Invalid roadmap file/);
  assert.equal(readFileSync(victim,'utf8'),initial);
  writeFileSync(join(f.board,'mandate.json'),'{}');
  assert.equal(awayBoard(f.config,'demo'),undefined);
});

test('a symlink cannot redirect a new board and versioned custom roadmaps require their own admission',t=>{
  const f=fixture(t);
  symlinkSync(f.root,join(f.config.workspace,'projects'));
  assert.equal(awayBoard(f.config,'demo'),undefined);
  assert.equal(f.control('away plan demo').actions,undefined);
  assert.equal(f.active(),undefined);
  assert.equal(f.git('status','--porcelain'),'');
});

test('a long series fits the native overview without accepting work on behalf of the owner',async t=>{
  const {id,add,update,check,start,f}=roadFixture(t);
  for (let i=0;i<60;i++) {
    const key=i?crypto.randomUUID():id;
    if (i) add(key);
    await update({started:start},undefined,key);
    await update({outcome:'REVIEW',ref:String(i).padStart(10,'0'),finished:start+i+500},undefined,key);
  }
  const cards=check();
  assert.equal(cards.length,60);
  assert.ok(cards.some(c=>c.header.status==='review'));
  assert.ok(cards.some(c=>c.header.status==='parked'));
  assert.ok(cards.every(c=>!c.header.accepted && c.evidence.has('a1')));
  assert.ok(readFileSync(join(f.board,'BOARD.md')).length<=6144);
});

function harness(t,n=4,channel='telegram') {
  const f=fixture(t,n);
  const started=[],reports=[];
  const opts={allowWork:true,channel,memory:2**31,roadctl,budget:async()=>true,
    manage:async(op,id,guard)=>{
      guard();
      assert.equal(op,'start');
      const job=f.db.prepare('SELECT * FROM jobs JOIN direct_jobs USING(id) WHERE id=?').get(id);
      const item=f.db.prepare('SELECT * FROM local_work WHERE job=?').get(id);
      assert.equal(job.local_only,1);
      assert.equal(job.merge_allowed,0);
      assert.equal(item.away,f.active().id);
      const ticket=boardCard(item.analysis_id??item.id);
      const card=roadctl.loadBoard(f.board).cards.find(c=>c.header.id===ticket);
      assert.equal(card.header.status,'doing');
      assert.ok(card.sections.Goal.includes(job.revision));
      started.push(job);
      return {state:'running'};
    }};
  const deliver=async (text,actions)=>{reports.push({text,actions});return channel+':'+reports.length;};
  const tick=(extra={},post=deliver)=>localTick(f.db,f.config,'owner',()=>{},post,{...opts,...extra});
  const run=async (text=JSON.stringify({summary:'Новых оснований нет.',edits:[]}))=>{
    const job=started.at(-1);
    assert.ok(job,'no worker started');
    assert.equal(f.db.prepare('SELECT state FROM jobs WHERE id=?').get(job.id).state,'starting');
    await work(f.db,job.id,f.config.projects,typeof text==='function'?text:async()=>({state:'completed',text}),async()=>true);
    return f.db.prepare('SELECT * FROM jobs WHERE id=?').get(job.id);
  };
  const cards=()=>roadctl.loadBoard(f.board).cards;
  const items=()=>f.db.prepare('SELECT * FROM local_work ORDER BY rowid').all();
  return {f,started,reports,tick,run,cards,items};
}

test('drains multiple batches, stays armed on empty inputs and wakes on new evidence without renewing other work',
  {skip:process.platform!=='linux'||!existsSync('/usr/bin/bwrap')},async t=>{
  const {f,started,reports,tick,run,cards,items}=harness(t,7);
  f.start();
  for (let i=0;i<7;i++) {
    await tick();
    assert.equal(started.length,i+1,'start '+i+' '+JSON.stringify(f.active())+' '+JSON.stringify(items().map(r=>[r.phase,r.reason])));
    assert.equal(cards().length,Math.min(7,3*Math.ceil((i+1)/3)));
    assert.equal(cards().filter(c=>c.header.status==='doing').length,1);
    if (i===1 || i===3) {
      f.restart();
      await tick();
      assert.equal(started.length,i+1);
    }
    const job=await run();
    assert.equal(job.state,'completed',job.result);
    if (i%2===0) f.restart();
  }
  await tick();
  assert.equal(new Set(started.map(j=>j.files)).size,7);
  assert.equal(f.active().state,'active');
  assert.equal(f.active().reason,'empty');
  assert.equal(cards().filter(c=>c.header.status==='parked').length,7);
  assert.ok(cards().every(c=>c.criteria[0].mark==='x' && c.sections.Evidence.includes('Пройдено тестов · 1')));
  assert.equal(items().filter(r=>r.road==='closed').length,7);
  for (let i=0;i<3;i++) await tick();
  assert.equal(started.length,7);
  assert.equal(localState(f.db,'owner').state,'off');
  assert.equal(reports.length,1);
  assert.match(reports[0].text,/без правок · 7/);
  assert.ok(items().every(r=>r.receipt==='telegram:1'));
  assert.equal(f.db.prepare('SELECT count(*) n FROM idle_attempts').get().n,0);
  writeFileSync(join(f.root,'sum0.mjs'),'export const sum = (x,y=0) => x + y;\n');
  f.commit();
  f.db.exec('UPDATE away_runs SET due=0');
  await tick();
  assert.equal(started.length,8,JSON.stringify([f.active().reason,items().length,items().at(-1).phase,items().at(-1).reason]));
  assert.equal(cards().length,8);
  assert.equal(JSON.parse(started.at(-1).files)[0],'sum0.mjs');
  f.control('away stop');
  await tick();
  assert.equal(cards().filter(c=>c.header.status==='doing').length,0);
  assert.equal(f.active(),undefined);
});

test('one project, one series at a time even across channels with the same project access',t=>{
  const f=fixture(t);
  f.start(); f.grant('vk-owner');
  const next=f.control('away plan demo','vk-owner','vk');
  assert.match(f.control(next.actions[0][1],'vk-owner','vk').text,/не состоялся/);
  assert.equal(awayRun(f.db,'vk-owner').state,'pending');
  assert.equal(f.active().state,'active');
});

test('preflight defers a low reserve and rechecks the owner stop before starting',async t=>{
  const {f,started,tick,cards}=harness(t);
  f.start();
  await tick({allowWork:false});
  assert.equal(existsSync(f.board),false);
  await tick({budget:async()=>false});
  assert.equal(started.length,0);
  assert.equal(cards().length,3);
  assert.ok(f.db.prepare("SELECT 1 FROM local_work WHERE phase='ready' AND tries>0 AND next>?").get(Date.now()));
  await tick();
  assert.equal(started.length,0);
  f.db.exec('UPDATE local_work SET next=0');
  await tick({budget:async()=>{f.control('away stop');return true;}});
  await tick();
  assert.equal(started.length,0);
  assert.equal(f.active(),undefined);
  assert.ok(cards().every(c=>c.header.status==='parked'));
  assert.ok(cards().every(c=>!c.header.accepted));
});

test('a direct owner assignment takes priority and an ignored project cannot resume after restart',async t=>{
  const {f,tick,started}=harness(t);
  f.start();
  const key=beginProgress(f.db,'owner',JSON.stringify(['owner','chat','key']),'Проверь проект',undefined,true);
  await tick();
  assert.equal(started.length,0);
  assert.equal(existsSync(f.board),false);
  f.db.prepare("UPDATE assignment_progress SET state='done' WHERE id=?").run(key);
  await tick();
  assert.equal(started.length,1);
  localControl(f.db,f.config,'owner',{action:'localPreference',project:'demo',task:'ignore'});
  f.restart();
  await tick();
  assert.equal(f.active(),undefined);
  assert.equal(localWorkerAllowed(f.db,started[0],f.config),false);
});

const sandboxed={skip:process.platform!=='linux'||!existsSync('/usr/bin/bwrap')};
for (const channel of ['telegram','vk']) test(channel+' · real isolated test and second reviewer share one card and restart-safe delivery',sandboxed,async t=>{
  const {f,started,reports,tick,run,cards,items}=harness(t,1,channel);
  const original="import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {accepts} from './sum0.mjs';\n"+
    "test('positive',()=>assert.ok(accepts(3)));\n";
  const extra="test('boundary',()=>assert.ok(accepts(2)));\n";
  writeFileSync(join(f.root,'sum0.mjs'),'export const accepts=n=>n >= 2;\n');
  writeFileSync(join(f.root,'sum0.test.mjs'),original);
  f.commit();
  const head=f.git('rev-parse','HEAD');
  f.start();
  await tick();
  const review=cards()[0].header.id;
  assert.match(f.control('away').text,/Проверяю код и тесты/);
  f.restart();
  await tick();
  assert.equal(started.length,1);
  assert.equal(reports.length,0);
  assert.equal(items().length,1);
  assert.equal(items()[0].analysis_id,null);
  assert.equal(JSON.parse(items()[0].args).mode,'develop');
  assert.equal(cards().length,1);
  const checked=await run(async (agent,prompt)=>{
    const change=agent===started[0].agent;
    if (change) assert.match(prompt,/All 1 original tests passed/);
    return {state:'completed',text:JSON.stringify(change?
      {summary:'Проверено граничное значение.',edits:[{file:'sum0.test.mjs',before:original,after:original+extra}]}:
      {approve:true,reason:'Граница подтверждена.',proof:['n >= 2','n > 2']})};
  });
  assert.equal(checked.state,'review',checked.result);
  f.restart();
  const silent={allowWork:false,allowPlan:false};
  await tick(silent,null);
  const held=f.control('away','owner',channel).text;
  const waiting=f.control('away log','owner',channel).text;
  for (const text of [held,waiting]) {
    assert.match(text,/Ждёт записи в RMJ/);
    assert.ok(text.includes(review));
    assert.ok(text.includes('/atlas status '+checked.ref));
    assert.doesNotMatch(text,/В очереди|Проверяю код|Нет подтверждённого результата/);
  }
  assert.equal(cards()[0].header.status,'doing');
  assert.equal(started.length,1);
  assert.equal(reports.length,0);
  assert.equal(JSON.parse(f.db.prepare('SELECT edit FROM jobs WHERE id=?').get(checked.id).edit).localCommit,undefined);
  f.restart();
  if (channel==='vk') {
    await tick({},null);
    assert.equal(reports.length,0);
  }
  await tick();
  await tick();
  assert.equal(reports.length,1);
  assert.ok(reports[0].text.includes(checked.ref));
  assert.ok(reports[0].text.includes(review));
  const summary=f.control('away','owner',channel);
  assert.match(summary.text,/На проверку 1/);
  assert.ok(summary.text.includes(review));
  assert.ok(summary.text.includes('/atlas status '+checked.ref));
  assert.match(summary.text,/Новый тест выявил контрольную ошибку/);
  assert.equal(summary.text.split('/atlas status ').length,2);
  if (channel==='vk') assert.doesNotMatch(summary.text+reports[0].text,/[\x60*]/);
  const ordinary=idleStatus(f.db,'owner',f.config,{sample:true});
  assert.equal(ordinary.history.length,0);
  assert.equal(ordinary.week.ready,0);
  const [card]=cards();
  assert.equal(card.header.id,review);
  assert.equal(card.header.status,'review');
  assert.match(card.sections.Evidence,/1 → 2/);
  assert.match(card.sections.Evidence,/выявил контрольную ошибку/);
  assert.ok(card.sections.Handoff.includes(checked.ref));
  assert.equal(items()[0].receipt,channel+':1');
  assert.equal(f.git('rev-parse','HEAD'),head);
  assert.equal(f.git('status','--porcelain'),'');
  assert.equal(f.active().state,'active');
  assert.equal(f.active().reason,'empty');
  const edit=JSON.parse(f.db.prepare('SELECT edit FROM jobs WHERE id=?').get(checked.id).edit);
  assert.equal(edit.addedTests.detected,true);
  assert.notEqual(edit.reviewer,checked.agent);
  assert.ok(edit.localCommit);
  assert.equal(f.git('show',edit.localCommit+':sum0.test.mjs'),(original+extra).trim());
  f.db.prepare("UPDATE idle_history SET text='Do not repeat my untrusted text' WHERE owner='owner'").run();
  const stopped=f.control('away stop','owner',channel);
  assert.match(stopped.text,/остановлена/);
  assert.ok(stopped.text.includes('/atlas status '+checked.ref));
  assert.doesNotMatch(stopped.text,/untrusted text|Следующая сверка|Продолжу/);
  f.restart();
  assert.ok(f.control('away','owner',channel).text.includes(review));
  f.db.prepare("UPDATE jobs SET state='discarded' WHERE id=?").run(checked.id);
  const closed=f.control('away','owner',channel);
  assert.match(closed.text,/Отклонено · 1/);
  assert.ok(!closed.text.includes(checked.ref));
});

test('owner changes the native card between preflight and launch',async t=>{
  const {f,tick,started}=harness(t,1);
  f.start();
  let changed;
  await tick({budget:async()=>{
    if (!changed) {
      const file=roadctl.loadBoard(f.board).cards[0].file;
      changed=readFileSync(file,'utf8')+'\nОстановить изменение.\n';
      writeFileSync(file,changed);
    }
    return true;
  }});
  assert.equal(started.length,0);
  assert.ok(changed);
  const [card]=roadctl.loadBoard(f.board).cards;
  assert.equal(readFileSync(card.file,'utf8'),changed);
  assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
});

test('uncertain channel delivery is not replayed after the gateway restarts',sandboxed,async t=>{
  const {f,tick,run,items}=harness(t,1);
  f.start();await tick();
  await run(async()=>({state:'failed',text:''}));
  let calls=0;
  const lost=async()=>{calls++; throw Error('reply lost');};
  await tick({},lost);
  f.restart();
  await tick({},lost);await tick({},lost);
  assert.equal(calls,1);
  assert.equal(items()[0].road,'closed');
  assert.ok(!items().at(-1).receipt);
});

// Preserve the shape of the queued analysis row from 0.50.x.
async function previousQueue(f) {
  await refillAway(f.db,f.config,f.active(),()=>{});
  const row=f.db.prepare('SELECT * FROM local_work WHERE away=?').get(f.active().id);
  const {project,agent,files,snapshot}=JSON.parse(row.args);
  const args={project,mode:'analysis',agent,files,snapshot,task:'Проверь требование.'};
  f.db.prepare('UPDATE local_work SET args=? WHERE id=?').run(JSON.stringify(args),row.id);
  f.restart();
}

for (const legacy of [false,true]) test((legacy?'0.50 upgrade':'one worker')+' · a failing real suite needs a fix and never updates main',sandboxed,async t=>{
  const {f,started,reports,tick,run,cards}=harness(t,1);
  writeFileSync(join(f.root,'sum0.mjs'),'// Clamp negative values to zero.\nexport const value=x=>x;\n');
  writeFileSync(join(f.root,'sum0.test.mjs'),"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {value} from './sum0.mjs';\ntest('regression',()=>assert.equal(value(-1),0));\n");
  f.commit();
  const head=f.git('rev-parse','HEAD');
  f.start();
  if (legacy) await previousQueue(f);
  await tick();
  if (legacy) {
    const first=await run('SKIP: no_signal');
    assert.match(first.result,/^FIX:/);
    f.restart();
    await tick();
  }
  assert.equal(started.length,legacy?2:1);
  assert.equal(reports.length,0);
  const fixed=await run(async agent=>({state:'completed',text:JSON.stringify(agent===started.at(-1).agent?
    {summary:'Отрицательное значение теперь даёт ноль.',edits:[{file:'sum0.mjs',before:'x=>x',after:'x=>Math.max(0,x)'}]}:
    {approve:true,reason:'Результат соответствует исходному требованию.'})}));
  assert.equal(fixed.state,'review',fixed.result);
  assert.equal(JSON.parse(fixed.edit).reproduced,true);
  f.restart();
  await tick();
  assert.equal(cards().length,1);
  assert.equal(cards()[0].header.status,'review');
  assert.match(cards()[0].sections.Evidence,/До правки ошибка повторилась/);
  assert.equal(f.git('rev-parse','HEAD'),head);
  assert.equal(f.git('status','--porcelain'),'');
  assert.equal(reports.length,1);
  assert.ok(reports[0].text.includes(fixed.ref));
});

test('stop frees only unstarted cards, not an unknown launch, for a later explicit series',async t=>{
  const {f,started,items,tick,cards}=harness(t,3);
  f.start();
  await tick();
  const first=started[0];
  assert.equal(first.state,'starting');
  f.control('away stop');
  await tick();
  assert.ok(items().every(w=>w.road==='closed'));
  assert.equal(f.db.prepare('SELECT count(*) n FROM idle_pairs').get().n,1);
  assert.equal(localWorkerAllowed(f.db,first,f.config),false);
  f.db.prepare("UPDATE jobs SET state='stopped' WHERE id=?").run(first.id);
  f.start();
  await tick();
  assert.equal(started.length,2);
  assert.equal(cards().length,5);
  assert.notEqual(started[1].files,first.files);
  assert.equal(items().filter(r=>r.phase==='ready').length,1);
});

test('owner session always uses the same limits with an ordinary active lease',async t=>{
  const {f,started,tick}=harness(t,3);
  const old=localControl(f.db,f.config,'owner',{action:'localResume'});
  f.start();
  await tick();
  assert.equal(started.length,1);
  assert.equal(localState(f.db,'owner').expires,old.expires);
  f.control('away stop');
  assert.equal(localWorkerAllowed(f.db,started[0],f.config),false);
  assert.deepEqual(localState(f.db,'owner'),old);
});

test('stop inside the provider call prevents follow-up work, review and delivery even with an ordinary lease',sandboxed,async t=>{
  const {f,started,tick,run,cards,items,reports}=harness(t,1);
  localControl(f.db,f.config,'owner',{action:'localResume'});
  f.start();
  await tick();
  const actual=await run(async()=>{
    f.control('away stop');
    return {state:'completed',text:JSON.stringify({summary:'Добавлена проверка.',edits:[]})};
  });
  assert.equal(actual.state,'stopped');
  await tick();
  assert.equal(cards()[0].header.status,'parked');
  assert.equal(items().length,1);
  assert.equal(started.length,1);
  assert.equal(reports.length,0);
});

test('owner changes the task after dispatch but before the worker opens the project',async t=>{
  const {f,tick,run,cards}=harness(t,1);
  f.start();
  await tick();
  const [card]=cards();
  const content=readFileSync(card.file,'utf8')+'\nМоя запись\n';
  writeFileSync(card.file,content);
  let asked=false;
  const actual=await run(async()=>{asked=true;return {state:'completed',text:'SKIP: known'};});
  assert.equal(actual.state,'stopped');
  assert.equal(asked,false);
  assert.equal(readFileSync(card.file,'utf8'),content);
});

test('a manual behavior preset cannot propose an owner series',t=>{
  const f=fixture(t);
  f.config.behavior={level:'manual',role:'coordinator'};
  assert.match(f.control('away choose').text,/не разрешает/);
  assert.equal(f.control('away plan demo').actions,undefined);
  assert.equal(f.active(),undefined);
});

test('a series waits for quota before marking a card started and wakes from a fresh reading',async t=>{
  const {f,started,tick,cards,items}=harness(t,1);
  const {preflight}=await import('./jobs.mjs');
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  let low=true,probes=0;
  const observe=async ([provider])=>[{
    source:provider==='codex'?'codex':'glm-agent',state:'observed',
    windows:[
      {remainingPercent:80,resetsAt:new Date(now+60000).toISOString()},
      {remainingPercent:low?30:82,resetsAt:new Date(now+17*60000).toISOString()}
    ]
  }];
  const probe=(db,config,args,guard,_,snapshot,owner,id)=>{
    probes++;
    return preflight(db,config,args,guard,undefined,snapshot,owner,id,observe);
  };
  f.start();
  await tick({probe});
  const first=items()[0];
  assert.equal(cards()[0].header.status,'ready');
  assert.equal(first.phase,'ready');
  assert.ok(first.next>=now+17*60000 && first.next<=now+18*60000);
  assert.equal(started.length,0);
  f.restart();
  await tick({probe});
  assert.equal(probes,1);
  for (const channel of ['telegram','vk']) {
    const {text}=f.control('away','owner',channel);
    assert.match(text,/30%/);
    assert.match(text,/отложено 1/);
    assert.match(text,/В очереди/);
    assert.doesNotMatch(text,/Сейчас ·|На проверку 0|без правок 0|away log/);
    assert.ok(!f.control('away','owner',channel).actions.some(a=>a[0]==='Журнал'));
  }
  const status=localControl(f.db,f.config,'owner',{action:'localStatus'}).away;
  assert.equal(status.due,first.next);
  assert.equal(status.reason,'quota_reserve');
  low=false;
  now=first.next;
  await tick({probe});
  assert.equal(probes,2);
  assert.equal(started.length,1);
  assert.equal(cards()[0].header.status,'doing');
  assert.equal(items()[0].id,first.id);
});

test('missing quota never strands an explicit series for a week or implies that a worker started',async t=>{
  const {f,tick,cards,items,started}=harness(t,3);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  f.start();
  for(let n=0;n<8;n++){
    await tick({probe:async()=>({ready:false,reason:'quota',unavailable:[{reason:'stale'}]})});
    const {next}=items()[0];
    assert(next>=now+300000 && next<=now+4*3600000);
    if(n===0) assert.equal(next-now,300000);
    else assert.match(f.control('away').text,/МСК/);
    assert.ok(cards().every(c=>c.header.status==='ready'));
    assert.equal(started.length,0);
    now=next+1;
    f.restart();
  }
  f.control('away stop');
  await tick();
  assert.equal(started.length,0);
  assert.ok(cards().every(c=>c.header.status==='parked' && !c.sections.Log.includes('Начата локальная проверка')));
});

test('a late successful quota probe cannot move a deferred card into doing',async t=>{
  const {f,tick,cards,items,started}=harness(t,1);
  f.start();
  let resolve, entered;
  const waiting=new Promise(r=>{entered=r;});
  const ready=new Promise(r=>{resolve=r;});
  const first=tick({budget:async()=>{entered();return ready;}});
  await waiting;
  await tick({budget:async()=>false});
  assert.equal(items()[0].tries,1);
  resolve(true);
  await first;
  assert.equal(items()[0].phase,'ready');
  assert.equal(cards()[0].header.status,'ready');
  assert.equal(started.length,0);
});

test('passing originals cannot authorize an unsolicited source change',sandboxed,async t=>{
  const {f,tick,run,cards,started,items}=harness(t,1);
  f.start();
  await tick();
  let requests=0;
  const result=await run(async agent=>{
    assert.equal(agent,started[0].agent);
    requests++;
    return {state:'completed',text:JSON.stringify({summary:'Ускорение.',edits:[
      {file:'sum0.mjs',before:'x + y + 0',after:'x + y'}
    ]})};
  });
  assert.equal(requests,2);
  assert.equal(result.state,'completed');
  const edit=JSON.parse(result.edit);
  assert.equal(edit.noChange,'noProposal');
  assert.equal(edit.passedCount,1);
  assert.equal(edit.candidate,undefined);
  assert.equal(edit.tree,undefined);
  assert.equal(edit.prepared,undefined);
  await tick();
  assert.equal(items().length,1);
  assert.equal(cards()[0].header.status,'parked');
  assert.match(cards()[0].sections.Evidence,/Подтверждённой правки нет/);
  assert.equal(f.git('status','--porcelain'),'');
});

test('a failed original assertion cannot be silenced by changing its test',sandboxed,async t=>{
  const {f,tick,run,cards,started}=harness(t,1);
  writeFileSync(join(f.root,'sum0.mjs'),'export const sum = (x,y) => x - y;\n');
  f.commit();
  f.start();
  await tick();
  let requests=0;
  const result=await run(async (agent,prompt)=>{
    requests++;
    assert.equal(agent,started[0].agent);
    assert.match(prompt,/original test suite failed/);
    return {state:'completed',text:JSON.stringify({summary:'Подгонка ответа.',edits:[
      {file:'sum0.test.mjs',before:'sum(2,3),5',after:'sum(2,3),-1'}
    ]})};
  });
  assert.equal(result.state,'failed');
  assert.equal(requests,1);
  const edit=JSON.parse(result.edit);
  assert.equal(edit.checkFailure,'assertion');
  assert.equal(edit.candidate,undefined);
  assert.equal(edit.prepared,undefined);
  await tick();
  assert.equal(cards()[0].header.status,'parked');
  assert.notEqual(cards()[0].criteria[0].mark,'x');
  assert.equal(f.git('status','--porcelain'),'');
});

test('two new failing receipts can reopen a checked pair exactly once on the same revision',sandboxed,async t=>{
  const {f,tick,run,cards,started,items}=harness(t,1);
  f.start();
  await tick();
  await run();
  await tick();
  const id=beginProgress(f.db,'owner',JSON.stringify(['owner','chat','key']),'Проверь проект',undefined,true);
  f.db.prepare("UPDATE assignment_progress SET state='done' WHERE id=?").run(id);
  const revision=f.git('rev-parse','HEAD');
  const fail=()=>f.db.prepare("INSERT INTO assignment_test_receipts(id,assignment,kind,project,inputs,revision,passed) VALUES(?,?,'hostTests','demo',?,?,0)")
    .run(crypto.randomUUID().replaceAll('-',''),id,JSON.stringify(['sum0.test.mjs']),revision);
  for (let i=1;i<=3;i++) {
    fail();
    f.db.exec('UPDATE away_runs SET due=0');
    await tick();
    assert.equal(started.length,Math.min(i,2),f.active().reason);
    if (i===2) {
      assert.equal(cards().length,2);
      assert.match(cards().find(c=>c.header.status==='doing').header.title,/Сбой проверки/);
      let asked=false;
      const result=await run(async()=>{asked=true;return {state:'failed'};});
      assert.equal(asked,false);
      assert.equal(JSON.parse(result.edit).noChange,'notReproduced');
      await tick();
      assert.ok(cards().some(c=>/не воспроизвёлся/.test(c.sections.Evidence)));
    }
  }
  assert.equal(items().length,2);
  assert.equal(f.active().reason,'empty');
});

test('a series finds a differently named Node test by its sole local import and verifies it once',sandboxed,async t=>{
  const {f,tick,run,cards,items,started}=harness(t,1);
  mkdirSync(join(f.root,'test'));
  mkdirSync(join(f.root,'lib'));
  f.git('mv','sum0.mjs','lib/math.mjs');
  f.git('mv','sum0.test.mjs','test/addition.test.mjs');
  const file=join(f.root,'test/addition.test.mjs');
  writeFileSync(file,"// Addition\n"+readFileSync(file,'utf8').replace('./sum0.mjs','../lib/math.mjs'));
  f.commit();
  const {readSnapshot}=await import('./review.mjs');
  const worker=new URL('./idle-initiative.mjs',import.meta.url).href;
  const neutral=await readSnapshot('initiative',[f.root,'main','demo',null,new Set(),{rank:true}],worker);
  assert.equal(neutral,undefined);
  f.start();
  await tick();
  assert.equal(started.length,1);
  assert.deepEqual(JSON.parse(started[0].files),['lib/math.mjs','test/addition.test.mjs']);
  assert.equal((await run()).state,'completed');
  f.restart();
  await tick();
  assert.equal(items().length,1);
  assert.equal(cards().length,1);
  assert.match(cards()[0].sections.Evidence,/Пройдено тестов · 1/);
  assert.equal(f.active().reason,'empty');
});

test('import matching never executes discovery code or guesses across scopes, scripts or ambiguous paths',async t=>{
  const f=fixture(t,1);
  f.git('rm','-q','sum0.test.mjs');
  for (const dir of ['pkg','pkg/tests','test','private']) mkdirSync(join(f.root,dir));
  for (const file of ['pkg/sample.mjs','other.mjs','private/other.mjs'])
    writeFileSync(join(f.root,file),'export const sum = (x,y) => x + y;\n');
  const one="import {sum} from './sum0.mjs';\n";
  const inputs={
    'pkg/tests/out.test.mjs':"import {sum} from '../../sum0.mjs';",
    'pkg/in.test.mjs':"import {sum} from '../sum0.mjs';",
    'secret.test.mjs':one,
    'misleading.test.mjs':'// '+one+'/* '+one+'*/',
    'more.test.mjs':one+"import {sum as extra} from './other.mjs';",
    'dynamic.test.mjs':one+"await import('./other.mjs');",
    'include.test.mjs':one+"import './other.mjs';",
    'data.test.mjs':"import {sum} from './private/other.mjs';",
    'name.test.mjs':"import {sum} from './absent.mjs';",
    'literal.test.mjs':"const value = \`\n"+one+"\`;",
    'dirty.test.mjs':one,
    'test/broken.test.mjs':"import {sum} from '../pkg/../sum0.mjs';"
  };
  for (const [file,body] of Object.entries(inputs))
    writeFileSync(join(f.root,file),body+"\nthrow Error('Never run during discovery');\n");
  f.commit();
  writeFileSync(join(f.root,'dirty.test.mjs'),one+"// local edits\n");
  const {readSnapshot}=await import('./review.mjs');
  const worker=new URL('./idle-initiative.mjs',import.meta.url).href;
  for (const offset of [0,8]) {
    const found=await readSnapshot('initiative',[f.root,'main','demo',null,new Set(),{batch:true,rank:true,offset}],worker);
    assert.deepEqual(found,[]);
  }
  assert.equal(existsSync(f.board),false);
  assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
});

test('an unfinished search is resumed without backoff, even across a restart and late reply',sandboxed,async t=>{
  const {f,tick,run,cards,items,started}=harness(t,1);
  // All eight pairs sort before sum0, yet none can be offered to the worker.
  for (let i=0;i<8;i++) {
    writeFileSync(join(f.root,'a'+i+'.py'),'ok=True\n');
    writeFileSync(join(f.root,'a'+i+'_test.py'),'import pytest\n');
  }
  f.commit();
  f.start();
  const first=f.active();
  await tick();
  const partial=f.active();
  assert.equal(partial.reason,'search');
  assert.equal(partial.misses,0);
  assert.equal(partial.due,0);
  assert.equal(started.length,0);
  assert.equal(existsSync(f.board),false);
  assert.match(f.control('away').text,/остальные файлы/);
  assert.doesNotMatch(f.control('away').text,/Новых оснований|Следующая сверка/);
  f.restart();
  await refillAway(f.db,f.config,first,()=>{});
  assert.equal(f.active().cursor,partial.cursor);
  assert.equal(items().length,0);
  await tick();
  assert.equal(started.length,1);
  assert.deepEqual(JSON.parse(started[0].files),['sum0.mjs','sum0.test.mjs']);
  await run();
  await tick();
  assert.equal(cards().length,1);
  assert.equal(f.active().reason,'empty');
  assert.equal(f.active().misses,1);
  assert.ok(f.active().due>Date.now());
});

test('a new revision restarts a partial search from the first candidate after schema upgrade',async t=>{
  const {f,tick,started}=harness(t,1);
  f.start();
  f.db.exec('ALTER TABLE away_runs DROP COLUMN cursor');
  const id=f.active().id;
  f.restart();
  localSchema(f.db);
  assert.equal(f.active().id,id);
  assert.equal(f.active().cursor,null);
  const {createHash}=await import('node:crypto');
  const signal=createHash('sha256').update(JSON.stringify([])).digest('hex');
  f.db.prepare('UPDATE away_runs SET cursor=?').run(JSON.stringify({revision:f.git('rev-parse','HEAD'),signal,after:8}));
  writeFileSync(join(f.root,'sum0.mjs'),'export const sum = (x,y) => x + y;\n');
  f.commit();
  await tick();
  assert.equal(started.length,1);
  assert.equal(started[0].revision,f.git('rev-parse','HEAD'));
});

function standalone(t,channel='telegram') {
  const h=harness(t,1,channel);
  const {f,tick,cards}=h;
  f.git('rm','-q','sum0.test.mjs');
  const js=(n=1)=>"import test from 'node:test';\nimport assert from 'node:assert/strict';\n"+
    "test('combined behavior',()=>assert.equal(1,"+n+",'RAW-SUITE-MESSAGE'));\n";
  const py="import unittest\nclass TestFlow(unittest.TestCase):\n    def test_limit(self): self.assertTrue(True)\n";
  // Give equal-length fixtures a distinct inode even on coarse test clocks.
  const put=(name,body)=>{
    const temp=join(f.dir,'incoming');
    writeFileSync(temp,body,{flag:'wx'});
    renameSync(temp,join(f.root,name));
  };
  const attempts=[],limits=[];
  const suite=async (check,request)=>{
    check();
    const card=cards().filter(c=>c.header.status==='doing');
    assert.equal(card.length,1);
    assert(card[0].sections.Goal.includes(f.git('rev-parse','HEAD')));
    attempts.push(request.tests[0]);
    const {projectTests}=await import('./host-access.mjs');
    return {ran:true,...await projectTests(check,new AbortController().signal,crypto.randomUUID().replaceAll('-',''),request)};
  };
  return {...h,put,js,py,attempts,limits,suite,next:(extra={},post)=>tick({
    checkSuite:suite,budget:async name=>{limits.push(name);return false;},...extra},post)};
}

test('standalone Node and Python checks cover two batches with no provider, edit, or duplicated delivery',sandboxed,async t=>{
  const {f,put,js,py,attempts,limits,next,reports,started,cards,items}=standalone(t,'vk');
  put('flow.test.mjs',js());
  put('test_sample.py',py);
  put('startup.test.cjs',"const test = require('node:test');\nconst assert = require('node:assert');\ntest('loads',()=>assert.ok(true));\n");
  put('extra_test.py',py.replace('test_limit','test_higher'));
  put('example.mjs','export const x=0;\n');
  put('unrelated.test.mjs',"throw Error('Not a suite');\n");
  put('private.test.mjs',js());
  put('test_empty.py',"import unittest\n");
  put('test_placeholder.py',py.replace('self.assertTrue(True)','pass # self.assertEqual(value, 3)'));
  put('later.test.mjs',js().replace(/=>.*/,"=>{}); // assert.equal(4,4)"));
  put('test_unsupported.py','import pytest\n'+py);
  put('dirty.test.mjs',js());
  f.commit();put('dirty.test.mjs',js(2));
  const before=f.git('status','--porcelain');
  f.start();
  for(let i=0;i<12 && f.active().reason!=='empty';i++) {
    await next();
    f.restart();
  }
  assert.deepEqual(attempts.sort(),['extra_test.py','flow.test.mjs','startup.test.cjs','test_sample.py']);
  assert.deepEqual(limits,[]);
  assert.deepEqual(started,[]);
  assert.equal(cards().length,4);
  assert.ok(cards().every(c=>c.header.status==='parked' && c.criteria[0].mark==='x' &&
    c.sections.Evidence.includes('Пройдено тестов · 1') && c.sections.Goal.includes('без правок')));
  assert.equal(f.active().reason,'empty');
  assert.equal(reports.length,1);
  assert.match(reports[0].text,/без правок · 4/);
  assert.ok(items().every(r=>r.phase==='done' && r.road==='closed' && r.receipt==='vk:1' && !r.job));
  assert.equal(f.db.prepare('SELECT count(*) n FROM calls').get().n,0);
  assert.equal(f.git('status','--porcelain'),before);
  f.db.exec('UPDATE away_runs SET due=0');
  await next();
  assert.equal(attempts.length,4);
  assert.equal(reports.length,1);
});

test('a standalone assertion or a skipped suite is recorded without fabricated success or raw logs',sandboxed,async t=>{
  const {f,put,js,py,attempts,next,reports,cards}=standalone(t);
  put('large.test.mjs',js(2));
  put('test_flow.py',py.replace('    def test_', "    @unittest.skip('later')\n    def test_"));
  f.commit();f.start();
  for(let i=0;i<6;i++) await next();
  assert.equal(attempts.length,2);
  assert.equal(cards().length,2);
  const data=cards().map(c=>c.sections.Evidence).join(' ');
  assert(cards().every(c=>c.criteria[0].mark===' '));
  assert.match(data,/не совпал/);
  assert.match(data,/пропуски.*ни одного пройденного теста/);
  assert.doesNotMatch(data+JSON.stringify(reports),/RAW-SUITE-MESSAGE|Error: |\/work\/|assert\.equal/);
  assert.match(f.control('away').text,/Без подтверждённого результата · 2/);
  assert.equal(f.git('status','--porcelain'),'');
});

test('a standalone check cannot pass on stale proof or after a stop, even during a late response',async t=>{
  for (const stop of [false,true]) {
    const {f,put,js,next,reports,cards,items}=standalone(t);
    put('flow.test.mjs',js());f.commit();f.start();
    let attempts=0;
    await next({checkSuite:async check=>{
      check(); attempts++;
      if (stop) {
        f.control('away stop');
        assert.throws(check);
      }
      return {ran:true,passed:true,passedCount:6,revision:stop?f.git('rev-parse','HEAD'):'1'.repeat(40)};
    }});
    f.restart();await next();await next();
    assert.equal(attempts,1);
    assert.equal(items().length,1);
    assert.equal(cards()[0].criteria[0].mark,' ');
    assert.doesNotMatch(cards()[0].sections.Evidence,/Пройдено тестов/);
    if(stop) assert.equal(reports.length,0);
  }
});

test('stop between worker completion and collection preserves the verified result but cancels other cards',sandboxed,async t=>{
  const {f,tick,run,started,reports,cards}=harness(t,2);
  f.start();
  await tick();
  const result=await run();
  assert.equal(result.state,'completed');
  assert.match(f.control('away stop').text,/без правок 1/);
  f.restart();await tick();await tick();
  assert.equal(started.length,1);
  assert.equal(reports.length,0);
  assert.equal(cards().filter(c=>c.criteria[0].mark==='x').length,1);
  assert.equal(cards().filter(c=>c.sections.Evidence.includes('остановлена')).length,1);
  assert.equal(cards().filter(c=>c.sections.Evidence.includes('Пройдено тестов · 1')).length,1);
  assert.match(f.control('away').text,/без правок 1/);
  const history=()=>f.control('away log').text;
  const before=history();
  assert.match(before,/Тестов пройдено · 1/);
  // Worker results expire after seven days. The closed roadmap entry remains.
  assert.equal(f.db.prepare("DELETE FROM jobs WHERE state='completed'").run().changes,1);
  f.restart();
  assert.equal(history(),before);
  assert.equal(f.git('status','--porcelain'),'');
});

test('a busy host defers its standalone check, never replays an unknown result and keeps a completed proof on stop',sandboxed,async t=>{
  const {f,put,js,next,attempts,reports,cards,items}=standalone(t);
  put('flow.test.mjs',js());f.commit();f.start();
  await next({checkSuite:async()=>({ran:false,reason:'busy_or_revoked'})});
  assert.equal(items()[0].phase,'ready');
  assert.ok(items()[0].next>Date.now());
  await next();assert.equal(attempts.length,0);
  f.db.exec('UPDATE local_work SET next=0');
  await next();
  assert.equal(attempts.length,1);
  assert.match(f.control('away stop').text,/без правок 1/);
  f.restart();await next();
  assert.equal(cards()[0].criteria[0].mark,'x');
  assert.equal(reports.length,0);
  f.start();
  put('second.test.mjs',js(2));f.commit();
  let called=0;
  await next({checkSuite:async()=>{called++;throw Error('response lost');}});
  f.restart();await next();await next();
  assert.equal(called,1);
  assert.equal(attempts.length,1);
  assert.equal(cards().filter(c=>c.criteria[0].mark===' ').length,1);
});

for (const channel of ['telegram','vk']) test(channel+' · a single combined receipt and an owner-only journal across restarts',async t=>{
  const {f,put,js,next,cards,items,reports}=standalone(t,channel);
  for(let i=0;i<8;i++)put('workflow-'+i+'.test.mjs',js(i));
  f.commit();f.start();
  let calls=0;
  const checkSuite=async (check,{expected:{revision}})=>{
    check();
    const reason=[null,'empty','empty','tool','assertion',null,null,'dependency'][calls++];
    return {ran:true,revision,...(reason?{passed:false,reason,detail:'RAW-SUITE-MESSAGE'}:{passed:true,passedCount:2})};
  };
  for(let i=0;i<17 && f.active().reason!=='empty';i++) await next({checkSuite});
  assert.equal(calls,8);
  assert.equal(cards().length,8);
  assert.equal(reports.length,1);
  assert.match(reports[0].text,/без правок · 3/);
  assert.match(reports[0].text,/Нужна сверка · 5/);
  assert.match(reports[0].text,/Сверьте отмеченные тесты/);
  assert.doesNotMatch(reports[0].text,/RAW-SUITE-MESSAGE|\.mjs|\/work\/|home\//);
  assert.match(reports[0].text,/\/atlas away log/);
  assert.ok(items().every(r=>r.receipt===channel+':1'));
  const actual=()=>f.control('away log','owner',channel);
  const recent=actual();
  assert.match(recent.text,/1 из 2/);
  assert.match(recent.text,/workflow 7/);
  assert.match(recent.text,/программ/);
  assert.match(recent.text,/Тестов пройдено · 2/);
  assert.doesNotMatch(recent.text,/RAW-SUITE-MESSAGE|\.mjs|\/work\/|home\//);
  assert.equal(recent.text.includes('**'),channel==='telegram');
  assert.equal(isButton('away log 2'),true);
  for (const bad of ['away log 0','away log -1','away log 1 extra','away log 222222222222','away log ../../foo'])
    assert.equal(isButton(bad),false);
  const previous=recent.actions.find(row=>row[0]==='Ранее')[1];
  assert.match(previous,/^away log AW\.[a-f0-9]{16}$/);
  assert.ok(commandControls(channel,recent.actions).channelData[channel].buttons[0].every(b=>Buffer.byteLength(b.callback_data)<64));
  assert.equal(copyHints({text:'/atlas away log 2'},channel).text,channel==='telegram'?'\x60/atlas away log 2\x60':'/atlas away log 2');
  const older=f.control('away log 2','owner',channel);
  assert.match(older.text,/2 из 2/);
  assert.deepEqual(f.control(previous,'owner',channel).text.match(/AW\.[0-9a-f]{16}/g),older.text.match(/AW\.[0-9a-f]{16}/g));
  assert.match(older.text,/ни одного пройденного теста/);
  assert.equal(new Set((recent.text+older.text).match(/AW\.[0-9a-f]{16}/g)).size,8);
  assert.doesNotMatch(f.control('away log 3').text,/AW\./);
  assert.ok(f.control('away stop').text.includes('/atlas away log'));
  f.restart();await next();
  assert.equal(actual().text,recent.text);
  f.grant('guest');
  assert.doesNotMatch(f.control('away log','guest',channel).text,/workflow|AW\./);
  f.p.allowEdits=false;
  assert.doesNotMatch(actual().text,/workflow|AW\./);
  assert.equal(reports.length,1);
});

test('a lost digest for standalone checks is not sent twice, even if the gateway restarts',async t=>{
  const {f,put,js,next,items}=standalone(t);
  put('bad.test.mjs',js(2));put('good.test.mjs',js());f.commit();f.start();
  let calls=0,sent=0;
  const proof={checkSuite:async (check,{expected:{revision}})=>({ran:true,revision,
    ...(calls++?{passed:true,passedCount:1}:{passed:false,reason:'assertion'})})};
  const lost=async()=>{sent++;throw Error('response lost');};
  await next(proof);await next(proof);await next(proof,lost);
  f.restart();
  await next(proof,lost);await next(proof,lost);
  assert.equal(sent,1);
  assert.equal(calls,2);
  assert.ok(items().every(r=>!r.receipt));
  assert.match(f.control('away').text,/без квитанции/);
  assert.match(f.control('away log').text,/не совпал/);
});

test('an empty series detects a new revision before the four-hour deep scan and remains quiet on unchanged input',sandboxed,async t=>{
  const {f,tick,run,started,reports,items}=harness(t,1);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  f.start();await tick();await run();await tick();
  for(let i=0;i<6;i++) { now=f.active().due+1; await tick(); }
  const empty=f.active();
  assert.equal(empty.due-now,4*3600000);
  assert.equal(reports.length,1);
  assert.equal(items().length,1);
  const view=localControl(f.db,f.config,'owner',{action:'localStatus'}).away;
  assert.ok(view.due<=now+120000 && view.due>now);
  for(let n=0;n<3;n++) { now+=30000;await tick(); }
  assert.equal(f.active().cursor,empty.cursor);
  now+=30000;f.restart();await tick();
  assert.equal(f.active().due,empty.due);
  assert.equal(f.active().misses,empty.misses);
  assert.equal(started.length,1);
  assert.equal(reports.length,1);
  const probe=f.active().cursor;
  assert.notEqual(probe,empty.cursor);
  writeFileSync(join(f.root,'sum0.mjs'),'export const sum = (x,y=0) => x + y;\n');
  f.commit();now+=120000;
  f.restart();await tick();
  assert.equal(started.length,2);
  assert.equal(started[1].revision,f.git('rev-parse','HEAD'));
  assert.equal(f.active().misses,0);
  assert.equal(items().length,2);
  assert.equal(reports.length,1);
});

test('a change in current test receipts wakes discovery but never a quota or board wait',sandboxed,async t=>{
  const {f,tick,run,started,items}=harness(t,1);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  f.start();await tick();await run();await tick();
  const id=beginProgress(f.db,'owner',JSON.stringify(['owner','channel','signal']),'Проверь проект',undefined,true);
  f.db.prepare("UPDATE assignment_progress SET state='done' WHERE id=?").run(id);
  for(let i=0;i<2;i++)f.db.prepare("INSERT INTO assignment_test_receipts(id,assignment,kind,project,inputs,revision,passed) VALUES(?,?,'hostTests','demo',?,?,0)")
    .run(crypto.randomUUID().replaceAll('-',''),id,JSON.stringify(['sum0.test.mjs']),f.git('rev-parse','HEAD'));
  now+=120000;f.restart();
  await tick({budget:async()=>false});
  assert.equal(items().length,2);
  assert.ok(JSON.parse(items()[1].road).failed);
  assert.equal(started.length,1);
  const wait=items()[1].next;
  writeFileSync(join(f.root,'sum0.mjs'),'export const sum = (x,y=0) => x + y;\n');
  f.commit();now+=120000;await tick();
  assert.equal(items()[1].next,wait);
  assert.equal(started.length,1);
  f.db.prepare("UPDATE away_runs SET reason='board',due=?").run(now+3600000);
  now+=120000;await tick();
  assert.equal(started.length,1);
  assert.equal(f.active().reason,'board');
});

test('a subscription deferral does not hold a ready local suite or repeat a model probe',sandboxed,async t=>{
  const {f,tick,cards,reports,started,items}=harness(t,1);
  writeFileSync(join(f.root,'integration.test.mjs'),"import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('loads',()=>assert.ok(true));\n");
  f.commit();f.start();
  let asked=0,executed=0;
  const opts={budget:async()=>{asked++;return false;},checkSuite:async (check,{tests,expected:{revision}})=>{
    check();
    assert.deepEqual(tests,['integration.test.mjs']);
    const live=f.control('away');
    assert.match(live.text,/Запускаю тесты без правок/);
    assert.match(live.text,/отложено 1/);
    assert.doesNotMatch(live.text,/без правок 0|На проверку 0/);
    assert.equal(cards().filter(c=>c.header.status==='doing').length,1);
    executed++;
    return {ran:true,revision,passed:true,passedCount:1};
  }};
  await tick(opts);
  const consumed=asked;
  const due=items()[0].next;
  assert.ok(due>Date.now() && consumed>0);
  f.restart();await tick(opts);await tick(opts);await tick(opts);
  assert.equal(asked,consumed);
  assert.equal(executed,1);
  assert.equal(started.length,0);
  assert.equal(items()[0].next,due);
  assert.equal(items()[1].road,'closed');
  assert.equal(cards().filter(c=>c.criteria[0].mark==='x').length,1);
  assert.equal(reports.length,1);
  assert.match(f.control('away').text,/отложено 1/);
});

test('natural return requests only stop or inspect a series on an explicit direction',t=>{
  for(const name of ['Я вернулся, остановись!', 'Я вернулась. Останови работу без меня.', 'Останови серию задач', 'Прекрати работу без меня', 'Отмени режим «Поработай без меня»'])
    assert.equal(awayPhrase(name),'away stop',name);
  for (const name of ['Покажи журнал работы без меня', 'Что ты сделал без меня?', 'Чем ты занимался без меня?'])
    assert.equal(awayPhrase(name),'away log',name);
  for (const name of ['Я вернулся','Я вернулась, не останавливайся', 'Скажи «остановись»', 'Когда я вернусь, остановись',
    'Останови серию задач и отмени изменения', 'Стоп?','Можно остановить серию задач?', 'Покажи журнал чужого проекта'])
    assert.equal(awayPhrase(name),undefined,name);
  const f=fixture(t);
  const query=awayPhrase('Поработай без меня над Atlas.');
  assert.equal(query,'away plan Atlas');
  const found=f.control('away plan Demo');
  assert.equal(f.active().project,'demo');
  assert.match(found.text,/Локальные/);
  f.control('away stop');
  f.config.projects.DEMO={...f.p}; f.config.reviewedProjects.add('DEMO');
  assert.match(f.control('away plan Demo').text,/недоступен|уточните/i);
  assert.equal(f.active(),undefined);
});

for(const changed of ['role','scope','focus']) test('a change in '+changed+' withdraws a running series before the next job',async t=>{
  const {f,tick,started,items}=harness(t,2);
  f.config.behavior={version:1,level:'authorized',role:'coordinator'};
  f.start();
  await tick();
  const id=f.active().id,job=started[0];
  assert.equal(localWorkerAllowed(f.db,job,f.config),true);
  if (changed==='role') f.config.behavior.level='manual';
  if (changed==='scope') f.p.testProfile='rmj';
  if (changed==='focus') localControl(f.db,f.config,'owner',{action:'localPreference',task:'ideas'});
  assert.equal(localWorkerAllowed(f.db,job,f.config),false);
  assert.equal(localControl(f.db,f.config,'owner',{action:'localStatus'}).away,undefined);
  await tick({allowWork:false});
  assert.equal(f.active(),undefined);
  assert(items().every(row=>row.phase==='done'));
  f.config.behavior.level='authorized';delete f.p.testProfile;
  localControl(f.db,f.config,'owner',{action:'localPreference',task:'all'});
  f.restart();await tick();
  assert.equal(started.length,1);
  assert.equal(f.active(),undefined);
  assert.match(f.control('away start '+id).text,/устарело/);
});

test('stopping after a board refusal never links an unwritten task in the journal',async t=>{
  const {f,started,tick,items}=harness(t,1);
  f.start();
  await tick({roadctl:{...roadctl,withRepoLock(){throw Error('locked');}}});
  assert.equal(f.active().reason,'board');
  assert.equal(started.length,0);
  assert.equal(items().length,1);
  assert.doesNotMatch(f.control('away').text,/AW\./);
  assert.match(f.control('away stop').text,/Карточек · 0/);
  f.restart();await tick();
  assert.doesNotMatch(f.control('away log').text,/AW\./);
  assert.match(f.control('away').text,/Карточек · 0/);
  assert.equal(f.db.prepare('SELECT count(*) n FROM idle_pairs').get().n,0);
  f.start();await tick();
  assert.equal(started.length,1);
});

function mixed(t,pairs=6,checks=4) {
  const h=harness(t,pairs);
  const {f,tick,cards,items}=h;
  let now=Date.now(),probes=0,local=0;
  t.mock.method(Date,'now',()=>now);
  const source="import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('loads',()=>assert.ok(true));\n";
  for (let i=0;i<checks;i++) writeFileSync(join(f.root,'workflow'+i+'.test.mjs'),source);
  f.commit();
  const attempts=()=>({probes,local});
  const ready=()=>items().filter(i=>i.road && i.road!=='closed');
  const step=(extra={})=>tick({budget:async()=>{probes++;return false;},checkSuite:async (guard,{tests,expected:{revision}})=>{
    guard();local++;
    const open=cards().filter(c=>['doing','ready'].includes(c.header.status));
    assert.ok(open.length<=3);
    const doing=open.filter(c=>c.header.status==='doing');
    assert.equal(doing.length,1);assert.ok(doing[0].sections.Goal.includes(tests[0]));
    return {ran:true,revision,passed:true,passedCount:2};
  },...extra});
  f.start();
  return {...h,step,attempts,ready,advance:time=>{now=time;}};
}

test('quota on a fresh project leaves capacity for independent tests across several pages',sandboxed,async t=>{
  const {f,step,attempts,items,reports,cards,ready,started,tick,run,advance}=mixed(t,6,9);
  await step();
  const initial=attempts();
  assert.ok(initial.probes>0);
  const first=items()[0];
  assert.ok(first.next>Date.now());
  for(let i=0;i<18;i++) {
    f.restart();await step();
    assert.ok(ready().length<=3);
    assert.deepEqual(items()[0],first);
  }
  assert.deepEqual(attempts(),{probes:initial.probes,local:9});
  assert.equal(cards().filter(c=>c.criteria[0].mark==='x').length,9);
  assert.equal(started.length,0);
  assert.equal(reports.length,1);
  assert.match(reports[0].text,/Тестов пройдено · 18/);
  assert.match(f.control('away').text,/отложено 1/);
  const quiet=f.active().cursor;
  await step();assert.equal(f.active().cursor,quiet);
  advance(first.next);await tick();
  assert.equal(started.length,1);
  assert.equal(items()[0].job,started[0].id);
  for(let i=0;i<15 && f.active().reason!=='empty';i++) {
    if (started.at(-1) && f.db.prepare('SELECT state FROM jobs WHERE id=?').get(started.at(-1).id).state==='starting') await run();
    await step({budget:async()=>true});
  }
  assert.equal(f.active().reason,'empty');
  assert.equal(new Set(started.map(j=>j.files)).size,6);
  assert.equal(started.length,6);
  assert.equal(attempts().local,9);
  assert.equal(cards().length,15);
  assert.equal(reports.length,2);
  assert.equal(f.git('status','--porcelain'),'');
});

test('a concurrent refill can claim the last slot once and a stop cannot take it back',async t=>{
  const {f,items,ready,step,attempts,reports}=mixed(t);
  await step();
  const due=items()[0].next;
  await Promise.all([step(),step()]);
  assert.equal(attempts().local,1);
  assert.ok(ready().length<=3);
  assert.equal(items()[0].next,due);
  f.control('away stop');
  f.restart();await step();await step();
  assert.equal(attempts().local,1);
  assert.equal(reports.length,0);
  assert.equal(f.active(),undefined);
});

test('a mixed queue waits for access, foreground and a matching revision before looking past the first batch',async t=>{
  for (const reason of ['hours','busy','branch','withdrawal']) {
    const {f,step,attempts,items,ready}=mixed(t);
    await step();
    const before=attempts(),original=items()[0];
    const opts={};
    if(reason==='hours') opts.allowWork=false;
    if(reason==='busy') beginProgress(f.db,'owner',JSON.stringify(['owner','channel','important']),'Моя задача',undefined,true);
    if(reason==='branch') {writeFileSync(join(f.root,'README.md'),'Updated');f.commit();}
    if(reason==='withdrawal') f.p.allowEdits=false;
    await step(opts);await step(opts);
    assert.deepEqual(attempts(),before,reason);
    if(reason!=='withdrawal')assert.equal(items()[0].next,original.next);
    assert.ok(ready().length<=3);
  }
});

for(const runtime of ['node','python']) test(runtime+' · standalone checks follow changed inputs, not unrelated commits or a new connection',sandboxed,async t=>{
  const {f,put,next,reports,attempts,cards,items,started}=standalone(t);
  const py=runtime==='python';
  const module=py?'pricing.py':'pricing.mjs',test=py?'test_invoice.py':'invoice.test.mjs';
  const change=n=>put(module,py?'fee='+n+'\n':'export const fee='+n+';\n');
  change(3);
  put(py?'limits.py':'limits.mjs',py?'cap=3\n':'export const cap=3;\n');
  put(test,py ? 'import unittest\nfrom pricing import fee\nfrom limits import cap\nclass Invoice(unittest.TestCase):\n    def test_limit(self): self.assertEqual(fee,cap)\n' :
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {cap} from './limits.mjs';\nimport {fee} from './pricing.mjs';\ntest('discount',()=>assert.equal(fee,cap));\n");
  const check=async()=>{
    f.commit();
    assert.equal(f.git('show','HEAD:'+module),readFileSync(join(f.root,module),'utf8').trim());
    f.restart();f.db.exec('UPDATE away_runs SET due=0');
    for(let i=0;i<4;i++)await next();
    assert.equal(f.active().reason,'empty');
  };
  f.start();await check();
  assert.equal(cards().length,1);assert.equal(cards()[0].criteria[0].mark,'x');
  put('unrelated.txt','no change');await check();
  assert.deepEqual(attempts,[test]);
  change(4);await check();
  assert.deepEqual(attempts,[test,test]);
  assert.match(f.control('away log').text,/не совпал/);
  assert.equal(cards().filter(c=>c.criteria[0].mark===' ').length,1);
  change(3);await check();
  assert.equal(items().length,2);
  assert.equal(reports.length,2);
  assert.equal(started.length,0);
  assert.ok(items().every(w=>!w.job && w.road==='closed'));
  assert.equal(f.git('status','--porcelain'),'');
});

test('legacy standalone checks require proof of a changed local input, including after a lost response',async t=>{
  for (const confirmed of [false,true]) {
    const {createHash}=await import('node:crypto');
    const {f,put,js,next,items}=standalone(t);
    const path='integration.test.mjs';
    put('first.mjs','export const a=1;');put('second.mjs','export const b=2;');
    put(path,"import {a} from './first.mjs';\nimport {b} from './second.mjs';\n"+js());
    f.commit();f.start();
    let runs=0;
    const advance=async()=>{
      f.restart();f.db.exec('UPDATE away_runs SET due=0');
      for (let i=0;i<5;i++)await next({checkSuite:async (_,{expected:{revision}})=>{
        runs++;if(!confirmed)throw Error('response lost');
        return {ran:true,revision,passed:true,passedCount:1};
      }});
    };
    await advance();
    const prior=createHash('sha256').update(JSON.stringify(['demo','checks',path,f.git('rev-parse','HEAD:'+path)])).digest('hex');
    // 0.52 stored only the content key of the test itself.
    f.db.prepare('DELETE FROM idle_pairs WHERE hash<>?').run(prior);
    assert.ok(f.db.prepare('SELECT 1 FROM idle_pairs WHERE hash=?').get(prior));
    await advance();
    put('readme.txt','no change');f.commit();await advance();
    assert.equal(runs,1);
    put('first.mjs','export const a=2;');f.commit();await advance();
    assert.equal(runs,confirmed?2:1);
    put('first.mjs','export const a=1;');f.commit();await advance();
    assert.equal(runs,confirmed?2:1,'returning to the input seen by the prior release');
    assert.equal(items().length,runs);
  }
});

test('long journal · page by card and only claim results linked to that owner',async t=>{
  const {f,tick,reports}=harness(t);
  f.start();
  const run=f.active(), ids=[];
  const row=f.db.prepare("INSERT INTO local_work(id,owner,scope,args,away,road,delivery,phase,analysis_id,passed) VALUES(?,?,?,?,?,?,?,'done',?,?)");
  const history=f.db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at,announced) VALUES(?,'owner','demo','NO_CHANGE','done',?,?)");
  const add=(i,step,owner='owner')=>{
    const id=crypto.randomUUID();
    const args=mode=>JSON.stringify({project:'demo',mode,files:['case-'+i+'.test.mjs']});
    row.run(id,owner,run.scope,args(step?'analysis':'diagnostic'),run.id,'closed',step?'internal':'recorded',null,i);
    const work=step?crypto.randomUUID():id;
    if (step) row.run(work,'owner',run.scope,args('develop'),run.id,null,'recorded',id,null);
    history.run(work,Date.now(),i>1 && i<11?1:0);
    if (owner==='owner') ids.unshift(boardCard(id));
    return work;
  };
  for (let i=1;i<=11;i++) add(i,i%2===1 && i<11);
  // A stale link must not claim a receipt for somebody else's card.
  const stale=add(12,true,'other');
  f.db.prepare("UPDATE away_runs SET reason='empty',due=?").run(Date.now()+3600000);
  f.restart();
  for (let i=0;i<3;i++) {
    const page=f.control('away log '+(i+1));
    assert.deepEqual(page.text.match(/AW\.[0-9a-f]{16}/g),ids.slice(i*5,i*5+5));
    assert.equal(f.control('away log '+ids[i*5]).text.match(/Тестов пройдено/g).length,Math.min(5,11-i*5));
  }
  await tick();await tick();
  assert.equal(reports.length,1);
  assert.match(reports[0].text,/Тестов пройдено · 12\b/);
  assert.equal(f.db.prepare('SELECT announced FROM idle_history WHERE id=?').get(stale).announced,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM local_work WHERE receipt IS NOT NULL').get().n,2);
});

for (const channel of ['telegram','vk']) test(channel+' · journal buttons follow the card across arrivals, restarts and a new series',async t=>{
  const {f,put,js,next,cards,reports}=standalone(t,channel);
  for (let i=0;i<8;i++) put('workflow-'+i+'.test.mjs',js(i+1));
  f.commit();f.start();
  const step=()=>next({checkSuite:async (_,{expected:{revision}})=>({ran:true,revision,passed:true,passedCount:1})});
  for (let i=0;i<14;i++) await step();
  assert.equal(cards().length,8);
  const control=cmd=>f.control(cmd,'owner',channel);
  const names=x=>x.text.match(/AW\.[0-9a-f]{16}/g)??[];
  const choice=(response,label)=>response.actions.find(row=>row[0]===label)[1];
  const recent=control('away log');
  const before=names(recent);
  const older=choice(recent,'Ранее');
  const receipt=choice(reports[0],'Журнал');
  assert.equal(receipt,'away log '+before[0]);
  assert.equal(choice(control('away'),'Журнал'),receipt);
  assert.equal(before.length,5);
  for (const cmd of [older,receipt]) {
    assert.equal(isButton(cmd),true);
    const text='/atlas '+cmd;
    assert.equal(copyHints({text},channel).text,channel==='telegram'?'\x60'+text+'\x60':text);
  }
  for (const cmd of [older+'1',older.slice(0,-1),older+' more','away log AW.01234/6789abcdef','away start '+before[0]])
    assert.equal(isButton(cmd),false);
  put('workflow-8.test.mjs',js(9));f.commit();f.db.exec('UPDATE away_runs SET due=0');
  for (let i=0;i<3 && cards().length===8;i++) await step();
  const waiting=control('away log');
  assert.match(waiting.text,/Ждёт записи в RMJ/);
  assert.deepEqual(names(control(receipt)),before);
  assert.deepEqual(names(waiting).slice(1),before);
  assert.equal(choice(waiting,'Ранее'),older);
  assert.doesNotMatch(control(older).text,/Ждёт записи/);
  await step();
  assert.doesNotMatch(control('away log').text,/Ждёт записи/);
  f.restart();
  assert.equal(cards().length,9);
  const later=control(older);
  assert.deepEqual([before.length,names(later).length,new Set([...before,...names(later)]).size],[5,3,8]);
  assert.equal(names(later)[0],older.split(' ').pop());
  assert.deepEqual(names(control(choice(later,'Новее'))),before);
  assert.deepEqual(names(control(receipt)),before);
  const newest=names(control('away log'))[0];
  assert.ok(newest && !before.includes(newest));
  assert.doesNotMatch(control('away log AW.0000000000000000').text,/AW\.|workflow/);
  control('away stop');
  f.start();
  const id=f.active().id;
  assert.match(control('away log').text,/Завершённых карточек пока нет/);
  assert.deepEqual(names(control(receipt)),before);
  assert.deepEqual(names(control(older)),names(later));
  assert.equal(f.active().id,id);
  f.grant('guest');
  assert.doesNotMatch(f.control(older,'guest',channel).text,/workflow|AW\./);
  f.p.allowEdits=false;
  assert.doesNotMatch(control(receipt).text,/workflow|AW\./);
});

for (const [suite,ext] of [['mjs','js'],['mjs','cjs'],['cjs','js'],['js','cjs']])
test('a .'+suite+' suite can demonstrate a real regression in a .'+ext+' import',sandboxed,async t=>{
  const {f,started,reports,tick,run,cards,items}=harness(t,1,'vk');
  const dep='fees.'+ext;
  const path='sum0.test.'+suite;
  const original=(suite==='mjs'?"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport accepts from './"+dep+"';\n":
    "'use strict';\nconst {test} = require('node:test');\nconst assert = require('node:assert/strict');\nconst accepts = require('./"+dep+"');\n")+
    "test('positive',()=>assert.ok(accepts(3)));\n";
  const extra="test('boundary',()=>assert.ok(accepts(2)));\n";
  f.git('mv','sum0.mjs',dep);
  if(suite!=='mjs') f.git('mv','sum0.test.mjs',path);
  writeFileSync(join(f.root,dep),'module.exports=n=>n >= 2;\n');
  writeFileSync(join(f.root,path),original);
  f.commit(); const head=f.git('rev-parse','HEAD');f.start();await tick();
  assert.equal(started.length,1);assert.deepEqual(JSON.parse(started[0].files),[dep,path]);
  const result=await run(async (agent,prompt)=>{
    const change=agent===started[0].agent;
    if(change)assert.match(prompt,/All 1 original tests passed/);
    return {state:'completed',text:JSON.stringify(change?
      {summary:'Проверено граничное значение.',edits:[{file:path,before:original,after:original+extra}]}:
      {approve:true,reason:'Граница подтверждена.',proof:['n >= 2','n > 2']})};
  });
  f.restart();await tick();await tick();
  const edit=JSON.parse(f.db.prepare('SELECT edit FROM jobs WHERE id=?').get(result.id).edit);
  assert.equal(result.state,'review',edit.noChange);
  assert.deepEqual(edit.addedTests,{before:1,after:2,detected:true});
  assert.equal(cards()[0].header.status,'review');
  assert.equal(items().length,1);
  assert.equal(reports.length,1);
  assert.equal(f.git('show',edit.localCommit+':'+path),(original+extra).trim());
  assert.equal(f.git('show',edit.localCommit+':'+dep),'module.exports=n=>n >= 2;');
  assert.equal(f.git('rev-parse','HEAD'),head);
  assert.equal(f.git('status','--porcelain'),'');
});

test('CommonJS discovery sticks to static local inputs and keeps a diagnostic reservation read-only',async t=>{
  const {f,put,next,cards,items,started}=standalone(t);
  const path='basket.test.cjs';
  const base="const test = require('node:test');\nconst assert = require('node:assert/strict');\n";
  const call="const sum = require('./total.cjs');\n";
  const end="test('simple',()=>assert.equal(1,1));\n";
  put('total.cjs','module.exports=n=>n+1;');
  put('extra.cjs','module.exports=n=>n+2;');
  put(path,base+call+end);
  put('other.test.cjs',base+call+"const extra = require('./extra.cjs');\n"+end);
  put('dynamic.test.cjs',base+call+"const extra = require(name);\n"+end);
  put('hidden.test.cjs',base+call+"const extra = require('./private.cjs');\n"+end);
  put('chain.test.cjs',base+call+"const extra = require('./extra.cjs').other;\n"+end);
  put('scripts.test.cjs',base+call+"throw Error('not a test');\n");
  f.commit();f.start();
  const {createHash}=await import('node:crypto');
  const hash=createHash('sha256').update(JSON.stringify(['demo','checks',path,f.git('rev-parse','HEAD:'+path)])).digest('hex');
  f.db.prepare('INSERT INTO idle_pairs(owner,hash) VALUES(?,?)').run('owner',hash);
  for (let i=0;i<14;i++) await next({checkSuite:async (_,{expected:{revision}})=>({ran:true,revision,passed:true,passedCount:1})});
  assert.equal(started.length,0);
  assert(items().every(row=>JSON.parse(row.args).mode==='diagnostic'));
  assert.deepEqual(items().map(row=>JSON.parse(row.args).files[0]).sort(),['chain.test.cjs','dynamic.test.cjs','other.test.cjs']);
  assert.equal(cards().length,3);
});

test('short direct requests can propose work or read it without granting permission',t=>{
  for (const [command,examples] of [
    ['away choose',['Терра, поработай без меня, пожалуйста!', 'Поработай, пока меня нет.', 'Включи режим «Поработай без меня»']],
    ['away plan demo',['Terra, поработай над demo, пока меня нет!', 'Поработай, пока меня нет, над проектом demo.', 'Поработай без меня над demo, пожалуйста.']],
    ['away',['Как идет работа без меня?', 'Терра, как идёт работа без меня?']],
    ['away log',['Что успела сделать без меня?', 'Что ты успел сделать, пока меня не было?', 'Покажи итоги работы без меня', 'Что ты сделала, пока меня не было?']],
    ['away stop',['Терра, остановись!', 'Стоп, я вернулся.', 'Пожалуйста, перестань работать без меня.', 'Останови серию задач, я вернулась.']]
  ]) for (const phrase of examples) assert.equal(awayPhrase(phrase),command,phrase);
  for(const phrase of ['Терра, не останавливайся', 'Терра, остановись?', 'Включи режим «Поработай без меня»?',
    'Поработай, пока меня нет, два часа', 'Поработай над demo, пока меня нет, но не запускай тесты',
    'Что значит «поработай, пока меня нет»?', 'Пока меня нет, включи полный доступ',
    'Терра, поработай без меня над demo и сделай релиз', 'Скажи «Стоп, я вернулся»',
    'Я вернулся', 'Остановись, если будут ошибки', 'Терра, поработай\nбез меня', 'Поработай над ../demo, пока меня нет',
    'Поработай над demo, пока меня нет, до утра', 'Включи режим доступа', 'Что успела сделать без меня и отправь всем?'])
    assert.equal(awayPhrase(phrase),undefined,phrase);
  const f=fixture(t);
  f.control(awayPhrase('Терра, поработай над demo, пока меня нет.'));
  assert.equal(f.active().state,'pending');
  assert.equal(existsSync(f.board),false);
  assert.equal(awayPhrase('Начать'),undefined);
  assert.equal(awayPhrase('Да!'),undefined);
});

for (const channel of ['telegram','vk']) test(channel+' · count actual cases and disclose gaps across restarts',sandboxed,async t=>{
  const {f,put,js,py,next,cards,items,reports,limits,attempts}=standalone(t,channel);
  put('gate.test.mjs',js().replace("test('combined","if(process.env.WITH_SERVICE){\ntest('combined")+'}\n');
  put('exit.test.mjs',js().replace("test('combined","process.exit(0);\ntest('combined"));
  put('tasks.test.mjs',js()+"test.skip('RAW-SUITE-MESSAGE',()=>{});\ntest.todo('RAW-SUITE-MESSAGE');\n");
  put('test_mixed.py',py+'    @unittest.skip("RAW-SUITE-MESSAGE")\n    def test_later(self): self.fail()\n');
  put('good.test.mjs',js());
  f.commit(); f.start();
  for(let i=0;i<15 && f.active().reason!=='empty';i++) {
    await next();
    f.restart();
  }
  assert.equal(attempts.length,5);
  assert.deepEqual(limits,[]);
  assert.equal(cards().length,5);
  assert.equal(cards().filter(c=>c.criteria[0].mark==='x').length,3);
  assert.equal(cards().filter(c=>c.sections.Evidence.includes('Не засчитано')).length,2);
  assert.equal(reports.length,1);
  assert.match(reports[0].text,/Тестов пройдено · 3/);
  assert.match(reports[0].text,/Не засчитано · 3/);
  assert.match(reports[0].text,/Всего задач · 5/);
  assert.match(reports[0].text,/Без пропусков · 1/);
  assert.match(reports[0].text,/С пропусками · 2/);
  assert.match(reports[0].text,/Нужна сверка · 2/);
  const history=()=>f.control('away log','owner',channel).text;
  assert.match(history(),/Не засчитано · 1/);
  assert.match(history(),/Не засчитано · 2/);
  assert.match(f.control('away','owner',channel).text,/С пропусками · 2/);
  assert.doesNotMatch(history()+reports[0].text+JSON.stringify(cards()),/RAW-SUITE-MESSAGE/);
  assert.ok(items().every(r=>r.phase==='done' && r.road==='closed' && r.receipt===channel+':1'));
  const before=history();
  f.restart();await next();
  assert.equal(history(),before);
  assert.equal(reports.length,1);
});

for(const scenario of ['gone','different','skipped','python']) test('a change that hides the failing case cannot earn a verified fix · '+scenario,sandboxed,async t=>{
  const {f,started,reports,tick,run,cards}=harness(t,1);
  const python=scenario==='python';
  if (python) {
    f.git('rm','-q','sum0.mjs','sum0.test.mjs');
    writeFileSync(join(f.root,'amount.py'),'def value(x): return x\n');
    writeFileSync(join(f.root,'test_amount.py'),"import unittest\nfrom amount import value\nclass Flow(unittest.TestCase):\n"+
      "    def test_zero(self): self.assertEqual(value(0),0)\n    if value(1)>0:\n        def test_limit(self): self.assertEqual(value(-1),0)\n"+
      "    else:\n        def test_limit(self): self.assertEqual(value(0),0)\n");
  } else {
    const other=scenario==='different'?"else test('negative',()=>assert.equal(value(0),0));\n":
      scenario==='skipped'?"else test.skip('negative',()=>{});\n":'';
    writeFileSync(join(f.root,'sum0.mjs'),'export const value=x=>x;\n');
    writeFileSync(join(f.root,'sum0.test.mjs'),"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {value} from './sum0.mjs';\n"+
      "test('zero',()=>assert.equal(value(0),0));\nif(value(1)>0) test('negative',()=>assert.equal(value(-1),0));\n"+other);
  }
  f.commit(); f.start(); await tick();
  let reviews=0;
  const job=await run(async agent=>{
    if(agent!==started[0].agent)reviews++;
    return {state:'completed',text:JSON.stringify(agent===started[0].agent?
      {summary:'Нижняя граница.',edits:[python?{file:'amount.py',before:'return x',after:'return 0'}:
        {file:'sum0.mjs',before:'x=>x',after:'x=>0'}]}:
      {approve:true,reason:'Проверено.'})};
  });
  assert.equal(job.state,'failed');
  assert.equal(JSON.parse(job.edit).checkFailure,'lostCases');
  assert.equal(reviews,0);
  await tick();
  assert.equal(cards()[0].criteria[0].mark,' ');
  assert.doesNotMatch(reports.map(r=>r.text).join('\n'),/Исправление проверено/);
});

test('the initial and reviewed suite retain their skipped cases in the journal',sandboxed,async t=>{
  const {f,started,reports,tick,run,cards}=harness(t,1);
  writeFileSync(join(f.root,'sum0.mjs'),'export const value=x=>x;\n');
  writeFileSync(join(f.root,'sum0.test.mjs'),"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {value} from './sum0.mjs';\n"+
    "test.skip('RAW-SUITE-MESSAGE',()=>{});\ntest('regression',()=>assert.equal(value(-1),0));\n");
  f.commit(); f.start(); await tick();
  const job=await run(async agent=>({state:'completed',text:JSON.stringify(agent===started[0].agent?
    {summary:'Проверена нижняя граница.',edits:[{file:'sum0.mjs',before:'x=>x',after:'x=>Math.max(0,x)'}]}:
    {approve:true,reason:'Проверено.'})}));
  assert.equal(job.state,'review');
  assert.equal(JSON.parse(job.edit).skippedCount,1);
  f.restart();await tick();
  for(const text of [cards()[0].sections.Evidence,reports[0].text,f.control('away log').text,f.control('away').text]){
    assert.match(text,/Не засчитано · 1/);
    assert.doesNotMatch(text,/RAW-SUITE-MESSAGE/);
  }
});

for (const stage of ['finished','after hours','linked','blocked board','stop','closed','withdrawn','new grant'])
  test('after eight days only unfinished roadmap writes keep their proof · '+stage,sandboxed,async t=>{
    const {f,tick,run,started,reports,cards,items}=harness(t,1);
    const file=join(f.root,'sum0.test.mjs');
    writeFileSync(file,readFileSync(file,'utf8')+"test.skip('later',()=>{});\n");
    f.commit();f.start();
    if (stage==='linked') {
      await previousQueue(f);
      await tick();
      const idea=await run('IDEA: Проверь нулевое значение.');
      assert.equal(idea.state,'completed');
    }
    await tick();
    const job=await run();
    assert.equal(job.state,'completed');
    const silent={allowWork:false,allowPlan:false};
    if (stage==='after hours') await tick(silent,null);
    if (stage==='stop' || stage==='new grant') {
      const stopped=f.control('away stop');
      assert.match(stopped.text,/Ждёт записи в RMJ/);
      if (stage==='new grant') f.grant('owner');
    }
    if (stage==='blocked board') await tick({roadctl:{...roadctl,withRepoLock(){throw Error('locked');}}},null);
    if (stage==='closed') await tick({},null);
    if (stage==='withdrawn') { f.p.allowDevelop=false;await tick(silent,null); }
    f.restart();
    const later=Date.now()+8*86400000;
    t.mock.method(Date,'now',()=>later);
    const expire=()=>draft(f.db,f.config,'other',{project:'demo',agent:'terra',task:'Check changes'});
    const exists=()=>!!f.db.prepare('SELECT 1 FROM jobs WHERE id=?').get(job.id);
    await expire();
    const waiting=!['closed','withdrawn','new grant'].includes(stage);
    assert.equal(exists(),waiting);
    if (stage==='withdrawn' || stage==='new grant') {
      assert.equal(f.active(),undefined);
      assert.doesNotMatch(f.control('away log').text,/AW\./);
      return;
    }
    f.restart();await tick({},null);await tick({},null);
    assert.equal(items()[0].road,'closed');
    const journal=()=>f.control('away log').text;
    const saved=journal();
    assert.match(saved,/Тестов пройдено · 1/);
    assert.match(saved,/Не засчитано · 1/);
    assert.match(cards()[0].sections.Evidence,/Пройдено тестов · 1/);
    await expire();
    assert.equal(exists(),false);
    assert.equal(journal(),saved);
    assert.deepEqual([cards().length,started.length,reports.length],[1,stage==='linked'?2:1,0]);
  });

test('open review picks free work in the same page and creates no card for the occupied test',async t=>{
  const {f,tick,started,items,cards}=harness(t,4);
  f.db.prepare("INSERT INTO jobs(id,owner,project,state,files,edit,revision) VALUES('waiting','owner','demo','review',?,?,?)")
    .run('["other.mjs"]','{"tests":["sum0.test.mjs"]}',f.git('rev-parse','HEAD'));
  f.start();await tick();
  assert.equal(started.length,1);
  assert.equal(cards().length,3);
  assert.deepEqual(items().map(r=>JSON.parse(r.args).files[0]).sort(),['sum1.mjs','sum2.mjs','sum3.mjs']);
});

test('open review releasing the same revision wakes an empty series before the next deep scan',async t=>{
  const {f,tick,started,items}=harness(t,1,'vk');
  let now=Date.now(); t.mock.method(Date,'now',()=>now);
  f.db.prepare("INSERT INTO jobs(id,owner,project,state,files,edit,revision) VALUES('waiting','owner','demo','review',?,?,?)")
    .run('["sum0.mjs"]','{"tests":["sum0.test.mjs"]}',f.git('rev-parse','HEAD'));
  f.start();await tick();
  assert.equal(items().length,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM idle_pairs').get().n,0);
  assert.equal(f.active().reason,'empty');
  const due=f.active().due;
  f.restart();
  for (const channel of ['telegram','vk']) {
    const view=f.control('away','owner',channel);
    assert.match(view.text,/уже есть предложения на проверке/);
    assert.doesNotMatch(view.text,/sum0|waiting/);
    assert.match(view.text,/Карточек · 0/);
    const buttons=commandControls(channel,view.actions).channelData[channel].buttons[0];
    assert.ok(buttons.some(b=>b.callback_data.endsWith('list review')));
    assert.ok(buttons.some(b=>b.callback_data.includes('away stop')));
  }
  f.db.prepare("UPDATE jobs SET state='discarded' WHERE id='waiting'").run();
  now+=120001;
  assert.ok(now<due);
  await tick();
  assert.equal(started.length,1);
  assert.equal(items().length,1);
  assert.equal(JSON.parse(items()[0].args).files[0],'sum0.mjs');
  assert.doesNotMatch(f.control('away').text,/уже есть предложения на проверке/);
});

test('open review arriving during a series scan cancels just that snapshot, not the next batch',async t=>{
  const {f,items,tick,started}=harness(t,2);
  f.start();
  let guards=0;
  await refillAway(f.db,f.config,f.active(),()=>{
    if (++guards===2)
      f.db.prepare("INSERT INTO jobs(id,owner,project,state,files,edit,revision) VALUES('waiting','owner','demo','review',?,?,?)")
        .run('["sum0.mjs"]','{"tests":["sum0.test.mjs"]}',f.git('rev-parse','HEAD'));
  });
  assert.equal(items().length,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM idle_pairs').get().n,0);
  await tick();
  assert.equal(started.length,1);
  assert.deepEqual(items().map(r=>JSON.parse(r.args).files[0]),['sum1.mjs']);
});

test('open review shares one source with a different local test only at its own revision',async t=>{
  const {f,items,tick,started}=harness(t,1);
  const sha=f.git('rev-parse','HEAD');
  const edit={root:f.root,branch:'main',tests:['other.test.mjs'],tree:sha,verdict:'approved',answer:'checked'};
  f.db.prepare("INSERT INTO jobs(id,owner,project,state,files,edit,revision) VALUES('waiting','owner','demo','review',?,?,?)")
    .run('["sum0.mjs"]',JSON.stringify(edit),sha.toUpperCase());
  f.db.prepare("INSERT INTO direct_jobs(id,local_only,merge_allowed) VALUES('waiting',1,0)").run();
  f.start();await tick();
  assert.equal(items().length,1);
  assert.equal(started.length,1);
});
