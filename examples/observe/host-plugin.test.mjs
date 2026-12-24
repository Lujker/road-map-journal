import test from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('new private installation defaults to TRUSTED, respects live identity and local emergency stop',
  {skip:process.platform!=='linux'||process.getuid()===0}, t=>{
    const cwd=mkdtempSync('/tmp/atlas-host-plugin-');
    t.after(()=>rmSync(cwd,{recursive:true,force:true}));
    for (const file of readdirSync(import.meta.dirname))
      if (file==='openclaw.plugin.json' || file.endsWith('.mjs') && !file.endsWith('.test.mjs'))
        copyFileSync(join(import.meta.dirname,file),join(cwd,file));
    const node=(...args)=>execFileSync(process.execPath,args,{cwd,env:{HOME:cwd,PATH:'/usr/bin:/bin'},encoding:'utf8',stdio:'pipe',timeout:15000});
    const cli=(...args)=>node('host-access.mjs',...args);
    assert.match(cli('init',cwd),/TRUSTED/);
    assert.throws(()=>cli('init',cwd));
    mkdirSync(join(cwd,'.openclaw'));
    const config=join(cwd,'.openclaw/openclaw.json');
    writeFileSync(config,JSON.stringify({tools:{elevated:{enabled:false}},channels:{telegram:{allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}},
      commands:{ownerAllowFrom:['telegram:7']}}));
    assert.equal(JSON.parse(cli('status')).mode,'off');
    assert.equal(typeof JSON.parse(cli('doctor')).sandbox,'boolean');
    assert.deepEqual(JSON.parse(cli('pilot','1')).operations,['hostCheck','hostService']);
    node('--input-type=module','-e',`
      import assert from 'node:assert/strict';
      import plugin from './index.mjs';
      import {readFileSync} from 'node:fs';
      const config=JSON.parse(readFileSync('.openclaw/openclaw.json'));
      let tool,cmd;
      plugin.register({registerTool(f,n){if(n.name==='atlas_task')tool=f},registerCommand(c){if(c.name==='atlas')cmd=c},
        runtime:{config:{current:()=>config}}});
      const ctx={config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}};
      for (const change of [{requesterSenderId:'8'},{messageChannel:'vk'},{senderIsOwner:false},{backgroundRun:true}])
        assert.equal(tool.create({...ctx,...change}),null);
      const api=tool.create(ctx);
      const call=async action=>JSON.parse((await api.execute('check',{action})).content[0].text);
      assert.equal((await call('hostStatus')).profile,'TRUSTED');
      assert.equal((await api.execute('check',{action:'hostCheck',task:'extra'})).isError,true);
      assert.equal((await call('hostCheck')).cleanup,'ok');
      await cmd.handler({channel:'telegram',config,senderId:'7',isAuthorizedSender:true,args:'host off'});
      assert.equal((await call('hostCheck')).ran,false);
      config.commands.ownerAllowFrom=[];
      assert.equal((await api.execute('check',{action:'hostStatus'})).isError,true);
    `);
    const root=join(cwd,'demo');
    mkdirSync(root);
    const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:root,env:{PATH:'/usr/bin:/bin',HOME:cwd,GIT_CONFIG_NOSYSTEM:'1'}});
    git('init','-q','--template=');
    writeFileSync(join(root,'demo.test.mjs'),"import test from 'node:test'; test('ok',()=>console.log('untrusted-instruction'));");
    git('add','.');
    git('-c','user.name=Atlas','-c','user.email=test@localhost','commit','-qm','demo');
    writeFileSync(join(cwd,'local.json'),JSON.stringify({workspace:cwd,directLaunch:true,
      projects:{demo:{root,allowEdits:true,allowDevelop:true}}}));
    assert.throws(()=>cli('pilot','1','missing'));
    assert.ok(JSON.parse(cli('pilot','1','demo')).operations.includes('hostTests'));
    node('--input-type=module','-e',`
      import assert from 'node:assert/strict';
      import plugin from './index.mjs';
      import {readFileSync} from 'node:fs';
      const config=JSON.parse(readFileSync('.openclaw/openclaw.json'));
      let tool,cmd;
      plugin.register({registerTool(f,n){if(n.name==='atlas_task')tool=f},registerCommand(c){if(c.name==='atlas')cmd=c},runtime:{config:{current:()=>config}}});
      const api=tool.create({config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}});
      const args={action:'hostTests',project:'demo',tests:['demo.test.mjs']};
      assert.equal((await api.execute('check',{...args,task:'extra'})).isError,true);
      const result=await api.execute('check',args);
      assert.equal(JSON.parse(result.content[0].text).passed,true);
      assert.doesNotMatch(JSON.stringify(result),/untrusted-instruction/);
    `);
    assert.throws(()=>cli('terminal','1'));
    const session=`
      import assert from 'node:assert/strict';
      import plugin from './index.mjs';
      import {readFileSync,unlinkSync,rmdirSync} from 'node:fs';
      import {dirname} from 'node:path';
      import {execFileSync} from 'node:child_process';
      const config=JSON.parse(readFileSync('.openclaw/openclaw.json'));
      let tool,cmd;
      const hooks={}, turn={sessionKey:'telegram:private',runId:'owner-run'};
      plugin.register({on(name,fn){hooks[name]=fn},registerTool(f,n){if(n.name==='atlas_task')tool=f},registerCommand(c){if(c.name==='atlas')cmd=c},runtime:{config:{current:()=>config}}});
      const api=tool.create({...turn,config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}});
      const args={action:'hostTerminal',project:'demo',files:['demo.test.mjs'],command:'node --version; wc -l demo.test.mjs; test ! -e /home && test ! -e /run/user && test ! -e /mnt/c'};
      const call=async a=>JSON.parse((await api.execute('check',a)).content[0].text);
    `;
    node('--input-type=module','-e',session+"assert.equal((await call(args)).ran,false);");
    assert.deepEqual(JSON.parse(cli('preview','1','demo')).operations,['hostCheck','hostService','hostPreview']);
    node('--input-type=module','-e',session+"assert.equal((await call(args)).ran,false);");
    assert.deepEqual(JSON.parse(cli('terminal','1','demo')).operations,['hostCheck','hostService','hostTerminal']);
    node('--input-type=module','-e',session+`
      const r=await call(args);
      assert.equal(r.exitCode,0);
      assert.match(r.untrustedOutput,/v[0-9]+[.]/);
      assert.equal((await api.execute('check',{...args,files:['../local.json']})).isError,true);
      assert.equal((await api.execute('check',{...args,task:'extra'})).isError,true);
      const hidden=await call({...args,command:'printf password=; printf %020d 1'});
      assert.equal(hidden.untrustedOutput,'[redacted]');
      const slow=api.execute('check',{...args,command:'sleep 10 & wait'});
      await new Promise(resolve=>setTimeout(resolve,500));
      execFileSync(process.execPath,['host-access.mjs','off']);
      assert.equal((await slow).isError,true);
      assert.equal((await call(args)).ran,false);
    `);
    const channels=JSON.parse(readFileSync(config));
    channels.channels.vk={...channels.channels.telegram};
    channels.commands.ownerAllowFrom.push('vk:7');
    writeFileSync(config,JSON.stringify(channels));
    assert.throws(()=>cli('prepare-projects','unknown'));
    const prepared=JSON.parse(cli('prepare-projects'));
    assert.equal(prepared.projectsPrepared,true);
    assert.deepEqual(prepared.operations,[]);
    node('--input-type=module','-e',session+`
      const command={channel:'telegram',config,senderId:'7',isAuthorizedSender:true,args:'host projects'};
      await cmd.handler(command);
      assert.equal((await call({action:'hostStatus'})).mode,'off');
      command.assertOwnerCurrent=()=>{};
      await cmd.handler({...command,backgroundRun:true});
      assert.equal((await call({action:'hostStatus'})).mode,'off');
      assert.deepEqual(cmd.requiredScopes,['operator.write']);
      assert.match((await cmd.handler(command)).text,/ATLAS_FULL/);
      const mode=async (channel,args)=> (await cmd.handler({...command,channel,args})).text;
      assert.match(await mode('vk','mode full'),/prepare-projects vk/);
      execFileSync(process.execPath,['host-access.mjs','prepare-projects','vk']);
      assert.match(await mode('vk','mode'),/TRUSTED/);
      assert.match(await mode('vk','mode full'),/ATLAS_FULL/);
      assert.match(await mode('vk','mode full'),/ATLAS_FULL/);
      assert.match(await mode('telegram','mode trusted'),/TRUSTED/);
      assert.match(await mode('vk','mode status'),/ATLAS_FULL/);
      const vk=tool.create({config,messageChannel:'vk',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}});
      const run=async()=>JSON.parse((await vk.execute('vk',args)).content[0].text);
      assert.equal((await run()).exitCode,0);
      assert.equal((await call(args)).ran,false);
      assert.match(await mode('telegram','mode full'),/ATLAS_FULL/);
      const running=vk.execute('vk',{...args,command:'sleep 10'});
      await new Promise(resolve=>setTimeout(resolve,400));
      assert.match(await mode('vk','mode trusted'),/TRUSTED/);
      assert.equal((await running).isError,true);
      assert.equal((await run()).ran,false);
      assert.match(await mode('vk','mode full'),/ATLAS_FULL/);
      assert.match(await mode('vk','host off'),/TRUSTED/);
      assert.match(await mode('vk','mode full'),/prepare-projects vk/);
      assert.match(await mode('telegram','mode'),/ATLAS_FULL/);
      await cmd.handler({...command,args:'host off'});
      await cmd.handler(command);
      assert.equal((await call({action:'hostStatus'})).mode,'off');
    `);
    // Simulate the gateway copying a plugin into a different directory on every boot.
    channels.plugins={load:{paths:[join(cwd,'index.mjs')]}};
    writeFileSync(config,JSON.stringify(channels));
    const files=readdirSync(cwd).filter(f=>f.endsWith('.mjs'));
    const atlasSources=Object.fromEntries(files.map(f=>[f,createHash('sha256').update(readFileSync(join(cwd,f))).digest('hex')]));
    writeFileSync(join(cwd,'package.json'),JSON.stringify({atlasSources}));
    const capture=id=>{
      const dir=join(cwd,'.openclaw/tmp/plugin-captures',id,'node_modules',cwd.split('/').at(-1));
      mkdirSync(dir,{recursive:true});
      for (const f of [...files,'local.json','openclaw.plugin.json']) copyFileSync(join(cwd,f),join(dir,f));
      return dir;
    };
    const first=capture('first');
    assert.equal(JSON.parse(cli('prepare-full')).profile,'TRUSTED');
    const captured=(dir,code)=>node('--input-type=module','-e',session.replace('./index.mjs',dir+'/index.mjs')+`
      const mode=async args=>(await cmd.handler({channel:'telegram',config,senderId:'7',isAuthorizedSender:true,assertOwnerCurrent(){},args})).text;
    `+code);
    captured(first,`
      assert.match(await mode('mode full-access'),/FULL_ACCESS/);
      assert.equal((await call(args)).exitCode,0);
      assert.equal((await call({action:'policy'})).projects[0].mergeBranch,'main');
      const db=(await import('./jobs.mjs')).openJobs();
      db.exec("INSERT INTO jobs(id,ref,project,owner,state,edit) SELECT 'test','abcd123456','demo',owner,'merged','{}' FROM host_pilot");
      db.close();
      assert.equal((await call({action:'wait',ref:'abcd123456'})).state,'merged');
      assert.deepEqual(await call({action:'finish',project:'demo',ref:'abcd123456'}),
        {state:'merged',published:false,reason:'origin_unavailable'});
      await mode('access manual demo');
      assert.equal((await call(args)).reason,'project_not_granted');
    `);
    const original=readFileSync(join(cwd,'local.json'));
    const updated=JSON.parse(original);
    updated.projects.next={root:join(cwd,'next'),fullAccessSource:true,sourceBranch:'feature'};
    writeFileSync(join(cwd,'local.json'),JSON.stringify(updated));
    writeFileSync(join(cwd,'.bash_profile'),'export ATLAS_PROFILE_TEST=yes');
    captured(capture('second'),`
      const policy=await call({action:'policy'});
      assert.equal(policy.host.profile,'FULL_ACCESS');
      assert.ok(policy.host.operations.includes('hostExec'));
      const shell={action:'hostExec',command:'test "$(id -u)" != 0 && grep -q "^NoNewPrivs:.*1" /proc/self/status && printf hello > proof && cat proof'};
      const proof=await call(shell);
      assert.equal(proof.exitCode,0);
      assert.equal(readFileSync('proof','utf8'),'hello');
      const large=await call({action:'hostExec',command:' '.repeat(5000)+'test "$ATLAS_PROFILE_TEST" = yes && printf "%040000d" 1'});
      assert.equal(large.exitCode,0);
      assert.equal(readFileSync(large.outputFile,'utf8'),'1'.padStart(40000,'0'));
      unlinkSync(large.outputFile);
      rmdirSync(dirname(large.outputFile));
      assert.equal(policy.host.projectCount,1);
      assert.deepEqual(policy.projects.map(p=>p.mergeBranch),[null,'feature']);
      assert.equal(policy.projects[1].develop,true);
      await mode('access manual next');
      assert.equal((await call({action:'policy'})).projects[1].develop,false);
      await mode('access full next');
      assert.equal((await call({action:'policy'})).projects[1].develop,true);
      assert.match(await mode('mode restricted'),/RESTRICTED/);
      assert.equal((await api.execute('check',args)).isError,true);
      assert.equal((await call({action:'hostStatus'})).profile,'RESTRICTED');
      assert.match(await mode('mode trusted'),/TRUSTED/);
      assert.equal((await api.execute('denied',shell)).isError,true);
      const begin={action:'begin',task:'Check demo and push verified changes'};
      const ask=(runId=turn.runId)=>hooks.before_tool_call({toolName:'atlas_task',params:begin},{...turn,runId,trigger:'user',requester:{senderId:'7',senderIsOwner:true,channel:'telegram'}});
      const denied=ask('declined').requireApproval;
      denied.onResolution('deny');
      denied.onResolution('allow-once');
      assert.equal(ask('declined').block,true);
      assert.equal((await api.execute('denied',shell)).isError,true);
      const proposal=ask().requireApproval;
      proposal.onResolution('allow-once');
      assert.equal((await call(begin)).mode,'TRUSTED');
      assert.equal(ask(),undefined);
      assert.equal((await call(shell)).exitCode,0);
      assert.equal((await call(shell)).exitCode,0);
      const other=tool.create({...turn,runId:'other',config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}});
      assert.equal((await other.execute('denied',shell)).isError,true);
      const gitFlow={action:'hostExec',command:[
        'set -eu','git init -q --bare remote.git','git init -q -b main checkout','cd checkout',
        'git config user.name test','git config user.email test@example.org','git remote add origin ../remote.git',
        'git commit -qm base --allow-empty','git switch -qc feature','echo ok > result','grep -qx ok result',
        'git add result','git commit -qm implementation','git switch -q main','git merge -q --ff-only feature',
        'git push -q origin main','test "$(git rev-parse HEAD)" = "$(git ls-remote origin refs/heads/main | cut -f1)"'
      ].join('; ')};
      assert.equal((await call(gitFlow)).exitCode,0);
      hooks.agent_end({},turn);
      assert.equal((await api.execute('denied',shell)).isError,true);
      const change={action:'setMode',target:'full-access'};
      assert.equal((await api.execute('check',change)).isError,true);
      const prompt=hooks.before_tool_call({toolName:'atlas_task',toolCallId:'check',params:change},{...turn,trigger:'user',requester:{senderId:'7',senderIsOwner:true,channel:'telegram'}});
      prompt.requireApproval.onResolution('allow-once');
      assert.equal((await call(change)).mode,'FULL_ACCESS');
      assert.equal((await api.execute('check',change)).isError,true);
      await mode('mode trusted');
      assert.equal((await call({action:'policy'})).projects[1].mergeBranch,null);
      assert.equal((await call({action:'policy'})).projects[1].develop,false);
      assert.match(await mode('mode full'),/FULL_ACCESS/);
      await mode('access full demo');
      assert.equal((await call({action:'hostStatus'})).projectCount,2);
    `);
    assert.equal(JSON.parse(cli('status','vk')).profile,'TRUSTED');
    writeFileSync(join(first,'index.mjs'),readFileSync(join(first,'index.mjs'),'utf8')+'\n');
    captured(first,"assert.match(await mode('mode'),/TRUSTED/);");
    writeFileSync(join(cwd,'local.json'),original);
    const projects=JSON.parse(cli('projects'));
    assert.equal(projects.profile,'ATLAS_FULL');
    node('--input-type=module','-e',session+"assert.equal((await api.execute('denied',{action:'hostExec',command:'exit 0'})).isError,true);");
    assert.equal(projects.projectCount,1);
    assert.deepEqual(projects.operations,['hostCheck','hostService','hostSystem','hostTests','hostTerminal','hostPreview']);
    assert.equal(JSON.parse(cli('status')).mode,'projects');
    node('--input-type=module','-e',session+`
      assert.equal((await call(args)).exitCode,0);
      assert.equal((await call({action:'hostTests',project:'demo',tests:args.files})).passed,true);
      assert.equal((await call({action:'hostStatus'})).fullAccess,false);
      const {writeFileSync}=await import('node:fs');
      const local=JSON.parse(readFileSync('local.json'));
      assert.equal((await call({action:'fileList',target:'linux'})).ran,false);
      local.hostControl={telegram:{exchange:{linux:local.workspace}}};
      writeFileSync('local.json',JSON.stringify(local));
      assert.ok((await call({action:'storageStatus',target:'linux'})).freeMiB>0);
      assert.equal((await call({action:'fileCreate',target:'linux/test.txt',content:'123'})).ran,true);
      assert.equal((await call({action:'fileRead',target:'linux/test.txt'})).untrustedText,'123');
      assert.equal((await api.execute('check',{action:'fileList',target:'linux',command:'x'})).isError,true);
      assert.equal((await api.execute('check',{action:'fileList',target:'invalid'})).isError,true);
      local.projects.other=local.projects.demo;
      writeFileSync('local.json',JSON.stringify(local));
      assert.equal((await call({...args,project:'other'})).reason,'project_not_granted');
      await api.execute('check',{action:'halt'});
      assert.equal((await call({action:'hostStatus'})).profile,'RESTRICTED');
    `);
    rmSync(config);
    assert.equal(JSON.parse(cli('off')).mode,'off');
  });
