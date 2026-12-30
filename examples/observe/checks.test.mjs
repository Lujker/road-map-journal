import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { controlOptions, controlSource, guardControls } from './development.mjs';
import { countChecks, dependencyWarnings, runChecks, validTest } from './checks.mjs';

const fail = /^Error: Checks failed$/u;
const capable = spawnSync('/usr/bin/bwrap', ['--unshare-all', '--die-with-parent', '--dev', '/dev', '--proc', '/proc',
  '--tmpfs', '/tmp', '--ro-bind', '/', '/', '--', '/bin/true'], { stdio: 'ignore', timeout: 3000 }).status === 0;
const python = spawnSync('/usr/bin/python3', ['-c', 'pass'], { stdio: 'ignore', timeout: 3000 }).status === 0;
const skip = process.platform !== 'linux' || !capable;

const worktree = (t, files) => {
  const base = mkdtempSync(join(tmpdir(), 'rmj-checks-'));
  const repo = join(base, 'repo'), wt = join(base, 'wt');
  mkdirSync(repo, { recursive: true });
  const env = { PATH: '/usr/bin:/bin', HOME: base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: repo, env, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), body);
  }
  git('add', '-A');
  git('commit', '-qm', 'init');
  git('worktree', 'add', '-q', '--detach', wt, 'HEAD');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return wt;
};

const selfNode = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
assert.equal(process.cwd(), '/work');
assert.equal(existsSync('/home'), false);
assert.equal(existsSync('/bin/sh'), false);
assert.deepEqual(Object.keys(networkInterfaces()).filter(n => n !== 'lo'), []);
assert.throws(() => writeFileSync('/work/forbidden', 'x'), {code:'EROFS'});
assert.equal(process.env.HOME, '/tmp');
assert.throws(() => writeFileSync('/runtime/forbidden', 'x'), {code:'EROFS'});
writeFileSync('/tmp/allowed','ok');
assert.ok(Object.keys(process.env).every(k => ['HOME', 'LANG', 'NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID', 'PATH', 'PWD'].includes(k)));
assert.equal(readFileSync('.git', 'utf8'), '');
assert.ok(spawnSync('git', ['status']).error);
`;

test('RMJ tests get only the selected extra tools inside the same isolation', {skip:skip || !python}, async t=>{
  const code=selfNode.replace("assert.equal(existsSync('/bin/sh'), false);",
    "assert.equal(spawnSync('sh',['-c','git --version && python3 --version']).status,0);")
    .replace("assert.ok(spawnSync('git', ['status']).error);","assert.equal(existsSync('/bin/bash'),false);");
  const cwd=worktree(t,{'rmj.test.mjs':code});
  await runChecks(cwd,['rmj.test.mjs'],10000,undefined,'rmj');
});

const selfPy = `
import os
assert os.getcwd() == '/work'
assert os.environ['HOME'] == '/tmp'
assert set(os.environ) <= {'HOME', 'LANG', 'PATH', 'PWD'}
assert open('.git').read() == ''
import unittest
class TestSandbox(unittest.TestCase):
    def test_isolated(self):
        self.assertFalse(os.path.exists('/home'))
