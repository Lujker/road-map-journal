import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inventory, observeHost } from './host.mjs';
import { ciStatus, evidence, query, summarizeT3 } from './observe.mjs';

test('only configured projects and fixed read operations', async () => {
  const config = { projects: { sample: { root: '/sample' } } };
  for (const project of ['../other', 'private', '__proto__', 'constructor', null, ['sample']]) {
    await assert.rejects(query(config, 'observe', { project }));
    await assert.rejects(query(config, 'status', { project }));
  }
  await assert.rejects(query(config, 'inventory', { path: '/etc' }));
  await assert.rejects(query(config, 'inventory', { limits: 'true' }));
  await assert.rejects(query(config, 'inventory', { liveCodex: true }));
  await assert.rejects(query(config, 'observe', { limits: true }));
  await assert.rejects(query(config, 'launch'));
  await assert.rejects(query(config, 'observe', { project: 'sample', command: 'status' }));
});

test('inventory projects the local machine and a single section only', t => {
  const root = mkdtempSync(join(tmpdir(), 'rmj-host-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(inventory(root, 'here').registry, 'unknown');
  assert.equal(observeHost([], join(root, 'missing')).state, 'unknown');
  mkdirSync(join(root, 'agents'));
  mkdirSync(join(root, 'principles'));
  writeFileSync(join(root, 'principles/working-agreements.md'), 'private\n## Подход\nUse evidence.\n## More\nprivate');
  writeFileSync(join(root, 'agents/registry.json'), JSON.stringify({
    agents: { a: { machine: 'here', launch: 'private' }, b: { machine: 'private' } },
    agent_profiles: { local: { executor: 'a', model: 'one', note: 'private' }, private: { executor: 'b' } },
    providers: { command: 'private' },
  }));
  const r = inventory(root, 'here');
  assert.equal(r.profiles[0].model, 'one');
  assert.equal(r.agreements, 'Use evidence.');
  assert.doesNotMatch(JSON.stringify(r), /private/);
});

test('an old ledger entry or claim is not a live process', () => {
  const at = ms => new Date(ms).toISOString();
  const active = [[1, 3], [1, 8], [5, 9]].map(([start, end]) => ({ claim: { at: at(start), until: at(end) } }));
  const r = evidence({ active, execution: { observed_at: at(1) } }, 6, 4);
  assert.deepEqual(r.claims.map(x => x.state), ['expired', 'pre-boot', 'unexpired']);
  assert.equal(r.lastRecord.beforeBoot, true);
  assert.equal(evidence(null).state, 'unknown');
});

test('waiting and running take priority over idle sessions and older turns, even in the overview', () => {
  const sessions = Array.from({ length: 30 }, () => ({ provider: 'agent', state: 'ended' }));
  sessions.push({ state: 'ended', sessionIdle: true, provider: 'agent' }, { state: 'stale', provider: 'agent' },
    { state: 'running', provider: 'agent' }, { state: 'waiting', provider: 'agent', waitingFor: 'input' });
  const r = summarizeT3({ state: 'observed', sessions }, false, { agent: 'local' });
  assert.deepEqual(r.sessions.map(s => s.state), ['waiting', 'running', 'ended']);
  assert.deepEqual(r.activity, [{ provider: 'agent', executor: 'local', waiting: 1, running: 1, idle: 1, stale: 1, unknown: 0 }]);
  assert.equal(r.truncated, true);
  assert.equal(r.activeComplete, true);
  assert.equal(summarizeT3({ state: 'unknown', sessions: [] }).runningReported, null);
});

test('only suggest a session for a unique, current, time-ordered claim on a known worktree', () => {
  const at = ms => new Date(ms).toISOString();
  const claim = { agent: 'local', workdir: '/tree', at: at(5), until: at(12) };
  const active = [{ id: 'one', claim }];
  const waiting = { id: 's', state: 'waiting', provider: 't3', workspace: '/tree', startedAt: at(6) };
  const check = (sessions, limited = false, trees = [{ path: '/tree' }]) => evidence({ active }, 10, 4,
    summarizeT3({ state: 'observed', sessions, limited }, true, { t3: 'local' }), trees).claims[0];
  assert.equal(check([waiting]).candidateSession, 's');
  assert.equal(check([waiting], true).candidateSession, undefined);
  assert.equal(check([waiting], false, []).candidateSession, undefined);
  for (const change of [{ startedAt: at(2) }, { provider: 'other' }, { state: 'stale' }, { workspace: '/other' }, { workspaceMismatch: true }])
    assert.equal(check([{ ...waiting, ...change }]).candidateSession, undefined);
  assert.equal(check([waiting, { ...waiting, state: 'running' }]).ambiguous, true);
  for (const start of [1, 11]) {
    claim.at = at(start);
    assert.equal(check([waiting]).candidateSession, undefined);
  }
  claim.at = at(5);
  active.push({ id: 'two', claim });
  assert.equal(check([waiting]).ambiguous, true);
  assert.equal(check([waiting]).candidateSession, undefined);
});

test('public CI is tied to published HEAD, never passes local metadata to GitHub', async () => {
  const ci = { repo: 'org/repo', workflow: 'ci.yml', branch: 'main' };
  const git = { head: 'unpublished', dirty: true };
  const r = await ciStatus(ci, git, async url => {
    assert.doesNotMatch(String(url), /unpublished/);
    return { ok: true, json: async () => ({ workflow_runs: [{ head_sha: 'public', conclusion: 'success' }] }) };
  });
  assert.equal(r.matchesHead, false);
  assert.equal((await ciStatus(ci, git, async () => ({ ok: false }))).state, 'unknown');
});

test('missing sources degrade independently and do not imply idle', async t => {
  const root = mkdtempSync(join(tmpdir(), 'rmj-missing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = await query({ workspace: root, projects: { test: { root } } }, 'observe', { project: 'test' });
  assert.equal(r.git.state, 'unknown');
  assert.equal(r.board.state, 'unknown');
  assert.equal(r.ci.state, 'not-configured');
  assert.deepEqual(r.t3.sessions, []);
});
