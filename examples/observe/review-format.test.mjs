import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verdict } from './worker.mjs';

test('review accepts only complete JSON including fenced JSON', () => {
  assert.deepEqual(verdict('```json\n{"approve":true,"reason":"tests checked"}\n```'), {approve:true,reason:'tests checked'});
  for (const text of ['{"approve":true}', '{"approve":true,"reason":"ok"} trailing', '{"approve":true,"reason":"ok","extra":1}'])
    assert.throws(() => verdict(text));
});
test('duplicate verdict keys cannot override rejection',()=>assert.throws(()=>verdict('{"approve":false,"approve":true,"reason":"ok"}')));

test('invalid review diagnostics never include the response', () => {
  for (const [input,code] of [['','REVIEW_EMPTY'],['x'.repeat(2401),'REVIEW_TOO_LONG'],
    ['{"approve":true','REVIEW_INCOMPLETE'],['secret text','REVIEW_FORMAT'],
    ['{"approve":true,"reason":""}','REVIEW_SCHEMA']]) {
    assert.throws(() => verdict(input), error => error.code === code && error.message === code);
  }
});
test('verdict accepts a 400-character reason and rejects 401', () => {
  assert.deepEqual(verdict('{"approve":true,"reason":"' + 'a'.repeat(400) + '"}'), {approve:true,reason:'a'.repeat(400)});
  assert.throws(() => verdict('{"approve":true,"reason":"' + 'a'.repeat(401) + '"}'), error => error.code === 'REVIEW_SCHEMA');
});

test('review verdict stays small, a complete approved owner report can use the chat limit',()=>{
  const report={reportLimit:3200};
  const reason='x'.repeat(3200);
  const response=JSON.stringify({approve:true,reason,proof:[[1,'step:1','complete result']]});
  assert.equal(verdict(response,report).reason,reason);
  for (const text of [
    JSON.stringify({approve:true,reason:reason+'x'}),
    JSON.stringify({approve:false,reason:'x'.repeat(401)}),
    '{"approve":false,"approve":true,"reason":"checked","proof":[]}',
    '{"approve":true,"reason":"checked","proof":[],"proof":[]}',
    '{"approve":true,"reason":"checked","other":[]}'
  ]) assert.throws(()=>verdict(text,report));
  assert.throws(()=>verdict(response));
});
