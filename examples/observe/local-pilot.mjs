import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

if (process.argv.length !== 3 || process.argv[2] !== '--live') throw Error('Explicit --live required');

const { openJobs } = await import('./jobs.mjs');
const { localControl, localTick } = await import('./local-run.mjs');
const { work } = await import('./worker.mjs');
const root = mkdtempSync(join(tmpdir(), 'atlas-local-pilot-'));
let db;
try {
  const git = (...args) => execFileSync('git', args, { cwd: root }).toString().trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(root, 'one.mjs'), 'export const double = n => n;\n');
  writeFileSync(join(root, 'one.test.mjs'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { double } from './one.mjs';\ntest('double', () => assert.equal(double(3), 6));\n");
  git('add', 'one.mjs', 'one.test.mjs');
  git('-c', 'user.name=Pilot', '-c', 'user.email=pilot@example.invalid', 'commit', '-qm', 'initial');
  const head = git('rev-parse', 'HEAD');
  db = openJobs(join(root, 'state'));
  const config = { workspace: root, directLaunch: true, fullAccess: true, reviewedProjects: new Set(['demo']),
    projects: { demo: { root, allowDevelop: true, allowEdits: true, trustedMerge: true, trustedBranch: 'main' } } };
  const control = args => localControl(db, config, 'owner', args);
  const reports = [];
  const manage = async (op, id, guard) => {
    assert.equal(op, 'start');
    guard?.();
    await work(db, id, config.projects);
    return { state: 'running' };
  };
  const tick = () => localTick(db, config, 'owner', () => {}, async text => reports.push(text), { manage });
  control({ action: 'localResume' });
  assert.deepEqual(control({ action: 'localGoal', project: 'demo', task: 'Проверь корректность вычислений относительно контрактов тестов' }).items, ['one.mjs']);
  await tick();
  await tick();
  await tick();
  console.log(JSON.stringify(db.prepare('SELECT phase,reason,tries,delivery,state,substr(result,1,160) AS detail FROM local_work LEFT JOIN jobs ON job=jobs.id').get()));
  const job = db.prepare('SELECT state,edit FROM jobs').get();
  assert.equal(job?.state, 'review', `Pilot did not reach review: ${job?.state ?? 'no job'}`);
  assert.ok(JSON.parse(job.edit).verdict);
  assert.equal(db.prepare('SELECT merge_allowed FROM direct_jobs').get().merge_allowed, 0);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(reports.length, 1);
  console.log(reports[0]);
} finally {
  db?.close();
  rmSync(root, { recursive: true, force: true });
}
