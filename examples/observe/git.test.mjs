// examples/observe/git.mjs (observeGit) against real git in disposable temp repositories.
// Run: node --test examples/observe/git.test.mjs
// The fixtures live in os.tmpdir() and are removed after each test; the workspace itself is never touched. Git is needed: the whole suite
// skips (one `skip` reason) when git is not on PATH. Covers the contract: facts only (no file names, no error text), unknown on every
// unavailability, dirty authorization for discovered neighbor worktrees, spaces in paths, stripped GIT_* environment, no fsmonitor launch,
// and the timeout.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { observeGit } from './git.mjs';

const GIT_AVAILABLE = spawnSync('git', ['version'], { encoding: 'utf8' }).status === 0;
const SKIP = GIT_AVAILABLE ? false : 'git is not available';
const REPO_KEYS = ['checkedAt', 'state', 'worktrees'];
const WORKTREE_KEYS = ['branch', 'dirty', 'head', 'path'];

/** A fixture git repository in a fresh temp dir (removed after the test); `commit: false` leaves the branch unborn. */
function rig(t, { commit = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-git-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  git(dir, 'init', '-b', 'main');
  if (commit) {
    fs.writeFileSync(path.join(dir, 'plan.md'), '# fixture plan\n');
    git(dir, 'add', '.');
    git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture plan');
  }
  return dir;
}

/** Real git for building fixtures (no guards: fixtures are disposable and may write). */
function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

/** A worktree of the fixture repository under the same temp dir. */
function addWorktree(dir, name, { branch = name } = {}) {
  const wt = path.join(path.dirname(dir), `${path.basename(dir)}-${name}`);
  git(dir, 'worktree', 'add', '-b', branch, wt);
  return wt;
}

const recentIso = (s) => Math.abs(Date.now() - Date.parse(s)) < 60_000;

test('unknown: the root is not a git repository', { skip: SKIP }, (t) => {
  const dir = rig(t, { commit: false });
  fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
  const r = observeGit(dir);
  assert.deepEqual(Object.keys(r).sort(), REPO_KEYS);
  assert.equal(r.state, 'unknown');
  assert.deepEqual(r.worktrees, []);
  assert.ok(recentIso(r.checkedAt));
});

test('unknown: the root does not exist', { skip: SKIP }, () => {
  const r = observeGit(path.join(os.tmpdir(), 'observe-git-missing', 'no-such-dir'));
  assert.equal(r.state, 'unknown');
  assert.deepEqual(r.worktrees, []);
});

test('unknown: git is not on PATH', { skip: SKIP }, (t) => {
  const dir = rig(t);
  const bin = path.join(path.dirname(dir), 'empty-bin');
  fs.mkdirSync(bin);
  const saved = process.env.PATH;
  process.env.PATH = bin;
  try {
    assert.equal(observeGit(dir).state, 'unknown');
  } finally {
    process.env.PATH = saved;
  }
});

test('observed: a clean repository, the exact facts-only shape', { skip: SKIP }, (t) => {
  const dir = rig(t);
  const r = observeGit(dir);
  assert.deepEqual(Object.keys(r).sort(), REPO_KEYS);
  assert.equal(r.state, 'observed');
  assert.ok(recentIso(r.checkedAt));
  assert.equal(r.worktrees.length, 1);
  const wt = r.worktrees[0];
  assert.deepEqual(Object.keys(wt).sort(), WORKTREE_KEYS);
  assert.equal(wt.path, dir);
  assert.equal(wt.branch, 'main');
  assert.match(wt.head, /^[0-9a-f]{40,64}$/);
  assert.equal(wt.dirty, false);
});

test('observed: dirty follows untracked and modified files, then clean again', { skip: SKIP }, (t) => {
  const dir = rig(t);
  fs.writeFileSync(path.join(dir, 'note.md'), 'scratch\n');
  assert.equal(observeGit(dir).worktrees[0].dirty, true);
  assert.ok(!JSON.stringify(observeGit(dir)).includes('note.md')); // no file names in the result
  git(dir, 'add', '.');
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'note');
  assert.equal(observeGit(dir).worktrees[0].dirty, false);
  fs.writeFileSync(path.join(dir, 'plan.md'), '# edited\n');
  assert.equal(observeGit(dir).worktrees[0].dirty, true);
  fs.writeFileSync(path.join(dir, 'plan.md'), '# fixture plan\n');
  assert.equal(observeGit(dir).worktrees[0].dirty, false);
});

