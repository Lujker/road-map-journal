import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute as absolute, join } from 'node:path';
import { gitFor, validPath } from './checkout.mjs';

const error = () => Error('Checks failed');
const timeout = 60000;

export const validTest = file => validPath(file) && !file.startsWith('-') &&
  (/\.test\.(?:mjs|js|cjs)$/.test(file) || /(?:^|\/)test_[\w.-]*\.py$/.test(file) || /_test\.py$/.test(file));

// Never copy worker output, dependency names or model text into a channel.
const issues=new Map([
  ['combined','Совместная проверка шагов не прошла.'],
  ['planChanged','Изменились условия плана или не удалось подтвердить предыдущий шаг.'],
  ['dependency','Для тестов в изоляции не хватает библиотеки.'],
  ['tool','Тестам нужна программа, недоступная в изоляции.'],
  ['timeout','Время на тесты истекло.'],
  ['interrupted','Запуск тестов прервался.'],
  ['empty','Нет ни одного пройденного теста.'],
  ['omitted','Есть пропуски или ожидаемые сбои, нет ни одного пройденного теста.'],
  ['lostCases','После правки изменился состав исходных проверок.'],
  ['syntax','При запуске тестов обнаружена синтаксическая ошибка.'],
  ['assertion','Результат не совпал с ожидаемым в тесте.'],
  ['failed','Тесты завершились с ошибкой.']
]);
export const checkIssue=reason=>issues.get(reason);
// Never display free text from a failed job or a test.
export const knownIssue=text=>[...issues.values()].find(issue=>text?.startsWith(issue));
export function combinedText({steps,passed}) {
  const count=new Intl.PluralRules('ru').select(passed);
  return 'Совместно проверены шаги '+steps.join(', ')+' · '+passed+' '+(count==='one'?'тест':count==='few'?'теста':'тестов');
}

// An empty patch says nothing about whether a change was needed.
// Only report the outcome observed by the runner, never a model's summary.
const unchanged=new Map([
  ['noControl','Не удалось подтвердить пользу нового теста на контрольной ошибке.'],
  ['controlMissing','Ревью не указало контрольную ошибку, чтобы подтвердить пользу нового теста.'],
  ['controlInvalid','Нельзя безопасно воспроизвести предложенную ошибку и подтвердить пользу нового теста.'],
  ['controlCovered','Прежние тесты уже ловят эту ошибку. Подтвердить пользу нового теста не удалось.'],
  ['controlMissed','На контрольной ошибке оба набора прошли. Подтвердить пользу нового теста не удалось.'],
  ['controlWrongCase','Упал прежний тест. Подтвердить пользу нового теста не удалось.'],
  ['controlUncertain','Не удалось воспроизвести однозначный результат и подтвердить пользу нового теста.'],
  ['splitTest','Не удалось собрать новый тест в один блок. Правка не запускалась.'],
  ['noContract','Пример показал расхождение. Требование к результату не подтверждено.'],
  ['noExample','Не удалось подобрать воспроизводимый пример.'],
  ['passedProbe','Дополнительный тест не подтвердил ошибку.'],
  ['notReproduced','При повторной проверке исходный сбой не воспроизвёлся.'],
  ['noProposal','Польза правки не подтверждена.']
]);
export function confirmedNoChange({noChange,passedCount}={}) {
  if (unchanged.has(noChange) && Number.isSafeInteger(passedCount) && passedCount>0) return noChange;
}
// Skips, TODOs and expected failures are reported separately. A skipped
// subtest need not correspond to a whole test case, so never add totals.
export function skippedText(n,explain=false) {
  if (!Number.isSafeInteger(n) || n<=0) return '';
  return 'Не засчитано · '+n+(explain?' · пропуски, отложенные проверки или ожидаемые сбои':'');
}

export function unchangedText({noChange,passedCount,skippedCount}={}) {
  const reason=unchanged.get(confirmedNoChange({noChange,passedCount}));
  if (!reason) return 'Проверенной правки нет.';
  return [reason+' Исходных тестов пройдено · '+passedCount+'.',skippedText(skippedCount)].filter(Boolean).join(' ');
}

