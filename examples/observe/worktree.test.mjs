import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBase } from './checkout.mjs';
import { developInWorktree, mergeWorktree } from './worktree.mjs';
function withWorktree(root, id, base, changes, check) {
  return developInWorktree(root, id, base, (_, candidate) => candidate(changes, check));
}
const id = 'a'.repeat(32);
function repo(t) {
  const root = mkdtempSync(join(tmpdir(), 'atlas-wt-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(root, 'a.txt'), 'before\n'); git('add', '.'); git('commit', '-qm', 'initial');
  return { root, git };
}
test('checks isolated changes and merges only after confirmation', async t => {
  const { root, git } = repo(t), base = readBase(root, ['a.txt']), changes = { 'a.txt': 'after\n' };
  const tree = await withWorktree(root, id, base, changes, cwd => {
    assert.notEqual(cwd, root); assert.equal(readFileSync(join(cwd, 'a.txt'), 'utf8'), 'after\n');
  });
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'before\n');
  writeFileSync(join(root, 'untracked.txt'), 'keep');
  const commit = mergeWorktree(root, id, base, changes, tree);
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'after\n');
  assert.equal(readFileSync(join(root, 'untracked.txt'), 'utf8'), 'keep');
});
test('rejects tampering and stale or dirty checkout', async t => {
  const { root, git } = repo(t), base = readBase(root, ['a.txt']), changes = { 'a.txt': 'after\n' };
  await assert.rejects(withWorktree(root, id, base, changes, cwd => writeFileSync(join(cwd, 'a.txt'), 'tampered')));
  const tree = await withWorktree(root, id, base, changes, () => {});
  assert.throws(() => mergeWorktree(root, id, base, changes, '0'.repeat(40)));
  writeFileSync(join(root, 'a.txt'), 'dirty');
  assert.throws(() => mergeWorktree(root, id, base, changes, tree));
  git('checkout', '--', 'a.txt'); git('switch', '-qc', 'other');
  assert.throws(() => mergeWorktree(root, id, base, changes, tree));
});
test('ordinary EOL attributes work, external filters and unrelated staged changes block merge', async t => {
  const { root, git } = repo(t);
  writeFileSync(join(root, '.gitattributes'), '* text=auto eol=lf\n*.cmd text eol=crlf\n');
  writeFileSync(join(root, 'sample.cmd'), 'hello\n');
  git('add', '.'); git('commit', '-qm', 'attributes');
  const base = readBase(root, ['a.txt']), changes = { 'a.txt':'after\n' };
  const tree = await withWorktree(root, id, base, changes, () => {});
  git('config', 'filter.custom.clean', 'false');
  assert.throws(() => mergeWorktree(root, id, base, changes, tree), /filter/);
  git('config', '--unset', 'filter.custom.clean');
  writeFileSync(join(root, 'extra.txt'), 'owner');
  git('add', 'extra.txt');
  assert.throws(() => mergeWorktree(root, id, base, changes, tree), /Dirty/);
  assert.equal(git('show', ':extra.txt'), 'owner');
  assert.equal(git('rev-parse','HEAD'), base.revision);
});
