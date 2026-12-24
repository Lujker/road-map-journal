import { spawn } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute as absolute, join } from 'node:path';
import { gitFor, validPath } from './checkout.mjs';

const error = () => Error('Checks failed');
const timeout = 60000;

export const validTest = file => validPath(file) && !file.startsWith('-') &&
  (/\.test\.(?:mjs|js|cjs)$/.test(file) || /(?:^|\/)test_[\w.-]*\.py$/.test(file) || /_test\.py$/.test(file));

// These are hints about the sandbox, not evidence that a test will fail.
export function dependencyWarnings(root, revision, tests) {
  if (!absolute(root) || !/^[a-f0-9]{40,64}$/.test(revision) ||
      !Array.isArray(tests) || tests.length > 4 || !tests.every(validTest)) throw error();
  const git = gitFor(root), warnings = new Set();
  for (const file of tests) {
    let source;
    try { source = git('cat-file','blob',revision+':'+file).toString('utf8'); }
    catch { continue; }
    if (file.endsWith('.py')) {
      if (/^\s*(?:from\s+telethon(?:\.|\s)|import\s+telethon(?:\.|\s|$))/m.test(source))
        warnings.add('python-telethon-unavailable');
      if (/^\s*(?:from\s+pytest(?:\.|\s)|import\s+pytest(?:\.|\s|$))|\btmp_path\b/m.test(source))
        warnings.add('python-pytest-unavailable');
    } else if (/['"]\.\.\/road-map-journal-p7\.2['"]/.test(source)) {
      warnings.add('external-rmj-checkout-unavailable');
    }
  }
  return [...warnings];
}

// Running a Python file directly can exit successfully without collecting any tests.
const unittest = `
import os, sys, importlib.util, unittest
path = os.path.abspath(sys.argv[1])
sys.path[:0] = [os.path.dirname(path), '/work']
spec = importlib.util.spec_from_file_location('atlas_check', path)
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
suite = unittest.defaultTestLoader.loadTestsFromModule(module)
result = unittest.TextTestRunner().run(suite)
sys.exit(0 if result.wasSuccessful() and result.testsRun > len(result.skipped) else 1)
`;

// Hide the linked checkout's Git metadata and expose only a read-only project snapshot.
const argv = (cwd, dotgit, file, profile) => {
  const python = file.endsWith('.py');
  return ['--die-with-parent', '--new-session', '--unshare-all', '--clearenv',
    '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp', '--setenv', 'LANG', 'C.UTF-8',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--ro-bind', realpathSync('/usr/lib'), '/usr/lib', '--ro-bind', realpathSync('/usr/lib64'), '/usr/lib64',
    '--ro-bind', python ? realpathSync('/usr/bin/python3') : realpathSync(process.execPath),
    python ? '/runtime/python3' : '/runtime/node',
    // RMJ integration tests run local Git repositories and shell-backed transport fakes.
    ...(profile==='rmj' && !python ? ['/usr/bin/git','/usr/bin/python3','/bin/sh']
      .flatMap(path=>['--ro-bind',realpathSync(path),path]) : []),
    '--ro-bind', cwd, '/work', '--ro-bind', dotgit, '/work/.git', '--chdir', '/work', '--',
    python ? '/runtime/python3' : '/runtime/node', ...(python ? ['-I', '-B', '-c', unittest] : ['--test', '--test-reporter=tap', '--']), file];
};

const run = (args, ms, signal) => new Promise((resolve, reject) => {
  const node = !args.at(-1).endsWith('.py');
  signal?.throwIfAborted();
  const cmd = signal ? ['/usr/bin/nice','-n','15','/usr/bin/prlimit','--cpu=10','--fsize=8388608','--nofile=256','--','/usr/bin/bwrap']
    : ['/usr/bin/bwrap'];
  const child = spawn(cmd[0], [...cmd.slice(1), ...args], { env: {}, stdio: ['ignore', node ? 'pipe' : 'ignore', 'pipe'] });
  // bwrap owns a private PID namespace. Killing its supervisor tears down that namespace.
  const cancel = () => child.kill('SIGKILL');
  signal?.addEventListener('abort',cancel,{once:true});
  // Retain only the TAP footer in memory. An all-skipped run is inconclusive.
  let tail = '';
  child.stdout?.on('data', chunk => { tail = (tail + chunk).slice(-4096); });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, ms);
  child.once('error', () => { clearTimeout(timer); reject(error()); });
  child.once('close', code => {
    clearTimeout(timer);
    signal?.removeEventListener('abort',cancel);
    if (!signal?.aborted && code === 0 && (!node || /^# pass [1-9]\d*$/m.test(tail))) resolve();
    else {
      // Only fixed classifications leave the sandbox. Never expose test output to the model.
      const output = tail + stderr;
      const reason = timedOut ? 'timeout' : code === null ? 'interrupted'
        : /ModuleNotFoundError|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/.test(output) ? 'dependency'
        : (/Ran 0 tests/.test(output) || (code===0 && /^# pass 0$/m.test(output))) ? 'empty'
        : /SyntaxError/.test(output) ? 'syntax'
        : /AssertionError|ERR_ASSERTION/.test(output) ? 'assertion' : 'failed';
      const file = args.at(-1);
      const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const location = new RegExp('(?:/work/|file:///work/)' + escaped + ':(\\d{1,7}):\\d{1,7}(?:[)\\s]|$)', 'm').exec(output);
      const actual = /^\s*actual: ['"]?(failed|unknown|done|completed|success)['"]?\s*$/m.exec(output);
      const expected = /^\s*expected: ['"]?(failed|unknown|done|completed|success)['"]?\s*$/m.exec(output);
      reject(Object.assign(error(), {reason, ...(location && {line:Number(location[1])}),
        ...(actual && expected && {actual:actual[1], expected:expected[1]})}));
    }
  });
});

export async function runChecks(cwd, tests, ms = timeout, signal, profile) {
  if (typeof cwd !== 'string' || !absolute(cwd) || realpathSync(cwd) !== cwd || !Array.isArray(tests) ||
      tests.length < 1 || tests.length > 4 || !tests.every(validTest) || new Set(tests).size !== tests.length ||
      !Number.isSafeInteger(ms) || ms <= 0) throw error();
  const dotgit = join(cwd, '.git');
  if (!existsSync(dotgit) || !lstatSync(dotgit).isFile()) throw error();
  const scratch = mkdtempSync('/tmp/atlas-checks-');
  closeSync(openSync(join(scratch, 'git'), 'wx'));
  try {
    for (const file of tests) await run(argv(cwd, join(scratch, 'git'), file, profile), ms, signal);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  return true;
}
