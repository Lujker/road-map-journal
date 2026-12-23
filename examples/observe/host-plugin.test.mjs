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
    writeFileSync(config,JSON.stringify({channels:{telegram:{allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}},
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
      let tool;
      plugin.register({registerTool(f,n){if(n.name==='atlas_task')tool=f},registerCommand(){},runtime:{config:{current:()=>config}}});
      const api=tool.create({config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}});
      const args={action:'hostTests',project:'demo',tests:['demo.test.mjs']};
      assert.equal((await api.execute('check',{...args,task:'extra'})).isError,true);
      const result=await api.execute('check',args);
      assert.equal(JSON.parse(result.content[0].text).passed,true);
      assert.doesNotMatch(JSON.stringify(result),/untrusted-instruction/);
    `);
    rmSync(config);
    assert.equal(JSON.parse(cli('off')).mode,'off');
  });
