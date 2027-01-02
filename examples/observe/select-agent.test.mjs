import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectAgent } from './select-agent.mjs';

test('auto always selects Codex; only preflight and launch read the subscription', () => {
  for (const mode of ['analysis','edit','develop']) {
    const args=Object.freeze({agent:'auto',mode,project:'demo'});
    assert.deepEqual(selectAgent(args,()=>{},assert.fail),{...args,agent:'terra'});
    assert.throws(()=>selectAgent(args,()=>{throw Error('revoked');}),/revoked/);
  }
});

test('selection cannot silently replace an explicit worker or run a reviewer', () => {
  for (const agent of ['terra','dsh','dsh-pro']) {
    const args={agent};
    assert.equal(selectAgent(args,()=>{}),args);
  }
  for (const agent of ['glm','astra','other']) {
    assert.throws(()=>selectAgent({agent},()=>{}),/Unsupported/);
  }
});
