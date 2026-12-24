import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { recommend } from './worker-choice.mjs';

const registry = { preference: { worker: ['first', 'second'] }, agents: Object.fromEntries(['first', 'second'].map(name => [name, {
  host: 'codex', roles: ['worker'], fit: { worker: { confirmed: '2026-01-01', evidence: 'similar work' } }, tools: ['git'], budget: 'agreed'
}])) };
const need = { role: 'worker', env: null, needs: ['git'] };
const good = { available: true, limit: 'allowed', cost: 'subscription' };

test('owner order, exhausted reserve, unknown cost and no suitable worker', async () => {
  let r = await recommend(registry, need, { first: good, second: good });
  assert.equal(r.chosen, 'first');
  r = await recommend(registry, need, { first: { ...good, limit: 'reserve' }, second: good });
  assert.equal(r.chosen, 'second');
  assert.match(r.candidates[0].reasons.join(), /reserve reached/);
  r = await recommend(registry, need, { first: { ...good, cost: null }, second: good });
  assert.equal(r.chosen, 'second');
  assert.match(r.candidates[0].reasons.join(), /cost unknown/);
  r = await recommend(registry, { ...need, needs: ['missing'] }, { first: good, second: good });
  assert.equal(r.chosen, null);
  assert.match(r.candidates[0].reasons.join(), /missing tool/);
  assert.equal((await recommend(registry, need, {})).chosen, null);
  await assert.rejects(recommend({ ...registry, preference: {} }, need, {}), /Explicit role preference/);
});

test('paid API needs its own known cost and agreed budget', async () => {
  const reg = structuredClone(registry);
  reg.agents.first.provider = 'api';
  reg.providers = { api: { kind: 'api' } };
  let r = await recommend(reg, need, { first: good, second: good });
  assert.equal(r.chosen, 'second');
  r = await recommend(reg, need, { first: { ...good, cost: 0.1 }, second: good });
  assert.equal(r.chosen, 'second');
  assert.match(r.candidates[0].reasons.join(), /metered worker requires explicit choice/);
  const paid = { first: { ...good, cost: 0.1 }, second: good };
  assert.equal((await recommend(reg, { ...need, agent: 'first' }, paid)).chosen, 'first');
  assert.equal((await recommend(reg, { ...need, maxCost: 0.05 }, paid)).chosen, 'second');
  assert.equal((await recommend(reg, { ...need, agent: 'first', maxCost: 0.05 }, paid)).chosen, null);
  assert.equal((await recommend(reg, { ...need, agent: 'second' }, paid)).chosen, 'second');
  await assert.rejects(recommend(reg, { ...need, agent: 'missing' }, paid), /requested worker/);
  delete reg.agents.first.budget;
  r = await recommend(reg, { ...need, agent: 'first' }, { first: { ...good, cost: 0.1 }, second: good });
  assert.equal(r.chosen, null);
  assert.match(r.candidates[0].reasons.join(), /no agreed budget/);
});
