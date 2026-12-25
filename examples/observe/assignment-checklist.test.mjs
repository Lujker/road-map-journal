import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { beginProgress, checklist, finishGoal, linkLocalPlan, goalSchema, goalHelp } from './assignment.mjs';

test('checklist schema, help and validation cover bounds and normalized duplicates', () => {
  assert.deepEqual(Object.keys(goalSchema),['criteria','item','outcome','evidence']);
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
    assert.throws(()=>checklist(db,'owner','key',{item:1,outcome:'done',evidence:'e'.repeat(601)}));
    assert.equal(checklist(db,'owner','key',{item:1,outcome:'done',evidence:'e'.repeat(600)}).items[0].evidence.length,600);
  } finally { db.close(); }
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
    for (let item=1;item<=40;item++) checklist(db,'owner','key',{item,outcome:'done',evidence:'verified'});
    const result=finishGoal(db,'owner','key');
    assert.equal(result.next,'continue');
    assert.equal(result.item.item,41);
    assert.equal(result.item.title,base.slice(0,297).join('')+' #2');
    assert.equal(Array.from(result.item.title).length,300);
    assert.deepEqual(finishGoal(db,'owner','key'),result);
    assert.throws(()=>checklist(db,'owner','key',{criteria:['extra']}));
    checklist(db,'owner','key',{item:41,outcome:'done',evidence:'verified'});
    assert.deepEqual(finishGoal(db,'owner','key'),{closed:true,next:'ready'});
  } finally { db.close(); }
});