`;

test('validTest accepts only explicit relative test paths', () => {
  const good = ['a.test.mjs', 'b/c.test.js', 'd.test.cjs', 'test_x.py', 'x_test.py',
    'src/test_y.py', 'src/z_test.py', 'test_.py'];
  const bad = ['--help.test.js', '', 'a.mjs', 'test.py', 'a_test.js', 'a.test.ts', 'a.test.py', 'x.test.mjs.txt', 'TEST_x.py',
    '/a.test.mjs', '../a.test.mjs', 'a/../b.test.mjs', 'a.test', 42, null, 'secrets/a.test.mjs'];
  for (const file of good) assert.equal(validTest(file), true, file);
  for (const file of bad) assert.equal(validTest(file), false, file);
});

test('runChecks validates input and requires a prepared worktree', { skip }, async t => {
  const wt = worktree(t, { 'ok.test.mjs': selfNode });
  const plain = mkdtempSync(join(tmpdir(), 'rmj-plain-'));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  await assert.rejects(runChecks(wt, []), fail);
  await assert.rejects(runChecks(wt, ['ok.test.mjs', 'ok.test.mjs']), fail);
  await assert.rejects(runChecks(wt, ['ok.test.mjs', 'ok.test.mjs', 'ok.test.mjs', 'ok.test.mjs', 'ok.test.mjs']), fail);
  await assert.rejects(runChecks(wt, ['bad.mjs']), fail);
  await assert.rejects(runChecks(wt, ['/abs.test.mjs']), fail);
  await assert.rejects(runChecks(wt, [42]), fail);
  await assert.rejects(runChecks('relative/path', ['ok.test.mjs']), fail);
  await assert.rejects(runChecks(plain, ['ok.test.mjs']), fail);
});

test('runs node and python checks isolated in the worktree sandbox', { skip: skip || !python }, async t => {
  const wt = worktree(t, { 'self.test.mjs': selfNode, 'test_self.py': selfPy });
  assert.equal(await runChecks(wt, ['self.test.mjs']), true);
  assert.equal(await runChecks(wt, ['self.test.mjs', 'test_self.py']), true);
});

test('reports failures and timeouts as one fixed error', { skip: skip || !python }, async t => {
  const wt = worktree(t, {
    'bad.test.mjs': "import assert from 'node:assert/strict';\nassert.equal(1, 2);\n",
    'skip.test.mjs': "import test from 'node:test'; test.skip('skipped', () => {});",
    'empty_test.py': 'def test_hidden(): assert False',
    'exit_test.py': 'import sys\nsys.exit(0)\n',
    'slow_test.py': 'import sys\nsys.exit(1)\n',
    'hang.test.mjs': 'setTimeout(() => {}, 600000);\n',
  });
  await assert.rejects(runChecks(wt, ['bad.test.mjs']), fail);
  await assert.rejects(runChecks(wt, ['skip.test.mjs']), fail);
  await assert.rejects(runChecks(wt, ['missing.test.mjs']), fail);
  await assert.rejects(runChecks(wt, ['slow_test.py']), fail);
  await assert.rejects(runChecks(wt, ['empty_test.py']), fail);
  await assert.rejects(runChecks(wt, ['exit_test.py']), fail);
  await assert.rejects(runChecks(wt, ['hang.test.mjs'], 1500), fail);
});

test('count completed Python cases even when one case skips several subtests', {skip: skip || !python}, async t=>{
  const head=`import unittest
class Cases(unittest.TestCase):
    @unittest.expectedFailure
    def test_known(self):
        self.fail()
    @unittest.skip("optional")
    def test_not_here(self): pass
`;
  const good=`    def test_ok(self):
        for i in range(3):
            with self.subTest(i=i):
                self.assertEqual(i,i)
`;
  const skipped=`    def test_optional(self):
        for i in range(3):
            with self.subTest(i=i):
                self.skipTest("optional")
`;
  const wt=worktree(t,{
    'test_mixed.py':head+good+skipped,
    'test_good.py':head+good,
    'test_no_pass.py':head+skipped,
    'test_expected.py':head,
    'test_unexpected.py':head+good+'    @unittest.expectedFailure\n    def test_unexpected(self): pass\n'
  });
  assert.equal(await countChecks(wt,['test_good.py']),1);
  assert.equal(await countChecks(wt,['test_mixed.py']),1);
  assert.equal(await countChecks(wt,['test_good.py','test_mixed.py']),2);
  for(const name of ['test_no_pass.py','test_expected.py'])
    await assert.rejects(countChecks(wt,[name]),e=>e.reason==='empty');
  await assert.rejects(countChecks(wt,['test_unexpected.py']),e=>e.reason==='failed');
});

// Install a tiny synthetic pack under an isolated HOME. No host venv, cache or network.
function pythonFixture(t) {
  const file='test_locked.py', project='[project]\nname="example"\n', lock='version = 1\n';
  const dir=worktree(t,{'pyproject.toml':project,'uv.lock':lock,[file]:selfPy+`
    def test_dependency(self):
        import sys, fixture_only
        self.assertEqual(fixture_only.value, 41)
        self.assertTrue(sys.flags.no_site and sys.flags.isolated)
        self.assertFalse(os.path.exists('/runtime/unrelated'))
        for path in ('/runtime','/runtime/bin','/runtime/lib','/runtime/packages','/work'):
            with self.assertRaises(OSError):
                open(path+'/attempt','w')
        with open('/tmp/allowed','w') as f:
            f.write('ok')
