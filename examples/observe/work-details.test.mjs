import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('a second client sees the same assignment and latest owner instruction without a launch', async t => {
  const home = mkdtempSync(join(tmpdir(), 'rmj-client-'));
  const previous = process.env.HOME;
  t.after(() => { process.env.HOME = previous; rmSync(home, { recursive: true, force: true }); });
  process.env.HOME = home;
  const board = join(home, 'projects/demo/board');
  cpSync(new URL('../board-example/board', import.meta.url), board, { recursive: true });
  const bin = join(home, '.local/bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(home, '.local/share'));
  symlinkSync(new URL('../../scripts', import.meta.url), join(home, '.local/share/road-map-journal'));
  const cli = fileURLToPath(new URL('../../scripts/roadctl.mjs', import.meta.url));
  writeFileSync(join(bin, 'roadctl'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o700 });
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--board', board, '--json'],
    { cwd: home, env: { HOME: home, PATH: process.env.PATH } }));
  const { workDetails } = await import('./portfolio.mjs');
  const config = { workspace: home, projects: { demo: { root: home } } };
  const args = { project: 'demo', card: 'W-3' };
  assert.throws(() => workDetails(config, 'card', args));
  config.projects.demo.allowWorkDetails = true;
  const card = workDetails(config, 'card', args);
  const shown = run('show', args.card);
  assert.equal(card.handoff, shown.sections.Handoff.trim());
  assert.deepEqual(card.criteria, shown.criteria);
  assert.equal(card.header.status, shown.header.status);
  assert.equal(card.sections, undefined);
  for (const change of [{ project: 'other' }, { card: '../W-3' }, { card: 'missing' }, { launch: true }])
    assert.throws(() => workDetails(config, 'card', { ...args, ...change }));

  const input = join(home, 'input.json');
  writeFileSync(input, JSON.stringify({ outcome: 'Export', executor: 'worker', cards: ['W-3'], completion: 'CSV' }));
  const { id } = run('assignment', 'save', input, '--by', 'Owner');
  const request = { project: 'demo', assignment: id };
  const read = () => workDetails(config, 'assignment', request);
  assert.equal(read().state, 'saved');
  run('assignment', 'instruct', id, '--by', 'Owner', '--source', 'terminal', '--note', 'Use UTF-8');
  const file = join(board, 'assignments', id + '.json');
  const before = readFileSync(file, 'utf8');
  const updated = read();
  assert.equal(updated.id, id);
  assert.equal(updated.instruction.text, 'Use UTF-8');
  assert.deepEqual(updated.cards, ['W-3']);
  assert.equal(updated.starts, 0);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(run('assignment', 'list').length, 1);
  rmSync(file);
  symlinkSync(input, file);
  assert.throws(read);
});
