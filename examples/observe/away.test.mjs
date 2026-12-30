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
import { localWorkerAllowed } from './worker.mjs';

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
  assert.equal(awayPhrase('Поработай без меня'),'away');
  assert.equal(awayPhrase('Статус работы без меня?'),'away');
  assert.equal(awayPhrase('Остановись'),'away stop');
  const f=fixture(t);
  const preview=f.control('away plan demo');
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
  const {ownerKey}=await import('./rmj.mjs');
  const config=JSON.parse(readFileSync('.openclaw/openclaw.json'));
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
      const stop=()=>ask('Остановись',{messageId:'103'});
      assert.match((await stop()).text,/остановлена/);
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
