import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const skip = process.platform !== 'linux' || spawnSync('/usr/bin/systemctl', ['--user', 'show', '--property=Version'],
  { stdio: 'ignore', timeout: 2000 }).status !== 0;

test('isolated transient unit lifecycle', { skip }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rmj-unit-'));
  copyFileSync(new URL('./units.mjs', import.meta.url), join(dir, 'units.mjs'));
  writeFileSync(join(dir, 'worker.mjs'), 'setTimeout(() => {}, 600000);\n');
  const { unit } = await import(pathToFileURL(join(dir, 'units.mjs')));
  const id = randomBytes(16).toString('hex');
  const other = randomBytes(16).toString('hex');
  t.after(async () => { await unit('stop', id); await unit('stop', other); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(await unit('start', other), { state: 'running' });
  assert.deepEqual(await unit('start', '../bad'), { state: 'unknown' });
  assert.deepEqual(await unit('start', id.toUpperCase()), { state: 'unknown' });
  assert.deepEqual(await unit('status', id), { state: 'absent' });
  const property = (key,name) => execFileSync('/usr/bin/systemctl',['--user','show','rmj-atlas-'+key+'.service','-p',name,'--value'],{encoding:'utf8'}).trim();
  assert.equal(property(other,'Nice'),'5');
  assert.equal(property(other,'IOSchedulingClass'),'2');
  assert.equal(property(other,'IOSchedulingPriority'),'6');
  assert.deepEqual(await unit('start', id, undefined, true), { state: 'running' });
  assert.equal(property(id,'Nice'),'15');
  assert.equal(property(id,'IOSchedulingClass'),'3');
  assert.deepEqual(await unit('start', id), { state: 'running' });
  assert.deepEqual(await unit('pause', id), { state: 'paused' });
  assert.deepEqual(await unit('resume', id), { state: 'running' });
  assert.deepEqual(await unit('pause', id), { state: 'paused' });
  assert.deepEqual(await unit('stop', id), { state: 'ended' });
  assert.deepEqual(await unit('status', id), { state: 'absent' });
  assert.deepEqual(await unit('status', other), { state: 'running' });
});

test('refuses a foreign unit with the same name', { skip }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rmj-unit-'));
  copyFileSync(new URL('./units.mjs', import.meta.url), join(dir, 'units.mjs'));
  writeFileSync(join(dir, 'worker.mjs'), 'setTimeout(() => {}, 600000);\n');
  const { unit } = await import(pathToFileURL(join(dir, 'units.mjs')));
  const id = randomBytes(16).toString('hex');
  const name = `rmj-atlas-${id}.service`;
  execFileSync('/usr/bin/systemd-run', ['--user', '--collect', `--unit=${name}`, '--description=foreign',
    '--', process.execPath, join(dir, 'worker.mjs'), id]);
  t.after(() => {
    execFileSync('/usr/bin/systemctl', ['--user', 'stop', name]);
    rmSync(dir, { recursive: true, force: true });
  });
  for (const action of ['status', 'start', 'pause', 'resume', 'stop']) {
    assert.deepEqual(await unit(action, id), { state: 'unknown' });
  }
  assert.equal(execFileSync('/usr/bin/systemctl', ['--user', 'is-active', name], { encoding: 'utf8' }).trim(), 'active');
});

test('unavailable user bus yields unknown', async t => {
  // systemctl can use the private manager socket even with an invalid D-Bus address.
  // Hide both endpoints and check status before trying any mutating action.
  const dir = mkdtempSync(join(tmpdir(), 'rmj-no-bus-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { unit } = await import('./units.mjs');
  const previous = { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  try {
    process.env.XDG_RUNTIME_DIR = dir;
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=' + join(dir, 'bus');
    for (const action of ['status', 'start', 'pause', 'resume', 'stop']) {
      assert.deepEqual(await unit(action, randomBytes(16).toString('hex')), { state: 'unknown' });
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
