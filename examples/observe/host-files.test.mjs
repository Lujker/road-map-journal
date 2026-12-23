import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';

test('exchange is confined, bounded, and never overwrites or follows links',async t=>{
  const {exchange}=await import('./host-files.mjs');
  const {mkdirSync,symlinkSync,linkSync}=await import('node:fs');
  const dir=mkdtempSync('/tmp/exchange-check-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const roots={linux:join(dir,'a'),windows:join(dir,'b')};
  mkdirSync(roots.linux);mkdirSync(roots.windows);
  const call=(op,target,extra)=>exchange(op,{target,...extra},roots);
  const content='Проверка 123';
  await call('fileCreate','linux/пример.txt',{content});
  await call('fileCopy','linux/пример.txt',{destination:'windows/readme.md'});
  assert.equal((await call('fileRead','windows/readme.md')).untrustedText,content);
  assert.deepEqual((await call('fileList','linux')).names,['пример.txt']);
  await assert.rejects(call('fileCreate','linux/пример.txt',{content:'replacement'}));
  symlinkSync(join(roots.linux,'пример.txt'),join(roots.windows,'link.txt'));
  await assert.rejects(call('fileRead','windows/link.txt'));
  linkSync(join(roots.linux,'пример.txt'),join(roots.windows,'hard.txt'));
  await assert.rejects(call('fileRead','windows/hard.txt'));
  for(const name of ['../test.txt','a.exe','a.txt:code','COM1.txt','secret.md','a\\b.md'])
    await assert.rejects(call('fileCreate','windows/'+name,{content}));
  await assert.rejects(call('fileCreate','linux/large.txt',{content:'x'.repeat(16385)}));
});
