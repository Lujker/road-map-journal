import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, copyFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

test('Gateway can require the complete plugin synchronously',()=>{
  assert.equal(createRequire(import.meta.url)('./index.mjs').default.id,'atlas-control');
});

test('plugin discovers and reauthorizes progress after a lost run', () => {
  const dir=mkdtempSync('/tmp/atlas-assignment-plugin-');
  try {
    for (const file of readdirSync(import.meta.dirname))
      if (file==='openclaw.plugin.json' || file.endsWith('.mjs') && !file.endsWith('.test.mjs')) copyFileSync(join(import.meta.dirname,file),join(dir,file));
    writeFileSync(join(dir,'local.json'),JSON.stringify({workspace:dir,directLaunch:true,projects:{}}));
    mkdirSync(join(dir,'.openclaw'));
    writeFileSync(join(dir,'.openclaw/openclaw.json'),JSON.stringify({tools:{elevated:{enabled:false}},channels:{telegram:{allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}},commands:{ownerAllowFrom:['telegram:7']}}));
    execFileSync(process.execPath,['--input-type=module','-e',`
      import assert from 'node:assert/strict';
      import plugin, {ownerKey} from './index.mjs';
      import {openJobs} from './jobs.mjs';
      const config={tools:{elevated:{enabled:false}},channels:{telegram:{allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}},commands:{ownerAllowFrom:['telegram:7']}};
      const db=openJobs();
      db.prepare('INSERT INTO host_pilot(owner,instance,boot,issued,scope) VALUES(?,?,?,?,?)').run(ownerKey(config,'telegram','7'),process.cwd(),'atlas-pending-v1',Date.now()-1,'owner-v1:'+JSON.stringify([process.cwd(),null]));
      db.close();
      let tool; const hooks={};
      plugin.register({on(n,f){hooks[n]=f},registerTool(f,n){if(n.name==='atlas_task')tool=f},registerCommand(){},runtime:{config:{current:()=>config}}});
      const turn=id=>({sessionKey:'s',runId:id,config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}});
      const api=id=>tool.create(turn(id));
      const begin={action:'begin',task:'goal'};
      const ask=(id,args)=>hooks.before_tool_call({toolName:'atlas_task',params:args},{...turn(id),trigger:'user',requester:{senderId:'7',senderIsOwner:true,channel:'telegram'}});
      const call=async (id,args)=>{const r=await api(id).execute('call',args); return r.isError?r:JSON.parse(r.content[0].text)};
      ask('old',begin).requireApproval.onResolution('allow-once');
      const first=await call('old',begin);
      assert.equal(first.mode,'TRUSTED');
      const found=await call('new',{action:'discoverAssignments'});
      assert.equal(found[0].id,first.assignment);
      const resume={...begin,ref:first.assignment};
      assert.equal((await call('new',resume)).isError,true);
      ask('new',resume).requireApproval.onResolution('allow-once');
      assert.equal((await call('new',resume)).assignment,first.assignment);
      assert.equal((await call('old',{action:'end'})).closed,true);
      assert.equal((await call('new',{action:'discoverAssignments'})).length,1);
      hooks.run_stopped({runIds:['new']});
      assert.equal((await call('new',{action:'discoverAssignments'}))[0].attached,false);
      assert.equal((await call('new',resume)).isError,true);
      assert.equal((await call('new',{action:'end',ref:first.assignment})).next,'inspect');

      const runId='checklist';
      ask(runId,begin).requireApproval.onResolution('allow-once');
      const started=await call(runId,begin);
      assert.equal(started.mode,'TRUSTED');
      assert.deepEqual(await call(runId,{action:'end'}),{closed:false,next:'plan'});
      await call(runId,{action:'checklist',criteria:['RC','LTSC','ZIP']});
      await call(runId,{action:'checklist',item:1,outcome:'done',evidence:'RC проверен'});
      await call(runId,{action:'checklist',item:2,outcome:'blocked',evidence:'Пробовал: получить доступ к LTSC; Нужен владелец: кто предоставит доступ?'});
      const continuing=await call(runId,{action:'end'});
      assert.equal(continuing.closed,false);
      assert.equal(continuing.next,'continue');
      assert.equal(continuing.item.item,3);
      const revision=hooks.before_agent_finalize({},{sessionKey:'s',runId});
      assert.equal(revision.action,'revise');
      assert.ok(revision.retry.instruction);
      await call(runId,{action:'checklist',item:3,outcome:'done',evidence:'ZIP проверен'});
      const blocked=await call(runId,{action:'end'});
      assert.equal(blocked.closed,false);
      assert.equal(blocked.next,'blocked');
      const detached=(await call(runId,{action:'discoverAssignments'})).filter(item=>item.id===started.assignment);
      assert.equal(detached.length,1);
      assert.equal(detached[0].id,started.assignment);
      assert.equal(detached[0].attached,false);
      assert.deepEqual(detached[0].items.map(item=>[item.title,item.evidence]),[
        ['RC','RC проверен'],
        ['LTSC','Пробовал: получить доступ к LTSC; Нужен владелец: кто предоставит доступ?'],
        ['ZIP','ZIP проверен']
      ]);
      const resumed={...begin,ref:started.assignment};
      assert.equal((await call(runId,resumed)).isError,true);
      const nextRunId='after-blocker';
      const note='Уточнение. Второй источник уже доступен.\\n\\nB1, 500\\n  B2,\\t250';
      const prompt=id=>({...turn(id),trigger:'user',senderId:'7',channel:'telegram'});
      const restricted=prompt('chat-only');
      const guide=hooks.before_prompt_build({currentUserMessage:'Используй только текст диалога. Сверь суммы и дождись моего ответа.'},restricted);
      assert.match(guide.prependContext,/Use only this chat/);
      const before=(toolName,params={},ctx=restricted)=>hooks.before_tool_call({toolName,params},ctx);
      for (const tool of ['read','browser','exec','atlas_owner','web_search','write'])
        assert.equal(before(tool)?.block,true,tool);
      assert.equal(before('dispatch_action',{id:'x:atlas_owner'})?.block,true);
      assert.equal(before('dispatch_action',{id:'x:atlas_task',args:{action:'checklist'}}),undefined);
      assert.equal(before('atlas_task',{action:'hostExec'})?.block,true);
      assert.equal(before('atlas_task',{action:'checklist'}),undefined);
      assert.equal(before('read',{},prompt('other')),undefined);
      assert.equal(before('read',{},{...restricted,sessionKey:'other'}),undefined);
      const consent=ask(restricted.runId,begin).requireApproval;
      assert.match(consent.description,/только (?:этот чат|переписка)/i);
      assert.doesNotMatch(consent.description,/push/);
      consent.onResolution('deny');
      assert.equal(hooks.before_agent_finalize({},restricted),undefined);
      const handoff=prompt('needs-approval');
      hooks.before_prompt_build({currentUserMessage:'Дождись моего ответа. Используй только этот чат.'},handoff);
      assert.equal(hooks.before_agent_finalize({},{...handoff,isGroup:true}),undefined);
      assert.equal(hooks.before_agent_finalize({sessionKey:'other'},handoff),undefined);
      assert.equal(hooks.before_agent_finalize({},handoff)?.retry.idempotencyKey,'atlas-start');
      assert.equal(hooks.before_agent_finalize({},handoff),undefined);
      assert.equal((await call(handoff.runId,begin)).isError,true);
      // With two open goals Atlas must not guess. The explicit ref still
      // needs fresh approval for the entire amended text.
      const denied='declined';
      for(const id of [denied,nextRunId]){
        const hint=hooks.before_prompt_build({currentUserMessage:note},prompt(id));
        assert(!hint.prependContext.includes(started.assignment));
        const approval=ask(id,resumed).requireApproval;
        assert(approval.description.includes(note.replaceAll('\\n','\\n│ ')));
        approval.onResolution(id===denied?'deny':'allow-once');
        if(id===denied) {
          assert.equal((await call(id,resumed)).isError,true);
          const prior=(await call(id,{action:'discoverAssignments'})).find(row=>row.id===started.assignment);
          assert.equal(prior.goal,begin.task);
          assert.equal(prior.attached,false);
        }
      }
      // The new run has consent but time can briefly move back before the
      // local grant. It may attach only after the actual grant time.
      const clock=openJobs(),issued=clock.prepare('SELECT issued FROM host_pilot').get().issued;
      const actual=Date.now;
      let now=issued-10;
      Date.now=()=>now;
      const resumeAttempt=call(nextRunId,resumed);
      assert.equal(clock.prepare('SELECT binding FROM assignment_progress WHERE id=?').get(started.assignment).binding,null);
      now=issued;
      const back=await resumeAttempt;
      assert.equal(back.assignment,started.assignment);
      assert.equal(back.goal,begin.task+'\\nДополнение владельца · '+note);
      assert.equal((await call(nextRunId,{action:'begin',ref:started.assignment})).goal,back.goal);
      Date.now=actual;
      clock.close();
      await call(nextRunId,{action:'checklist',item:2,outcome:'done',evidence:'LTSC проверен'});
      const review=await call(nextRunId,{action:'end'});
      assert.equal(review.next,'continue');
      await call(nextRunId,{action:'checklist',item:review.item.item,outcome:'done',evidence:'RC, LTSC и ZIP проверены по результатам'});
      assert.deepEqual(await call(nextRunId,{action:'end'}),{closed:true,next:'ready'});
      assert.equal(hooks.before_agent_finalize({},{sessionKey:'s',runId:'after-blocker'}),undefined);
      assert.equal((await call(nextRunId,{action:'discoverAssignments'})).length,1);
    `],{cwd:dir,env:{HOME:dir,PATH:process.env.PATH},stdio:'pipe'});
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
