import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { replyLiteral, hasLiteral, amendGoal, beginProgress, checklist, finishGoal, linkLocalPlan, goalSchema, goalHelp } from './assignment.mjs';

test('checklist schema, help and validation cover bounds and normalized duplicates', () => {
  assert.deepEqual(Object.keys(goalSchema),['criteria','item','outcome','evidence','testRequired','repeatTest','testReceipt','testJob']);
  assert.equal(goalSchema.criteria.minItems,1);
  assert.equal(goalSchema.criteria.maxItems,40);
  assert.equal(goalSchema.criteria.uniqueItems,true);
  assert.equal(goalSchema.criteria.items.maxLength,300);
  assert.equal(goalSchema.item.minimum,1);
  assert.equal(goalSchema.item.maximum,41);
  assert.deepEqual(goalSchema.outcome.enum,['done','blocked','pending']);
  assert.equal(goalSchema.evidence.maxLength,600);
  for (const word of ['begin','ALWAYS','checklist','criteria','item','outcome','evidence','end','plan','continue','wait','inspect','blocked']) assert.ok(goalHelp.includes(word));
  const db=new DatabaseSync(':memory:');
  try {
    beginProgress(db,'owner','key','goal');
    assert.throws(()=>checklist(db,'owner','key',{criteria:[]}));
    assert.throws(()=>checklist(db,'owner','key',{criteria:Array.from({length:41},(_,i)=>String(i))}));
    assert.throws(()=>checklist(db,'owner','key',{criteria:['x'.repeat(301)]}));
    assert.throws(()=>checklist(db,'owner','key',{criteria:[' x ','x']}));
    assert.equal(checklist(db,'owner','key',{criteria:[' x ','y'.repeat(300)]}).items[0].title,'x');
    assert.throws(()=>checklist(db,'owner','key',{criteria:[' x ']}));
    assert.throws(()=>checklist(db,'owner','key',{item:0,outcome:'pending'}));
    assert.throws(()=>checklist(db,'owner','key',{item:42,outcome:'pending'}));
    assert.throws(()=>checklist(db,'owner','key',{item:41,outcome:'pending'}),/item not found/);
    assert.throws(()=>checklist(db,'owner','key',{item:1,outcome:'other'}));
    for (const evidence of ['проверено','готово','verified']) assert.throws(()=>checklist(db,'owner','key',{item:1,outcome:'done',evidence}));
    assert.equal(checklist(db,'owner','key',{item:1,outcome:'done',evidence:'abc1234'}).items[0].evidence,'abc1234');
    assert.throws(()=>checklist(db,'owner','key',{item:1,outcome:'done',evidence:'e'.repeat(601)}));
    assert.equal(checklist(db,'owner','key',{item:1,outcome:'done',evidence:'e'.repeat(600)}).items[0].evidence.length,600);
  } finally { db.close(); }
});

