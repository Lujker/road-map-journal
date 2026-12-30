import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const repo = join(import.meta.dirname, '..');

test('shipped presets can be selected, edited and exported without local details', t => {
  if (process.platform !== 'linux' || Number(process.versions.node.split('.')[0]) < 24) return t.skip('Requires Linux and Node 24+');
  for (const role of ['assistant', 'employee', 'coordinator']) {
    const home = mkdtempSync(join(tmpdir(), 'atlas-presets-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const env = { HOME: home, PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
    const preset = join(repo, 'examples/observe/presets', role + '.json');
    const original = JSON.parse(readFileSync(preset, 'utf8'));
    assert.equal(original.role, role);
    const run = (args, input = '') => spawnSync(join(repo, 'atlas'), args, { cwd: home, env, input, encoding: 'utf8', timeout: 15000 });
    const edited = join(home, 'edited.json');
    writeFileSync(edited, JSON.stringify({ ...original, level: 'manual' }));
    const preview = run(['--preset', edited]);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).config.behavior.level, 'manual');
    const guide = run(['--guide', '--preset', preset], '\nда\n1\nPrivate goal\nда\n');
    assert.equal(guide.status, 0, guide.stderr);
    assert.match(guide.stderr, new RegExp('Шаблон Atlas · ' + role));
    assert.equal(JSON.parse(guide.stdout).config.behavior.level, 'manual');
    const exported = run(['--export-preset']);
    assert.equal(exported.status, 0, exported.stderr);
    const behavior = JSON.parse(exported.stdout);
    assert.deepEqual(behavior, { ...original, level: 'manual' });
    assert.ok(Object.keys(behavior).every(key => ['version', 'role', 'level', 'workHours', 'quietHours'].includes(key)));
    assert.doesNotMatch(exported.stdout, /Private goal|projects|grant|access|\//i);
  }
});

test('the launcher finds its own folder on a minimal PATH, even from another directory', t => {
  if (process.platform !== 'linux' || Number(process.versions.node.split('.')[0]) < 24) return t.skip('Requires Linux and Node 24+');
  const home = mkdtempSync(join(tmpdir(), 'atlas location '));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  const location = join(home, 'Atlas copy');
  symlinkSync(repo, location, 'dir');
  symlinkSync(process.execPath, join(home, 'node'));
  const env = { HOME:home, PATH:[home,location].join(':') };
  const preset = join(location, 'examples/observe/presets/assistant.json');
  for (const [command,args,cwd] of [[join(location,'atlas'),[],home],['atlas',[],home],['/bin/sh',['atlas'],repo]]) {
    const run = spawnSync(command,[...args,'--preset',preset],{cwd,env,encoding:'utf8',timeout:15000});
    assert.equal(run.status,0,run.stderr);
    assert.doesNotMatch(run.stderr,/not found/);
    assert.equal(JSON.parse(run.stdout).config.behavior.level,JSON.parse(readFileSync(preset,'utf8')).level);
  }
});
