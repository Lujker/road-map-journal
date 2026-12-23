import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectAgent } from './select-agent.mjs';

test('auto selects only available subscription agents in order', async () => {
  for (const [available, expected, probes] of [
    [['terra', 'glm'], 'terra', ['terra']],
    [['glm'], 'glm', ['terra', 'glm']],
    [[], 'terra', ['terra', 'glm']],
  ]) {
    const seen = [];
    const args = Object.freeze({ agent: 'auto', mode: 'edit', project: 'demo' });
    const result = await selectAgent(args, () => {}, async agent => {
      seen.push(agent);
      return available.includes(agent);
    });
    assert.deepEqual(result, { ...args, agent: expected });
    assert.deepEqual(seen, probes);
  }
});

test('explicit selections and dual-subscription work skip fallback probes', async () => {
  for (const agent of ['terra', 'glm', 'dsh', 'dsh-pro']) {
    const args = { agent };
    assert.equal(await selectAgent(args, () => {}, assert.fail), args);
  }
  assert.equal((await selectAgent({ agent: 'auto', mode: 'develop' }, () => {}, assert.fail)).agent, 'terra');
});

test('loss of authority during a quota lookup prevents the next probe', async () => {
  let live = true;
  const probes = [];
  await assert.rejects(selectAgent({ agent: 'auto' }, () => assert.ok(live), async agent => {
    live = false;
    probes.push(agent);
    return false;
  }));
  assert.deepEqual(probes, ['terra']);
});
