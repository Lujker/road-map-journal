import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { draft, getJob, openJobs } from './jobs.mjs';
import { work } from './worker.mjs';
import { trustedMerge } from './trusted-merge.mjs';

for (const target of ['agent','main']) test('trusted merge consumes one authorized independent review on '+target, {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'),
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'atlas-merge-'));
  const db = openJobs(join(root, '.jobs'));
  t.after(() => { db.close(); rmSync(root, { recursive:true, force:true }); });
  const git = (...args) => execFileSync('/usr/bin/git', ['-c','user.name=Test','-c','user.email=test@example.invalid',...args], {cwd:root}).toString().trim();
  git('init','-q','-b',target);
  writeFileSync(join(root,'note.md'), 'before\n');
  writeFileSync(join(root,'note.test.mjs'), "import {readFileSync} from 'node:fs'; if(readFileSync('note.md','utf8').trim()!=='after') throw Error();");
  git('add','note.md','note.test.mjs');
  git('commit','-qm','initial');
  const initial = git('rev-parse','HEAD');
  const project = {root, allowEdits:true, allowDevelop:true, trustedBranch:target};
  const cfg = {projects:{demo:project}, directLaunch:true};
  const {ref} = await draft(db,cfg,'owner',{project:'demo',mode:'develop',agent:'terra',task:'update',files:['note.md'],tests:['note.test.mjs']});
  const {id} = getJob(db,'owner',ref);
  db.exec('CREATE TABLE IF NOT EXISTS direct_jobs(id TEXT PRIMARY KEY, merge_allowed INTEGER)');
  db.prepare("UPDATE jobs SET state='starting' WHERE id=?").run(id);
  await work(db,id,cfg.projects,async agent => ({state:'completed',text: JSON.stringify(agent==='terra'
    ? {summary:'updated',edits:[{ file:'note.md',before:'before',after:'after'}]} : {approve:true,reason:'checked'})}),async () => true);
  assert.equal(getJob(db,'owner',ref).state,'review');
  const merge = (guard = () => {}, owner = 'owner') => trustedMerge(db,cfg,owner,ref,guard);
  assert.equal(await merge(), null);
  db.prepare('INSERT INTO direct_jobs(id,merge_allowed) VALUES(?,1)').run(id);
  assert.equal(await merge(), null);
  project.trustedMerge = true;
  assert.equal(await merge(undefined, 'other'), null);
  project.rmjProfile = 'managed';
  assert.equal(await merge(), null);
  delete project.rmjProfile;
  project.trustedBranch = 'other';
  assert.equal(await merge(), null);
  project.trustedBranch = target;
  if (target==='main') {
    assert.equal(await merge(),null);
    cfg.reviewedMain=true;
    assert.equal(await merge(),null);
    project.reviewedMain=true;
    db.exec("UPDATE direct_jobs SET merge_allowed=0; UPDATE jobs SET nonce='viewed', updated=1");
    const resume=()=>trustedMerge(db,cfg,'owner',ref,()=>{},true);
    assert.equal(await resume(),null);
    cfg.fullAccess=true;
    cfg.reviewedProjects=new Set(['demo']);
    db.exec('UPDATE direct_jobs SET local_only=1');
    assert.equal(await resume(),null);
    assert.equal(getJob(db,'owner',ref).state,'review');
    assert.equal(db.prepare('SELECT merge_allowed FROM direct_jobs').get().merge_allowed,0);
    assert.equal(git('rev-parse','HEAD'),initial);
    db.exec('UPDATE direct_jobs SET local_only=0');
    assert.match(await resume(),/Локальный коммит/);
    assert.equal(db.prepare('SELECT merge_allowed FROM direct_jobs').get().merge_allowed,1);
    assert.equal(getJob(db,'owner',ref).state,'merged');
    return;
  }
  git('switch','-q','-c','main');
  assert.match(await merge(), /заблокировано/);
  const review = getJob(db, 'owner', ref);
  const replaceEdit = edit => db.prepare('UPDATE jobs SET edit=? WHERE id=?').run(edit, id);
  const edit = JSON.parse(review.edit);
  project.trustedBranch = 'main';
  replaceEdit(JSON.stringify({...edit,branch:'main'}));
  assert.equal(await merge(), null);
  project.trustedBranch = 'agent';
  git('switch','-q','agent');
  for (const change of [{tests:undefined},{verdict:undefined},{reviewer:'terra'},{page:'preview.html'}]) {
    replaceEdit(JSON.stringify({...edit,...change}));
    assert.equal(await merge(), null);
  }
  replaceEdit(review.edit);
  await assert.rejects(merge(() => { throw Error('revoked'); }), /revoked/);
  assert.equal(await merge(() => db.exec('UPDATE direct_jobs SET merge_allowed=0')), null);
  assert.equal(git('rev-parse','HEAD'), initial);
  db.exec('UPDATE direct_jobs SET merge_allowed=1');
  assert.match(await merge(), /Локальный коммит/);
  assert.equal(git('rev-parse','HEAD^'), initial);
  assert.equal(await merge(), null);
});