`});
  const home=dirname(dir), old=process.env.HOME;
  t.after(()=>{ if (old===undefined) delete process.env.HOME; else process.env.HOME=old; });
  process.env.HOME=home;
  const digest=createHash('sha256').update(project+'\0'+lock).digest('hex');
  const root=join(home,'.local/share/rmj-atlas/python',digest);
  const run=()=>countChecks(dir,[file],10000);
  return {dir,root,run};
}

test('a pinned Python pack supplies dependencies read-only for this exact manifest and lock only', {skip:skip || !python}, async t=>{
  const {dir,root,run}=pythonFixture(t);
  await assert.rejects(run(),{reason:'dependency'});
  for (const name of ['bin','lib','packages']) mkdirSync(join(root,name),{recursive:true,mode:0o700});
  // A group-writable umask on the calling system must not invalidate this fixture.
  chmodSync(root,0o700);
  const exe=join(root,'bin/python3');
  copyFileSync(realpathSync('/usr/bin/python3'),exe);
  chmodSync(exe,0o700);
  writeFileSync(join(root,'unrelated'),'must stay invisible');
  writeFileSync(join(root,'packages/fixture_only.py'),'value=41');
  assert.equal(await run(),2);
  for (const name of ['pyproject.toml','uv.lock']) {
    writeFileSync(join(dir,name),'# drift\n',{flag:'a'});
    await assert.rejects(run(),{reason:'dependency'});
    execFileSync('/usr/bin/git',['restore','--',name],{cwd:dir,stdio:'ignore'});
  }
  assert.equal(await run(),2);
  chmodSync(root,0o770);
  await assert.rejects(run(),{reason:'dependency'});
});

test('a dependency pack cannot redirect a host mount through a symlink', {skip:skip || !python},async t=>{
  const {root,run}=pythonFixture(t);
  for (const name of ['bin','lib']) mkdirSync(join(root,name),{recursive:true,mode:0o700});
  copyFileSync(realpathSync('/usr/bin/python3'),join(root,'bin/python3'));
  const other=join(dirname(root),'elsewhere');
  mkdirSync(other,{mode:0o700});
  writeFileSync(join(other,'fixture_only.py'),'value=41');
  symlinkSync(other,join(root,'packages'));
  await assert.rejects(run(),{reason:'dependency'});
});

test('missing dependency reports only a fixed classification', {skip:skip || !python}, async t=>{
  const dir=worktree(t,{'test_import.py':'import missing_private_identifier\n'});
  await assert.rejects(runChecks(dir,['test_import.py']), error=>
    error.reason==='dependency' && !JSON.stringify(error).includes('missing_private_identifier'));
});

test('an absent child program is distinct from a missing data file',{skip:skip || !python},async t=>{
  const head='import unittest,subprocess\nclass Suite(unittest.TestCase):\n    def test_child(self): ';
  const dir=worktree(t,{
    'test_command.py':head+"subprocess.run(['node','-v'])\n",
    'test_data.py':head+"open('private-input-file.txt')\n"
  });
  await assert.rejects(runChecks(dir,['test_command.py']),e=>e.reason==='tool');
  await assert.rejects(runChecks(dir,['test_data.py']),e=>e.reason==='failed' && !JSON.stringify(e).includes('private-input'));
});

test('dependency warnings inspect committed tests and use fixed codes', t => {
  const dir=worktree(t,{'test_import.py':'from telethon.tl.types import User\ndef test_one(tmp_path): pass\n',
    'run.test.mjs':"const path = '../road-map-journal-p7.2';",
    'child.test.mjs':"const child = spawnSync('python3', ['-V']);",
    'plain.test.mjs':"import test from 'node:test';"});
  const repo=dirname(dir)+'/repo';
  const revision=execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim();
  assert.deepEqual(dependencyWarnings(repo,revision,['test_import.py','run.test.mjs','plain.test.mjs']),
    ['python-telethon-unavailable','python-pytest-unavailable','external-rmj-checkout-unavailable']);
  assert.deepEqual(dependencyWarnings(repo,revision,['plain.test.mjs']),[]);
  assert.deepEqual(dependencyWarnings(repo,revision,['child.test.mjs']),['sandbox-command-unavailable']);
  assert.deepEqual(dependencyWarnings(repo,revision,['child.test.mjs'],'rmj'),[]);
});

test('identify the declaring test before a long TAP footer without retaining text',{skip}, async t=>{
  const dir=worktree(t,{
    'cases.test.mjs':"import assert from 'node:assert/strict';\nimport test from 'node:test';\n"+
      "function helper(){assert.equal(1,2)}\ntest('private-heading',helper);\n"+
      "for(let i=0;i<120;i++)test('later '+i,()=>{});\n",
    'outer.test.mjs':"import assert from 'node:assert/strict';\nimport test from 'node:test';\n"+
      "test('private-heading',()=>{throw new Error('ordinary error')});",
  });
  await assert.rejects(runChecks(dir,['cases.test.mjs']),e=>
    e.reason==='assertion' && e.testLine===4 && e.passedBeforeFailure===120 && !JSON.stringify(e).includes('private-heading'));
  await assert.rejects(runChecks(dir,['outer.test.mjs']),e=>e.reason!=='assertion' && !e.testLine);
});

test('deepStrictEqual object statuses are bounded and do not leak other values', {skip}, async t=>{
  const source = (actual, expected) => `import assert from 'node:assert/strict';
