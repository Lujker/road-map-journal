import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {activate} from './atlas-update.mjs';
import {pushCommit,reviewedRange} from '../examples/observe/release.mjs';
import {openJobs} from '../examples/observe/jobs.mjs';

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'atlas-release-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('failed startup restores the old files, a successful deployment retains an explicit rollback',async t=>{
  const dir=fixture(t),a=join(dir,'a'),b=join(dir,'b');
  for(const path of [a,b]) {
    mkdirSync(path);
    writeFileSync(join(path,'index.mjs'),path);
    writeFileSync(join(path,'openclaw.plugin.json'),'{"version":"1"}');
    writeFileSync(join(path,'package.json'),JSON.stringify({version:'1',atlasRevision:path.at(-1).repeat(40),
      atlasSources:{'index.mjs':createHash('sha256').update(path).digest('hex')}}));
  }
  let state;
  const deploy=(ok,rollback=false)=>activate(a,b,{rollback},s=>state=s,()=>{},async rev=>ok||rev==='a'.repeat(40));
  await assert.rejects(deploy(false),/Readiness/);
  assert.equal(state.status,'recovered');
  assert.equal(readFileSync(join(a,'index.mjs'),'utf8'),a);
  await deploy(true);
  assert.equal(state.status,'healthy');
  assert.equal(readFileSync(join(a,'index.mjs'),'utf8'),b);
  await deploy(true,true);
  assert.equal(state.status,'rolled_back');
  assert.equal(readFileSync(join(a,'index.mjs'),'utf8'),a);
  writeFileSync(join(b,'index.mjs'),'corrupt');
  await assert.rejects(deploy(true),/mismatch/);
});
test('review proof covers all commits, push is fast-forward only',async t=>{
  const root=fixture(t),remote=join(root,'remote.git'),db=openJobs(join(root,'state'));
  t.after(()=>db.close());
  const git=(...args)=>execFileSync('/usr/bin/git',['-c','user.name=Atlas','-c','user.email=test@example.org',...args],{cwd:root}).toString().trim();
  git('init','-qb','main');git('init','--bare','-q',remote);
  const commit=()=>{git('commit','--allow-empty','-qm','fixture');return git('rev-parse','HEAD')};
  const base=commit(),head=commit(),tree=git('rev-parse','HEAD^{tree}');
  const p={root,trustedBranch:'main',trustedMerge:true};
  const proof=()=>reviewedRange(db,'o','demo',p,base,head);
  assert.equal(proof(),false);
  const edit={tree,root,branch:'main',commit:head,reviewer:'glm',verdict:'ok',tests:['a.test.mjs']};
  db.prepare("INSERT INTO jobs(id,owner,agent,state,project,revision,edit) VALUES('id','o','terra','merged','demo',?,?)").run(base,JSON.stringify(edit));
  db.exec("INSERT INTO direct_jobs(id,merge_allowed) VALUES('id',1)");
  assert.equal(proof(),true);
  const push=sha=>pushCommit(root,remote,sha,'refs/heads/main',{cwd:'/'},()=>{});
  await push(base);await push(head);await assert.rejects(push(base));
  assert.equal(git('--git-dir='+remote,'rev-parse','main'),head);
  assert.equal(reviewedRange(db,'o','demo',p,base,commit()),false);
});
