import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { mkdirSync,writeFileSync,mkdtempSync,rmSync,symlinkSync } from 'node:fs';
import { mandate, integrate } from './l4.mjs';
import { approvalHash } from '../../scripts/roadctl/approval-hash.mjs';

test('private owner approval, RMJ rule and one L4 integration in temporary HOME',async t=>{
  const home=mkdtempSync(join(tmpdir(),'l4-owner-'));
  const prev=process.env.HOME;
  t.after(()=>{process.env.HOME=prev;rmSync(home,{recursive:true,force:true});});
  process.env.HOME=home;
  const scripts=fileURLToPath(new URL('../../scripts',import.meta.url));
  const board=join(home,'projects/demo/board'),mainRoot=join(home,'main'),root=join(home,'agent');
  const config={workspace:home,projects:{demo:{rmjProfile:'worker',root,mainRoot}}};
  const bin=join(home,'.local/bin/roadctl');
  for(const dir of [join(board,'cards'),mainRoot,join(home,'.local/bin'),join(home,'.local/share')])
    mkdirSync(dir,{recursive:true});
  symlinkSync(scripts,join(home,'.local/share/road-map-journal'));
  writeFileSync(bin,'#!/bin/sh\nexec "$ROADCTL_NODE" "'+join(scripts,'roadctl.mjs')+'" "$@"\n',{mode:0o700});
  const git=(cwd,...args)=>execFileSync('git',args,{cwd,stdio:'pipe',encoding:'utf8'}).trim();
  git(mainRoot,'init','-qb','main');
  git(mainRoot,'config','user.name','test');
  git(mainRoot,'config','user.email','test@example.invalid');
  git(mainRoot,'commit','--allow-empty','-qm','base');
  git(mainRoot,'worktree','add','-qb','agent',root);
  writeFileSync(join(root,'note'),'done');
  git(root,'add','note');git(root,'commit','-qm','change');
  writeFileSync(join(board,'config.json'),JSON.stringify({board_version:1,requires:'0.16.0',close_reviewed:true,autonomy:{enabled:true}}));
  const raw='---\nmandate: 1\nlevel: L4\nkinds: fix\nmax_size: M\nmerge: main\nbudget: cards_per_day=2, runs_per_week=5\n---\n\n## Goals\n- G1 (priority 1): Demo\n';
  const file=join(board,'mandate.md');
  writeFileSync(file,raw);
  const hash=approvalHash(raw);
  const guard=()=>{};
  assert.match(await mandate(config,'demo',guard),/unapproved/);
  await assert.rejects(mandate(config,'demo',guard,hash+'1'));
  assert.match(await mandate(config,'demo',guard,hash),/approved/);
  const card=join(board,'cards/A.md');
  const text='---\nid: A\ntitle: Demo\nkind: fix\nsize: S\ngoal: G1\nstatus: review\nby_mandate: '+hash+'\n---\n\n## Acceptance\n- [x] a1: ok\n\n## Evidence\n- a1: checked\n';
  writeFileSync(card,text);
  const registry=join(home,'registry.json');
  writeFileSync(registry,JSON.stringify({providers:{p:{models:{alpha:[],beta:[]}}}}));
  const accept=(...args)=>execFileSync(process.execPath,[join(scripts,'roadctl.mjs'),'accept','A','--rule','--as','reviewer','--board',board,'--repo',root,...args],
    {cwd:root,encoding:'utf8',env:{HOME:home,PATH:process.env.PATH,ROADCTL_REGISTRY:registry}});
  const basis=JSON.parse(accept('--snapshot'));
  const proof={tests:{command:'test',result:'pass',...basis},worker:{agent:'a',model:'alpha',run:'one',source:'test'},
    review:{agent:'b',model:'beta',run:'two',source:'test',result:'pass',blockers:[],...basis}};
  writeFileSync(card,text+'\n## Rule Evidence\n'+JSON.stringify(proof)+'\n');
  await assert.rejects(integrate(config,'demo','A',guard));
  accept();
  await assert.rejects(integrate(config,'demo','A',()=>{throw Error('revoked');}),/revoked/);
  assert.equal(await integrate(config,'demo','A',guard),basis.revision);
  writeFileSync(file,raw);
  await assert.rejects(integrate(config,'demo','A',guard),/No current/);
});
