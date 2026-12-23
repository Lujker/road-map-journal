import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardRead } from './board-read.mjs';

test('linked board notes are paginated and traversal, links and secrets rejected', t => {
  const workspace=mkdtempSync(join(tmpdir(),'atlas-board-'));
  t.after(()=>rmSync(workspace,{recursive:true,force:true}));
  const board=join(workspace,'projects','demo','board');
  mkdirSync(join(board,'cards'),{recursive:true}); mkdirSync(join(board,'notes'));
  writeFileSync(join(board,'cards','P7.4-test.md'),'[note](../notes/plan.md)');
  writeFileSync(join(board,'notes','plan.md'),'x'.repeat(7000));
  const cfg={workspace,projects:{demo:{rmjProfile:'worker'}}}, guard=()=>{};
  const args={project:'demo',card:'P7.4',note:'plan.md'};
  assert.equal(boardRead(cfg,args,guard).nextOffset,6000);
  assert.equal(boardRead(cfg,{...args,offset:6000},guard).text.length,1000);
  assert.throws(()=>boardRead(cfg,{...args,note:'../plan.md'},guard));
  assert.throws(()=>boardRead(cfg,{...args,note:'other.md'},guard));
  symlinkSync(join(board,'notes','plan.md'),join(board,'notes','link.md'));
  writeFileSync(join(board,'cards','P7.4-test.md'),'[note](../notes/link.md)');
  assert.throws(()=>boardRead(cfg,{...args,note:'link.md'},guard));
  writeFileSync(join(board,'cards','P7.4-test.md'),'token = "abcdefghijklmnopqrst"');
  assert.throws(()=>boardRead(cfg,{project:'demo',card:'P7.4'},guard));
});