// These are hints about the sandbox, not evidence that a test will fail.
export function dependencyWarnings(root, revision, tests, profile) {
  if (!absolute(root) || !/^[a-f0-9]{40,64}$/.test(revision) ||
      !Array.isArray(tests) || tests.length > 4 || !tests.every(validTest)) throw error();
  const git = gitFor(root), warnings = new Set();
  for (const file of tests) {
    let source;
    try { source = git('cat-file','blob',revision+':'+file).toString('utf8'); }
    catch { continue; }
    for (const warning of testWarnings(file,source,profile)) warnings.add(warning);
  }
  return [...warnings];
}

// Discovery and preflight apply the same rules to the same committed content.
export function testWarnings(file,source,profile) {
  const warnings=[];
  if (file.endsWith('.py')) {
    if (/^\s*(?:from\s+telethon(?:\.|\s)|import\s+telethon(?:\.|\s|$))/m.test(source))
      warnings.push('python-telethon-unavailable');
    if (/^\s*(?:from\s+pytest(?:\.|\s)|import\s+pytest(?:\.|\s|$))|\btmp_path\b/m.test(source))
      warnings.push('python-pytest-unavailable');
  } else if (/['"]\.\.\/road-map-journal-p7\.2['"]/.test(source)) {
    warnings.push('external-rmj-checkout-unavailable');
  }
  if (!file.endsWith('.py') && profile!=='rmj' &&
      /^\s*(?:let|const|var)\s+[\w$]+\s*=\s*(?:await\s+)?(?:spawn|execFile)(?:Sync)?\(\s*['"](?:python3|sh|git)['"]\s*,/m.test(source))
    warnings.push('sandbox-command-unavailable');
  return warnings;
}

// A host operator can stage an offline CPython + wheels for an exact lock.
// Neither the project nor the worker supplies a host path or runs an installer.
function pythonRuntime(cwd) {
  const sha=createHash('sha256');
  for (const name of ['pyproject.toml','uv.lock']) {
    const file=join(cwd,name), stat=lstatSync(file,{throwIfNoEntry:false});
    if (!stat?.isFile() || !stat.size || stat.size>2*1024*1024) return;
    if (name==='uv.lock') sha.update('\0');
    sha.update(readFileSync(file));
  }
  const dir=join(homedir(),'.local/share/rmj-atlas/python',sha.digest('hex'));
  if (!lstatSync(dir,{throwIfNoEntry:false})) return;
  const paths=['','bin','bin/python3','lib','packages'];
  for (const name of paths) {
    const file=join(dir,name), stat=lstatSync(file,{throwIfNoEntry:false});
    if (!stat || stat.uid!==process.getuid() || (stat.mode & 0o022) || realpathSync(file)!==file ||
        !(name==='bin/python3' ? stat.isFile() && (stat.mode & 0o100) : stat.isDirectory()))
      throw Object.assign(error(),{reason:'dependency'});
  }
  return dir;
}

// Running a Python file directly can exit successfully without collecting any tests.
const unittest = `
import os, sys, importlib.util, unittest, hashlib
path = os.path.abspath(sys.argv[1])
sys.path[:0] = [os.path.dirname(path), '/work']
if sys.flags.no_site:
    sys.path.append('/runtime/packages')
spec = importlib.util.spec_from_file_location('atlas_check', path)
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
suite = unittest.defaultTestLoader.loadTestsFromModule(module)
# A single test case can have several skipped subtests. Count successful
# cases directly instead of subtracting outcomes with different units.
def definition(case):
    method = getattr(type(case), getattr(case, '_testMethodName', ''), None)
    return getattr(method, '__code__', None)

class Checks(unittest.TextTestResult):
    passed = 0
    cases = hashlib.sha256()

    def record(self, test):
        code = definition(test)
        key = (test.id(), code.co_filename, code.co_firstlineno) if code else (test.id(),)
        self.cases.update(repr(key).encode('utf-8', 'replace'))

    def startTest(self, test):
        self.record(test)
        super().startTest(test)

    def addSubTest(self, test, subtest, err):
        self.record(subtest)
        super().addSubTest(test, subtest, err)

    def addSuccess(self, test):
        super().addSuccess(test)
        self.passed += 1

result = unittest.TextTestRunner(resultclass=Checks).run(suite)
if len(result.failures) == 1 and not result.errors:
    case = result.failures[0][0]
    code = definition(case)
    if code and code.co_filename == path:
        print('atlas-failed-line', code.co_firstlineno, file=sys.stderr)
omitted = result.skipped + result.expectedFailures
for case, _ in omitted:
    result.record(case)
print('atlas-count', result.passed, len(omitted), result.cases.hexdigest(), file=sys.stderr)
sys.exit(0 if result.wasSuccessful() else 1)
`;

// Node's cumulative TAP count treats a process exiting with code 0 as
// one passing file even if no test ran. Forward TAP for diagnostics but
// take counts from the entry file's own summary. One file per sandbox.
// The in-memory fingerprint compares registrations before and after a
// source fix. Never record the names in a receipt, prompt or chat.
const reporter = 'data:text/javascript,'+encodeURIComponent(String.raw`
import {tap} from 'node:test/reporters';
import {createHash} from 'node:crypto';
export default async function* (stream) {
  let counts;
  const cases=createHash('sha256');
  async function* events() {
    for await (const event of stream) {
      const {type,data}=event;
      if (type==='test:summary' && data.file) counts=data.counts;
      if ((type==='test:pass' || type==='test:fail') && data.details.type==='test')
        cases.update(JSON.stringify([data.file,data.line,data.column,data.name,!!(data.skip || data.todo)]));
      yield event;
    }
  }
  yield* tap(events());
  yield 'atlas-count '+(counts ? counts.passed+' '+(counts.skipped+counts.todo)+' '+cases.digest('hex') : 'script 0 -')+'\n';
}
`);

// Hide the linked checkout's Git metadata and expose only a read-only project snapshot.
const argv = (cwd, dotgit, file, profile, overlays) => {
  const python = file.endsWith('.py');
  const runtime=python && pythonRuntime(cwd);
  const executable=runtime ? '/runtime/bin/python3' : python ? '/runtime/python3' : '/runtime/node';
  return ['--die-with-parent', '--new-session', '--unshare-all', '--clearenv',
    '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp', '--setenv', 'LANG', 'C.UTF-8',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--ro-bind', realpathSync('/usr/lib'), '/usr/lib', '--ro-bind', realpathSync('/usr/lib64'), '/usr/lib64',
    ...(runtime ? ['bin/python3','lib','packages'].flatMap(name=>['--ro-bind',join(runtime,name),'/runtime/'+name])
      : ['--ro-bind', realpathSync(python ? '/usr/bin/python3' : process.execPath), executable]),
    // RMJ integration tests run local Git repositories and shell-backed transport fakes.
    ...(profile==='rmj' && !python ? ['/usr/bin/git','/usr/bin/python3','/bin/sh']
      .flatMap(path=>['--ro-bind',realpathSync(path),path]) : []),
    '--ro-bind', cwd, '/work', '--ro-bind', dotgit, '/work/.git',
    ...overlays,
    '--remount-ro', '/', '--chdir', '/work', '--',
    executable, ...(python ? [runtime ? '-IBS' : '-IB', '-c', unittest] : ['--test', '--test-reporter='+reporter, '--']), file];
};

const run = (args, ms, signal, scripts) => new Promise((resolve, reject) => {
  const node = !args.at(-1).endsWith('.py');
  signal?.throwIfAborted();
  const cmd = signal ? ['/usr/bin/nice','-n','15','/usr/bin/prlimit','--cpu=10','--fsize=8388608','--nofile=256','--','/usr/bin/bwrap']
    : ['/usr/bin/bwrap'];
  const child = spawn(cmd[0], [...cmd.slice(1), ...args], { env: {}, stdio: ['ignore', node ? 'pipe' : 'ignore', 'pipe'] });
  // bwrap owns a private PID namespace. Killing its supervisor tears down that namespace.
  const cancel = () => child.kill('SIGKILL');
  signal?.addEventListener('abort',cancel,{once:true});
  // Retain only the TAP footer in memory. An all-skipped run is inconclusive.
  // Bind a failure to the declaring test, not to an arbitrary helper in
  // its stack. A long suite may move the diagnostic out of the TAP footer.
  const file = args.at(-1);
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const definition=new RegExp("^([ \\t]+)location: '/work/"+escaped+
    ":(\\d{1,7}):\\d{1,7}'\\r?\\n\\1failureType: 'testCodeFailure'\\r?$","m");
  let tail = '', testLine, asserted=false;
  child.stdout?.on('data', chunk => {
    const output=tail+chunk;
    if (!testLine && output.includes('testCodeFailure')) testLine=Number(definition.exec(output)?.[2]);
    if (/^[ \t]+code: 'ERR_ASSERTION'\r?$/m.test(output)) asserted=true;
    tail=output.slice(-4096);
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, ms);
  child.once('error', () => { clearTimeout(timer); reject(error()); });
  child.once('close', code => {
    clearTimeout(timer);
    signal?.removeEventListener('abort',cancel);
    const tally=/(?:^|\n)atlas-count (\d+|script) (\d+) ([0-9a-f]{64}|-)\s*$/.exec(node?tail:stderr);
    const script=node && tally?.[1]==='script';
    const passed=script ? 0 : Number(tally?.[1]);
    const skipped=Number(tally?.[2]);
    const cases=tally && tally[3]!=='-' ? tally[3] : undefined;
    if (!signal?.aborted && !timedOut && code===0 && Number.isSafeInteger(passed) && Number.isSafeInteger(skipped) &&
        (passed>0 && cases || script && scripts)) resolve({passed,skipped,cases});
    else {
      // Only fixed classifications leave the sandbox. Never expose test output to the model.
      const output = tail + stderr;
      const reason = timedOut ? 'timeout' : code === null ? 'interrupted'
        : /ModuleNotFoundError|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/.test(output) ? 'dependency'
        : /(?:in _execute_child\n[\s\S]{0,300}?\nFileNotFoundError:|(?:spawn|execFile)(?:Sync)? [^\r\n]{1,140} ENOENT\b)/.test(output) ? 'tool'
        : code===0 && passed===0 ? 'empty'
        : /SyntaxError/.test(output) ? 'syntax'
        : asserted || /AssertionError|ERR_ASSERTION/.test(output) ? 'assertion' : 'failed';
      const location = new RegExp('(?:/work/|file:///work/)' + escaped + ':(\\d{1,7}):\\d{1,7}(?:[)\\s]|$)', 'm').exec(output);
      const actual = /^\s*actual: ['"]?(failed|unknown|done|completed|success)['"]?\s*$/m.exec(output);
      const expected = /^\s*expected: ['"]?(failed|unknown|done|completed|success)['"]?\s*$/m.exec(output);
      // Accept object statuses only from one complete Node assertion diagnostic.
      let objectStatuses;
      if (reason === 'assertion' && !(actual && expected)) {
        const blocks = [...tail.matchAll(/^([ \t]+)---\s*\r?\n([\s\S]*?)^\1\.\.\.\s*$/gm)];
        if (blocks.length === 1) {
          const [, indent, body] = blocks[0];
          const lines = body.split(/\r?\n/);
          const field = name => {
            const headers = lines.map((line, i) => line === indent + name + ':' ? i : -1).filter(i => i >= 0);
            if (headers.length !== 1) return;
            const i = headers[0];
            const match = new RegExp('^' + indent + '  status: [\'\"](failed|unknown|done|completed|success)[\'\"]$').exec(lines[i + 1] || '');
            if (!match || (lines[i + 2] && !lines[i + 2].startsWith(indent))) return;
            // No additional object properties, including nested or duplicate statuses.
            if (lines[i + 2]?.startsWith(indent + '  ')) return;
            return match[1];
          };
          const operators = lines.filter(line => line === indent + "operator: 'deepStrictEqual'");
          const codes = lines.filter(line => line === indent + "code: 'ERR_ASSERTION'");
          const a = field('actual'), e = field('expected');
          if (operators.length === 1 && codes.length === 1 && a && e && a !== e)
            objectStatuses = {actual:a, expected:e};
        }
      }
      const singleAssertion=reason==='assertion' && code===1 && (node
        ? /^# fail 1$/m.test(tail) && /^# cancelled 0$/m.test(tail)
        : /^FAILED \(failures=1\)$/m.test(stderr));
      if (!node) testLine=Number(/^atlas-failed-line (\d{1,7})\s*$/m.exec(stderr)?.[1]);
      reject(Object.assign(error(), {reason,cases,...(reason==='empty' && skipped>0 && {skippedCount:skipped}),
        ...(singleAssertion && Number.isSafeInteger(passed) && {passedBeforeFailure:passed}),
        ...(singleAssertion && testLine>0 && (!node || asserted) && {testLine}),
        ...(location && {line:Number(location[1])}),
        ...(actual && expected ? {actual:actual[1], expected:expected[1]} : objectStatuses)}));
    }
  });
});

export async function runChecks(cwd, tests, ms = timeout, signal, profile) {
  // A plain assertion script can satisfy a boolean exit-code check.
  // Never turn it into counted evidence for an autonomous task.
  await checkResults(cwd,tests,ms,signal,profile,{scripts:true});
  return true;
}

export async function countChecks(cwd,tests,ms,signal,profile,probe,control) {
  return (await checkResults(cwd,tests,ms,signal,profile,{probe,control})).passedCount;
}

export async function checkResults(cwd, tests, ms = timeout, signal, profile, {probe,control,scripts=false}={}) {
  if (typeof cwd !== 'string' || !absolute(cwd) || realpathSync(cwd) !== cwd || !Array.isArray(tests) ||
      tests.length < 1 || tests.length > 4 || !tests.every(validTest) || new Set(tests).size !== tests.length ||
      !Number.isSafeInteger(ms) || ms <= 0) throw error();
  const dotgit = join(cwd, '.git');
  if (!existsSync(dotgit) || !lstatSync(dotgit).isFile()) throw error();
  const scratch = mkdtempSync('/tmp/atlas-checks-');
  closeSync(openSync(join(scratch, 'git'), 'wx'));
  try {
    // Only the sandbox sees these temporary files. No control variant
    // ever enters a checkout, an index, a commit or a persisted proposal.
    const overlays=[];
    const mount=(file,text,name)=>{
      if (tests.length!==1 || typeof text!=='string' || !text || text.length>60000 || !validPath(file)) throw error();
      const target=join(cwd,file), path=join(scratch,name);
      if (!lstatSync(target).isFile() || realpathSync(target)!==target) throw error();
      writeFileSync(path,text,{flag:'wx',mode:0o600});
      overlays.push('--ro-bind',path,'/work/'+file);
    };
    if (probe!==undefined) mount(tests[0],probe,'probe');
    if (control!==undefined) {
      // Node loads .js, .cjs and .mjs in the same runner. The original
      // suite and the proposed case must actually exercise this module.
      const source=tests[0].endsWith('.py') ? /\.py$/ : /\.[cm]?js$/;
      if (!validPath(control?.file) || validTest(control.file) || !source.test(control.file)) throw error();
      mount(control.file,control.text,'control');
    }
    let passedCount=0, skippedCount=0, cases;
    for (const file of tests) {
      const result=await run(argv(cwd, join(scratch, 'git'), file, profile, overlays),ms,signal,scripts);
      passedCount+=result.passed;
      skippedCount+=result.skipped;
      if (tests.length===1) cases=result.cases;
    }
    return {passedCount,skippedCount,cases};
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
