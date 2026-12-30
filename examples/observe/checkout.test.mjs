import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, statSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sensitive, readBase, renderDiff, applyChanges, findPaths } from './checkout.mjs';

test('scanner accepts its source and rejects real PEM headers even beside a regex', () => {
  const marker = '-'.repeat(5) + 'BEGIN ';
  const pattern = marker + '.*PRIVATE KEY|';
  assert.equal(sensitive.test(pattern), false);
  for (const prefix of ['sk-', 'ghp_', 'github_pat_'])
    assert.equal(sensitive.test(prefix+'a'.repeat(12)),true);
  assert.equal(sensitive.test(readFileSync(new URL('./checkout.mjs',import.meta.url),'utf8')), false);
  for (const kind of ['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED '])
    assert.equal(sensitive.test(pattern + marker + kind + 'PRIVATE KEY-----'), true);
});

function repo(t) {
  const root = mkdtempSync(join(tmpdir(), 'atlas-checkout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
  writeFileSync(join(root, 'a.txt'), 'before\n'); mkdirSync(join(root, 'dir'));
  writeFileSync(join(root, 'dir', 'b.txt'), 'other'); git('add', '.'); git('commit', '-qm', 'initial');
  return { root, git };
}

test('paged inspection checks the entire blob and preserves the smaller edit limit', async t=>{
  const {readSnapshot}=await import('./review.mjs');
  const {root,git}=repo(t);
  const large='x'.repeat(11999)+'🌐'+'y'.repeat(1048576-12003);
  const secret='a'.repeat(62000)+' token='+'s'.repeat(24);
  for (const [file,text] of [['large.md',large],['sensitive.txt',secret],['oversize.txt',large+'z']])
    writeFileSync(join(root,file),text);
  git('add','.');git('commit','-qm','large files');
  const branch=git('branch','--show-current').toString().trim(),ref=git('rev-parse','HEAD').toString().trim();
  const read=(file='large.md',offset=0,revision,expected=branch)=>
    readSnapshot('source',[root,file,expected,revision,offset]);
  assert.throws(()=>readBase(root,['large.md']));
  const first=await read();
  assert.equal(first.branch,branch);
  assert.equal(first.revision,ref);
  assert.equal(first.page.text,'x'.repeat(11999));
  assert.equal(first.page.nextOffset,11999);
  const next=await read('large.md',11999,ref);
  assert.equal(next.page.text,large.slice(11999,23999));
  assert.equal((await read('large.md',large.length-2,ref)).page.nextOffset,null);
  await assert.rejects(read('large.md',12000,ref));
  await assert.rejects(read('large.md',11999),{code:'ATLAS_SOURCE_PAGE'});
  await assert.rejects(read('large.md',11999,'0'.repeat(40)),{code:'ATLAS_CONTEXT_REVISION'});
  await assert.rejects(read('large.md',0,ref,'other-branch'));
  await assert.rejects(read('oversize.txt'));
  await assert.rejects(read('sensitive.txt'));
  writeFileSync(join(root,'large.md'),large.slice(0,-1)+'a');
  await assert.rejects(read());
});

test('combined index and flag check still rejects hidden changes', t => {
  const {root,git}=repo(t);
  for (const flag of ['assume-unchanged','skip-worktree']) {
    git('update-index','--'+flag,'a.txt');
    assert.throws(()=>readBase(root,['a.txt']),/Unsafe tracked file/);
    git('update-index','--no-'+flag,'a.txt');
  }
  assert.equal(readBase(root,['a.txt']).originals['a.txt'],'before\n');
});

test('prepares and applies multiple files without changing index', t => {
  const { root, git } = repo(t);
  assert.throws(() => findPaths({ root }));
  assert.deepEqual(findPaths({ root, allowEdits: true }, 'DIR/').paths, ['dir/b.txt']);
  const base = readBase(root, ['a.txt', 'dir/b.txt'], ['dir/new.txt']);
  const changes = { 'a.txt': 'after\n', 'dir/b.txt': 'other changed', 'dir/new.txt': 'new\n' };
  assert.match(renderDiff(base.originals, changes), /\+after/);
  applyChanges(root, base, changes);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'after\n');
  assert.equal(readFileSync(join(root, 'dir/b.txt'), 'utf8'), 'other changed');
  assert.equal(readFileSync(join(root, 'dir/new.txt'), 'utf8'), 'new\n');
  assert.equal(git('diff', '--cached', '--name-only').toString(), '');
});

test('rejects dirty, staged, ignored, symlink, invalid paths and stale bases', t => {
  const { root, git } = repo(t);
  const base = readBase(root, ['a.txt']);
  writeFileSync(join(root, 'a.txt'), 'changed\n');
  assert.throws(() => applyChanges(root, base, { 'a.txt': 'new\n' }));
  git('add', 'a.txt'); assert.throws(() => readBase(root, ['a.txt']));
  assert.throws(() => readBase(root, ['../a.txt']));
  symlinkSync('dir', join(root, 'link')); assert.throws(() => readBase(root, ['link/b.txt']));
  writeFileSync(join(root, '.gitignore'), 'ignored.txt\n');
  assert.throws(() => readBase(root, [], ['ignored.txt']));
  assert.throws(() => readBase(root, [], ['a.txt']));
  assert.throws(() => renderDiff(base.originals, { 'other.txt': 'x' }));
});

test('creates an empty file and rejects submodule directories', t => {
  const { root, git } = repo(t);
  applyChanges(root, readBase(root, [], ['empty.txt']), { 'empty.txt': '' });
  assert.equal(readFileSync(join(root, 'empty.txt'), 'utf8'), '');
  git('update-index', '--add', '--cacheinfo', '160000,' + git('rev-parse', 'HEAD').toString().trim() + ',module');
  mkdirSync(join(root, 'module'));
  assert.throws(() => readBase(root, [], ['module/new.txt']));
});

test('compact review, executable bit, unrelated work and a branch change at identical HEAD', t => {
  const { root, git } = repo(t);
  const lines = Array.from({length: 100}, (_, i) => 'line ' + i).join('\n');
  writeFileSync(join(root, 'a.txt'), lines);
  chmodSync(join(root, 'a.txt'), 0o755);
  git('commit','-qam','executable');
  const base = readBase(root, ['a.txt']);
  const changes = { 'a.txt': lines.replace('line 50', 'updated') };
  const diff = renderDiff(base.originals, changes);
  assert.match(diff, /-line 50\n\+updated/);
  assert.doesNotMatch(diff, /line 20/);
  writeFileSync(join(root, 'dir/b.txt'), 'unrelated');
  git('switch','-qc','other');
  assert.throws(() => applyChanges(root, base, changes));
  git('switch','-q','-');
  applyChanges(root, base, changes);
  assert.equal(statSync(join(root,'a.txt')).mode & 0o111, 0o111);
  assert.equal(readFileSync(join(root, 'dir/b.txt'), 'utf8'), 'unrelated');
});

test('an idle head hint distinguishes a real local branch and never treats it as clean file proof',async t=>{
  const {unchangedHead}=await import('./checkout.mjs');
  const {root,git}=repo(t);
  const {revision,branch}=readBase(root,[]);
  const matches=(dir=root,name=branch,rev=revision)=>unchangedHead(dir,name,rev);
  assert.equal(await matches(),true);
  assert.equal(await matches(root,branch,revision.slice(0,8)),false);
  assert.equal(await matches(join(root,'dir')),false);
  assert.equal(await matches(join(root,'missing')),false);
  symlinkSync(root,join(root,'alias'));
  assert.equal(await matches(join(root,'alias')),false);
  writeFileSync(join(root,'a.txt'),'Edited by owner');
  assert.equal(await matches(),true);
  assert.throws(()=>readBase(root,['a.txt'],[],{revision,branch}));
  git('checkout','-q','--detach',revision);
  assert.equal(await matches(),false);
  git('switch','-qc','other');
  assert.equal(await matches(),false);
  assert.equal(await matches(root,'other'),true);
  git('commit','-qam','next');
  assert.equal(await matches(root,'other'),false);
  const linked=join(root,'work tree');
  git('worktree','add','-q',linked,branch);
  assert.equal(await matches(linked),true);
  git('worktree','remove',linked);
  assert.equal(await matches(linked),false);
});
