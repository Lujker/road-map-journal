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
    assert.match(cli('init',cwd),/TRUSTED.*Gateway/);
    assert.throws(()=>cli('init',cwd));
    mkdirSync(join(cwd,'.openclaw'));
    const config=join(cwd,'.openclaw/openclaw.json');
    writeFileSync(config,JSON.stringify({tools:{elevated:{enabled:false}},channels:{telegram:{allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}},
      commands:{ownerAllowFrom:['telegram:7']}}));
    assert.equal(JSON.parse(cli('status')).mode,'off');
    const doctor=JSON.parse(cli('doctor'));
    assert.equal(typeof doctor.sandbox,'boolean');
    assert.ok(doctor.gateway.level);
    assert.deepEqual(JSON.parse(cli('pilot','1')).operations,['hostCheck','hostService']);
    node('--input-type=module','-e',`
      import assert from 'node:assert/strict';
      import plugin from './index.mjs';
      import {readFileSync} from 'node:fs';
      const config=JSON.parse(readFileSync('.openclaw/openclaw.json'));
      let tool,cmd,callback;
      plugin.register({registerTool(f,n){if(n.name==='atlas_task')tool=f},registerCommand(c){if(c.name==='atlas')cmd=c},
        registerInteractiveHandler(c){callback=c},runtime:{config:{current:()=>config}}});
      assert.equal(callback.namespace,'atlas');
      const replies=[];
      const button={channel:'telegram',accountId:'default',callbackId:'cb',conversationId:'7',senderId:'7',
        auth:{isAuthorizedSender:true},callback:{payload:'mode',namespace:'atlas',chatId:'7',messageId:12},
        respond:{reply:async r=>replies.push(r),clearButtons:async()=>replies.push('cleared')}};
      const tap=change=>callback.handler({...button,...change});
      for (const change of [{isGroup:true},{isForum:true},{threadId:3},{senderId:'8'},{conversationId:'8'},
        {accountId:'other'},{callbackId:''},{channel:'vk'},{senderIsOwner:false},{backgroundRun:true},
        {auth:{isAuthorizedSender:false}},...['host off','mode full','apply test','rollback','merge 1234567890123456 x','list review 0','list review stop'].map(payload=>
          ({callback:{...button.callback,payload}})),{callback:{...button.callback,chatId:'8'}},
          {callback:{...button.callback,namespace:'other'}},{callback:{...button.callback,messageId:-1}}])
        assert.equal((await tap(change)).handled,true);
      assert.equal(replies.length,0);
      await tap({});
      assert.match(replies[0].text,/TRUSTED/);
      assert.equal(replies[1],'cleared');
      await tap({callback:{...button.callback,payload:'list review 2'}});
      assert.match(replies[2].text,/Такой страницы нет/);
      assert.equal(replies[2].buttons[0].at(-1).callback_data,'atlas:list');
      const result=await cmd.handler({channel:'telegram',config,senderId:'7',isAuthorizedSender:true,args:''});
      assert.equal(result.channelData.telegram.buttons[0][0].callback_data,'atlas:now');
      const ctx={config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}};
      for (const change of [{requesterSenderId:'8'},{messageChannel:'vk'},{senderIsOwner:false},{backgroundRun:true}])
        assert.equal(tool.create({...ctx,...change}),null);
      const api=tool.create(ctx);
      // OpenClaw rejects an empty enum for the whole tool, including non-project actions.
      assert.equal(Object.hasOwn(api.parameters.properties,'project'),false);
      const call=async action=>JSON.parse((await api.execute('check',{action})).content[0].text);
      assert.equal((await call('hostStatus')).profile,'TRUSTED');
      assert.equal((await api.execute('check',{action:'hostCheck',task:'extra'})).isError,true);
      const db=(await import('./jobs.mjs')).openJobs();
      const grant=db.prepare('SELECT * FROM host_pilot').get();
      const now=Date.now;
      let current=grant.issued-30;
      Date.now=()=>current;
      const checking=call('hostCheck');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM host_operation').get().n,0);
      current=grant.issued;
      assert.equal((await checking).cleanup,'ok');
      Date.now=now;
      assert.deepEqual(db.prepare('SELECT * FROM host_pilot').get(),grant);
      db.close();
      await cmd.handler({channel:'telegram',config,senderId:'7',isAuthorizedSender:true,args:'host off'});
      assert.equal((await call('hostCheck')).ran,false);
      assert.equal(replies[3],'cleared');
      assert.match(JSON.parse((await api.execute('list',{action:'list',page:'review'})).content[0].text),/ничего не ждёт проверки/);
      assert.equal((await api.execute('mixed',{action:'list',page:'review 1 apply'})).isError,true);
      config.commands.ownerAllowFrom=[];
      await tap({});
      await tap({callback:{...button.callback,payload:'list review 2'}});
      assert.equal(replies.length,4);
      assert.equal((await api.execute('revoked',{action:'list'})).isError,true);
      assert.equal((await api.execute('check',{action:'hostStatus'})).isError,true);
    `);
    const root=join(cwd,'demo');
    mkdirSync(root);
    const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:root,env:{PATH:'/usr/bin:/bin',HOME:cwd,GIT_CONFIG_NOSYSTEM:'1'}});
    git('init','-q','-b','main','--template=');
    writeFileSync(join(root,'readme.md'),'A'.repeat(11999)+'🌐текст');
    writeFileSync(join(root,'sample.md'),'token='+'x'.repeat(24));
    writeFileSync(join(root,'long.md'),'L'.repeat(67000)+' конец');
    writeFileSync(join(root,'private.md'),'L'.repeat(67000)+' token='+'x'.repeat(24));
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
      assert.equal(JSON.parse(result.content[0].text).passedCount,1);
      assert.equal((await api.execute('check',{action:'source',project:'demo',files:args.tests})).isError,true);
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
      let tool,cmd,service,interactive;
      const runtime={config:{current:()=>config}};
      const hooks={}, turn={sessionKey:'telegram:private',runId:crypto.randomUUID()};
      plugin.register({registerInteractiveHandler(handler){interactive=handler},registerService(s){service=s},agent:{events:{registerAgentEventSubscription(s){hooks.settled=s.handle}}},on(name,fn){hooks[name]=fn},registerTool(f,n){if(n.name==='atlas_task')tool=f},registerCommand(c){if(c.name==='atlas')cmd=c},runtime});
      const api=tool.create({...turn,config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}});
      assert.ok(api.parameters.properties.action.enum.includes('localPreference'));
      assert.ok(!api.parameters.properties.action.enum.includes('hostBrowser'));
      assert.equal(api.parameters.properties.web,undefined);
      assert.equal((await api.execute('browser-denied',{action:'hostBrowser',web:{action:'read'}})).isError,true);
      const args={action:'hostTerminal',project:'demo',files:['demo.test.mjs'],command:'node --version; wc -l demo.test.mjs; test ! -e /home && test ! -e /run/user && test ! -e /mnt/c'};
      const call=async (a,id='check')=>JSON.parse((await api.execute(id,a)).content[0].text);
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
      const vkChat={channelId:'vk',conversationId:'7',senderId:'7',sessionKey:'vk:private',messageId:'99'};
      const ask=(body,more={},event={})=>hooks.before_dispatch({content:body,isGroup:false,...event},{...vkChat,...more});
      const plain=await mode('vk','now');
      assert.match(plain,/нет активных заданий/);
      assert.match(plain,/atlas watch on/);
      assert.doesNotMatch(plain,/Gateway|Atlas Control|автономность|[\\x60*]/i);
      assert.equal(await ask('Какой статус?'),undefined);
      assert.equal(await ask('Покажи последний итог'),undefined);
      assert.equal(await ask('Покажи открытые поручения'),undefined);
      assert.equal(await ask('Что ждёт моего решения?'),undefined);
      const queue=(await import('./jobs.mjs')).openJobs();
      const {ownerKey}=await import('./rmj.mjs');
      const vkOwner=ownerKey(config,'vk','7');
      const put=queue.prepare("INSERT INTO jobs(id,ref,project,owner,state,task,created,updated) VALUES(?,?,'private',?,'queued','private',0,0)");
      put.run('vkjob','aaaabbbb11',vkOwner);
      put.run('tgjob','ccccdddd22',ownerKey(config,'telegram','7'));
      assert.match(await call({action:'list',page:'1'}),/status ccccdddd22/);
      assert.doesNotMatch(await call({action:'list'}),/aaaabbbb11/);
      assert.match(await call({action:'list',page:'review 2'}),/Такой страницы нет/);
      const mine=await mode('vk','now');
      assert.match(mine,/В очереди\\n[/]atlas status aaaabbbb11\\n/);
      assert.doesNotMatch(mine,/private|ccccdddd22|Gateway|[\\x60*]/);
      assert.equal((await ask('Прогресс?',{conversationId:'vk:7'})).text,mine);
      for (const other of [{accountId:'other'},{senderId:'8'},{conversationId:'8'},{conversationId:'telegram:7'},
        {conversationId:'vk:user:7'},{isGroup:true},{senderIsOwner:false},{replyToId:'5'},{backgroundRun:true}]) {
          assert.equal(await ask('Прогресс?',other),undefined);
      }
      for (const other of [{isGroup:true},{replyToIsQuote:true},{channel:'telegram'},{sessionKey:'other'},{senderId:'8'}])
        assert.equal(await ask('Прогресс?',{},other),undefined);
      assert.equal(await ask('Какой статус? Отправь отчёт.'),undefined);
      assert.equal(await ask('Статус Атласа?'),undefined);
      assert.doesNotMatch(await mode('vk','result aaaaaaaaaaaaaaaa'),/Итог проверен|отправка подтверждена/i);
      queue.prepare("INSERT INTO restricted_owners VALUES(?)").run(vkOwner);
      assert.equal(await ask('Прогресс?'),undefined);
      assert.doesNotMatch(await mode('vk','now'),/aaaabbbb11/);
      assert.doesNotMatch(await mode('vk','list'),/aaaabbbb11/);
      queue.prepare("DELETE FROM restricted_owners WHERE owner=?").run(vkOwner);
      assert.match(await mode('vk','list'),/status aaaabbbb11/);
      queue.exec("INSERT INTO atlas_stop VALUES(1)");
      assert.doesNotMatch(await mode('vk','list'),/aaaabbbb11/);
      assert.equal((await api.execute('stopped',{action:'list'})).isError,true);
      assert.equal(await ask('Прогресс?'),undefined);
      assert.doesNotMatch(await mode('vk','now'),/aaaabbbb11/);
      queue.exec("DELETE FROM atlas_stop; DELETE FROM jobs WHERE id IN ('vkjob','tgjob')");
      queue.close();
      assert.match(await mode('vk','mode full'),/prepare-projects vk/);
      execFileSync(process.execPath,['host-access.mjs','prepare-projects','vk']);
      assert.match(await mode('vk','mode'),/TRUSTED/);
      const clock=(await import('./jobs.mjs')).openJobs();
      const savedNow=Date.now;
      const preparedAt=clock.prepare("SELECT issued FROM host_pilot WHERE owner=?").get(vkOwner).issued;
      let simulated=preparedAt-30;
      Date.now=()=>simulated;
      // Replace the exact grant after the timer resolves, during the final
      // owner check. This must not authorize the replacement.
      const superseded=cmd.handler({...command,channel:'vk',args:'mode full',assertOwnerCurrent() {
        if (simulated===preparedAt) clock.prepare('UPDATE host_pilot SET token=? WHERE owner=?').run(crypto.randomUUID(),vkOwner);
      }});
      simulated=preparedAt;
      assert.doesNotMatch((await superseded).text,/ATLAS_FULL|FULL_ACCESS/);
      assert.equal(clock.prepare("SELECT boot FROM host_pilot WHERE owner=?").get(vkOwner).boot,'atlas-pending-v1');
      simulated=preparedAt-30;
      const activating=mode('vk','mode full');
      assert.equal(clock.prepare("SELECT boot FROM host_pilot WHERE owner=?").get(vkOwner).boot,'atlas-pending-v1');
      simulated=preparedAt;
      assert.match(await activating,/ATLAS_FULL/);
      Date.now=savedNow;
      const {beginProgress}=await import('./assignment.mjs');
      const vkBinding=JSON.stringify([vkOwner,'vk:private','ordinary']);
      const work=beginProgress(clock,vkOwner,vkBinding,'Проверить сборку',undefined,true);
      assert.match(await mode('vk','mode full'),/ATLAS_FULL/);
      assert.equal(clock.prepare("SELECT binding FROM assignment_progress WHERE id=?").get(work).binding,vkBinding);
      assert.equal(await ask('Что осталось незавершённым?'),undefined);
      assert.match(await mode('telegram','mode trusted'),/TRUSTED/);
      const issued=clock.prepare("SELECT issued FROM host_pilot WHERE boot='atlas-projects-v1'").get().issued;
      const actual=Date.now;
      let now=issued-10;
      Date.now=()=>now;
      const snapshot=mode('vk','mode status');
      now=issued;
      assert.match(await snapshot,/ATLAS_FULL/);
      Date.now=actual;
      for(const level of ['trusted','restricted']) {
        const base=clock.prepare("SELECT issued FROM host_pilot WHERE boot='atlas-pending-v1'").get().issued;
        now=base-15;
        Date.now=()=>now;
        const earlier=mode('telegram','mode full');
        assert.equal(clock.prepare("SELECT count(*) n FROM host_pilot WHERE boot='atlas-pending-v1'").get().n,1);
        const later=mode('telegram','mode '+level);
        now=base;
        assert.ok((await later).startsWith('telegram · '+level.toUpperCase()));
        assert.doesNotMatch(await earlier,/ATLAS_FULL|FULL_ACCESS/);
        assert.ok((await mode('telegram','mode')).startsWith('telegram · '+level.toUpperCase()),'late '+level+' must win');
        assert.equal(clock.prepare("SELECT count(*) n FROM host_pilot WHERE boot='atlas-pending-v1'").get().n,1);
        Date.now=actual;
        await mode('telegram','mode trusted');
      }
      clock.close();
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
    cli('prepare-full','vk');
    node('--input-type=module','-e',session+`
      const command={channel:'vk',config,senderId:'7',isAuthorizedSender:true,assertOwnerCurrent(){}};
      const mode=async args=>(await cmd.handler({...command,args})).text;
      assert.match(await mode('mode full-access'),/FULL_ACCESS/);
      const clock=(await import('./jobs.mjs')).openJobs();
      const vkOwner=(await import('./rmj.mjs')).ownerKey(config,'vk','7');
      const vkChat={channelId:'vk',conversationId:'7',senderId:'7',sessionKey:'vk:private',messageId:'99'};
      const ask=(content,more={},event={})=>hooks.before_dispatch({content,isGroup:false,...event},{...vkChat,...more});
      const {beginProgress,endProgress}=await import('./assignment.mjs');
      const key=JSON.stringify([vkOwner,vkChat.sessionKey,'open-list']);
      const work=beginProgress(clock,vkOwner,key,'Проверить сборку',undefined,true);
      const open='Что осталось незавершённым?';
      const grant=clock.prepare('SELECT * FROM host_pilot WHERE owner=?').get(vkOwner);
      const real=Date.now;
      let tick=grant.issued-20;
      Date.now=()=>tick;
      const afterClockChange=ask(open,{messageId:'clock'});
      tick=grant.issued;
      const caughtUp=await afterClockChange;
      Date.now=real;
      assert.ok(caughtUp?.text?.includes(work),'a quick read must wait out a small clock rollback');
      assert.deepEqual(clock.prepare('SELECT * FROM host_pilot WHERE owner=?').get(vkOwner),grant);
      // A wall-clock correction after a completed shell command must not
      // discard the test summary or run the command again.
      const {pilotAction}=await import('./host-access.mjs');
      const fs=await import('node:fs');
      fs.writeFileSync('clock.test.mjs',"import test from 'node:test';test('once',()=>{});");
      const exited=clock.prepare("SELECT o.pid FROM host_operation o JOIN assignment_commands c ON o.id=c.id WHERE c.exit_code=0");
      let rollback;
      Date.now=()=>{
        const pid=exited.get()?.pid;
        if (pid && !fs.existsSync('/proc/'+pid)) rollback??=performance.now();
        return rollback!==undefined && performance.now()-rollback<20?grant.issued-30:Math.max(real(),grant.issued);
      };
      const ran=await pilotAction(clock,vkOwner,'hostExec',()=>{},undefined,
        {command:'node --test clock.test.mjs',progressKey:key,call:'only-once'});
      Date.now=real;
      assert.ok(rollback!==undefined);
      assert.equal(ran.testsPassed,true);
      assert.deepEqual(clock.prepare('SELECT * FROM host_pilot WHERE owner=?').get(vkOwner),grant);
      assert.equal(clock.prepare('SELECT count(*) n FROM assignment_commands WHERE assignment=?').get(work).n,1);
      fs.unlinkSync('clock.test.mjs');
      const visible=(await ask(open)).text;
      assert.ok(visible.includes(work));
      assert.doesNotMatch(visible,/Проверить сборку/);
      assert.equal((await ask('Покажи открытые поручения')).text,visible);
      for(const context of [{isGroup:true},{accountId:'other'},{threadId:2},{senderId:'8'},{conversationId:'9'}])
        assert.equal(await ask(open,context),undefined);
      assert.equal(await ask(open,{}, {conversationId:'9'}),undefined);
      assert.equal(await ask(open+' И проверь всё снова.'),undefined);
      assert.equal(await ask('«Открытые поручения»'),undefined);
      assert.ok(!(await ask(open,{sessionKey:'other'})).text.includes(work));
      assert.equal((await cmd.handler({...command,channel:'vk',args:'open 1',sessionKey:'vk:private'})).text,visible);
      const channelAction=(args,extra={})=>cmd.handler({...command,args,sessionKey:vkChat.sessionKey,...extra});
      const attention='Что требует моего внимания?';
      const view=await channelAction('attention');
      assert.ok(view.text.includes(work));
      // The earlier detached goal needs a check before the active one.
      assert.equal(view.channelData.vk.buttons[0][0].callback_data,'/atlas open 1');
      assert.equal((await channelAction('open 1')).text,visible);
      assert.match(view.text,/Работа продолжается/);
      assert.equal((await ask(attention,{messageId:'attend'})).text,view.text);
      assert.deepEqual(await ask(attention,{messageId:'attend'}),{handled:true});
      assert.equal(await ask(attention+' Запусти ещё.'),undefined);
      assert.equal(await ask('«Что требует моего внимания?»'),undefined);
      for(const extra of [{isGroup:true},{accountId:'other'},{threadId:3},{senderId:'8'},{conversationId:'9'},{sessionKey:'other'}])
        assert.ok(!(await channelAction('attention',extra)).text.includes(work));
      const pending='Что ждёт моего решения?';
      clock.prepare("INSERT INTO jobs(id,ref,project,owner,state,task,created) VALUES('vk-review','abcdef1111','demo',?,'review','secret',0)").run(vkOwner);
      const review=await channelAction('list review',{messageId:'read-r'});
      assert.deepEqual(await channelAction('list review',{messageId:'read-r'}),{});
      assert.match(review.text,/status abcdef1111/);
      assert.equal(review.channelData.vk.buttons[0][0].callback_data,'/atlas list');
      for(const q of [pending,'Покажи правки на проверку','Какие задания ждут проверки?']) {
        assert.equal((await ask(q)).text,review.text);
        assert.equal((await import('./assignment.mjs')).initialMode(q),'quick');
      }
      for(const q of ['Не показывай правки на проверку','«Что ждёт моего решения?»',pending+' И прими все правки.'])
        assert.equal(await ask(q),undefined);
      for(const context of [{isGroup:true},{accountId:'other'},{threadId:1},{isForum:true},{backgroundRun:true},{conversationId:'9'}]) {
        assert.equal(await ask(pending,context),undefined);
        for(const args of ['','list','list review 1']) assert.doesNotMatch((await channelAction(args,context)).text,/abcdef1111/);
      }
      assert.equal(await ask(pending,{replyToId:'5'}),undefined);
      assert.equal(await ask(pending,{}, {conversationId:'9'}),undefined);
      assert.equal(clock.prepare("SELECT state FROM jobs WHERE id='vk-review'").get().state,'review');
      clock.exec("DELETE FROM jobs WHERE id='vk-review'");
      clock.prepare("UPDATE assignment_runs SET state='waiting' WHERE assignment=?").run(work);
      const now=await channelAction('now');
      const payload=now.channelData.vk.buttons[0][1].callback_data;
      assert.ok(payload.startsWith('/atlas hold '+work+'-'));
      assert.ok(now.text.includes(payload));
      const hold=payload.slice(7);
      const state=()=>clock.prepare("SELECT state FROM assignment_runs WHERE assignment=?").get(work).state;
      for(const context of [{sessionKey:'other'},{threadId:1},{isForum:true},{senderId:'8'},{isGroup:true},{assertOwnerCurrent:null},{backgroundRun:true}]){
        await channelAction(hold,context);
        assert.equal(state(),'waiting');
      }
      assert.match((await channelAction(hold)).text,/Пауза/);
      assert.equal(state(),'held');
      const next=(await channelAction('now')).channelData.vk.buttons[0][1].callback_data.slice(7);
      assert.ok(next.startsWith('continue '+work+'-'));
      assert.match((await channelAction(hold)).text,/устарело/);
      assert.equal(state(),'held');
      clock.prepare("INSERT INTO restricted_owners VALUES(?)").run(vkOwner);
      await channelAction(next);
      assert.equal(state(),'held');
      assert.equal(await ask(open),undefined);
      assert.ok(!(await cmd.handler({...command,channel:'vk',args:'open',sessionKey:'vk:private'})).text.includes(work));
      clock.prepare("DELETE FROM restricted_owners WHERE owner=?").run(vkOwner);
      assert.match((await channelAction(next)).text,/Продолжаю/);
      assert.equal(state(),'waiting');
      assert.match((await channelAction(hold)).text,/устарело/);
      assert.equal(state(),'waiting');
      endProgress(clock,vkOwner,key);
      clock.close();
      assert.match(await mode('host off'),/TRUSTED/);
    `);
    assert.equal(JSON.parse(cli('prepare-full')).profile,'TRUSTED');
    const captured=(dir,code)=>node('--input-type=module','-e',session.replace('./index.mjs',dir+'/index.mjs')+`
      const mode=async (args,sessionKey='t')=>(await cmd.handler({channel:'telegram',config,senderId:'7',sessionKey,isAuthorizedSender:true,assertOwnerCurrent(){},args})).text;
    `+code);
    captured(first,`
      assert.match(await mode('mode full-access'),/FULL_ACCESS/);
      assert.equal((await call(args)).exitCode,0);
      assert.equal((await call({action:'policy'})).projects[0].mergeBranch,'main');
      const stop=new AbortController();
      service.start({scheduler:{signal:stop.signal,schedule(){}}});
      const prompt={...turn,trigger:'user',senderId:'7',channel:'telegram'};
      hooks.before_prompt_build({currentUserMessage:'Чужое поручение'},{...prompt,senderId:'8'});
      assert.equal((await call({action:'hostExec',command:'exit 0'})).next,'begin');
      const statusTurn={...prompt,runId:'status'};
      const statusTool=tool.create({...statusTurn,config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}});
      const readStatus=async args=>JSON.parse((await statusTool.execute(args.action,args)).content[0].text);
      const incoming={channelId:'telegram',conversationId:'7',senderId:'7',sessionKey:turn.sessionKey,messageId:'101'};
      const dispatch=(content,more={})=>hooks.before_dispatch({content,isGroup:false},{...incoming,...more});
      const feedCommand=(args,messageId,extra={})=>cmd.handler({channel:'telegram',config,senderId:'7',
        sessionKey:'agent:main:telegram:direct:7',isAuthorizedSender:true,assertOwnerCurrent(){},messageId,args,...extra});
      assert.match((await feedCommand('feed daily','790')).text,/дневная/);
      assert.deepEqual(await feedCommand('feed daily','790'),{});
      await feedCommand('feed all','791',{isGroup:true});
      assert.match((await feedCommand('feed','792')).text,/дневная/);
      assert.match((await feedCommand('feed all','793')).text,/все итоги/);
      const query='На какой ты сейчас версии? Включена ли автономность и инициативность? Когда будут  запуски и отчёты самостоятельные?';
      assert.ok((await dispatch(query)).text.includes(JSON.parse(readFileSync('openclaw.plugin.json')).version));
      assert.match((await dispatch('Когда следующий самостоятельный запуск?')).text,/Ресурсы Gateway[\\s\\S]*Инициатива/);
      assert.equal(await dispatch('Когда следующий запуск? Запусти сейчас.'),undefined);
      {
        const db=(await import('./jobs.mjs')).openJobs();
        const owner=(await import('./rmj.mjs')).ownerKey(config,'telegram','7');
        {
          const {beginProgress}=await import('./assignment.mjs');
          const key=JSON.stringify([owner,turn.sessionKey,'report-run']);
          const report=beginProgress(db,owner,key,'PRIVATE REPORT',undefined,true);
          db.prepare("UPDATE assignment_runs SET state='sent',receipt='telegram:83' WHERE assignment=?").run(report);
          const details=await dispatch('Подробнее',{replyToId:'83'});
          assert.ok(details?.text.includes(report));
          assert.doesNotMatch(details.text,/PRIVATE/);
          assert.equal(await dispatch('Подробнее',{replyToId:'83',sessionKey:'other'}),undefined);
          await dispatch('Почему остановлено?',{replyToId:'83'});
          db.prepare("UPDATE assignment_runs SET state='uncertain' WHERE assignment=?").run(report);
          const lost=hooks.before_prompt_build({currentUserMessage:'Почему остановлено?',currentUserMessageId:'101'},
            {...prompt,runId:'lost-report',replyToId:'83'});
          assert.match(lost.prependContext,/Report unavailable/);
          db.prepare('DELETE FROM assignment_runs WHERE assignment=?').run(report);
          db.prepare('DELETE FROM assignment_progress WHERE id=?').run(report);
        }
        {
          const attention='Что требует моего внимания?';
          const once=async (more={})=>dispatch(attention,{messageId:'view-1',...more});
          const held=[];
          const inbox='agent:main:telegram:direct:7';
          const {beginProgress:openView}=await import('./assignment.mjs');
          const id=openView(db,owner,JSON.stringify([owner,inbox,'item']),'PRIVATE',undefined,true);
          db.prepare("UPDATE assignment_progress SET binding=NULL WHERE id=?").run(id);
          db.prepare("UPDATE assignment_runs SET state='question',answer='Какой проект выбрать?' WHERE assignment=?").run(id);
          runtime.channel={outbound:{loadAdapter:async()=>({sendText:assert.fail,sendPayload:async args=>{
            args.assertDirectAdapterHandoff();
            held.push(args.payload);
            throw Error('ack lost');
          }})}};
          for(let i=0;i<2;i++)assert.deepEqual(await once({sessionKey:inbox}),{handled:true});
          assert.equal(held.length,1);
          assert.match(held[0].text,/Нужен ваш ответ/);
          assert.doesNotMatch(held[0].text,/PRIVATE|проект/);
          const cb=held[0].channelData.telegram.buttons[0][0].callback_data;
          assert.equal(cb,'atlas:result '+id);
          const answers=[];
          const press=()=>interactive.handler({channel:'telegram',accountId:'default',callbackId:'a',conversationId:'7',senderId:'7',
            auth:{isAuthorizedSender:true},callback:{payload:cb.slice(6),namespace:'atlas',chatId:'7',messageId:101},
            respond:{reply:async r=>answers.push(r.text),clearButtons:async()=>{}}});
          await press();await press();
          assert.equal(answers.length,1);
          assert.match(answers[0],/Какой проект выбрать/);
          assert.equal(db.prepare('SELECT state FROM assignment_runs WHERE assignment=?').get(id).state,'question');
          delete runtime.channel;
          db.prepare('DELETE FROM assignment_runs WHERE assignment=?').run(id);
          db.prepare('DELETE FROM assignment_progress WHERE id=?').run(id);
        }
        const pending='Что ждёт моего решения?';
        assert.match((await dispatch(pending)).text,/ничего не ждёт проверки/);
        assert.equal(await dispatch(pending+' Запусти всё.'),undefined);
        const open='Какие у меня открытые задачи?';
        assert.match((await dispatch(open)).text,/нет незавершённых/);
        assert.equal(await dispatch('Открытые задачи. Продолжи выполнение.'),undefined);
        assert.equal(await hooks.before_dispatch({content:open,conversationId:'9'},incoming),undefined);
        const ask='Что с последней инициативой?';
        assert.match((await dispatch(ask)).text,/инициатив пока нет/);
        const week='Что ты сделала сама за неделю?';
        const summary=(await dispatch(week,{messageId:'week-empty'})).text;
        assert.match(summary,/Инициативы за 7 дней.*выбранные проекты/);
        assert.match(summary,/Завершённых проверок пока нет/);
        assert.equal((await dispatch('Покажи итоги инициатив',{messageId:'week-alias'})).text,summary);
        assert.equal(await dispatch('Итоги инициатив за неделю. Продолжи работу.'),undefined);
        assert.equal(await hooks.before_dispatch({content:week,conversationId:'9'},incoming),undefined);
        assert.equal(await dispatch('Что осталось по задаче? Исправь сейчас.'),undefined);
        const {localScope}=await import('./idle-initiative.mjs');
        const {ownerConfig}=await import('./autonomy.mjs');
        const {discoverProjects}=await import('./projects.mjs');
        const scope=localScope(ownerConfig(db,discoverProjects(JSON.parse(readFileSync('local.json'))),owner),'demo');
        {
          const ref='decaf60000', at=Date.now()-86400000;
          db.prepare("INSERT INTO jobs(id,ref,project,owner,state,agent,result,edit,created,updated) VALUES(?,?,'demo',?,'review','terra',?,?,?,?)")
            .run(ref,ref,owner,'Локальная проверка',JSON.stringify({passedCount:6}),at,at);
          db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,job) VALUES(?,?,?,?,'done','recorded',?)")
            .run(ref,owner,scope,JSON.stringify({project:'demo',mode:'develop'}),ref);
          db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,at) VALUES(?,?,'demo','REVIEW','Проверенное изменение',?)")
            .run(ref,owner,at);
          const replies=[];
          const press=()=>interactive.handler({channel:'telegram',accountId:'default',callbackId:'review',conversationId:'7',senderId:'7',
            auth:{isAuthorizedSender:true},callback:{payload:'status '+ref,namespace:'atlas',chatId:'7',messageId:102},
            respond:{reply:async r=>replies.push(r.text),clearButtons:async()=>replies.push('cleared')}});
          await press();
          assert.equal(replies.length,1);
          assert.match(replies[0],/Локальная проверка/);
          const receipts=[];
          let stale='';
          runtime.channel={outbound:{loadAdapter:async()=>({sendText:assert.fail,sendPayload:async args=>{
            args.assertDirectAdapterHandoff();
            receipts.push(args.payload);
            db.prepare("UPDATE local_work SET scope='previous' WHERE id=?").run(ref);
            try { args.assertDirectAdapterHandoff(); } catch(error) { stale=error.message; }
            throw Error('uncertain');
          }})}};
          for(let i=0;i<2;i++)assert.deepEqual(await dispatch(week,{messageId:'week-with-review'}),{handled:true});
          assert.equal(receipts.length,1);
          assert.match(receipts[0].text,/Проверенное изменение/);
          assert.equal(receipts[0].channelData.telegram.buttons[0][0].callback_data,'atlas:status '+ref);
          assert.equal(db.prepare('SELECT announced FROM idle_history WHERE id=?').get(ref).announced,0);
          assert.match(stale,/expired/);
          await press();
          assert.equal(replies.length,2);
          assert.doesNotMatch(replies[1],/Локальная проверка/);
          assert.match(replies[1],/Не удалось/);
          delete runtime.channel;
          assert.doesNotMatch((await dispatch(week,{messageId:'week-lost-scope'})).text,/Проверенное изменение/);
          assert.doesNotMatch((await dispatch(ask)).text,/Проверенное изменение/);
          db.prepare('DELETE FROM idle_history WHERE id=?').run(ref);
          db.prepare('DELETE FROM local_work WHERE id=?').run(ref);
          db.prepare('DELETE FROM jobs WHERE id=?').run(ref);
        }
        const insert=(id,kind,delivery,text,announced,at)=>{
          db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery) VALUES(?,?,?,?,'done',?)").run(id,owner,scope,JSON.stringify({task:id}),delivery);
          db.prepare("INSERT INTO idle_history(id,owner,project,kind,text,announced,at) VALUES(?,?,'demo',?,?,?,?)").run(id,owner,kind,text,announced,at);
        };
        insert('old','RESEARCH','recorded','Предыдущее наблюдение.',-1,1000);
        assert.match((await dispatch(ask)).text,/Предыдущее наблюдение[\\s\\S]*Доставка результата не подтверждена/);
        insert('maybe','FIX','internal','Скрытая гипотеза.',0,2000);
        assert.equal((await dispatch(ask)).text,'По последней инициативе пока нет подтверждённого итога.');
        insert('quiet','NO_CHANGE','internal','Изменений не потребовалось.',0,3000);
        const last=(await dispatch('Покажи последнюю инициативу.')).text;
        assert.match(last,/Последняя попытка[\\s\\S]*Проверенной правки нет/);
        assert.doesNotMatch(last,/не потребовалось|наблюдение|гипотеза|Доставка|Ресурсы|✅/);
        const status=await mode('now');
        assert.ok(status.includes(last));
        assert.match(status,/Предыдущий результат[\\s\\S]*наблюдение/);
        assert.doesNotMatch(status,/не потребовалось|Скрытая/);
        const at=Date.now()-4000;
        db.prepare("INSERT INTO idle_attempts(owner,at,scanned) VALUES(?,?,4)").run(owner,at);
        const scan=(await dispatch(ask)).text;
        assert.match(scan,/Поиск задачи · .*МСК/);
        assert.match(scan,/Проверено проектов · 4/);
        assert.doesNotMatch(scan,/наблюдение|гипотеза|Доставка|Ресурсы|✅|demo/);
        assert.ok((await mode('now')).includes(scan));
        const overview=(await dispatch('Почему нет новых инициатив?')).text;
        assert.ok(overview.includes(scan));
        assert.match(overview,/попыток/);
        assert.equal(await dispatch('Почему нет инициатив? Начни сейчас.'),undefined);
        db.prepare("INSERT INTO idle_attempts(owner,at) VALUES(?,?)").run(owner,at+1000);
        assert.equal((await dispatch(ask)).text,last);
        db.prepare("DELETE FROM idle_attempts WHERE owner=?").run(owner);
        assert.equal(await dispatch(ask+' Запусти заново.'),undefined);
        for (const id of ['old','maybe','quiet']) {
          db.prepare("DELETE FROM idle_history WHERE owner=? AND id=?").run(owner,id);
          db.prepare("DELETE FROM local_work WHERE owner=? AND id=?").run(owner,id);
        }
        db.close();
      }
      const versionOnly=await dispatch('Какая версия Atlas?');
      assert.ok(versionOnly.text.includes(JSON.parse(readFileSync('openclaw.plugin.json')).version));
      assert.ok(versionOnly.text.length<70 && !versionOnly.text.includes('\\n'));
      assert.equal((await dispatch('Хочу узнать текущую версию бота.')).text,versionOnly.text);
      assert.match((await dispatch('Какие проекты доступны для инициатив?')).text,/Исходники.*demo/);
      assert.equal(await dispatch('Какие проекты доступны для инициатив? Убери demo.'),undefined);
      for (const extra of [{isGroup:true},{replyToId:'42'},{conversationId:'8'},{accountId:'other'},
        {senderId:'8'},{backgroundRun:true},{isForum:true},{threadId:3}]) {
        assert.equal(await dispatch('Покажи проекты для инициатив.',extra),undefined);
        assert.equal(await dispatch('Версия бота?',extra),undefined);
        assert.equal(await dispatch('Что с последней инициативой?',extra),undefined);
        assert.equal(await dispatch('Итоги инициатив за неделю',extra),undefined);
        assert.equal(await dispatch('Что осталось по задаче?',extra),undefined);
      }
      assert.match(await mode('now'),/Atlas Control/);
      const stats=await mode('metrics');
      assert.match(stats,/Состояние Atlas/);
      assert.match(stats,/Telegram · привязан/);
      assert.match(stats,/Проверить лимиты/);
      for(const context of [{isGroup:true},{threadId:1},{backgroundRun:true},{conversationId:'9'}]) {
        const response=await cmd.handler({channel:'telegram',config,senderId:'7',isAuthorizedSender:true,args:'metrics',...context});
        assert.doesNotMatch(response.text,/Состояние Atlas/);
      }
      const chat={...prompt,runId:'chat'};
      assert.match(hooks.before_prompt_build({currentUserMessage:'Объясни, зачем это нужно'},chat).prependContext,/Chat/);
      hooks.settled({...chat,data:{executionSettled:true,yielded:true}});
      assert.doesNotMatch(await mode('metrics'),/chat .*ходов 1/);
      hooks.settled({...chat,data:{executionSettled:true}});
      assert.match(await mode('metrics'),/chat .*ходов 1/);
      hooks.agent_end({},chat);
      assert.match(await mode('metrics'),/chat .*ходов 1/);
      const interrupted={...chat,runId:'cancelled'}, reset={...chat,sessionKey:'other',runId:'reset'};
      for (const ctx of [interrupted,reset]) hooks.before_prompt_build({currentUserMessage:'Объясни, зачем это нужно'},ctx);
      hooks.run_stopped({runIds:['cancelled'],sessions:[{sessionKey:'other'}]});
      assert.match(await mode('metrics'),/chat .*ходов 2/);
      hooks.session_end({sessionKey:'other',reason:'reset'});
      assert.match(await mode('metrics'),/chat .*ходов 3/);
      hooks.agent_end({},interrupted);
      hooks.agent_end({},reset);
      assert.match(await mode('metrics'),/chat .*ходов 3/);
      assert.equal(await dispatch(query,{conversationId:'8'}),undefined);
      assert.equal(await dispatch(query,{senderId:'8'}),undefined);
      assert.equal(await dispatch(query,{replyToId:'99'}),undefined);
      assert.equal(await dispatch(query,{replyToIdFull:'99'}),undefined);
      assert.equal(await dispatch('Какая версия?'),undefined);
      assert.equal(await dispatch('Какая версия? Обнови, если нужно.'),undefined);
      assert.equal(await dispatch('Какой статус?'),undefined);
      const early={...prompt,runId:'early',sessionKey:'early-session'};
      hooks.before_prompt_build({currentUserMessage:'Сравни две закрытые сметы, подготовь выводы'},early);
      const askEarly=(q,extra={})=>dispatch(q,{sessionKey:early.sessionKey,messageId:'early-status',...extra});
      assert.equal((await askEarly('Как идёт?')).text,'📋 Ход поручения\\nЗапрос получен · план ещё не составлен');
      assert.equal(await askEarly('Как идёт? Добавь проверку.'),undefined);
      assert.equal(await askEarly('Покажи прогресс',{senderId:'8'}),undefined);
      assert.equal(await askEarly('Что с задачей?',{sessionKey:'elsewhere'}),undefined);
      hooks.agent_end({},early);
      assert.equal(await askEarly('Как идёт?'),undefined);
      hooks.before_prompt_build({currentUserMessage:'Какая версия? Когда будет следующий запуск?'},statusTurn);
      const probe=await readStatus({action:'hostExec',command:'echo unexpected > status-command'});
      assert.equal(probe.ran,false);
      assert.throws(()=>readFileSync('status-command'));
      const info=await readStatus({action:'localStatus'});
      assert.equal(info.version,JSON.parse(readFileSync('openclaw.plugin.json')).version);
      assert.deepEqual(info.initiative.projects,{sources:['demo'],managed:[]});
      assert.ok(info.resources.gateway.level);
      assert.ok(info.resources.defer);
      stop.abort();
      assert.equal(info.initiative.enabled,false);
      assert.equal(hooks.before_agent_finalize({},statusTurn),undefined);
      assert.equal(hooks.reply_payload_sending({kind:'final',payload:{text:'status'}},statusTurn),undefined);
      assert.deepEqual(await readStatus({action:'discoverAssignments'}),[]);
      hooks.agent_end({},statusTurn);
      for(const [text,expected] of [
        ['Проверь сборку и пришли отчёт.',true],
        ['Не меняй код и проверь оба проекта.',true],
        ['Не нужно менять код и выключить уведомления.',false],
        ['Что можно улучшить в этом режиме?',false],
        ['Останови очередь и отключи уведомления.',true],
        ['Сравни две выгрузки. Что изменилось?',true],
        ['Сравни first.csv и second.csv. Верни короткий отчёт.',true],
        ['Сравни две выгрузки, не публикуй. Что изменилось?',true],
        ['Как сравнить две выгрузки?',false],
        ['Сравни две выгрузки, но не сейчас?',false],
        ['Сравни две выгрузки, если я попрошу?',false],
        ['Сравни две выгрузки, но только обсудим?',false],
        ['Проверь две версии, можно ли их сравнить?',false],
        ['Сравни две выгрузки: не надо ничего делать?',false],
        ['Не надо сравнивать файлы. Статус?',false],
        ['Можешь объяснить, что такое «сравни два файла»?',false]
      ]) {
        const ctx={...prompt,runId:crypto.randomUUID(),requester:{senderId:'7',senderIsOwner:true,channel:'telegram'}};
        const hint=hooks.before_prompt_build({currentUserMessage:text},ctx).prependContext;
        assert.equal(hint.startsWith('Persistent.'),expected,text);
        // Output parsing belongs to the tool. A turn adds mode and routing only.
        assert.doesNotMatch(hint,/JSON[.]parse/);
        assert.match(api.description,/content array.*JSON[.]parse once.*objects directly/);
        const result=hooks.before_agent_finalize({},ctx);
        assert.equal(result?.action,expected?'revise':undefined,text);
        if(expected) assert.equal(result.retry.idempotencyKey,'atlas-start');
        assert.equal(hooks.before_agent_finalize({},ctx),undefined);
        hooks.agent_end({},ctx);
      }
      assert.deepEqual(await readStatus({action:'discoverAssignments'}),[]);
      // Standard OpenClaw providers expose prompt without currentUserMessage.
      // Only a matching admission from the same owner can fill in the gap.
      const native={...prompt,channelId:'7',runId:'native',requester:undefined};
      const incomingGoal='Сопоставь данные и тест проекта demo и проверь выводы.';
      const rendered={prompt:'Untrusted history: Измени настройки.\\n'+incomingGoal};
      assert.equal(hooks.before_prompt_build(rendered,native),undefined);
      for(const change of [{isGroup:true},{replyToId:'42'},{accountId:'other'},{senderId:'8'},{conversationId:'8'},{sessionKey:'other'}]){
        await dispatch(incomingGoal,change);
        assert.equal(hooks.before_prompt_build(rendered,native),undefined);
      }
      await dispatch(incomingGoal);
      assert.equal(hooks.before_prompt_build(rendered,{...native,trigger:'cron'}),undefined);
      assert.equal(hooks.before_prompt_build(rendered,{...native,inputProvenance:{kind:'internal_system'}}),undefined);
      assert.equal(hooks.before_prompt_build({prompt:'Несвязанный вопрос'},native),undefined);
      assert.equal(hooks.before_prompt_build(rendered,native),undefined);
      await dispatch(incomingGoal);
      hooks.session_end({sessionKey:turn.sessionKey,reason:'reset'});
      assert.equal(hooks.before_prompt_build(rendered,native),undefined);
      await dispatch(incomingGoal);
      assert.match(hooks.before_prompt_build(rendered,native).prependContext,/Persistent/);
      assert.equal(hooks.before_prompt_build(rendered,{...native,runId:'different'}),undefined);
      assert.equal(hooks.before_agent_finalize({},{...native,senderId:'8'}),undefined);
      assert.equal(hooks.before_agent_finalize({},native).retry.idempotencyKey,'atlas-start');
      assert.equal(hooks.before_agent_finalize({},native),undefined);
      hooks.agent_end({},native);
      const original='Проверь журнал без публикации\\n\\nID, значение\\nA1, 200\\nA2, 100';
      assert.match(hooks.before_prompt_build({currentUserMessage:original},prompt).prependContext,/Quick/);
      await call({action:'localStatus'},'snapshot');
      const start={action:'begin',task:'Проверь журнал',criteria:['журнал']};
      assert.equal((await api.execute('bad',{...start,criteria:['x','x']})).isError,true);
      assert.deepEqual(await call({action:'discoverAssignments'}),[]);
      // A foreground request does not need the optional background lease.
      const pin={resumeAnalysis:true,project:'demo',files:['demo.test.mjs']};
      const invalidPin=await api.execute('bad',{...start,...pin,files:['../local.json']});
      assert.equal(invalidPin.isError,true);
      assert.match(JSON.parse(invalidPin.content[0].text).instruction,/task и criteria/);
      assert.deepEqual(await call({action:'discoverAssignments'}),[]);
      const started=await call({...start,...pin});
      assert.equal(started.resumeAnalysis,false);
      assert.match(started.instruction,/Continue in this turn/);
      assert.equal((await api.execute('pin',{action:'checklist',...pin})).isError,true);
      assert.equal((await call({action:'localStatus'})).state,'off');
      // Generic Codex dynamic tools return JSON text. Missing arguments
      // must not spin when a script mistakes a string for a page object.
      assert.equal(api.description.split('JSON.parse').length,2);
      assert.doesNotMatch(api.description,/atlas_employee|atlas_owner/);
      assert.ok(api.description.length<5000);
      const refused=async(id,signal)=>api.execute(id,{action:'source'},signal);
      const invalid=await refused('empty-1');
      assert.equal(invalid.isError,true);
      assert.match(invalid.content[0].text,/project.*files.*JSON[.]parse/);
      assert.equal((await refused('empty-2')).isError,true);
      const ctl=new AbortController(), repeated=refused('empty-3',ctl.signal);
      const marker=Symbol();
      assert.equal(await Promise.race([repeated,Promise.resolve(marker)]),marker);
      ctl.abort();
      assert.equal((await repeated).isError,true);
      const stopDuplicate=new AbortController();
      const duplicate=refused('empty-4',stopDuplicate.signal);
      const otherCtx={...turn,runId:'parallel',config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}};
      hooks.before_prompt_build({currentUserMessage:'Проверь файл.'},{...prompt,runId:'parallel'});
      const separate=await tool.create(otherCtx).execute('fresh',{action:'source'});
      assert.match(separate.content[0].text,/project.*files/);
      hooks.agent_end({},{...prompt,runId:'parallel'});
      const read={action:'source',project:'demo',files:['readme.md']};
      const large={...read,files:['long.md']};
      const abortRead=new AbortController();
      const loading=api.execute('reading',large,abortRead.signal);
      abortRead.abort();
      assert.equal((await loading).isError,true);
      const beforeOwners=config.commands.ownerAllowFrom;
      const revoked=api.execute('revoked',large);
      config.commands.ownerAllowFrom=[];
      try {
        const denied=await revoked;
        assert.equal(denied.isError,true);
        assert.ok(!denied.content[0].text.includes('LLLL'));
      } finally { config.commands.ownerAllowFrom=beforeOwners; }
      const preview=await call(large);
      assert.equal(preview.nextOffset,12000);
      assert.equal(preview.text.length,12000);
      const pilot=(await import('./jobs.mjs')).openJobs();
      try {
        const swap=api.execute('swap',large);
        assert.equal(pilot.prepare("UPDATE host_pilot SET token=? WHERE boot='atlas-projects-v1'").run(crypto.randomUUID()).changes,1);
        const staleRead=await swap;
        assert.equal(staleRead.isError,true);
        assert.ok(!staleRead.content[0].text.includes('LLLL'));
        const grant=pilot.prepare("SELECT issued FROM host_pilot WHERE boot='atlas-projects-v1'").get();
        const pendingRead=api.execute('read-after-shift',large);
        const originalNow=Date.now;
        let corrected=false;
        try {
          Date.now=()=>{
            if (!corrected) queueMicrotask(()=>{corrected=true});
            return grant.issued-(corrected?0:32);
          };
          const recovered=await pendingRead;
          assert.equal(JSON.parse(recovered.content[0].text).text,preview.text);
          assert.equal(corrected,true);
        } finally { Date.now=originalNow; }
      } finally { pilot.close(); }
      const secure=await api.execute('whole',{...read,files:['private.md']});
      assert.equal(secure.isError,true);
      assert.ok(!secure.content[0].text.includes('LLLL'));
      const page=await call(read);
      assert.equal(page.branch,'main');
      stopDuplicate.abort();
      const blocked=await duplicate;
      assert.equal(blocked.isError,true);
      assert.match(blocked.content[0].text,/Останови цикл/);
      assert.match((await refused('after-correction')).content[0].text,/project.*files/);
      assert.equal(page.text,'A'.repeat(11999));
      assert.equal(page.nextOffset,11999);
      assert.deepEqual(page.continueWith,{...read,ref:page.revision,offset:page.nextOffset});
      const incomplete=await api.execute('missing',{...read,offset:page.nextOffset});
      assert.equal(incomplete.isError,true);
      assert.match(incomplete.content[0].text,/continueWith.*ref/u);
      const stale=await api.execute('stale',{...page.continueWith,ref:'f'.repeat(40)});
      assert.equal(stale.isError,true);
      assert.match(stale.content[0].text,/первой страницы/u);
      for (const item of [incomplete,stale]) {
        assert.ok(!item.content[0].text.includes(page.revision));
        assert.doesNotMatch(item.content[0].text,/readme|текст/u);
      }
      const last=await call(page.continueWith);
      assert.equal(last.text,'🌐текст');
      assert.equal(last.nextOffset,null);
      assert.equal(last.continueWith,undefined);
      assert.equal((await api.execute('surrogate',{...page.continueWith,offset:12000})).isError,true);
      for (const bad of [{files:['../local.json']},{files:['sample.md']},{files:['readme.md','demo.test.mjs']},
                         {offset:page.nextOffset},{ref:'stale'},{command:'whoami'}])
        assert.equal((await api.execute('read',{...read,...bad})).isError,true);
      assert.ok(started.authorized);
      assert.equal(started.next,'continue');
      assert.equal((await call(start)).assignment,started.assignment);
      const once={action:'hostExec',command:'echo marker >> ran-once'};
      const first=await call(once);
      assert.equal(first.exitCode,0);
      const again=await call(once);
      assert.equal(again.replayed,true);
      assert.equal(again.operation,first.operation);
      assert.equal(readFileSync('ran-once','utf8').trim(),'marker');
      const [progress]=await call({action:'discoverAssignments'});
      assert.equal(progress.goal,original);
      const short={action:'discoverAssignments',page:'summary',ref:progress.id};
      const [summary]=await call(short);
      assert.equal(summary.id,progress.id);
      assert.equal(summary.total,1);
      assert.equal(summary.unknown,0);
      assert.ok(!('goal' in summary));
      assert.deepEqual(await call(short),[summary]);
      assert.match((await api.execute('loop',short)).content[0].text,/Три одинаковых/);
      assert.equal((await api.execute('invalid',{...short,ref:'bad'})).isError,true);
      assert.deepEqual(await call({action:'discoverAssignments',ref:progress.id}),[progress]);
      assert.deepEqual(progress.items.map(i=>[i.title,i.outcome]),[['журнал','pending']]);
      assert.match(hooks.before_prompt_build({currentUserMessage:'Статус?'},prompt).prependContext,/Persistent/);
      const brief=await dispatch('Какой статус?',{messageId:'102'});
      assert.equal(brief.handled,true);
      assert.ok(brief.text.includes(progress.id));
      assert.match(brief.text,/Открыто файлов · 2 · фрагментов · 3/);
      assert.doesNotMatch(brief.text,/readme|long.md|private.md|LLLL/);
      const sent=[];
      runtime.channel={outbound:{loadAdapter:async channel=>({sendText:async ctx=>{
        ctx.assertDirectAdapterHandoff();
        sent.push([channel,ctx.to,ctx.sessionKey,ctx.text]);
        throw Error('provider did not acknowledge');
      }})}};
      assert.deepEqual(await dispatch('Что с задачей?',{messageId:'103'}),{handled:true});
      assert.deepEqual(sent,[['telegram','7',turn.sessionKey,brief.text]]);
      assert.equal(await dispatch('Что с задачей?',{senderId:'8'}),undefined);
      assert.equal(await dispatch('Что с задачей?',{isGroup:true}),undefined);
      assert.equal(await dispatch('Что с задачей? Внеси исправление.'),undefined);
      assert.equal(sent.length,1);
      for(const [text,match] of [
        ['Сколько попыток осталось для инициатив?',/Осталось попыток/],
        ['Версия Atlas?',/Atlas Control/],
        ['Какие проекты доступны для инициатив?',/Проекты для инициатив/],
        ['Что с последней инициативой?',/инициатив пока нет/],
        ['Статус Atlas?',/Автономность/]
      ]){
        const at=sent.length;
        assert.deepEqual(await dispatch(text,{messageId:String(120+at)}),{handled:true},text);
        assert.equal(sent.length,at+1);
        assert.deepEqual(sent[at].slice(0,3),['telegram','7',turn.sessionKey]);
        assert.match(sent[at][3],match);
      }
      assert.equal(await dispatch('Когда следующая инициатива?',{isGroup:true}),undefined);
      assert.equal(await dispatch('Когда следующая инициатива?',{senderId:'8'}),undefined);
      assert.ok((await dispatch('Версия Atlas?',{sessionKey:'other'})).text.includes('Atlas Control'));
      assert.equal(sent.length,6);
      runtime.channel.outbound.loadAdapter=async()=>{throw Error('offline')};
      assert.match((await dispatch('Сколько попыток осталось для инициатив?',{messageId:'161'})).text,/Осталось попыток/);
      assert.ok((await dispatch('Что с задачей?',{messageId:'104'})).text.includes(progress.id));
      delete runtime.channel;
      assert.equal(await dispatch('Какой статус?',{sessionKey:'other'}),undefined);
      assert.deepEqual((await call({action:'discoverAssignments'}))[0],progress);
      assert.deepEqual(progress.commands,[{id:first.operation,exitCode:0}]);
      assert.ok(!JSON.stringify(progress).includes('ran-once'));
      const note='Уточнение. В отчёте сравни оба журнала.\\n\\nB1, 400\\n  B2,\\t500';
      for (const ctx of [{senderId:'8'},{sessionKey:'other'},{replyToId:'5'},{isGroup:true},{senderIsOwner:false}])
        assert.equal(await dispatch(note,ctx),undefined);
      for (const message of ['Уточнение к другому. Используй другой журнал.', 'Как идёт работа?', 'Новый вопрос про журнал', '«Уточнение. Смена задачи»'])
        await dispatch(message);
      assert.equal((await call({action:'discoverAssignments'}))[0].goal,original);
      assert.equal(await dispatch(note.replaceAll('\\n','\\r\\n'),{messageId:'107'}),undefined);
      assert.equal(await dispatch(note,{messageId:'108'}),undefined);
      hooks.before_prompt_build({currentUserMessage:note},prompt);
      const changed=(await call({action:'discoverAssignments'}))[0];
      assert.equal(changed.id,progress.id);
      assert.equal(changed.goal,original+'\\nДополнение владельца · '+note);
      const requirement='Статус? Заодно убедись, что записана только одна строка.';
      for (const ctx of [{sessionKey:'other'},{threadId:1},{isForum:true},{replyToId:'5'}])
        await dispatch(requirement,ctx);
      await hooks.before_dispatch({content:requirement,conversationId:'9'},incoming);
      await dispatch('Статус? Исправь другой проект.');
      await dispatch('Статус? Объясни «не забудь проверить результат».');
      assert.equal((await call({action:'discoverAssignments'}))[0].goal,changed.goal);
      for (const messageId of ['109','110']) await dispatch(requirement,{messageId});
      const [updated]=await call({action:'discoverAssignments'});
      assert.equal(updated.id,changed.id);
      assert.equal(updated.goal,changed.goal+'\\nДополнение владельца · '+requirement);
      assert.equal(hooks.before_agent_finalize({},turn).action,'revise');
      await call({action:'checklist',item:1,outcome:'done',evidence:'записана одна строка'});
      const review=await call({action:'end'});
      await call({action:'checklist',item:review.item.item,outcome:'done',evidence:'повтор не создал вторую строку'});
      assert.equal((await call({action:'end'})).closed,true);
      const wall=Date.now;
      try {
        Date.now=()=>wall()-10000;
        hooks.agent_end({},turn);
      } finally { Date.now=wall; }
      assert.match(await mode('metrics'),/persistent .*переходов в Persistent 1/);
      const db=(await import('./jobs.mjs')).openJobs();
      const {beginProgress,revokeOwner}=await import('./assignment.mjs');
      const owner=(await import('./rmj.mjs')).ownerKey(config,'telegram','7');
      const id=beginProgress(db,owner,JSON.stringify([owner,'s','r']),'private goal',undefined,true);
      db.prepare("UPDATE assignment_runs SET state='waiting',delay_reason='unverified',due=? WHERE assignment=?").run(Date.now()+60000,id);
      const live=(await dispatch('Прогресс?',{sessionKey:'s'})).text;
      assert.match(live,/Ход поручения/);
      assert.match(live,/Не удалось получить лимиты/);
      assert.equal(await dispatch('Прогресс?',{sessionKey:'foreign'}),undefined);
      assert.doesNotMatch(live,/private goal/);
      const policy=await mode('policy');
      assert.match(policy,/Ресурсы Gateway/);
      assert.match(policy,/лимит не подтверждён.*МСК/);
      assert.doesNotMatch(policy,/private goal/);
      assert.equal((await call({action:'policy'})).recovery[0].assignment,id);
      revokeOwner(db,owner);
      assert.doesNotMatch(await mode('policy'),/лимит не подтверждён/);
      const reportId=beginProgress(db,owner,JSON.stringify([owner,'t','r']),'unconfirmed',undefined,true);
      db.prepare("UPDATE assignment_progress SET binding=NULL WHERE id=?").run(reportId);
      db.prepare("UPDATE assignment_runs SET state='sent',receipt='ok',answer='Не удалось завершить.' WHERE assignment=?").run(reportId);
      assert.match(await mode('result '+reportId),/Результат не подтверждён[\\s\\S]*Отправка подтверждена/);
      db.prepare("UPDATE assignment_runs SET state='question' WHERE assignment=?").run(reportId);
      assert.match(await mode('result '+reportId),/Нужен ответ/);
      const pending=(await dispatch('Что с задачей?',{sessionKey:'t'})).text;
      assert.match(pending,/Нужен ответ/);
      assert.ok(pending.includes('/atlas result '+reportId));
      db.prepare("UPDATE assignment_progress SET state='closed' WHERE id=?").run(reportId);
      db.prepare("UPDATE assignment_runs SET state='uncertain',receipt=NULL WHERE assignment=?").run(reportId);
      assert.match(await mode('result '+reportId),/Итог проверен[\\s\\S]*Доставка не подтверждена/);
      const latest=(more={})=>dispatch('Покажи последний итог',{sessionKey:'t',...more});
      const explicit=await mode('result '+reportId);
      assert.doesNotMatch(await mode('result '+reportId,'foreign'),/Итог проверен|Доставка не подтверждена/);
      assert.equal((await latest())?.text,explicit);
      assert.ok(!(await latest({sessionKey:'foreign'}))?.text?.includes(reportId));
      for(const more of [{conversationId:'8'},{senderId:'8'},{isGroup:true},{threadId:1},{replyToId:'5'}])
        assert.equal(await latest(more),undefined);
      assert.equal(await dispatch('Покажи последний итог и повтори запуск',{sessionKey:'t'}),undefined);
      for (const other of [{conversationId:'9'},{accountId:'other'},{senderIsOwner:false}])
        assert.equal(await hooks.before_dispatch({content:'Покажи последний итог',...other},{...incoming,sessionKey:'t'}),undefined);
      const justStarted={...prompt,sessionKey:'t',runId:'newer-request'};
      hooks.before_prompt_build({currentUserMessage:'Сравни две закрытые сметы, подготовь выводы'},justStarted);
      assert.match((await latest()).text,/Запрос получен/);
      hooks.agent_end({},justStarted);
      let handoffs=0,staleReplies=0;
      runtime.channel={outbound:{loadAdapter:async()=>({sendText:async ctx=>{
        handoffs++;
        db.prepare("UPDATE assignment_runs SET state='sent',receipt='ok' WHERE assignment=?").run(reportId);
        ctx.assertDirectAdapterHandoff();
        staleReplies++;
      }})}};
      assert.deepEqual(await latest(),{handled:true});
      delete runtime.channel;
      assert.equal(handoffs,1);
      assert.equal(staleReplies,0);
      db.prepare("UPDATE assignment_runs SET state='uncertain',receipt=NULL WHERE assignment=?").run(reportId);
      const newer=beginProgress(db,owner,JSON.stringify([owner,'t','newer']),'newer task',undefined,true);
      assert.ok(!(await latest())?.text?.includes(reportId));
      db.prepare("UPDATE assignment_progress SET state='archived',binding=NULL WHERE id=?").run(newer);
      assert.ok(!(await latest())?.text?.includes(reportId));
      const resultPolicy=await mode('policy');
      assert.doesNotMatch(resultPolicy,/доставка не подтверждена · доставка не подтверждена/);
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
      assert.equal((await call({action:'localStatus'})).state,'off');
      assert.equal((await call({action:'localResume'})).state,'active');
      const leaseDb=(await import('./jobs.mjs')).openJobs();
      const {recordReport}=await import('./local-lease.mjs');
      const {owner,generation}=leaseDb.prepare("SELECT owner,generation FROM local_leases WHERE state='active'").get();
      {
        const replies=[];
        const tap=()=>interactive.handler({channel:'telegram',accountId:'default',callbackId:'cb',conversationId:'7',senderId:'7',
          auth:{isAuthorizedSender:true},callback:{payload:'now',namespace:'atlas',chatId:'7',messageId:12},
          respond:{reply:async r=>replies.push(r),clearButtons:async()=>{}}});
        await tap();
        assert.match(replies[0].text,/^🧭 Atlas Control/);
        assert.doesNotMatch(replies[0].text,/не определён|нет активного поручения|undefined/);
        assert.equal(replies[0].buttons[0][0].callback_data,'atlas:now');
        const status=async()=> (await hooks.before_dispatch({content:'Сколько попыток осталось для инициатив?',isGroup:false},
          {channelId:'telegram',conversationId:'7',senderId:'7',sessionKey:turn.sessionKey,messageId:'987'})).text;
        const now=Math.floor(Date.now()/1000)*1000+120;
        const first=now-23*3600000;
        const expect=new Date(first+86400000+880).toLocaleTimeString('ru-RU',{timeZone:'Europe/Moscow'});
        for (const at of [first,first+4*3600000,first+9*3600000])
          leaseDb.prepare("INSERT INTO idle_attempts(owner,at) VALUES(?,?)").run(owner,at);
        const snapshot=()=>leaseDb.prepare("SELECT at FROM idle_attempts WHERE owner=? ORDER BY at").all(owner);
        const before=snapshot();
        const schedule=await status();
        assert.match(schedule,/Лимит использован.*3 из 3/);
        assert.ok(schedule.includes(expect),schedule);
        assert.doesNotMatch(schedule,/Ресурсы|Предыдущий|Задания|разрешена|начну/);
        await tap();
        assert.ok(replies[1].text.includes(schedule));
        assert.doesNotMatch(replies[1].text,/Инициатива разрешена/);
        assert.deepEqual(snapshot(),before);
        leaseDb.prepare("DELETE FROM idle_attempts WHERE owner=? AND at=?").run(owner,first);
        assert.match(await status(),/Осталось попыток.*1 из 3/);
        leaseDb.prepare("DELETE FROM idle_attempts WHERE owner=?").run(owner);
        const {beginProgress,revokeOwner}=await import('./assignment.mjs');
        const open=(who,ses)=>beginProgress(leaseDb,who,JSON.stringify([who,ses,'run']),'private selection',undefined,true);
        const firstGoal=open(owner,'first');
        const foreign=open('other','other');
        await tap();
        assert.ok(replies[2].text.includes(firstGoal));
        assert.ok(!replies[2].text.includes(foreign));
        const second=open(owner,'second');
        await tap();
        const ambiguous=replies[3].text;
        assert.match(ambiguous,/в нескольких диалогах/);
        for (const hidden of [firstGoal,second,foreign,'private selection']) assert.ok(!ambiguous.includes(hidden));
        revokeOwner(leaseDb,owner);
        revokeOwner(leaseDb,'other');
        const chat='agent:main:telegram:direct:7';
        const newId=open(owner,chat);
        leaseDb.prepare("UPDATE assignment_runs SET state='waiting' WHERE assignment=?").run(newId);
        const getState=()=>leaseDb.prepare("SELECT state FROM assignment_runs WHERE assignment=?").get(newId).state;
        const press=async (payload,extra={})=>{
          await interactive.handler({channel:'telegram',accountId:'default',callbackId:'t',conversationId:'7',senderId:'7',
            auth:{isAuthorizedSender:true},callback:{payload,namespace:'atlas',chatId:'7',messageId:12},
            respond:{reply:async r=>replies.push(r),clearButtons:async()=>{}},...extra});
          return replies.at(-1);
        };
        const toggle=async()=> (await press('now')).buttons[0][1].callback_data.slice(6);
        const hold=await toggle();
        const views=replies.length;
        await press('now');
        assert.equal(replies.length,views);
        assert.ok(hold.startsWith('hold '+newId+'-'));
        assert.ok(replies.at(-1).text.includes('/atlas '+hold));
        await press(hold,{sessionKey:'different'});
        assert.equal(getState(),'waiting');
        await press(hold);
        assert.equal(getState(),'held');
        const resume=await toggle();
        assert.match((await press(hold)).text,/устарело/);
        assert.match((await press(resume)).text,/Продолжаю/);
        assert.match((await press(hold)).text,/устарело/);
        await press(await toggle());
        const more=await toggle();
        hooks.run_stopped({sessions:[{sessionKey:chat}]});
        await press(more);
        assert.equal(getState(),'stopped');
        revokeOwner(leaseDb,owner);
      }
      const due=Date.now()+3600000;
      leaseDb.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,next,tries,reason) VALUES('pending',?,'scope','{}','ready','idle',?,1,'Резерв подписки не подтверждён.')").run(owner,due);
      const pending=(await call({action:'localStatus'})).initiative;
      assert.equal(pending.retry,undefined,'An old scope cannot publish a waiting reason');
      assert.equal(pending.enabled,true);
      leaseDb.exec("DELETE FROM local_work WHERE id='pending'");
      {
        const {localScope}=await import('./idle-initiative.mjs');
        const {ownerConfig}=await import('./autonomy.mjs');
        const {discoverProjects}=await import('./projects.mjs');
        const live=ownerConfig(leaseDb,discoverProjects(JSON.parse(readFileSync('local.json'))),owner);
        leaseDb.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery) VALUES('observed',?,?,?,'ready','idle')")
          .run(owner,localScope(live,'demo'),JSON.stringify({project:'demo',mode:'analysis',task:'Hidden hypothesis'}));
        assert.doesNotMatch(await mode('now'),/Инициатива · .*demo|Hidden/,'manual mode');
        leaseDb.prepare("UPDATE local_work SET scope=?,args=json_set(args,'$.project','next') WHERE id='observed'").run(localScope(live,'next'));
        const text=await mode('now');
        assert.match(text,/Инициатива · .*next[\\s\\S]*В очереди/);
        assert.doesNotMatch(text,/Hidden|hypothesis/);
        leaseDb.prepare("UPDATE local_work SET next=?,tries=1,reason='Резерв подписки не подтверждён.' WHERE id='observed'").run(due);
        const pending=(await call({action:'localStatus'})).initiative;
        assert.equal(pending.retry.retryAt,due);
        const waiting=await mode('now');
        assert.match(waiting,/Повторная проверка не раньше .*МСК.*Резерв подписки/);
        assert.match(waiting,/окна для новых инициатив/);
        const delay=(await hooks.before_dispatch({content:'Покажи итоги инициатив',isGroup:false},
          {channelId:'telegram',conversationId:'7',senderId:'7',sessionKey:turn.sessionKey,messageId:'9101'})).text;
        assert.match(delay,/Проверка отложена[\\s\\S]*Резерв подписки/);
        assert.doesNotMatch(delay,/Hidden|hypothesis/);
        leaseDb.exec("UPDATE local_work SET phase='done',delivery='recorded',receipt='telegram:301' WHERE id='observed'");
        leaseDb.prepare("INSERT INTO idle_history VALUES('observed',?,'next','SKIP','Проверены границы.',1,?)").run(owner,Date.now());
        const reply={channelId:'telegram',conversationId:'7',senderId:'7',sessionKey:turn.sessionKey,messageId:'302',replyToId:'301'};
        const ask=change=>hooks.before_dispatch({content:'Подробнее'}, {...reply,...change});
        assert.equal(await ask({senderId:'8'}),undefined);
        assert.equal(await ask({replyToId:'300'}),undefined);
        assert.equal(await ask({isGroup:true}),undefined);
        assert.match((await ask({})).text,/Проверены границы/);
        const answers=[];
        await interactive.handler({channel:'telegram',accountId:'default',callbackId:'info',conversationId:'7',senderId:'7',
          auth:{isAuthorizedSender:true},callback:{payload:'activity',namespace:'atlas',chatId:'7',messageId:301},
          respond:{reply:async r=>answers.push(r.text),clearButtons:async()=>answers.push('cleared')}});
        assert.equal(answers.length,1);
        assert.match(answers[0],/Проверены границы/);
        const question='Что именно проверили?';
        assert.equal(await hooks.before_dispatch({content:question},reply),undefined);
        const context={...turn,trigger:'user',senderId:'7',channel:'telegram',runId:'followup'};
        const hint=hooks.before_prompt_build({currentUserMessage:question},context).prependContext;
        assert.match(hint,/Проверены границы/);
        assert.doesNotMatch(hint,/Hidden/);
        hooks.agent_end({},context);
        leaseDb.exec("UPDATE local_work SET scope='revoked' WHERE id='observed'");
        assert.equal(await ask({}),undefined);
        leaseDb.exec("DELETE FROM idle_history WHERE id='observed'");
        leaseDb.exec("DELETE FROM local_work WHERE id='observed'");
      }
      assert.doesNotMatch(await mode('now'),/Повторная проверка не раньше/);
      recordReport(leaseDb,owner,generation,'telegram:42');
      leaseDb.close();
      const answer=()=>hooks.message_received({senderId:'7',from:'telegram:7',messageId:'43',replyToId:'42'},
        {channelId:'telegram',conversationId:'7',accountId:'default'});
      answer();answer();
      assert.equal((await call({action:'localStatus'})).generation,generation+1);
      {
        const db=(await import('./jobs.mjs')).openJobs();
        db.prepare('INSERT INTO local_reminders VALUES(?,?,?)').run(owner,generation+1,'telegram:59');
        db.close();
        const responses=[];
        const tap=(messageId,authorized=true)=>interactive.handler({channel:'telegram',accountId:'default',
          callbackId:'lease',conversationId:'7',senderId:'7',auth:{isAuthorizedSender:authorized},
          callback:{payload:'lease renew '+(generation+1),namespace:'atlas',chatId:'7',messageId},
          respond:{reply:async r=>responses.push(r.text),clearButtons:async()=>{}}});
        await tap(59,false);
        assert.equal(responses.length,0);
        await tap(60);
        assert.match(responses[0],/недействительно/);
        await tap(59);
        assert.match(responses[1],/продлена.*МСК/);
        await tap(59);
        assert.match(responses[2],/недействительно/);
        assert.equal((await call({action:'localStatus'})).generation,generation+2);
      }
      const pauseTurn={...turn,trigger:'user',senderId:'7',channel:'telegram',runId:'action'};
      assert.match(hooks.before_prompt_build({currentUserMessage:'Поставь очередь на паузу'},pauseTurn).prependContext,/Action/);
      const pauseTool=tool.create({...pauseTurn,config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}});
      const pause=await pauseTool.execute('pause',{action:'localPause'});
      assert.equal(JSON.parse(pause.content[0].text).state,'paused');
      hooks.after_tool_call({toolCallId:'pause',toolName:'atlas_task'},pauseTurn);
      assert.equal(hooks.before_agent_finalize({},pauseTurn),undefined);
      hooks.agent_end({},pauseTurn);
      assert.match(await mode('metrics'),/action .*вызовов в среднем 1[.]0/);
      const transfer={...pauseTurn,runId:'owner-receipt'};
      const save={currentUserMessage:'Сохрани в Atlas Desktop поручение «Сверить накладную». Только сохрани, без запуска.'};
      const route=()=>hooks.before_prompt_build(save,transfer).prependContext;
      assert.match(route(),/^Action.*atlas_employee.*RMJ.*atlas_owner.*Desktop/);
      hooks.after_tool_call({toolCallId:'describe',toolName:'tool_describe'},transfer);
      assert.match(route(),/^Action/);
      for (const action of ['submit','receipt']) {
        const params={action};
        hooks.after_tool_call({toolCallId:action,toolName:'atlas_owner',params},transfer);
        hooks.after_tool_call({toolCallId:'outer-'+action,toolName:'dispatch_action',params:{id:'atlas_owner',args:params}},transfer);
      }
      hooks.agent_end({},transfer);
      const measured=(await import('./jobs.mjs')).openJobs();
      try {
        const last=measured.prepare("SELECT initial,mode,calls FROM turn_metrics WHERE owner=? ORDER BY rowid DESC LIMIT 1").get(owner);
        assert.deepEqual({...last},{initial:'action',mode:'action',calls:3});
      } finally { measured.close(); }
      assert.equal((await call({action:'localAck'})).state,'paused');
      assert.equal((await call({action:'localResume'})).state,'active');
      // A control can be the first, already completed part of a longer assignment.
      const mixed={...pauseTurn,runId:'control-then-compare',requester:{channel:'telegram',senderId:'7',senderIsOwner:true}};
      const multi={currentUserMessage:'Поставь очередь на паузу, затем сравни два файла.'};
      assert.match(hooks.before_prompt_build(multi,mixed).prependContext,/^Persistent/);
      const control=tool.create({...mixed,config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}});
      assert.equal(JSON.parse((await control.execute('mixed',{action:'localPause'})).content[0].text).state,'paused');
      hooks.after_tool_call({toolCallId:'mixed',toolName:'atlas_task'},mixed);
      assert.match(hooks.before_prompt_build(multi,mixed).prependContext,/^Persistent/);
      const reminder=hooks.before_agent_finalize({},mixed);
      assert.equal(reminder.retry.idempotencyKey,'atlas-start');
      assert.match(reminder.retry.instruction,/Never replay/);
      assert.equal(hooks.before_agent_finalize({},mixed),undefined);
      hooks.agent_end({},mixed);
      assert.equal((await call({action:'localAck'})).state,'paused');
      assert.equal(policy.host.profile,'FULL_ACCESS');
      assert.ok(policy.host.operations.includes('hostExec'));
      assert.ok((await call({action:'begin',task:'Check commands'})).authorized);
      const shell={action:'hostExec',command:'test "$(id -u)" != 0 && grep -q "^NoNewPrivs:.*1" /proc/self/status && printf hello > proof && cat proof'};
      const proof=await call(shell);
      assert.equal(proof.exitCode,0);
      assert.equal(readFileSync('proof','utf8'),'hello');
      const large=await call({action:'hostExec',command:' '.repeat(5000)+'test "$ATLAS_PROFILE_TEST" = yes && printf "%040000d" 1'},'large');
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
      const started=await call(begin);
      assert.equal(started.mode,'TRUSTED');
      const archive={action:'end',ref:started.assignment,archive:true};
      assert.equal(ask(),undefined);
      // The old FULL_ACCESS call ID is already spent, even in this same
      // run. A new approved call has its own ID and a stable receipt.
      assert.equal((await api.execute('check',shell)).isError,true);
      const approvedShell=await call(shell,'trusted-check');
      assert.equal(approvedShell.exitCode,0);
      const replay=await call(shell,'trusted-check');
      assert.equal(replay.replayed,true);
      assert.equal(replay.operation,approvedShell.operation);
      const other=tool.create({...turn,runId:'other',config,messageChannel:'telegram',requesterSenderId:'7',senderIsOwner:true,assertInvocationCurrent(){}});
      assert.equal((await other.execute('denied',shell)).isError,true);
      const gitFlow={action:'hostExec',command:[
        'set -eu','git init -q --bare remote.git','git init -q -b main checkout','cd checkout',
        'git config user.name test','git config user.email test@example.org','git remote add origin ../remote.git',
        'git commit -qm base --allow-empty','git switch -qc feature','echo ok > result','grep -qx ok result',
        'git add result','git commit -qm implementation','git switch -q main','git merge -q --ff-only feature',
        'git push -q origin main','test "$(git rev-parse HEAD)" = "$(git ls-remote origin refs/heads/main | cut -f1)"'
      ].join('; ')};
      assert.equal((await api.execute('trusted-check',gitFlow)).isError,true);
      assert.equal((await call(gitFlow,'trusted-git')).exitCode,0);
      ask('other').requireApproval.onResolution('allow-once');
      const ended=await other.execute('end',{action:'end'});
      assert.equal(JSON.parse(ended.content[0].text).closed,true);
      assert.equal((await other.execute('denied',shell)).isError,true);
      hooks.run_stopped({runIds:[turn.runId]});
      assert.equal((await api.execute('denied',archive)).isError,true);
      assert.equal((await api.execute('denied',shell)).isError,true);
      const change={action:'setMode',target:'full-access'};
      assert.equal((await api.execute('check',change)).isError,true);
      const prompt=hooks.before_tool_call({toolName:'atlas_task',toolCallId:'check',params:change},{...turn,trigger:'user',requester:{senderId:'7',senderIsOwner:true,channel:'telegram'}});
      prompt.requireApproval.onResolution('allow-once');
      assert.equal((await call(change)).mode,'FULL_ACCESS');
      assert.equal((await call(archive)).next,'archived');
      assert.equal((await call(archive)).next,'inspect');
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
    // This CLI runs in a separate process with its own clock, without
    // changing WSL time, project permissions or the grant in SQLite.
    const rollback=`
      const {openJobs}=await import('node:url').then(m=>import(m.pathToFileURL(process.cwd()+'/jobs.mjs')));
      const db=openJobs();
      const {issued}=db.prepare("SELECT issued FROM host_pilot WHERE boot='atlas-projects-v1'").get();
      db.close();
      let now=issued-350;
      Date.now=()=>now;
      setTimeout(()=>{now=issued;},160).unref();
    `;
    assert.equal(JSON.parse(node('--import','data:text/javascript,'+encodeURIComponent(rollback),'host-access.mjs','status')).mode,'projects');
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
