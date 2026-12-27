import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { openJobs } from './jobs.mjs';
import { localControl } from './local-run.mjs';
import { sourcePairs } from './idle-initiative.mjs';

test('localGoal selects only an unambiguous explicitly scoped source for test directories', t=>{
  const root=mkdtempSync(join(tmpdir(),'atlas-pairs-'));
  const db=openJobs(join(root,'state'));
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const git=(...args)=>execFileSync('git',args,{cwd:root}).toString().trim();
  git('init','-q','-b','main');
  for (const dir of ['host','other','test','tests']) mkdirSync(join(root,dir));
  for (const file of ['host/api.mjs','other/api.mjs','test/api.test.mjs','tests/api.test.mjs'])
    writeFileSync(join(root,file),'// fixture');
  git('add','host/api.mjs','other/api.mjs','test/api.test.mjs','tests/api.test.mjs');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','initial');
  const config={workspace:root,directLaunch:true,fullAccess:true,reviewedProjects:new Set(['demo']),
    projects:{demo:{root,allowDevelop:true,allowEdits:true,trustedMerge:true,trustedBranch:'main'}}};
  const control=args=>localControl(db,config,'owner',args);
  control({action:'localResume'});
  const goal=files=>control({action:'localGoal',project:'demo',task:'Проверить API',files});
  assert.equal(goal().reason,'no_matching_tests');
  assert.equal(goal(['host/api.mjs','other/api.mjs']).reason,'no_matching_tests');
  assert.deepEqual(goal(['host/api.mjs','host/api.mjs']).items,['host/api.mjs']);
  const rows=db.prepare('SELECT args FROM local_work').all();
  assert.equal(rows.length,1);
  const spec=JSON.parse(rows[0].args);
  assert.deepEqual(spec.files,['host/api.mjs']);
  assert.ok(['test/api.test.mjs','tests/api.test.mjs'].includes(spec.tests[0]));
});

test('shared pairing keeps caller scopes, ordering and supported test names',()=>{
  const paths=['src/api.mjs','src/api.test.mjs','src/one.py','test/test_one.py','src/two.py','src/two_test.py','other/one.py'];
  assert.deepEqual([...sourcePairs(paths,[])],[['src/api.mjs','src/api.test.mjs'],['src/two.py','src/two_test.py']]);
  assert.deepEqual([...sourcePairs(paths,['src/one.py','src/one.py'])],[
    ['src/api.mjs','src/api.test.mjs'],['src/one.py','test/test_one.py'],['src/two.py','src/two_test.py']]);
  assert.deepEqual([...sourcePairs(paths,paths)],[['src/api.mjs','src/api.test.mjs'],['src/two.py','src/two_test.py']]);
});

test('nested test directories match only one explicit source in their own module',()=>{
  const paths=['packages/a/src/calc/fee.mjs','packages/b/src/calc/fee.mjs','packages/a/tests/calc/fee.test.mjs',
    'host/queue.js','host/__tests__/queue.test.js','pkg/tests/unit/test_jobs.py','pkg/lib/unit/jobs.py',
    'pkg/tests/unit/tools_test.py','pkg/src/unit/tools.py','pkg/unit/tools.py','pkg/tests/unit/test_unknown.py'];
  assert.deepEqual([...sourcePairs(paths,paths)],[
    ['packages/a/src/calc/fee.mjs','packages/a/tests/calc/fee.test.mjs'],
    ['host/queue.js','host/__tests__/queue.test.js'],
    ['pkg/lib/unit/jobs.py','pkg/tests/unit/test_jobs.py']]);
  assert.deepEqual([...sourcePairs(paths,['packages/b/src/calc/fee.mjs'])],[]);
  assert.deepEqual([...sourcePairs(paths,[])],[]);
  assert.deepEqual([...sourcePairs(paths,['pkg/unit/tools.py'])],[['pkg/unit/tools.py','pkg/tests/unit/tools_test.py']]);
});
