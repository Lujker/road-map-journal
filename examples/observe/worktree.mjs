import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, lstatSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readBase, renderDiff } from './checkout.mjs';

const guards = ['--no-replace-objects', '--no-optional-locks', '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null', '-c', 'commit.gpgSign=false',
  '-c', 'core.autocrlf=false', '-c', 'submodule.recurse=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
const env = { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_AUTHOR_NAME: 'Atlas', GIT_AUTHOR_EMAIL: 'atlas@localhost',
  GIT_COMMITTER_NAME: 'Atlas', GIT_COMMITTER_EMAIL: 'atlas@localhost' };
const git = (cwd, args, extra = {}, input) => execFileSync('/usr/bin/git', [...guards, ...args], {
  cwd, input, env: { ...env, ...extra }, timeout: 10000, maxBuffer: 8 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'],
});
const out = b => b.toString().trim();
const oid = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
function validate(root, id, base, changes) {
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || !oid(base?.revision)) throw Error('Invalid input');
  if (changes && !renderDiff(base.originals, changes)) throw Error('Empty changes');
  const paths = Object.keys(base.originals);
  const fresh = readBase(root, paths.filter(p => base.originals[p] !== null), paths.filter(p => base.originals[p] === null), base);
  if (paths.some(p => fresh.originals[p] !== base.originals[p])) throw Error('Changed originals');
  const attrs = out(git(root, ['rev-parse', '--git-path', 'info/attributes']));
  if (existsSync(attrs.startsWith('/') ? attrs : join(root, attrs))) throw Error('Unsupported attributes');
  // Local filters can execute arbitrary programs on checkout. Ordinary text/eol attributes are fine.
  if (/^filter\./im.test(out(git(root, ['config', '--name-only', '--list'])))) throw Error('Unsupported filter');
  const rows = git(root, ['ls-tree', '-rz', '--full-tree', base.revision]).toString().split('\0');
  if (rows.some(row => row && !/^100(?:644|755) blob [a-f0-9]+\t/.test(row))) throw Error('Unsupported tree');
  for (const file of Object.keys(changes ?? {})) {
    if (out(git(root, ['check-attr', 'eol', 'ident', '--', file])).split('\n')
      .some(line => !/: (?:unspecified|unset|lf)$/.test(line))) throw Error('Unsupported conversion');
  }
}
function expected(root, base, changes, index) {
  git(root, ['read-tree', base.revision], { GIT_INDEX_FILE: index });
  for (const [file, value] of Object.entries(changes)) {
    const hash = out(git(root, ['hash-object', '-w', '--stdin'], {}, value));
    const mode = base.originals[file] === null ? '100644' : out(git(root, ['ls-tree', base.revision, '--', file])).slice(0, 6);
    git(root, ['update-index', '--add', '--cacheinfo', `${mode},${hash},${file}`], { GIT_INDEX_FILE: index });
  }
  return out(git(root, ['write-tree'], { GIT_INDEX_FILE: index }));
}
function verifyFiles(cwd, tree, changes) {
  // Compare Git's normalized snapshot in one pass, and the proposed bytes literally.
  if (out(git(cwd, ['write-tree'])) !== tree || git(cwd, ['ls-files', '--others', '-z']).length)
    throw Error('Changed worktree');
  git(cwd, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', tree, '--']);
  for (const [file, value] of Object.entries(changes)) {
    const path = join(cwd, file);
    const st = lstatSync(path);
    if (!st.isFile() || st.nlink !== 1 || !readFileSync(path).equals(Buffer.from(value))) throw Error('Changed file');
  }
}
// Keep one detached checkout through exploration, implementation and any repair.
// Only this controller writes into it. Neither the provider nor a test gets write access.
export async function developInWorktree(root, id, base, run) {
  validate(root, id, base);
  const dir = mkdtempSync(join(tmpdir(), 'atlas-worktree-'));
  const cwd = join(dir, id), index = join(dir, 'index');
  let added = false;
  try {
    git(root, ['worktree', 'add', '--detach', '--', cwd, base.revision]);
    added = true;
    const dotgit = readFileSync(join(cwd, '.git'));
    const candidate = async (changes, check) => {
      validate(root, id, base, changes);
      const tree = expected(root, base, changes, index);
      // Reset only the private checkout's previously staged candidate.
      git(cwd, ['read-tree', '--reset', '-u', base.revision]);
      for (const [file, value] of Object.entries(changes))
        writeFileSync(join(cwd, file), value, { flag: base.originals[file] === null ? 'wx' : 'w' });
      git(cwd, ['read-tree', tree]);
      verifyFiles(cwd, tree, changes);
      const passed = await check(cwd);
      if (!lstatSync(join(cwd, '.git')).isFile() || !readFileSync(join(cwd, '.git')).equals(dotgit) ||
          out(git(cwd, ['rev-parse', 'HEAD'])) !== base.revision) throw Error('Changed worktree');
      verifyFiles(cwd, tree, changes);
      return passed === false ? null : tree;
    };
    return await run(cwd, candidate);
  } finally {
    if (added) git(root, ['worktree', 'remove', '--force', '--', cwd]);
    rmSync(dir, { recursive: true, force: true });
  }
}
export function withWorktree(root, id, base, changes, check) {
  return developInWorktree(root, id, base, (_, candidate) => candidate(changes, check));
}
export function mergeWorktree(root, id, base, changes, expectedTree) {
  validate(root, id, base, changes);
  if (!oid(expectedTree)) throw Error('Invalid tree');
  const dir = mkdtempSync(join(tmpdir(), 'atlas-index-'));
  try {
    if (expected(root, base, changes, join(dir, 'index')) !== expectedTree) throw Error('Changed tree');
    if (git(root, ['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=none']).length) throw Error('Dirty tracked files');
    for (const name of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_LOG']) {
      const path = out(git(root, ['rev-parse', '--git-path', name]));
      if (existsSync(path.startsWith('/') ? path : join(root, path))) throw Error('Operation in progress');
    }
    const commit = out(git(root, ['commit-tree', expectedTree, '-p', base.revision, '-m', 'Atlas ' + id.slice(0, 10) + ' · ' + Object.keys(changes).join(', ')]));
    validate(root, id, base, changes);
    git(root, ['merge', '--ff-only', '--no-edit', '--no-squash', '--no-autostash', '--no-overwrite-ignore', commit]);
    if (out(git(root, ['rev-parse', 'HEAD'])) !== commit ||
        out(git(root, ['symbolic-ref', 'HEAD'])) !== 'refs/heads/' + base.branch) throw Error('Verify merge');
    const merged = readBase(root, Object.keys(changes));
    if (Object.keys(changes).some(file => changes[file] !== merged.originals[file])) throw Error('Verify checkout');
    return commit;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