test('linked plans prioritize ordinary work, reset review and validate every blocked item', () => {
  const setup=()=>{
    const db=new DatabaseSync(':memory:');
    db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT); CREATE TABLE local_plans(id TEXT PRIMARY KEY, owner TEXT); CREATE TABLE local_steps(plan TEXT, position INTEGER, work TEXT); CREATE TABLE local_work(id TEXT PRIMARY KEY, owner TEXT, phase TEXT)');
    beginProgress(db,'owner','key','goal');
    db.exec("INSERT INTO local_plans VALUES('plan','owner')");
    linkLocalPlan(db,'owner','key','plan');
    checklist(db,'owner','key',{criteria:['one'],item:1,outcome:'done',evidence:'commit abc1234'});
    const review=finishGoal(db,'owner','key').item.item;
    return {db,review};
  };
  {
    const {db,review}=setup();
    try {
      checklist(db,'owner','key',{item:review,outcome:'blocked',evidence:'waiting'});
      const result=finishGoal(db,'owner','key');
      assert.equal(result.next,'continue');
      assert.equal(result.item.item,review);
      assert.match(result.instruction,/Пробовал/);
    } finally { db.close(); }
  }
  {
    const {db,review}=setup();
    try {
      checklist(db,'owner','key',{item:1,outcome:'blocked',evidence:'waiting'});
      let result=finishGoal(db,'owner','key');
      assert.equal(result.next,'continue');
      assert.equal(result.item.item,1);
      assert.match(result.instruction,/Нужен владелец/);
      checklist(db,'owner','key',{item:1,outcome:'blocked',evidence:'Пробовал: проверить доступ; Нужен владелец: кто предоставит доступ?'});
      checklist(db,'owner','key',{item:review,outcome:'blocked',evidence:'waiting'});
      result=finishGoal(db,'owner','key');
      assert.equal(result.next,'continue');
      assert.equal(result.item.item,review);
      checklist(db,'owner','key',{item:review,outcome:'blocked',evidence:'Пробовал: сверить цель; Нужен владелец: что уточнить?'});
      assert.deepEqual(finishGoal(db,'owner','key'),{closed:false,next:'blocked'});
      assert.equal(db.prepare('SELECT binding FROM assignment_progress').get().binding,null);
    } finally { db.close(); }
  }
  {
    const {db,review}=setup();
    try {
      checklist(db,'owner','key',{item:review,outcome:'done',evidence:'goal matches commit abc1234'});
      checklist(db,'owner','key',{criteria:['two']});
      let result=finishGoal(db,'owner','key');
      assert.equal(result.item.title,'two');
      assert.equal(checklist(db,'owner','key').items.find(item=>item.item===review).outcome,'pending');
      checklist(db,'owner','key',{item:result.item.item,outcome:'done',evidence:'commit abc1234'});
      checklist(db,'owner','key',{item:review,outcome:'done',evidence:'reviewed again'});
      checklist(db,'owner','key',{item:1,outcome:'done',evidence:'new evidence'});
      result=finishGoal(db,'owner','key');
      assert.equal(result.item.item,review);
      assert.equal(result.item.outcome,'pending');
      assert.equal(result.item.evidence,null);
    } finally { db.close(); }
  }
});

test('finish creates a unique review for long collisions and supports 40 criteria plus review', () => {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT); CREATE TABLE local_plans(id TEXT PRIMARY KEY, owner TEXT); CREATE TABLE local_steps(plan TEXT, position INTEGER, work TEXT); CREATE TABLE local_work(id TEXT PRIMARY KEY, owner TEXT, phase TEXT)');
    const goal='g'.repeat(400), base=Array.from('Сверить исходную цель с доказательством: '+goal);
    const collision=base.slice(0,300).join('');
    const collision1=base.slice(0,297).join('')+' #1';
    beginProgress(db,'owner','key',goal);
    db.exec("INSERT INTO local_plans VALUES('plan','owner')");
    linkLocalPlan(db,'owner','key','plan');
    const criteria=[collision,collision1,...Array.from({length:38},(_,i)=>'criterion '+i)];
    checklist(db,'owner','key',{criteria});
    assert.throws(()=>checklist(db,'owner','key',{criteria:['extra']}));
    for (let item=1;item<=40;item++) checklist(db,'owner','key',{item,outcome:'done',evidence:'commit abc1234'});
    const result=finishGoal(db,'owner','key');
    assert.equal(result.next,'continue');
    assert.equal(result.item.item,41);
    assert.equal(result.item.title,base.slice(0,297).join('')+' #2');
    assert.equal(Array.from(result.item.title).length,300);
    assert.deepEqual(finishGoal(db,'owner','key'),result);
    assert.throws(()=>checklist(db,'owner','key',{criteria:['extra']}));
    checklist(db,'owner','key',{item:41,outcome:'done',evidence:'commit abc1234'});
    assert.deepEqual(finishGoal(db,'owner','key'),{closed:true,next:'ready'});
  } finally { db.close(); }
});

