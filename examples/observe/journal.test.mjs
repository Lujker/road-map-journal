import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, cpSync, symlinkSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { propose, consume, journalCommand } from './journal-gate.mjs';
import { previewLog, recordLog } from './journal.mjs';

test('preview, save, duplicate and changed card conflict', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-'));
  const oldHome = process.env.HOME;
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  try {
    process.env.HOME = dir;
    const remote = join(dir, 'remote.git'), workspace = join(dir, 'workspace');
    mkdirSync(workspace);
    git(dir, 'init', '--bare', remote);
    git(workspace, 'init', '-b', 'main');
    git(workspace, 'config', 'user.name', 'Test');
    git(workspace, 'config', 'user.email', 'test@example.invalid');
    const board = join(workspace, 'projects', 'demo', 'board');
    cpSync(new URL('../board-example/board', import.meta.url), board, { recursive:true });
    const file = join(board, 'cards', 'W-1-import-ostatkov.md');
    git(workspace, 'add', '.'); git(workspace, 'commit', '-m', 'initial');
    git(workspace, 'remote', 'add', 'origin', remote); git(workspace, 'push', '-u', 'origin', 'main');
    const bin = join(dir, '.local', 'share', 'road-map-journal'); mkdirSync(bin, { recursive: true });
    symlinkSync(new URL('../../scripts/roadctl.mjs', import.meta.url), join(bin,'roadctl.mjs'));
    const config = { workspace, projects: { demo: { root: workspace } } };
    const p = await previewLog(config, 'demo', 'W-1', 'A result');
    assert.equal(readFileSync(file, 'utf8').includes('A result'), false);
    assert.deepEqual(await recordLog(config, p), { state: 'saved' });
    assert.deepEqual(await recordLog(config, p), { state: 'duplicate' });
    config.journalServer = 'fixture';
    const draft = await propose(config, {project:'demo', card:'W-1', text:'Another entry'});
    const preview = await journalCommand(config, 'owner', 'journal', draft.preview.split(' ').pop(), () => {});
    const key = preview.split(' ').pop();
    const send = async (c, grant) => {
      const result = await consume(c,grant);
      assert.throws(() => consume(c,grant));
      return result;
    };
    await assert.rejects(journalCommand(config,'other','record',key,()=>{},send));
    assert.match(await journalCommand(config,'owner','record',key,()=>{},send),/подтверждена/);
    await assert.rejects(journalCommand(config,'owner','record',key,()=>{},send));
    const stale = await previewLog(config, 'demo', 'W-1', 'Another result');
    writeFileSync(file, readFileSync(file, 'utf8') + 'other change\n');
    assert.deepEqual(await recordLog(config, stale), { state: 'conflict' });
    await assert.rejects(previewLog(config, '../demo', 'W-1', 'x'));
  } finally { process.env.HOME = oldHome; rmSync(dir, { recursive: true, force: true }); }
});
