import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { beginProgress, checklist, goalSchema, goalHelp } from './assignment.mjs';

test('checklist schema, help and validation cover bounds and normalized duplicates', () => {
  assert.deepEqual(Object.keys(goalSchema),['criteria','item','outcome','evidence']);
  assert.equal(goalSchema.criteria.minItems,1);
  assert.equal(goalSchema.criteria.maxItems,40);
  assert.equal(goalSchema.criteria.uniqueItems,true);
  assert.equal(goalSchema.criteria.items.maxLength,300);
  assert.equal(goalSchema.item.minimum,1);
  assert.equal(goalSchema.item.maximum,40);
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
    assert.throws(()=>checklist(db,'owner','key',{item:41,outcome:'pending'}));
    assert.throws(()=>checklist(db,'owner','key',{item:1,outcome:'other'}));
    assert.throws(()=>checklist(db,'owner','key',{item:1,outcome:'done',evidence:'e'.repeat(601)}));
    assert.equal(checklist(db,'owner','key',{item:1,outcome:'done',evidence:'e'.repeat(600)}).items[0].evidence.length,600);
  } finally { db.close(); }
});
