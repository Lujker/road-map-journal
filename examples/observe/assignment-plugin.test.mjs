import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, copyFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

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
      assert.equal((await call('new',{action:'end',ref:first.assignment})).closed,true);
      assert.deepEqual(await call('new',{action:'discoverAssignments'}),[]);
    `],{cwd:dir,env:{HOME:dir,PATH:process.env.PATH},stdio:'pipe'});
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