test('observed: detached HEAD has branch null', { skip: SKIP }, (t) => {
  const dir = rig(t);
  git(dir, 'checkout', '-q', '--detach');
  const wt = observeGit(dir).worktrees[0];
  assert.equal(wt.branch, null);
  assert.match(wt.head, /^[0-9a-f]{40,64}$/);
});

test('observed: an unborn branch has head null', { skip: SKIP }, (t) => {
  const dir = rig(t, { commit: false });
  const wt = observeGit(dir).worktrees[0];
  assert.equal(wt.branch, 'main');
  assert.equal(wt.head, null);
  assert.equal(wt.dirty, false);
});

test('neighbor worktree: reported, but dirty stays null without authorization', { skip: SKIP }, (t) => {
  const dir = rig(t);
  const wt = addWorktree(dir, 'neighbor');
  fs.writeFileSync(path.join(wt, 'scratch.md'), 'scratch\n');
  const r = observeGit(dir);
  assert.equal(r.state, 'observed');
  assert.deepEqual(r.worktrees.map((x) => x.path), [dir, wt]); // the root's own worktree first
  assert.deepEqual(r.worktrees[0].dirty, false);
  const other = r.worktrees[1];
  assert.deepEqual(Object.keys(other).sort(), WORKTREE_KEYS);
  assert.equal(other.branch, 'neighbor');
  assert.match(other.head, /^[0-9a-f]{40,64}$/);
  assert.equal(other.dirty, null);
});

test('neighbor worktree: dirty is checked only with dirtyWorktrees: true', { skip: SKIP }, (t) => {
  const dir = rig(t);
  const wt = addWorktree(dir, 'neighbor');
  fs.writeFileSync(path.join(wt, 'scratch.md'), 'scratch\n');
  assert.deepEqual(observeGit(dir, { dirtyWorktrees: true }).worktrees.map((x) => x.dirty), [false, true]);
  assert.deepEqual(observeGit(dir, { dirtyWorktrees: 'yes' }).worktrees.map((x) => x.dirty), [false, null]); // fail closed
});

test('spaces in paths are preserved', { skip: SKIP }, (t) => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-git-'));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const dir = path.join(outer, 'repo with space');
  fs.mkdirSync(dir);
  git(dir, 'init', '-b', 'main');
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture');
  const wt = path.join(outer, 'neighbor with space');
  git(dir, 'worktree', 'add', '-b', 'neighbor', wt);
  const r = observeGit(dir);
  assert.deepEqual(r.worktrees.map((x) => x.path), [dir, wt]);
  assert.equal(r.worktrees[0].dirty, false);
  assert.equal(r.worktrees[1].dirty, null);
});

test('the caller GIT_* environment cannot redirect the observation', { skip: SKIP }, (t) => {
  const dir = rig(t);
  const other = rig(t);
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(other, '.git');
  try {
    const r = observeGit(dir);
    assert.equal(r.state, 'observed');
    assert.deepEqual(r.worktrees.map((x) => x.path), [dir]);
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  }
});

test('no fsmonitor helper is launched', { skip: SKIP }, (t) => {
  const dir = rig(t);
  const hook = path.join(path.dirname(dir), 'fsmonitor-hook.sh');
  fs.writeFileSync(hook, '#!/bin/sh\ntouch "$0.marker"\n');
  fs.chmodSync(hook, 0o755);
  const marker = `${hook}.marker`;
  t.after(() => fs.rmSync(marker, { force: true }));
  git(dir, 'config', 'core.fsmonitor', hook);
  git(dir, 'status', '--porcelain'); // sanity: this git does launch the fsmonitor helper on a plain status
  assert.ok(fs.existsSync(marker));
  fs.rmSync(marker, { force: true });
  const r = observeGit(dir);
  assert.equal(r.state, 'observed');
  assert.ok(!fs.existsSync(marker));
});

test('unknown: a hung git is killed by the timeout', { skip: SKIP }, (t) => {
  const dir = rig(t);
  const bin = path.join(path.dirname(dir), 'slow-bin');
  fs.mkdirSync(bin);
  const shim = path.join(bin, 'git');
  fs.writeFileSync(shim, '#!/bin/sh\nexec sleep 30\n');
  fs.chmodSync(shim, 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${saved}`;
  try {
    const r = observeGit(dir, { timeoutMs: 300 });
    assert.equal(r.state, 'unknown');
    assert.deepEqual(r.worktrees, []);
  } finally {
    process.env.PATH = saved;
  }
});
