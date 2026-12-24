import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverProjects, sourceProject } from './projects.mjs';

test('discovery only grants local edit and development to new immediate repositories', t => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-discover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['demo','hidden/nested','.private','repo-backup','rmj-stage1-demo','staging',
    'managed','disabled','agent-workspace','excluded','mapped','main','private','constructor']) {
    mkdirSync(join(dir, name, '.git'), { recursive: true });
  }
  symlinkSync(join(dir, 'demo'), join(dir, 'alias'));
  mkdirSync(join(dir, 'linked'));
  symlinkSync(join(dir, 'demo/.git'), join(dir, 'linked/.git'));
  mkdirSync(join(dir, 'worktree'));
  writeFileSync(join(dir, 'worktree/.git'), 'gitdir: ../demo/.git');
  const projects = {
    managed: { root: join(dir, 'other'), mainRoot: join(dir, 'main'), rmjProfile: 'worker' },
    disabled: { root: join(dir, 'disabled'), allowEdits: false },
    aliasName: { root: join(dir, 'mapped') },
  };
  const config = { projects, projectDirectory: dir, workspace: join(dir, 'private'), excludedProjects: ['excluded'] };
  const result = discoverProjects(config);
  assert.deepEqual(result.projects, { ...projects, demo: { root: join(dir, 'demo'), allowEdits: true, allowDevelop: true } });
  assert.equal(Object.keys(projects).length, 3);
  assert.equal(result.directLaunch, undefined);
});

test('missing, unconfigured and relative directories leave explicit settings alone', () => {
  for (const projectDirectory of [undefined, '.', join(tmpdir(), 'atlas-absent-' + process.pid)]) {
    const config = { projects: {}, projectDirectory };
    assert.equal(discoverProjects(config), config);
  }
});

test('source development preserves explicit denials and managed assignments',()=>{
  const source={fullAccessSource:true,root:'/src'};
  assert.equal(sourceProject(source).allowDevelop,true);
  for (const p of [{...source,allowEdits:false},{...source,allowDevelop:false},{...source,rmjProfile:'worker'}, {root:'/src'}])
    assert.equal(sourceProject(p),p);
});
