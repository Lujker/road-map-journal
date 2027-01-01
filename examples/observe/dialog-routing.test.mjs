import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceMatches,sourcePage} from './checkout.mjs';
import {dialogRoute} from './assignment.mjs';

test('controller literal matches are bounded and resumable without replay',()=>{
  const text='🙂start '+('a.*b '.repeat(19));
  const hits=[];
  let offset=0;
  do {
    const page=sourceMatches(text,'a.*b',offset);
    assert.ok(page.matches.length<=8);
    assert.ok(page.nextOffset===null||page.nextOffset>offset);
    for(const hit of page.matches){
      assert.ok(sourcePage(text,hit.offset).text.startsWith(hit.text));
      assert.equal(text.slice(hit.at,hit.at+4),'a.*b');
      hits.push(hit.at);
    }
    offset=page.nextOffset;
  } while(offset!==null);
  assert.deepEqual(hits,Array.from({length:19},(_,i)=>8+i*5));
  assert.deepEqual(sourceMatches(text,'a.+b'),{matches:[],nextOffset:null});
});
test('controller preserves whole-source safety, valid offsets and Unicode boundaries',()=>{
  const text='🙂'+'a'.repeat(99)+'X'+'b'.repeat(159)+'🙂';
  const [hit]=sourceMatches(text,'X').matches;
  assert.equal(hit.offset,0);
  assert.ok(hit.text.endsWith('b'));
  assert.ok(hit.text.isWellFormed());
  for(const key of [null,1,'', ' ','\n','\ud800','a'.repeat(141)])assert.throws(()=>sourceMatches(text,key));
  for(const offset of [1,-1,0.2,NaN,text.length+1])assert.throws(()=>sourceMatches(text,'a',offset));
  assert.throws(()=>sourceMatches(text+' '.repeat(300)+'token='+'x'.repeat(24),'X'));
});
test('short follow-ups use a bound report only when available',()=>{
  for(const text of ['Доработай это','Атлас, исправь её!','Переделай его.']){
    assert.equal(dialogRoute(text).initial,'chat');
    assert.match(dialogRoute(text).route,/ambiguous/);
    assert.doesNotMatch(dialogRoute(text,true).route,/ambiguous/);
  }
  assert.equal(dialogRoute('Доработай это',true).initial,'persistent');
  assert.equal(dialogRoute('Доработай это и запусти тесты').initial,'persistent');
  assert.equal(dialogRoute('Покажи состояние доски').initial,'quick');
});
test('only direct reminder requests receive the scheduling hint',()=>{
  for(const text of ['Напоминай по пятницам','Терра, напоминай мне каждый день в 9','Напоминайте еженедельно'])
    assert.match(dialogRoute(text).route,/atlas_employee.*missing subject/);
  for(const text of ['Не напоминай по пятницам','Например, напоминай по пятницам','Он написал «напоминай по пятницам»','А если напоминать каждый день?'])
    assert.doesNotMatch(dialogRoute(text).route,/RMJ reminder/);
});

import {openJobs} from './jobs.mjs';
import {beginProgress,assignmentReply,progressSummary,repeatedRead} from './assignment.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('restart resolves only the exact owner, session and confirmed receipt without disclosing logs',t=>{
  const dir=mkdtempSync(join(tmpdir(),'atlas-dialog-'));
  let db=openJobs(dir);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  assert.deepEqual(progressSummary(db,'o'),[]);
  const add=(name,receipt)=>{
    const key=JSON.stringify(['o','chat',name]);
    const id=beginProgress(db,'o',key,'private '+name,undefined,true);
    db.prepare("UPDATE assignment_runs SET state='sent',receipt=? WHERE assignment=?").run('telegram:'+receipt,id);
    db.prepare("INSERT INTO assignment_commands VALUES(?,?,?,'call','hash',NULL)").run(name,id,key);
    return id;
  };
  const old=add('one',41),other=add('two',42);
  db.close();db=openJobs(dir);
  const read=(owner='o',session='chat')=>assignmentReply(db,owner,session,41);
  const before=db.prepare('SELECT total_changes() n').get().n;
  assert.ok(read().includes(old) && !read().includes(other));
  assert.doesNotMatch(read(),/private/);
  assert.match(read(),/Без подтверждения завершения 1 из 1/);
  assert.equal(read('foreign'),undefined);
  assert.equal(read('o','elsewhere'),undefined);
  assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
  db.prepare("UPDATE assignment_runs SET receipt='telegram:41' WHERE assignment=?").run(other);
  assert.equal(read(),undefined);
});

test('read guard compares fresh results within one turn, resets on changes and never suppresses writes',()=>{
  const turn={},args={action:'source',offset:0};
  const check=(at,text='private',a=args)=>repeatedRead(turn,a,text,at);
  assert.equal(check(0),false);
  assert.equal(check(10),false);
  assert.equal(check(20,'private',{offset:0,action:'source'}),true);
  assert.equal(JSON.stringify(turn).includes('private'),false);
  assert.equal(check(21,'new'),false);
  assert.equal(check(22,'new',{...args,offset:1}),false);
  assert.equal(check(23),false);
  assert.equal(check(24),false);
  assert.equal(check(16000),false);
  for(let i=0;i<5;i++) assert.equal(check(16001+i,'x',{action:'hostExec'}),false);
  assert.equal(check(16010),false);
});

import {readOnlyGoal,inspectionAction,registerConsent} from './assignment.mjs';
test('read-only report follow-ups fence direct and nested tool calls',()=>{
  assert.equal(readOnlyGoal('Проверь другим способом, без изменения файлов.'),true);
  for(const text of ['Только для чтения','Проверь, файлы не меняй','Код не трогай']) assert.ok(readOnlyGoal(text),text);
  assert.equal(readOnlyGoal('Он сказал «только чтение».'),false);
  assert.ok(inspectionAction({action:'hostTests'}));
  const hooks={};
  registerConsent({on:(k,f)=>hooks[k]=f},assert.fail,assert.fail,assert.fail,assert.fail,()=>{},()=>{},()=>({inspectionOnly:true}));
  for(const action of ['hostExec','push','merge','launch','localGoal','fileCreate','setMode']) {
    assert.equal(hooks.before_tool_call({toolName:'atlas_task',params:{action}},{}).block,true);
    assert.equal(hooks.before_tool_call({toolName:'dispatch_action',params:{id:'x:atlas_task',args:{action}}},{}).block,true);
  }
  assert.equal(hooks.before_tool_call({toolName:'atlas_task',params:{action:'source'}},{}),undefined);
});
