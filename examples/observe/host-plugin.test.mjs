import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
      import {readFileSync} from 'node:fs';
      import {execFileSync} from 'node:child_process';
      const config=JSON.parse(readFileSync('.openclaw/openclaw.json'));
      let tool,cmd;
      plugin.register({registerTool(f,n){if(n.name==='atlas_task')tool=f},registerCommand(c){if(c.name==='atlas')cmd=c},runtime:{config:{current:()=>config}}});
      const api=tool.create({config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}});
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
      assert.match((await cmd.handler(command)).text,/ATLAS_FULL/);
      await cmd.handler({...command,args:'host off'});
      await cmd.handler(command);
      assert.equal((await call({action:'hostStatus'})).mode,'off');
    `);
    const projects=JSON.parse(cli('projects'));
    assert.equal(projects.profile,'ATLAS_FULL');
    assert.equal(projects.projectCount,1);
    assert.deepEqual(projects.operations,['hostCheck','hostService','hostSystem','hostTests','hostTerminal','hostPreview']);
    assert.equal(JSON.parse(cli('status')).mode,'projects');
    node('--input-type=module','-e',session+`
      assert.equal((await call(args)).exitCode,0);
      assert.equal((await call({action:'hostTests',project:'demo',tests:args.files})).passed,true);
      assert.equal((await call({action:'hostStatus'})).fullAccess,false);
      const {writeFileSync}=await import('node:fs');
      const local=JSON.parse(readFileSync('local.json'));
      local.projects.other=local.projects.demo;
      writeFileSync('local.json',JSON.stringify(local));
      assert.equal((await call({...args,project:'other'})).reason,'project_not_granted');
      await api.execute('check',{action:'halt'});
      assert.equal((await call({action:'hostStatus'})).profile,'RESTRICTED');
    `);
    rmSync(config);
    assert.equal(JSON.parse(cli('off')).mode,'off');
  });
