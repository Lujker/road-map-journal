import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { readBase } from './checkout.mjs';

// The caller binds the exact commit to test and review evidence and rechecks the live mandate.
export function mergeReviewed({ root, revision, guard }) {
  if (typeof guard !== 'function' || typeof revision !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision))
    throw Error('Expected a full commit ID and synchronous guard');
  const base = readBase(root, []);
  if (base.branch !== 'main' || revision.length !== base.revision.length) throw Error('Expected local main');
  const git = (...args) => execFileSync('/usr/bin/git', [
    '--no-replace-objects', '--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'submodule.recurse=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args,
  ], { cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: 10000,
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' } }).trimEnd();
  if (git('cat-file', '-t', revision) !== 'commit' ||
      (base.revision !== revision && git('cat-file', 'commit', revision).split('\n\n', 1)[0].match(/^parent .*$/gm)?.join() !== 'parent ' + base.revision))
    throw Error('Expected a single commit directly above main');
  if (/^(filter\.|branch\.main\.mergeoptions$)/im.test(git('config', '--name-only', '--list')))
    throw Error('Unsupported checkout or merge configuration');
  const clean = () => {
    if (git('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')) throw Error('Dirty checkout');
  };
  clean();
  const result = guard();
  if (result !== undefined && result !== true) throw Error('Missing synchronous authorization');
  for (const name of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_LOG']) {
    if (existsSync(resolve(root, git('rev-parse', '--git-path', name)))) throw Error('Operation in progress');
  }
  clean();
  readBase(root, [], [], base);
  if (base.revision === revision) return revision;
  git('merge', '--ff-only', '--no-edit', '--no-squash', '--no-autostash', '--no-overwrite-ignore', revision);
  readBase(root, [], [], { branch: 'main', revision });
  clean();
  return revision;
}
