import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openJobs } from './jobs.mjs';
import { awayControl, awayPhrase, localControl, localSchema, localTick } from './local-run.mjs';
import { awayRun, localPermission, localState, pauseLocal } from './local-lease.mjs';
import * as roadctl from '../../scripts/roadctl.mjs';
import { awayBoard, boardCard, syncRoad } from './journal.mjs';
import { copyHints } from './rmj.mjs';
import { commandControls, isButton } from './notify.mjs';
import { idleStatus } from './idle-initiative.mjs';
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
  const control=(command,owner='owner',channel='telegram')=>awayControl(db,config,owner,command,channel,awayBoard,()=>{});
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
      const preview=await ask(plan);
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
      const stop=()=>ask('Остановись',{messageId:'103'});
      assert.match((await stop()).text,/остановлена/);
      await cycle();
      assert.doesNotMatch(board(),/ — (ready|doing)/);
      assert.equal(run(),undefined);
      assert.match((await cmd(start)).text,/устарело/);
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
  writeFileSync(join(dir,'local.json'),JSON.stringify({workspace:config.workspace,directLaunch:true,
    projects:{demo:{root,allowEdits:true,allowDevelop:true}}}));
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
  const run=async (text='SKIP: known')=>{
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

test('a direct owner assignment blocks analysis and an ignored project cannot resume after restart',async t=>{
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
  assert.equal((await run('IDEA: Добавить тест на точную границу допуска.')).state,'completed');
  f.restart();
  await tick();
  assert.equal(started.length,2);
  assert.equal(reports.length,0);
  assert.equal(items()[0].id,items()[1].analysis_id);
  assert.equal(cards().length,1);
  const checked=await run(async agent=>{
    const change=agent===started[1].agent;
    return {state:'completed',text:JSON.stringify(change?
      {summary:'Проверено граничное значение.',edits:[{file:'sum0.test.mjs',before:original,after:original+extra}]}:
      {approve:true,reason:'Граница подтверждена.',proof:['n >= 2','n > 2']})};
  });
  assert.equal(checked.state,'review',checked.result);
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
  if (channel==='vk') assert.doesNotMatch(summary.text+reports[0].text,/[\x60*]/);
  const ordinary=idleStatus(f.db,'owner',f.config,{sample:true});
  assert.equal(ordinary.history.length,0);
  assert.equal(ordinary.week.ready,0);
  const [card]=cards();
  assert.equal(card.header.id,review);
  assert.equal(card.header.status,'review');
  assert.match(card.sections.Evidence,/1 → 2/);
  assert.ok(card.sections.Handoff.includes(checked.ref));
  assert.equal(items()[1].receipt,channel+':1');
  assert.equal(f.git('rev-parse','HEAD'),head);
  assert.equal(f.git('status','--porcelain'),'');
  assert.equal(f.active().state,'active');
  assert.equal(f.active().reason,'empty');
  const edit=JSON.parse(f.db.prepare('SELECT edit FROM jobs WHERE id=?').get(checked.id).edit);
  assert.equal(edit.addedTests.detected,true);
  assert.notEqual(edit.reviewer,checked.agent);
  assert.ok(edit.localCommit);
  assert.equal(f.git('show',edit.localCommit+':sum0.test.mjs'),(original+extra).trim());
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

test('uncertain channel delivery is not replayed after the gateway restarts',async t=>{
  const {f,tick,run,items}=harness(t,1);
  f.start();await tick();
  await run('IDEA: Проверить точную границу.');
  await tick();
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

test('a model saying no signal cannot hide a failing real suite and source correction never updates main',sandboxed,async t=>{
  const {f,started,reports,tick,run,cards}=harness(t,1);
  writeFileSync(join(f.root,'sum0.mjs'),'// Clamp negative values to zero.\nexport const value=x=>x;\n');
  writeFileSync(join(f.root,'sum0.test.mjs'),"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {value} from './sum0.mjs';\ntest('regression',()=>assert.equal(value(-1),0));\n");
  f.commit();
  const head=f.git('rev-parse','HEAD');
  f.start();
  await tick();
  const first=await run('SKIP: no_signal');
  assert.match(first.result,/^FIX:/);
  await tick();
  assert.equal(started.length,2);
  assert.equal(reports.length,0);
  const fixed=await run(async agent=>({state:'completed',text:JSON.stringify(agent===started[1].agent?
    {summary:'Отрицательное значение теперь даёт ноль.',edits:[{file:'sum0.mjs',before:'x=>x',after:'x=>Math.max(0,x)'}]}:
    {approve:true,reason:'Результат соответствует исходному требованию.'})}));
  assert.equal(fixed.state,'review',fixed.result);
  await tick();
  assert.equal(cards().length,1);
  assert.equal(cards()[0].header.status,'review');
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

test('stop inside the provider call prevents follow-up work, review and delivery even with an ordinary lease',async t=>{
  const {f,started,tick,run,cards,items,reports}=harness(t,1);
  localControl(f.db,f.config,'owner',{action:'localResume'});
  f.start();
  await tick();
  const actual=await run(async()=>{
    f.control('away stop');
    return {state:'completed',text:'IDEA: Добавить тест на границу.'};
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
    assert.doesNotMatch(text,/Сейчас ·/);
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
