import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('a Hub reply stays bound to its accepted assignment through ambiguity, restart and concurrent reports', async t => {
  const home = mkdtempSync(join(tmpdir(), 'atlas-reply-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const board = join(home, 'board');
  const card = join(board, 'cards/A.md');
  mkdirSync(join(board, 'cards'), { recursive: true });
  mkdirSync(join(board, 'assignments'));
  writeFileSync(join(board, 'config.json'), '{"board_version":1,"title":"Test","requires":"0.18.0"}');
  writeFileSync(card, '---\nid: A\ntitle: Test\nstatus: doing\nas_of: 2026-12-01\n---\n\n## Goal\nTest\n');
  const id = 'a-' + '1'.repeat(32);
  const at = '2026-12-01T10:00:00Z';
  const save = (id, accepted) => writeFileSync(join(board, 'assignments', id + '.json'), JSON.stringify({
    version: 1, id, cards: ['A'], outcome: 'Result', by: 'Owner', completion: 'Report',
    executor: 'worker', created: at, accepted: accepted ? { as: 'worker', at } : null,
  }));
  const row = { op_id: 'receipt', provider: 'max', source: 'direct', account: 'private-account',
    chat_id: 'private-chat', user_id: 'peer', question: 'private question', status: 'pending' };
  const panel = { expectations: [row], ambiguous: [] };
  function run(args = [], assignment = id, data = JSON.stringify(panel)) {
    const proc = spawn(process.execPath, [join(import.meta.dirname, 'hub-reply.mjs'),
      '--board', board, '--assignment', assignment, ...args], { env: { HOME: home, PATH: process.env.PATH } });
    let out = '', err = '';
    proc.stdout.on('data', chunk => out += chunk);
    proc.stderr.on('data', chunk => err += chunk);
    proc.stdin.end(data);
    return new Promise((resolve, reject) => proc.on('close', code =>
      code ? reject(Error(err)) : resolve(JSON.parse(out))));
  }
  save(id, false);
  const link = ['--link', row.op_id], record = ['--record'];
  await assert.rejects(run(link), /accepted/);
  save(id, true);
  assert.equal((await run(['--status'], id, '')).status, 'unlinked');
  assert.equal((await run(link)).changed, true);
  assert.equal((await run(['--status'], id, '')).status, 'linked');
  assert.equal((await run(link)).changed, false);
  const other = 'a-' + '2'.repeat(32);
  save(other, true);
  await assert.rejects(run(link, other), /already belongs/);
  const linked = readFileSync(card, 'utf8');
  for (const status of ['unknown', 'expired', 'rejected', 'failed']) {
    row.status = status;
    const result = await run(record);
    assert.equal(result.status, status);
    assert.equal(result.changed, false);
  }
  row.status = 'open';
  panel.ambiguous.push({ candidate_ids: [row.op_id, 'other'] });
  assert.equal((await run(record)).status, 'ambiguous');
  panel.ambiguous = [];
  row.status = 'matched';
  row.sent_at = at;
  await assert.rejects(run(record), /evidence/);
  row.answer_id = 'answer-1';
  row.answer_text = 'private answer';
  await assert.rejects(run(record, id, JSON.stringify({ ...panel, expectations: [{ ...row, account: 'another' }] })), /Missing/);
  assert.equal((await run()).recorded, false);
  assert.equal(readFileSync(card, 'utf8'), linked);
  const pair = await Promise.all([run(record), run(record)]);
  assert.equal(pair.filter(r => r.changed).length, 1);
  assert.ok(pair.every(r => r.recorded));
  // Simulate losing the successful CLI result and having no connector on restart.
  const recovered = await run(['--status'], id, '');
  assert.equal(recovered.status, 'recorded');
  assert.deepEqual(recovered.resume, ['roadctl', 'assignment', 'resume', id, '--board', board]);
  assert.equal(recovered.changed, false);
  await assert.rejects(run(['--status', '--record']), /only/);
  const log = readFileSync(card, 'utf8');
  assert.equal(log.match(/reply received/g).length, 1);
  assert.doesNotMatch(log + JSON.stringify(pair), /private|answer-1|peer|receipt/);
  row.answer_id = 'answer-2';
  await assert.rejects(run(record), /Stale/);
  assert.equal(readFileSync(card, 'utf8'), log);
  linkSync(card, join(home, 'alias'));
  await assert.rejects(run(record), /regular RMJ files/);
});