import test from 'node:test';
test('private-secret', () => assert.deepStrictEqual({status: ${JSON.stringify(actual)}}, {status: ${JSON.stringify(expected)}}));
`;
  const dir = worktree(t, {
    'object.test.mjs': source('unknown', 'failed'),
    'private.test.mjs': source('private-value', 'failed'),
  });
  await assert.rejects(runChecks(dir, ['object.test.mjs']), e =>
    e.reason === 'assertion' && e.actual === 'unknown' && e.expected === 'failed' &&
    !JSON.stringify(e).includes('private-secret'));
  await assert.rejects(runChecks(dir, ['private.test.mjs']), e =>
    e.reason === 'assertion' && !('actual' in e) && !('expected' in e) &&
    !JSON.stringify(e).includes('private-value') && !JSON.stringify(e).includes('private-secret'));
});

test('failure diagnostics expose bounded test line and allowlisted statuses only', {skip}, async t=>{
  const dir=worktree(t,{'case.test.mjs':"import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('private-secret',()=>assert.equal('unknown','failed'));\n"});
  await assert.rejects(runChecks(dir,['case.test.mjs']), e=>
    e.reason==='assertion' && e.line===3 && e.actual==='unknown' && e.expected==='failed' &&
    !JSON.stringify(e).includes('private-secret'));
});

test('only unique single-call guards admit a fixed disabled branch in the matching language',()=>{
  const header='if out.resolve().is_relative_to(root):', pair=[header,'if False:'];
  const plain='    '+header+'\n        return 2\n    return 0\n';
  assert.deepEqual(guardControls(plain,'out.py'),[pair]);
  assert.equal(controlSource(plain,pair,'out.py'),plain.replace(...pair));
  for (const invalid of ['if True:', 'if False: run()', 'if False: #', 'if (false)', 'if False and valid():'])
    assert.equal(controlSource(plain,[header,invalid],'out.py'),undefined);
  assert.equal(controlSource(plain,pair,'out.mjs'),undefined);
  assert.equal(controlSource(plain,['is_relative_to(root)','if False:'],'out.py'),undefined);
  for(const sample of [plain+plain, '# '+header, 'if write() or remove():', 'if flag() : start()', 'if not ok(null, data):',
      'if test(arg = one()):','if '+ 'x'.repeat(177)+'():', 'if a(value());', 'if f(a): run()'])
    assert.deepEqual(guardControls(sample,'out.py'),[]);
  const js='if (!queue.has(key)) return;\nif (ready()) {\n  work();\n}\n';
  const options=[['if (!queue.has(key))','if (false)'],['if (ready())','if (false)']];
  for(const file of ['a.js','a.cjs','a.mjs']){
    assert.deepEqual(guardControls(js,file),options);
    for(const choice of options)assert.equal(controlSource(js,choice,file),js.replace(...choice));
  }
  assert.deepEqual(guardControls(js,'a.py'),[]);
  for (const sample of ['if (queue.has(key) || run()) {','if (x); work()', 'if (done(x)) enable()', '// if (ok()) {','if (ready()) { if (ready()) {'])
    assert.deepEqual(guardControls(sample,'a.js'),[]);
  const many=Array.from({length:12},(_,i)=>'if f'+i+'():').join('\n');
  assert.equal(guardControls(many,'out.py').length,8);
  assert.equal(controlSource(many,['if f9():','if False:'],'out.py'),undefined);
});

test('the reviewer may select one unambiguous token, never supply executable source',()=>{
  for (const [before,after] of [['n >= 2','n > 2'], ['n >= 2','n >= 3'],['true','false'],
      ['a and b','a or b'],['n !== i','n === i'],['digits{8}','digits{7}']]) {
    const s='return '+before+';';
    assert.equal(controlSource(s,[before,after]),'return '+after+';');
  }
  for (const after of ['n >= 2','n >= -2','n >= 4','n <= 3','n > 2 || true','n > 2\nrun()','n >= 02','n >= 3;'])
    assert.equal(controlSource('n >= 2',['n >= 2',after]),undefined,after);
  for (const proof of [[], ['2','3'],['3','4'],['n >= 2','n > 2','extra'],[42,'a'],null,{}])
    assert.equal(controlSource('n >= 2 && j < 2',proof),undefined);
  assert.equal(controlSource('x=>x',['>','>=']),undefined);
  assert.equal(controlSource('k >= 10',['1','2']),undefined);
});

test('numbered review options are bounded, deterministic and reconstructible using the same rules',()=>{
  const text=[
    '// if (f()) return 2;', 'if (ok(n)) return value;',
    'const enabled=n=>n >= 2;', 'return x < 42;', 'return x < 42;',
    ...Array.from({length:250},(_,i)=>'const state'+i+' = false;')
  ].join('\n');
  const menu=controlOptions(text,'a.mjs');
  assert.deepEqual(menu.slice(0,2),[
    ['if (ok(n))','if (false)'],
    ['const enabled=n=>n >= 2;','const enabled=n=>n > 2;']
  ]);
  assert.equal(menu.length,12);
  assert.deepEqual(controlOptions(text,'a.mjs'),menu);
  for (const pair of menu) {
    assert(!pair[0].includes('return x') && !pair[0].startsWith('//'));
    assert.equal(controlSource(text,pair,'a.mjs'),text.replace(...pair));
  }
  assert.deepEqual(controlOptions('x = 0\n# note 2\nreturn k <= 10','a.py'),
    [['x = 0','x = 1'],['return k <= 10','return k < 10']]);
  assert.deepEqual(controlOptions('x => x','a.mjs'),[]);
  const python=[
    'def prepare(path: Path) -> None:', "root = 'before-and-after'",
    'raise ValueError("file or directory")', 'name = value  # size <= 9',
    "if key == 'a and b':", "if 'and' in key or missing:"
  ].join('\n');
  assert.deepEqual(controlOptions(python,'a.py'),[
    ["if key == 'a and b':","if key != 'a and b':"],
    ["if 'and' in key or missing:","if 'and' in key and missing:"]
  ]);
  assert.deepEqual(controlOptions('const x = "say \\"true\\""; // n > 0\nconst y = \x60x > 0\x60;', 'a.mjs'),[]);
  assert.deepEqual(controlOptions('a < 0','a.txt'),[]);
  assert.deepEqual(controlOptions(null,'a.py'),[]);
});

test('control substitutions cannot cross languages, touch another test, or follow links',{skip},async t=>{
  const dir=worktree(t,{
    'flow.test.mjs':"import test from 'node:test';\ntest('number',()=>{});\n",
    'sibling.test.js':'module.exports=true;',
    'valid.mjs':'export default true;',
    'note.txt':'literal',
    'code.ts':'export default true;',
    'rule.py':'ok=True\n',
    'test_flow.py':'import unittest\nclass Suite(unittest.TestCase):\n    def test_one(self): self.assertTrue(True)\n'
  });
  symlinkSync('valid.mjs',join(dir,'link.js'));
  const check=(test,file)=>countChecks(dir,[test],10000,undefined,undefined,undefined,{file,text:'ok=False\n'});
  for(const name of ['rule.py','sibling.test.js','link.js','note.txt','code.ts','../sibling.js','/valid.js'])
    await assert.rejects(check('flow.test.mjs',name),fail);
  await assert.rejects(check('test_flow.py','valid.mjs'),fail);
});

test('count only registered cases, not the Node file wrapper or output that resembles a summary', {skip}, async t=>{
  const head="import test from 'node:test';\nimport assert from 'node:assert/strict';\n";
  const code="test('ok',()=>assert.equal(1,1));\n";
  const dir=worktree(t,{
    'empty.test.mjs':"// moved to another suite\n",
    'comment.test.mjs':head+'/*\n'+code+'*/\n',
    'opt.test.mjs':head+'if(process.env.WITH_SERVICE){\n'+code+'}\n',
    'exit.test.mjs':head+"console.log('# pass 12\\natlas-count 12 0'); process.exit(0);\n"+code,
    'raw.test.mjs':selfNode,
    'ok.test.mjs':head+code,
    'ok.test.cjs':"require('node:test')('ok.test.cjs',()=>{});\n",
    'pending.test.mjs':head+"test.todo('later');\n",
    'only.test.mjs':head+"test.skip('later',()=>{});\n",
  });
  assert.equal(await runChecks(dir,['raw.test.mjs']),true);
  assert.equal(await countChecks(dir,['ok.test.mjs','ok.test.cjs']),2);
  for (const name of ['empty','comment','opt','exit','raw','pending','only']) {
    await assert.rejects(countChecks(dir,[name+'.test.mjs']),{reason:'empty'},name);
  }
  await assert.rejects(countChecks(dir,['ok.test.mjs','empty.test.mjs']),{reason:'empty'});
});
