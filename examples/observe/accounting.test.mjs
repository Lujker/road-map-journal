import test from 'node:test';
import assert from 'node:assert/strict';
import { measurement, formatReport } from './accounting.mjs';

test('DSH cache reads counted once, missing prices never silently total to zero', () => {
  const usage = {inputTokens:1000,cacheReadTokens:1000,outputTokens:100};
  assert.deepEqual(measurement('deepseek-flash',usage),{input:2000,output:100,low:0.000213,high:0.000426});
  for (const bad of [null,{}, {...usage,cacheWriteTokens:1}, {...usage,outputTokens:-2}])
    assert.equal(measurement('deepseek-v4-pro',bad).low,null);
  assert.equal(measurement('glm-5.3-flash',usage).high,null);
  assert.match(formatReport([{harness:'dsh',missingPrice:1,missingUsage:1}]),/стоимость неизвестна/);
});
