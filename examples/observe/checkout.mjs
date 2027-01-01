import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

export const validPath = file => typeof file === 'string' && file.length <= 140 &&
  /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:md|txt|[cm]?js|tsx?|jsx|py|rs|go|java|css|html|cpp|h|sql|sh|ps1|luau?|ya?ml|toml|json|csv)$/i.test(file) &&
  !/(?:credentials|secrets?|password|private[-_]key|(?:^|\/)(?:auth|tokens?|keyring)\.json$)/i.test(file);
// The previous scanner's regex literal contains the marker but is not a PEM header.
export const sensitive = /-{5}BEGIN (?!\.\*PRIVATE KEY\|).*PRIVATE KEY|\b(?:sk-|ghp_|github_pat_)[a-z0-9_-]\S{11,}|(?:password|api[_-]?key|token|client_secret)["']?\s*[:=]\s*["']?[\w/+.-]{16,}/i;
const text = data => {
  const value = new TextDecoder('utf-8', { fatal: true }).decode(data);
  if (value.includes('\0')) throw Error('Not a text file');
  return value;
};
const guards = ['--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
const gitOptions = root => ({
  cwd: root, timeout: 2500, maxBuffer: 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'],
  env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CEILING_DIRECTORIES: join(root, '..'), GIT_NO_LAZY_FETCH: '1' },
});
export const gitFor = root => (...args) => execFileSync('/usr/bin/git',[...guards,...args],gitOptions(root));
const exec = promisify(execFile);

// A hint for an otherwise empty discovery cycle only. Never authorize work
// from this read or infer that the worktree is clean. A mismatch or any
// unsupported Git output falls back to the full pinned inspection.
export async function unchangedHead(root,branch,revision) {
  try {
    if (!isAbsolute(root) || await realpath(root)!==root) return false;
    const {stdout}=await exec('/usr/bin/git',[...guards,'rev-parse','--show-toplevel','HEAD','--symbolic-full-name','HEAD'],gitOptions(root));
    return stdout===root+'\n'+revision+'\nrefs/heads/'+branch+'\n';
  } catch { return false; }
}

const output = b => b.toString('utf8').trim();
const plain = o => o !== null && typeof o === 'object' && !Array.isArray(o) && (Object.getPrototypeOf(o) === Object.prototype || Object.getPrototypeOf(o) === null);

export function findPaths(project, match = '') {
  if (project?.allowEdits !== true || typeof match !== 'string' || match.length > 140) throw Error();
  const { root } = project;
  const { revision, branch } = readBase(root, []);
  const key = match.toLowerCase();
  const paths = gitFor(root)('ls-tree', '-rz', revision).toString().split('\0')
    .filter(row => /^100(?:644|755) blob /.test(row)).map(row => row.slice(row.indexOf('\t') + 1))
    .filter(file => validPath(file) && file.toLowerCase().includes(key));
  return { branch, revision, paths: paths.slice(0, 30), truncated: paths.length > 30 };
}

export function readBase(root, files, create = [], expected) {
  return checkedBase(root, files, create, expected, 49152);
}

function checkSourceOffset(text,offset) {
  if (sensitive.test(text) || !Number.isSafeInteger(offset) || offset<0 || offset>text.length || /[\uDC00-\uDFFF]/u.test(text[offset])) throw Error();
}
export function sourcePage(text,offset=0,limit=6000) {
  checkSourceOffset(text,offset);
  let end = Math.min(text.length,offset+limit);
  if (end<text.length && /[\uD800-\uDBFF]/.test(text[end-1])) end--;
  return {offset,text:text.slice(offset,end),nextOffset:end<text.length ? end:null};
}

// Offsets use the same UTF-16 units as sourcePage. Search one already
// authorized, verified module. Never interpret a pattern or read another file.
export function sourceMatches(text,match,offset=0) {
  if (typeof match!=='string' || !match.trim() || match.length>140 ||
      /[\p{Cc}\p{Cf}\p{Cs}]/u.test(match)) throw Error('Invalid literal');
  checkSourceOffset(text,offset);
  const matches=[];
  let cursor=offset;
  while (matches.length<8) {
    const at=text.indexOf(match,cursor);
    if (at<0) break;
    let start=Math.max(0,at-100),end=Math.min(text.length,at+match.length+160);
    if (/[\uDC00-\uDFFF]/u.test(text[start])) start--;
    if (/[\uD800-\uDBFF]/u.test(text[end-1])) end--;
    matches.push({at,offset:start,text:text.slice(start,end)});
    cursor=at+match.length;
  }
  const next=matches.length===8 ? text.indexOf(match,cursor) : -1;
  return {matches,nextOffset:next<0?null:next};
}

// Only a single page can leave the read worker. Edits retain their own bound.
// Interactive pages and recovery checkpoints must accept the same clean input.
// This path is read-only. Edits and executable test inputs still use readBase.
export function readSourceBase(root,files,expected) {
  return checkedBase(root,files,[],expected,1024*1024);
}

export function readSource(root, file, expectedBranch, ref, offset) {
  const {revision,branch,originals}=readSourceBase(root,[file]);
  if (branch!==expectedBranch) throw Error('Unexpected branch');
  if ((offset || ref!==undefined) && ref!==revision)
    throw Error(ref===undefined?'ATLAS_SOURCE_PAGE':'ATLAS_CONTEXT_REVISION');
  return {revision,branch,page:sourcePage(originals[file],offset,12000)};
}

function checkedBase(root, files, create, expected, maxBytes) {
  if (typeof root !== 'string' || !isAbsolute(root) || realpathSync(root) !== root || !Array.isArray(files) || !Array.isArray(create)) throw Error('Invalid input');
  const paths = [...files, ...create];
  if (paths.length > 4 || !paths.every(validPath) || new Set(paths).size !== paths.length) throw Error('Invalid path');
  const git = gitFor(root);
  if (output(git('rev-parse', '--show-toplevel')) !== root) throw Error('Invalid repository');
  const revision = output(git('rev-parse', '--verify', 'HEAD'));
  const ref = output(git('symbolic-ref', '--quiet', 'HEAD'));
  if (!ref.startsWith('refs/heads/') || output(git('rev-parse', '--verify', ref)) !== revision) throw Error('Not a local branch');
  const branch = ref.slice('refs/heads/'.length);
  if (!branch || branch.length > 200 || /\p{Cf}/u.test(branch) ||
      (expected && (expected.revision !== revision || expected.branch !== branch))) throw Error('Changed HEAD');
  if (paths.length && output(git('check-attr', 'filter', 'working-tree-encoding', '--', ...paths))
    .split('\n').some(line => !/: (?:unspecified|unset)$/.test(line))) throw Error('Unsupported file conversion');
  const originals = {};
  for (const file of paths) {
    const creating = create.includes(file);
    const parts = file.split('/');
    let current = root;
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      if (!lstatSync(current).isDirectory() || existsSync(join(current, '.git'))) throw Error('Unsafe parent');
      const parent = current.slice(root.length + 1);
      const head = output(git('ls-tree', revision, '--', parent));
      if ((head && !head.startsWith('040000 tree ')) ||
          output(git('ls-files', '--stage', '--', parent)).split('\n').some(row => row.endsWith('\t' + parent)))
        throw Error('Unsafe tracked parent');
    }
    const full = join(root, file);
    const tree = output(git('ls-tree', revision, '--', file));
    const index = output(git('ls-files', '-v', '--stage', '--', file));
    if (creating) {
      if (tree || index) throw Error('Already tracked');
      try { lstatSync(full); throw Error('File exists'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      try { git('check-ignore', '-q', '--', file); throw Error('Ignored path'); } catch (e) { if (e.status !== 1) throw e; }
      originals[file] = null;
      continue;
    }
    const match = /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/.exec(tree);
    if (!match || match[3] !== file || index !== `H ${match[1]} ${match[2]} 0\t${file}`) throw Error('Unsafe tracked file');
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.size>maxBytes || (stat.mode & 0o111 ? '100755' : '100644') !== match[1]) throw Error('Unsafe file');
    const blob = git('cat-file', 'blob', match[2]);
    const original = text(blob);
    if (blob.length > maxBytes || stat.size !== blob.length || stat.nlink !== 1 || Buffer.byteLength(original) !== blob.length || sensitive.test(original) || !readFileSync(full).equals(blob)) throw Error('Dirty or sensitive file');
    originals[file] = original;
  }
  return { revision, branch, originals };
}

export function renderDiff(originals, changes) {
  if (!plain(originals) || !plain(changes)) throw Error('Invalid changes');
  const dir = mkdtempSync('/tmp/atlas-diff-');
  try {
    let diff = '';
    for (const [file, value] of Object.entries(changes)) {
      if (!validPath(file) || !Object.hasOwn(originals, file) || typeof value !== 'string' ||
          text(Buffer.from(value)) !== value || sensitive.test(value)) throw Error('Invalid change');
      const old = originals[file];
      if (old === value) continue;
      const before = old === null ? '/dev/null' : 'a/' + file;
      const after = 'b/' + file;
      for (const [path, data] of [[before,old], [after,value]]) {
        if (data === null) continue;
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), data, { flag: 'wx' });
      }
      const result = spawnSync('/usr/bin/git', ['diff', '--no-index', '--no-prefix', '--no-color', '--no-textconv',
        '--no-ext-diff', '--', before, after], { cwd: dir, timeout: 2500, encoding: 'utf8',
        env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CEILING_DIRECTORIES: '/tmp' } });
      if (result.status !== 1 || !result.stdout.startsWith('diff --git ')) throw Error('Cannot render changes');
      diff += result.stdout.replace(/^index [0-9a-f]+\.\.[0-9a-f]+ 100644\n/m, '');
    }
    return diff;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function applyChanges(root, base, changes) {
  if (!plain(base) || !plain(base.originals)) throw Error('Invalid base');
  const diff = renderDiff(base.originals, changes);
  const paths = Object.keys(base.originals);
  const verify = () => {
    const fresh = readBase(root, paths.filter(k => base.originals[k] !== null), paths.filter(k => base.originals[k] === null), base);
    if (paths.some(k => fresh.originals[k] !== base.originals[k])) throw Error('Changed originals');
  };
  if (!diff) return;
  const run = (...args) => execFileSync('/usr/bin/git', [...guards, 'apply', '--no-index', '--whitespace=nowarn', ...args], {
    cwd: root, input: diff, timeout: 2500, maxBuffer: 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1' },
  });
  verify();
  run('--check');
  // A concurrent external writer can still race the final check. Never auto-retry a failed write.
  verify();
  const modes = new Map(Object.keys(changes).filter(k => base.originals[k] !== null)
    .map(k => [k, lstatSync(join(root, k)).mode & 0o777]));
  run();
  for (const [file, value] of Object.entries(changes)) {
    const path = join(root, file);
    const st = lstatSync(path);
    if (!st.isFile() || st.nlink !== 1 || !readFileSync(path).equals(Buffer.from(value))) throw Error('Verify applied changes');
    // git apply re-creates the file under the gateway's private umask.
    if (modes.has(file) && (st.mode & 0o777) !== modes.get(file)) chmodSync(path, modes.get(file));
  }
}

