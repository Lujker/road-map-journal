import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDsh } from './dsh.mjs';

const event = value => JSON.stringify(value) + '\n';
const step = event({type:'status', phase:'step_end', usage:{inputTokens:17, outputTokens:9}});
const final = text => event({type:'final', text});

test('DSH accepts the full UTF-16 limit and preserves usage', () => {
  const text = '😀'.repeat(32768);
  assert.deepEqual(parseDsh(null, step + final(text)), {state:'completed', text, usage:{inputTokens:17, outputTokens:9}});
  assert.equal(parseDsh(null, final(text + 'x')).text, 'DSH_TOO_LONG');
});

test('DSH preserves a successful final and usage when stderr contains 429', () => {
  assert.deepEqual(parseDsh(null, step + final('ok'), '429 rate limit'), {
    state:'completed', text:'ok', usage:{inputTokens:17, outputTokens:9},
  });
});

test('DSH failures have static codes and retain only unambiguous usage', () => {
  const cases = [
    [{code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'}, '', 'DSH_MAX_BUFFER'],
    [{killed:true, signal:'SIGTERM'}, '', 'DSH_TIMEOUT'],
    [{code:1}, '', 'DSH_PROCESS'],
    [{code:1}, 'secret 429', 'DSH_LIMIT'],
  ];
  for (const [err, stderr, code] of cases) {
    const result = parseDsh(err, step + final('secret'), stderr);
    assert.equal(result.text, code);
    if (code === 'DSH_LIMIT') assert.equal(result.state, 'limit');
    assert.deepEqual(result.usage, {inputTokens:17, outputTokens:9});
  }
  assert.equal(parseDsh(null, step + '{bad\n').text, 'DSH_JSON');
  assert.equal(parseDsh(null, step + final(' ')).text, 'DSH_EMPTY');
  assert.equal(parseDsh(null, step + step + final('ok')).usage, undefined);
});
