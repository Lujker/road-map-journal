import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eligibleIds, queueControl } from './queue-control.mjs';

test('managed queue only starts fresh, unambiguous owner-authorized assignments on a live route', async t => {
  const previous = process.env.HOME;
  const root = mkdtempSync(join(tmpdir(), 'atlas-queue-'));
  t.after(() => { process.env.HOME = previous; rmSync(root, { recursive: true, force: true }); });
  const dir = join(root, '.local/bin');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, 'projects/demo/board'), { recursive: true });
  writeFileSync(join(dir, 'roadctl'), `#!/bin/sh
set -e
case "$1 $2" in
'pause status') if [ -f "$HOME/paused" ]; then echo '{"paused":true}'; else echo '{"paused":false}'; fi ;;
'pause --by') touch "$HOME/paused";;
'assignment list') cat "$HOME/items";;
'assignment start') test "$ROADCTL_UNATTENDED" = 1; echo "$3" >> "$HOME/start"; echo '{"id":"'"$3"'","code":0,"run_id":"r-12","outcome":"ok"}';;
'resume ') rm "$HOME/paused";;
*) exit 1;;
esac
`, { mode: 0o700 });
  process.env.HOME = root;
  const config = { workspace: root, projects: { demo: { root, rmjProfile: 'worker' } } };
  const id = 'a-' + 'a'.repeat(32);
  const card = { id: 'A', approval: 'scope=auto+implementation', status: 'doing', delegation: { state: 'open' } };
  const item = { id, cards: ['A'], cards_current: [card], state: 'accepted', accepted: { as: 'x' }, executor: 'x', runs: [] };
  const write = items => writeFileSync(join(root, 'items'), JSON.stringify(items));
  const guard = () => {};
  const run = (action, project, options) => queueControl(config, action, project, guard, options);
  write([item]);
  assert.deepEqual(await eligibleIds(config,'demo',{id:'A',agent:'x'}),[id]);
  assert.deepEqual(await eligibleIds(config,'demo',{id:'A',agent:'another'}),[]);
  assert.match(await run('next','demo',{assignmentId:id,card:{id:'B',agent:'x'}}),/Запуска не было/);
  const approval = 'sha256-v1:'+'f'.repeat(64);
  const managed = {...card,approval,recorded_mandate:approval,l4_admitted:true};
  write([{...item,cards_current:[managed]}]);
  assert.deepEqual(await eligibleIds(config,'demo'),[id]);
  assert.deepEqual(await eligibleIds(config,'demo',{id:'A',agent:'x'}),[]);
  write([{...item,cards_current:[{...managed,l4_wait_ms:4000}]}]);
  assert.deepEqual(await run('next','demo',{assignmentId:id}),{wait:4000});
  assert.match(await run('next','demo'),/перерыв/);
  for (const denied of [{l4_admitted:false},{recorded_mandate:'different'}]) {
    write([{...item,cards_current:[{...managed,...denied}]}]);
    assert.deepEqual(await eligibleIds(config,'demo'),[]);
  }
  write([item, { ...item, id: 'a-' + 'b'.repeat(32) }]);
  assert.match(await run('next', 'demo'), /Несколько/);
  await assert.rejects(run('pause', 'demo'));
  await assert.rejects(run('overview', '../demo'));
  await run('pause');
  assert.deepEqual(await eligibleIds(config, 'demo'), []);
  assert.match(await run('next', 'demo', { assignmentId: id }), /паузе/);
  await run('resume');
  assert.match(await run('next', 'demo', { assignmentId: id }), /r-12/);
  write([item, { ...item, state: 'started' }, { ...item, cards_current: [{ ...card, approval: 'scope=implementation' }] }]);
  assert.deepEqual(await eligibleIds(config, 'demo'), [id]);
  assert.match(await run('next', 'demo', { assignmentId: 'stale' }), /Запуска не было/);
  let live = true;
  await assert.rejects(queueControl(config, 'next', 'demo', () => { if (!live) throw Error(); live = false; }));
  assert.equal(readFileSync(join(root, 'start'), 'utf8'), id + '\n');
});
