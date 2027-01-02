import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sandbox } from './worker.mjs';
import { models, reviewModels, quota, subscriptionStatus } from './jobs.mjs';

test('removed worker has no model, quota lookup, mounts or runner fallback',async()=>{
  assert.equal(Object.hasOwn(models,'glm'),false);
  assert.equal(Object.hasOwn(reviewModels,'glm'),false);
  assert.equal(Object.hasOwn(models,'astra'),false);
  assert.equal(reviewModels.astra,'gpt-6.3-astra');
  assert.equal(await quota('glm'),false);
  await assert.rejects(subscriptionStatus('glm',assert.fail),/Subscription required/);
  assert.throws(()=>sandbox('glm'));
  const runner=fileURLToPath(new URL('./runner.mjs',import.meta.url));
  for (const args of [['glm'],['glm','review'],['astra'],['unknown']]) {
    const result=spawnSync(process.execPath,[runner,...args],{input:'fixture',encoding:'utf8',env:{}});
    assert.equal(result.status,0,result.stderr);
    assert.equal(JSON.parse(result.stdout).state,'failed');
  }
});
