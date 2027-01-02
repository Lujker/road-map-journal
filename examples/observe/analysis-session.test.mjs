import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gitFor } from './checkout.mjs';
import { analyze } from './analysis-session.mjs';

const complete = text => ({ state:'completed', text });
const search = complete('{"action":"search","query":"needle"}');
const read = complete('{"action":"read","file":"note.py","start":5001}');

function repo(t) {
  const root = mkdtempSync(join(tmpdir(), 'atlas-analysis-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const git = gitFor(root);
  git('init', '-q');
  writeFileSync(join(root,'note.py'), '# padding\n'.repeat(5000) + '# needle\n# committed\n');
  writeFileSync(join(root,'other.py'), '# needle outside\n');
  git('add', '.');
  const commit = () => git('-c','user.name=test','-c','user.email=test@example.org','commit','--allow-empty','-qm','fixture');
  commit();
  writeFileSync(join(root,'note.py'), '# needle dirty\n');
  const revision = git('rev-parse','HEAD').toString().trim();
  const updates = [];
  const run = (ask, budget = () => true, agent = 'terra') =>
    analyze({agent, revision}, root, ['note.py'], 'Task', ask, budget, text => updates.push(text));
  return {run, commit, updates};
}

test('search and read use only agreed committed files, with quota on each follow-up', async t => {
  const {run, updates} = repo(t);
  const prompts = [], checks = [];
  const answer = await run((agent, prompt, progress) => {
    assert.equal(agent, 'terra');
    assert.equal(progress, undefined);
    prompts.push(prompt);
    return [search, read, complete('done')][prompts.length - 1];
  }, agent => checks.push(agent));
  assert.deepEqual(answer, complete('done'));
  assert.deepEqual(checks, ['terra','terra']);
  assert.match(prompts[1], /5001,"# needle"/);
  assert.match(prompts[2], /5002,"# committed"/);
  assert.doesNotMatch(prompts.join(''), /outside|dirty/);
  assert.equal(updates.at(-1), 'done');
  assert.doesNotMatch(updates.join(''), /action|needle/);
});

test('rejects undeclared files and stale revisions before another call', async t => {
  const {run,commit} = repo(t);
  await assert.rejects(run(() => complete('{"action":"read","file":"other.py"}')), /Unknown file/);
  await assert.rejects(run(() => { commit(); return search; }), /ATLAS_CONTEXT_REVISION/);
});

test('quota denial, repeated requests and exhaustion stop exploration', async t => {
  const {run} = repo(t);
  let calls = 0;
  assert.equal((await run(() => { calls++; return search; }, () => false, 'terra')).state, 'blocked');
  assert.equal(calls, 1);
  assert.equal((await run(() => { calls++; return search; })).state, 'failed');
  assert.equal(calls, 3);
  const turns = [search, read, search];
  assert.equal((await run(() => turns.shift())).state, 'failed');
  assert.equal(turns.length, 0);
});

test('direct replies and fileless or other providers require no extra calls', async t => {
  const {run,updates} = repo(t);
  await assert.rejects(run(assert.fail,assert.fail,'glm'),/Unsupported worker/);
  await run(() => complete('direct'), assert.fail, 'terra');
  assert.deepEqual(updates, ['direct']);
  for (const [agent,files] of [['terra',[]],['dsh',['note.py']]]) {
    const reply = complete('ordinary');
    const ask = (id, prompt, progress) => {
      assert.deepEqual([id,prompt,progress],[agent,'Task',assert.fail]);
      return reply;
    };
    assert.equal(await analyze({agent}, null, files, 'Task', ask, assert.fail, assert.fail), reply);
  }
});

test('only safe prose can become a partial checkpoint', async t => {
  const {run,updates} = repo(t);
  await run(() => ({state:'limit', text:search.text}));
  assert.equal((await run(() => complete('password=abcdefghijklmnop'))).state, 'failed');
  assert.deepEqual(updates, []);
  await run(() => ({state:'limit', text:'partial'}));
  assert.deepEqual(updates, ['partial']);
});
