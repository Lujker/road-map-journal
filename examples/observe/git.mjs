// Read metadata from a trusted checkout. Do not enter neighboring trees by default.
// Git 2.34 lacks porcelain -z for worktree list, so reject ambiguous records.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const DEFAULT_TIMEOUT_MS = 10_000;
// Global options of every command: read-only (no optional locks), no helper launch, no hooks.
const GUARDS = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];

/** One guarded git command; { ok, stdout } or null on any failure (missing git, non-zero exit, timeout). Never exposes stderr. */
function git(args, cwd, timeoutMs) {
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  const r = spawnSync('git', [...GUARDS, ...args], { cwd, timeout: timeoutMs, shell: false, env, encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  return { stdout: r.stdout };
}

/** `git worktree list --porcelain` into [{ path, branch, head }]. Entries are blank-line separated; spaces are raw. */
function parseWorktrees(text) {
  const out = [];
  for (const block of text.split(/\n\n/)) {
    const wt = { path: null, branch: null, head: null };
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) wt.path = line.slice('worktree '.length);
      else if (line.startsWith('HEAD ')) {
        const sha = line.slice(5);
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return [];
        wt.head = /^0+$/.test(sha) ? null : sha;
      }
      else if (line.startsWith('branch ')) wt.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
      else if (line && !/^(?:bare|detached|locked|prunable)(?: |$)/.test(line)) return [];
    }
    if (wt.path) out.push(wt);
  }
  return out;
}

/**
 * Observe one repository working-tree root, read-only. Do not return paths of changed files or stderr.
 * Discovered neighbor worktrees of the same repository get `dirty: null` unless `dirtyWorktrees: true` authorizes checking them too.
 */
export function observeGit(root, { dirtyWorktrees = false, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const checkedAt = new Date().toISOString();
  const unknown = () => ({ state: 'unknown', checkedAt, worktrees: [] });
  const timeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  let rootReal;
  try {
    rootReal = fs.realpathSync(root);
    if (rootReal !== root || !fs.statSync(rootReal).isDirectory()) return unknown();
  } catch {
    return unknown();
  }
  const top = git(['rev-parse', '--show-toplevel'], rootReal, timeout);
  if (!top) return unknown();
  const toplevel = top.stdout.replace(/\n$/, '');
  // The selected root IS the authorization boundary: a directory inside a bigger repository is not observed ("root" means the worktree root).
  if (toplevel !== rootReal) return unknown();
  const list = git(['worktree', 'list', '--porcelain'], rootReal, timeout);
  const worktrees = list ? parseWorktrees(list.stdout) : [];
  if (!worktrees.some(w => w.path === toplevel)) return unknown();
  const mine = [];
  const others = [];
  for (const wt of worktrees) (wt.path === toplevel ? mine : others).push(wt);
  const authorized = dirtyWorktrees === true;
  return {
    state: 'observed',
    checkedAt,
    worktrees: [...mine, ...others].map(({ path, branch, head }) => {
      let dirty = null;
      if (path === toplevel || authorized) {
        const st = git(['status', '--porcelain', '--ignore-submodules=all'], path, timeout);
        if (st) dirty = st.stdout.length > 0;
      }
      return { path, branch, head, dirty };
    }),
  };
}
