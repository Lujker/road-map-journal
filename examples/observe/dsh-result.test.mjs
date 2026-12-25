import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openJobs } from './jobs.mjs';
import { work } from './worker.mjs';
import { parseDsh } from './dsh.mjs';

test('успешный final не скрывается предупреждением 429', () => {
  const stdout = JSON.stringify({type:'final', text:'Готово'});
  assert.equal(parseDsh(null, stdout, '429 rate limit').text, 'Готово');
  assert.equal(parseDsh(new Error(), stdout, '429').state, 'limit');
});

test('work сохраняет результат DSH и учитывает usage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-result-'));
  let db;
  try {
    db = openJobs(join(dir, 'jobs.db'));
    const insert = db.prepare('INSERT INTO jobs (id,state,project,files,agent,task,owner,updated) VALUES (?,?,?,?,?,?,?,?)');
    const usage = {inputTokens:10, outputTokens:20};
    for (const [id, answer, expected] of [
      ['long', {state:'completed', text:'Ответ '.repeat(3000), usage}, 'Ответ '.repeat(3000)],
      ['error', {state:'failed', text:'DSH_PROCESS', usage}, 'DSH_PROCESS'],
      ['limit', {state:'limit', text:'DSH_LIMIT', usage}, 'DSH_LIMIT'],
      ['unsafe', {state:'failed', text:'private provider details', usage}, 'DSH_FAILED'],
      ['invalid', {state:'completed', text:' ', usage}, 'DSH_INVALID'],
    ]) {
      insert.run(id, 'starting', 'test', '[]', 'dsh-pro', 'test', 'owner', Date.now());
      await work(db, id, {test:{root:dir}}, async () => answer);
      assert.equal(db.prepare('SELECT result FROM jobs WHERE id=?').get(id).result, expected);
      const call = db.prepare('SELECT result,input,output FROM calls WHERE job=?').get(id);
      assert.deepEqual({...call}, {result:id === 'invalid' ? 'failed' : answer.state, input:10, output:20});
    }
    insert.run('exception', 'starting', 'test', '[]', 'dsh-pro', 'test', 'owner', Date.now());
    await work(db, 'exception', {test:{root:dir}}, async () => { throw Error('private'); });
    assert.equal(db.prepare('SELECT result FROM jobs WHERE id=?').get('exception').result, 'DSH_FAILED');
    db.exec("CREATE TRIGGER fail_accounting BEFORE UPDATE ON calls BEGIN SELECT RAISE(FAIL, 'accounting'); END");
    insert.run('accounting', 'starting', 'test', '[]', 'dsh-pro', 'test', 'owner', Date.now());
    await work(db, 'accounting', {test:{root:dir}}, async () => ({state:'completed', text:'Сохранённый ответ', usage}));
    assert.equal(db.prepare('SELECT result FROM jobs WHERE id=?').get('accounting').result, 'Сохранённый ответ');
  } finally {
    db?.close();
    rmSync(dir, {recursive:true, force:true});
  }
});