// A sibling task may have advanced the same branch. Never transfer a proposal
// across a change to any approved input, a rewritten history or a branch switch.
export function unchangedInputs(root, old, base, paths) {
  if (old.root !== root || old.branch !== base.branch || old.revision === base.revision ||
      !paths.every(validPath) || !/^[a-f0-9]{40,64}$/.test(old.revision)) return false;
  const git = gitFor(root);
  git('merge-base', '--is-ancestor', old.revision, base.revision);
  return git('diff', '--name-only', '--no-ext-diff', '--no-textconv', old.revision, base.revision, '--', ...paths).length === 0;
}

// Compare explicitly selected tracked files without staging anything or invoking repository filters.
export function workingDiff(project, files, offset=0) {
  if (project?.allowEdits!==true || 'rmjProfile' in project || !Array.isArray(files) ||
      !files.length || files.length>4 || !files.every(validPath) || new Set(files).size!==files.length ||
      !Number.isSafeInteger(offset) || offset<0) throw Error('Invalid scope');
  const {root}=project;
  const {revision,branch}=readBase(root,[]);
  const git=gitFor(root), originals={}, changes={};
  for (const file of files) {
    const path=join(root,file), entry=output(git('ls-tree',revision,'--',file));
    const blob=/^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(entry);
    if (!blob || blob[2]!==file || realpathSync(path)!==path) throw Error('Untracked or unsafe path');
    const stat=lstatSync(path);
    if (!stat.isFile() || stat.nlink!==1 || stat.size>1048576) throw Error('Unsafe file');
    const original=text(git('cat-file','blob',blob[1])), current=text(readFileSync(path));
    if (sensitive.test(original) || sensitive.test(current)) throw Error('Sensitive input');
    originals[file]=original;
    changes[file]=current;
  }
  const diff=renderDiff(originals,changes);
  if (offset>diff.length || sensitive.test(diff)) throw Error('Invalid page');
  return {branch,revision,files,diff:diff.slice(offset,offset+5000),nextOffset:offset+5000<diff.length?offset+5000:null};
}
