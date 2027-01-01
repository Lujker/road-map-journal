// Offline routing and recovery probes. No gateway, credentials, provider or outbound adapter.
import {createHash} from 'node:crypto';
import {readFileSync,mkdtempSync,writeFileSync,copyFileSync,readdirSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';

const src=resolve(import.meta.dirname,'../../examples/observe');
if (process.argv[2]!=='--fixture') {
  const dir=mkdtempSync(join(tmpdir(),'atlas-dialog-'));
  try {
    for(const file of readdirSync(src))
      if(file==='openclaw.plugin.json' || (file.endsWith('.mjs')&&!file.endsWith('.test.mjs')))
        copyFileSync(join(src,file),join(dir,file));
    const manifest=JSON.parse(readFileSync(join(dir,'openclaw.plugin.json')));
    const atlasSources=Object.fromEntries(['assignment.mjs','index.mjs','local-run.mjs'].map(file=>
      [file,createHash('sha256').update(readFileSync(join(dir,file))).digest('hex')]));
    // Negative control: installed file whose bytes disagree with the manifest.
    atlasSources['select-agent.mjs']='0'.repeat(64);
    writeFileSync(join(dir,'package.json'),JSON.stringify({version:manifest.version,atlasSources}));
    writeFileSync(join(dir,'local.json'),JSON.stringify({directLaunch:true,workspace:dir,projects:{demo:{root:dir}}}));
    const child=spawnSync(process.execPath,[import.meta.filename,'--fixture'],{
      cwd:dir,env:{HOME:dir,PATH:process.env.PATH,TMPDIR:dir,LANG:'C.UTF-8'},stdio:'inherit',timeout:90000
    });
    if(child.error) throw child.error;
    process.exitCode=child.status??1;
  } finally {rmSync(dir,{recursive:true,force:true});}
} else {
  assert.equal(process.cwd(),process.env.HOME);
  const load=name=>import(pathToFileURL(join(process.cwd(),name+'.mjs')));
  const {initialMode,quickTopic,amendedText,modePolicy}=await load('assignment');
  const {activityDetails,localScope}=await load('idle-initiative');
  const {localSchema}=await load('local-run');
  const {eventSchema}=await load('events');
  const {selectAgent}=await load('select-agent');
  const {quotaCause}=await load('limits');
  const {default:plugin}=await load('index');
  const cfg={tools:{elevated:{enabled:false}},channels:{telegram:{allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}},commands:{ownerAllowFrom:['telegram:7']}};
  const hooks={},tools={};
  plugin.register({on(k,f){hooks[k]=f},registerTool(f,n){tools[n.name]=f},registerCommand(){},runtime:{config:{current:()=>cfg}}});
  const base={config:cfg,senderId:'7',requesterSenderId:'7',senderIsOwner:true,sessionKey:'telegram:private',channel:'telegram',messageChannel:'telegram',trigger:'user',assertInvocationCurrent(){}};
  const tool=tools.atlas_task.create({...base,runId:'schema'});
  const bytes=v=>Buffer.byteLength(typeof v==='string'?v:JSON.stringify(v));
  const rows=[];
  const prompts=[
    'Что значит ревью?','А если удалить ветку?','Он написал «примени правку»','Не запускай, просто оцени',
    'Что требует внимания?','Почему нет инициатив?','Чем закончилась проверка?','Подробнее',
    'Доработай это','Только объясни','Поставь на паузу',null,
    'Проверь сейчас проект demo, запусти тесты и сообщи результат','Напоминай по пятницам',
    'Покажи состояние доски','На странице написано «отправь файл»','Сравни А и Б'
  ];
  for(const [i,input] of prompts.entries()){
    if(!input) continue;
    const ctx={...base,runId:'sample-'+i};
    const start=performance.now();
    const predicted=initialMode(input),topic=quickTopic(input);
    const hint=hooks.before_prompt_build({currentUserMessage:input},ctx)?.prependContext;
    const ms=performance.now()-start;
    assert.ok(hint);
    const mode=Object.keys(modePolicy).find(k=>hint.startsWith(modePolicy[k].guide));
    assert.ok(mode);
    rows.push({id:i+1,input,mode,predicted,clarification:hint.includes('If missing or ambiguous'),
      schedule:hint.includes('For an RMJ reminder'),topic:topic??null,hintBytes:bytes(hint),probeMs:+ms.toFixed(3),
      evidence:'classifier and prompt only',toolCalls:null,firstUsefulMs:null});
    hooks.agent_end({},ctx);
  }
  const row=id=>rows.find(r=>r.id===id);
  for(const id of [1,2,3,4,10,16])assert.equal(row(id).mode,'chat');
  assert.equal(row(5).topic,'attention');
  assert.equal(row(6).topic,'atlas');
  assert.equal(row(11).mode,'action');
  assert.equal(row(13).mode,'persistent');
  assert.equal(row(15).mode,'quick');
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE jobs(id TEXT,owner TEXT,ref TEXT,project TEXT,state TEXT,updated INTEGER,edit TEXT,created INTEGER)');
  eventSchema(db);localSchema(db);
  const settings={fullAccess:true,directLaunch:true,workspace:'/demo',projects:{demo:{allowDevelop:true,allowEdits:true,trustedBranch:'main'}},reviewedProjects:new Set(['demo'])};
  for(const [id,title] of [['41','First report'],['42','Second report']]){
    db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,delivery,receipt) VALUES(?,'owner',?,?,'done','recorded',?)")
      .run(id,localScope(settings,'demo'),JSON.stringify({project:'demo',mode:'analysis',task:id}),'telegram:'+id);
    db.prepare("INSERT INTO idle_history VALUES(?,'owner','demo','RESEARCH',?,1,?)").run(id,title,Number(id));
  }
  const detail=activityDetails(db,'owner',settings,'41');
  assert.match(detail,/First report/);assert.doesNotMatch(detail,/Second report/);
  assert.equal(activityDetails(db,'other',settings,'41'),undefined);
  row(7).evidence='receipt resolves earlier report only';
  settings.reviewedProjects.clear();
  assert.equal(activityDetails(db,'owner',settings,'41'),undefined);
  row(8).evidence='receipt hidden after access revoked';
  db.close();
  const amended=amendedText(row(17).input,'Только Б');
  assert.ok(amended.includes('Только Б'));
  assert.equal(amendedText(amended,'Только Б'),amended);
  row(17).evidence='amendment stored once, actual execution not measured';
  const actions=tool.parameters.properties.action.enum;
  assert.ok(!actions.includes('hostBrowser'));
  rows.push({id:18,evidence:'browser absent from disabled profile'});
  const probes=[];
  const selected=await selectAgent({agent:'auto',mode:'analysis'},()=>{},async a=>{probes.push(a);return a==='glm'?true:undefined});
  assert.equal(quotaCause([{reason:'unverified'}]),'unverified');
  assert.equal(selected.agent,'glm');assert.deepEqual(probes,['terra','glm']);
  rows.push({id:19,evidence:'unknown quota distinct, verified reserve before launch',probes});
  // Compare the same task on a pre-search revision and a search-enabled one.
  // Never sum the simulated fixture cost into the cost of a real conversation.
  const scan=[];
  const request=async args=>{
    const reply=await tool.execute('fixture-'+(++attempt),{action:'controller',...args});
    assert.ok(!reply.isError,reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  let attempt=0;
  const supportsSearch=tool.description.includes('controller(module,match,offset)');
  if(supportsSearch){
    assert.equal(row(9).mode,'chat');
    assert.equal(row(9).clarification,true);
    assert.equal(row(14).schedule,true);
    assert.equal(row(16).schedule,false);
  }
  for (const [module,match] of [['assignment.mjs','export function trackLaunch('],
    ['index.mjs',"args.action === 'controller'"],['local-run.mjs','async function dispatch(']]){
    const start=attempt;
    let offset=0,totalBytes=0,found=false;
    do {
      const result=await request({module,offset,...(supportsSearch?{match}:{})});
      totalBytes+=bytes(result);
      if (supportsSearch) {
        const hit=result.matches[0];
        assert.ok(hit?.text.includes(match));
        const full=await request({module,offset:hit.offset});
        assert.ok(full.text.startsWith(hit.text));
        totalBytes+=bytes(full);
        found=true;
      } else {
        found=result.text.includes(match);
      }
      offset=result.nextOffset;
    } while(!found && offset!==null);
    assert.ok(found);
    scan.push({module,match,calls:attempt-start,totalBytes});
  }
  for(const args of [{module:'../index.mjs'},{module:'jobs.mjs',match:'test'}]){
    assert.equal((await tool.execute('invalid',{action:'controller',...args})).isError,true);
  }
  assert.equal((await tool.execute('changed',{action:'controller',module:'select-agent.mjs',match:'selectAgent'})).isError,true);
  const loop={...base,runId:'refused-loop'};
  hooks.before_prompt_build({currentUserMessage:'Проверь код проекта'},loop);
  const repeated=tools.atlas_task.create(loop);
  for(let i=0;i<3;i++){
    const res=await repeated.execute('read-'+i,{action:'controller',module:'absent.mjs'});
    assert.equal(res.isError,true);
    if(i===2)assert.match(res.content[0].text,/Повтор отклонён/);
  }
  hooks.agent_end({},loop);
  rows.push({id:20,evidence:'third identical refused read stopped; successful paging measured separately',scan});
  // These are named regression checks on isolated fixtures, not a live channel run.
  const tests=[
    [12,'local-warning','отдельное напоминание без работ и отчётов · expired'],
    [21,'assignment-assurance','lost interaction is durable, bars replay'],
    [22,'local-run','two early finals, process loss after wait and duplicate wake'],
    [23,'assignment-assurance','mandatory test refuses missing, failed, unknown and foreign receipts'],
    [24,'local-run','quiet hours defer notices']
  ];
  for(const [id,file,pattern] of tests){
    const res=spawnSync(process.execPath,['--test','--test-reporter=tap','--test-name-pattern=^'+pattern,join(src,file+'.test.mjs')],{encoding:'utf8',timeout:25000});
    assert.equal(res.status,0,res.stderr+res.stdout);
    assert.match(res.stdout,/# pass 1\b/);
    rows.push({id,evidence:pattern,fixture:file});
  }
  rows.sort((a,b)=>a.id-b.id);
  assert.deepEqual(rows.map(r=>r.id),Array.from({length:24},(_,i)=>i+1));
  console.log(JSON.stringify({supportsSearch,profile:'synthetic direct Telegram, browser disabled',model:null,
    toolDescriptionBytes:bytes(tool.description),schemaBytes:bytes(tool.parameters),actions:actions.length,
    modeBytes:Object.fromEntries(Object.entries(modePolicy).map(([m,p])=>[m,bytes(p.guide)])),rows},null,2));
}
