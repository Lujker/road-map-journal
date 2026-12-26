import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, readAnalysisFile } from './analysis-context.mjs';

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(),'atlas-analysis-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const git = (...args) => execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid',...args],{cwd:root});
  git('init','-q');
  for (const [file,source] of Object.entries(files)) writeFileSync(join(root,file),source);
  symlinkSync('gateway.py',join(root,'link.py'));
  git('add','.');
  git('commit','-qm','initial');
  return {root,git};
}

test('committed Python references are safe, large text is explicitly excerpted around the requested symbol', t=>{
  const source = 'token = secrets.token_hex(32)\ntoken = self.admin_token if flag else None\ntoken = self.owner_token\ninit(owner_token=load_owner_token(CONFIG))\n' +
    'pass\n'.repeat(14000)+'def check_pagination(): pass\n';
  const {root,git}=fixture(t,{'gateway.py':source,'test.py':'test body'});
  writeFileSync(join(root,'gateway.py'),'uncommitted');
  const {text,revision,truncated}=context(root,['gateway.py','test.py'],undefined,'Review check_pagination');
  assert.ok(text.length<=40000);
  assert.match(text,/\[excerpt .*check_pagination.*test body/s);
  assert.deepEqual(truncated.map(f=>f.file),['gateway.py']);
  assert.equal(readAnalysisFile(root,revision,'gateway.py'),source);
  assert.throws(()=>context(root,['link.py']),{code:'ATLAS_CONTEXT_FILE'});
  assert.throws(()=>context(root,['../gateway.py']),{code:'ATLAS_CONTEXT_PATH'});
  git('commit','--allow-empty','-qm','advance');
  assert.throws(()=>readAnalysisFile(root,revision,'gateway.py'),{code:'ATLAS_CONTEXT_REVISION'});
});

test('reject secrets outside the excerpt, quoted lookalikes, oversized and binary files',t=>{
  const {root}=fixture(t,{
    'gateway.py':'token = secrets.token_hex(32)\n'+'pass\n'.repeat(12000)+'owner_token="abcdefghijklmnopqrst"\n',
    'quoted.py':'token = "self.admin_token"',
    'suffix.py':'token = self.admin_token_extra',
    'large.txt':'x'.repeat(1024*1024+1),
    'binary.txt':Buffer.from([0xff])
  });
  for (const f of ['gateway.py','quoted.py','suffix.py'])
    assert.throws(()=>context(root,[f]),{code:'ATLAS_CONTEXT_SENSITIVE'});
  assert.throws(()=>context(root,['large.txt']),{code:'ATLAS_CONTEXT_SIZE'});
  assert.throws(()=>context(root,['binary.txt']),{code:'ATLAS_CONTEXT_TEXT'});
});

test('review material is opt-in and limited to complete, safe files at the requested revision',async t=>{
  const {readAnalysis}=await import('./review.mjs');
  const {root,git}=fixture(t,{'a.txt':'committed','long.txt':'x'.repeat(45000),'bad.txt':'text\u202etest'});
  const revision=git('rev-parse','HEAD').toString().trim();
  writeFileSync(join(root,'a.txt'),'dirty');
  const read=(file,limit)=>readAnalysis(root,[file],revision,'Compare',limit);
  assert.equal((await read('a.txt')).text,undefined);
  assert.equal((await read('a.txt',1)).text,undefined);
  assert.equal((await read('a.txt',40000)).text,'\n--- a.txt ---\ncommitted');
  assert.equal((await read('long.txt',40000)).text,undefined);
  assert.equal((await read('bad.txt',40000)).text,undefined);
  git('commit','--allow-empty','-qm','advance');
  await assert.rejects(read('a.txt',40000),{code:'ATLAS_CONTEXT_REVISION'});
});
