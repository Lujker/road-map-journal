import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { propose } from './proposal.mjs';

const task = { key: 'parse', title: 'Parse queue', goal: 'Support queue entries', roadmap: 'P7.4',
  acceptance: 'Valid entries parse', check: 'test: node --test queue.test.mjs', effects: 'queue.mjs only', agent: 'auto' };
const args = { project: 'demo', goal: 'Queue support' };

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'atlas-proposal-'));
  const { HOME, TMPDIR } = process.env;
  t.after(() => {
    process.env.HOME = HOME;
    if (TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = TMPDIR;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = process.env.TMPDIR = home;
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  writeFileSync(join(home, '.local/bin/roadctl'), `#!/bin/sh
exec "$ROADCTL_NODE" "${join(import.meta.dirname, '../../scripts/roadctl.mjs')}" "$@"
`, { mode: 0o700 });
  const board = join(home, 'projects/demo/board');
  mkdirSync(join(board, 'cards'), { recursive: true });
  writeFileSync(join(board, 'config.json'), '{"board_version":1,"title":"Test","requires":"0.18.0"}');
  const file = join(board, 'cards/P7.4.md');
  const original = '---\nid: P7.4\ntitle: Queue design\nstatus: doing\nas_of: 2026-12-01\n---\n\n## Goal\nPrivate context\n';
  writeFileSync(file, original);
  const config = { workspace: home, projects: { demo: { root: home, rmjProfile: 'worker' } } };
  return { run: (options, guard = () => {}) => propose(config, { ...args, ...options }, guard),
    unchanged() {
      assert.equal(readFileSync(file, 'utf8'), original);
      assert.deepEqual(readdirSync(board, { recursive: true }).sort(), ['cards','cards/P7.4.md','config.json']);
      assert.deepEqual(readdirSync(home).sort(), ['.local','projects']);
    } };
}

test('lookup and real plan check return dependencies and model advice without applying', async t => {
  const { run, unchanged } = fixture(t);
  const lookup = await run({});
  assert.deepEqual(lookup.related, [{ id: 'P7.4', title: 'Queue design', status: 'doing' }]);
  assert.equal(lookup.proposal, undefined);
  const result = await run({ subtasks: [task, { ...task, key: 'display', title: 'Show queue',
    goal: 'Display entries', depends_on: ['parse','P7.4'], agent: 'terra' }] });
  assert.equal(result.check.result, 'proposed', JSON.stringify(result.check));
  assert.equal(result.applied, false);
  assert.deepEqual(result.proposal.cards[1].depends_on, ['parse','P7.4']);
  assert.equal(result.proposal.cards[0].agent, 'auto');
  assert.doesNotMatch(JSON.stringify(result), /Private context|plan.json/);
  unchanged();
});

test('refusal, invalid input and revoked access leave no plan or board writes', async t => {
  const { run, unchanged } = fixture(t);
  const result = await run({ subtasks: [{ ...task, depends_on: ['parse'] }] });
  assert.equal(result.check.result, 'refused');
  assert.ok(result.check.cards[0].reasons.length);
  for (const override of [{ agent: 'unknown' }, { effects: '' }, { approval: true }, { goal: 'token=1234567890123456' }])
    await assert.rejects(run({ subtasks: [{ ...task, ...override }] }), /Invalid/);
  await assert.rejects(run({ project: '../demo' }), /managed/);
  let calls = 0;
  await assert.rejects(run({ subtasks: [task] }, () => { if (++calls === 4) throw Error('revoked'); }), /revoked/);
  unchanged();
});