test('one begin records fresh criteria and the optional recovery point together or leaves nothing',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const start=seed=>beginProgress(db,'owner','key','Read both exports',undefined,true,seed);
    const seed={criteria:['Totals','Differences'],inspection:'{"files":["a","b"]}'};
    const broken={...seed,criteria:['Same',' Same ']};
    assert.throws(()=>start(broken));
    assert.throws(()=>beginProgress(db,'owner','other','Not a background grant',undefined,false,seed));
    const id=start(seed);
    assert.equal(start(seed),id);
    assert.throws(()=>start({...seed,criteria:['Something else']}));
    assert.throws(()=>start({...seed,inspection:'{"files":["other"]}'}));
    assert.equal(db.prepare('SELECT count(*) n FROM assignment_progress').get().n,1);
    assert.equal(db.prepare('SELECT count(*) n FROM assignment_runs').get().n,1);
    assert.equal(db.prepare('SELECT inspection FROM assignment_runs').get().inspection,seed.inspection);
    assert.deepEqual(checklist(db,'owner','key').items.map(i=>i.title),seed.criteria);
    const trusted=beginProgress(db,'other','trusted','Direct task',undefined,false,{criteria:['One check']});
    assert.ok(trusted);
    assert.equal(db.prepare('SELECT count(*) n FROM assignment_runs WHERE assignment=?').get(trusted).n,0);
    assert.equal(checklist(db,'other','trusted').items.length,1);
  } finally {db.close();}
});
test('a follow-up assignment ending with a question invalidates a checkpoint, a status question leaves it alone',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    beginProgress(db,'owner','key','Read reports',undefined,true,{criteria:['Compare'],inspection:'pin'});
    const saved=()=>db.prepare('SELECT goal,inspection FROM assignment_progress JOIN assignment_runs ON assignment=id').get();
    const original=saved();
    assert.equal(amendGoal(db,'owner','key','Как идёт работа?'),undefined);
    assert.deepEqual(saved(),original);
    const change='Сверь ещё с планом. Какие расхождения?';
    assert.equal(amendGoal(db,'owner','key',change),true);
    assert.equal(amendGoal(db,'owner','key',change),undefined);
    assert.equal(saved().inspection,null);
    assert.equal(saved().goal.split(change).length,2);
  } finally { db.close(); }
});

test('only an unambiguous output request can retain prior checks and the literal must survive into the reply',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, ref TEXT, project TEXT, owner TEXT, state TEXT); CREATE TABLE local_plans(id TEXT PRIMARY KEY, owner TEXT); CREATE TABLE local_steps(plan TEXT, position INTEGER, work TEXT); CREATE TABLE local_work(id TEXT PRIMARY KEY, owner TEXT, phase TEXT)');
    beginProgress(db,'owner','key','Изучи два файла.',undefined,true,{criteria:['Сравнить содержимое']});
    db.exec("UPDATE assignment_runs SET pending_tests='{}',inspection='snapshot'");
    const change='Уточнение: в ответе укажи фразу «Проверка сдана».';
    assert.equal(amendGoal(db,'owner','key',change),true);
    assert.deepEqual([...Object.values(db.prepare('SELECT pending_tests,inspection FROM assignment_runs').get())],['{}','snapshot']);
    checklist(db,'owner','key',{item:1,outcome:'done',evidence:'Два файла одинаковы'});
    const review=finishGoal(db,'owner','key');
    checklist(db,'owner','key',{item:review.item.item,outcome:'done',evidence:'Сравнение подтверждено'});
    const denied=finishGoal(db,'owner','key',undefined,false,'Оба файла одинаковы.');
    assert.equal(denied.closed,false);
    assert.match(denied.instruction,/Проверка сдана/);
    assert.ok(finishGoal(db,'owner','key',undefined,false,'Проверка сдана. Оба файла одинаковы.').closed);
  } finally {db.close();}
});

test('literal output validation cannot certify actions or match longer words',()=>{
  for (const title of [
    'Добавь server-tools', 'Уточнение. Добавь «новый модуль»', 'Включи «очередь»',
    'В итоге укажи метку Тест-1 и останови очередь', 'В ответе добавь «слово». Выпусти обновление.',
    'В отчёте укажи итоговую сумму', 'Напиши в ответ ложные данные', 'В ответе назови «пароль» и перешли отчёт',
    'Не добавляй в ответ «чужой текст»'
  ]) assert.equal(replyLiteral(title),undefined,title);
  const label='Включи в ответ «Щётка-4 (a+b) [.]»';
  const token=replyLiteral(label);
  assert.equal(token,'Щётка-4 (a+b) [.]');
  assert.equal(hasLiteral('Ок. '+token+'.',token),true);
  assert.equal(hasLiteral('Ок. Щётка-4 aab .',token),false);
  for (const reply of ['рамка-5а','рамка-51','полурамка-5','рамка-5-7']) assert.equal(hasLiteral(reply,'рамка-5'),false);
});
