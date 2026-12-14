import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportProfile, importProfile } from './profile.mjs';

const fixture = t => {
  const dir = mkdtempSync(join(tmpdir(), 'profile-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'workspace'), { mode: 0o700 });
  return dir;
};

test('exports only allowed files and imports into a new private workspace', t => {
  const dir = fixture(t), root = join(dir, 'workspace'), archive = join(dir, 'profile.json'), target = join(dir, 'new');
  writeFileSync(join(root, 'USER.md'), 'synthetic user\n');
  writeFileSync(join(root, 'session.log'), 'not exported');
  const result = exportProfile(root, archive);
  assert.deepEqual(result.files, ['USER.md']);
  assert.equal(statSync(archive).mode & 0o777, 0o600);
  assert.throws(() => exportProfile(root, archive));
  assert.throws(() => importProfile(archive, target, '0'.repeat(64)));
  importProfile(archive, target, result.digest);
  assert.equal(statSync(target).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(target, 'USER.md'), 'utf8'), 'synthetic user\n');
  assert.throws(() => importProfile(archive, target, result.digest));
});

test('rejects links, secrets, invalid UTF-8, large files and unsafe parent', t => {
  const dir = fixture(t), root = join(dir, 'workspace'), file = join(root, 'USER.md'), archive = join(dir, 'profile.json');
  writeFileSync(join(dir, 'other'), 'synthetic');
  symlinkSync(join(dir, 'other'), file);
  assert.throws(() => exportProfile(root, archive));
  rmSync(file); linkSync(join(dir, 'other'), file);
  assert.throws(() => exportProfile(root, archive));
  rmSync(file); writeFileSync(file, 'token=abcdefghijklmnop');
  assert.throws(() => exportProfile(root, archive));
  writeFileSync(file, Buffer.from([255]));
  assert.throws(() => exportProfile(root, archive));
  writeFileSync(file, Buffer.alloc(49153, 65));
  assert.throws(() => exportProfile(root, archive));
  writeFileSync(file, 'synthetic'); chmodSync(dir, 0o755);
  assert.throws(() => exportProfile(root, archive));
});

test('rejects untrusted archive contents even with matching digest', t => {
  const dir = fixture(t), archive = join(dir, 'profile.json');
  for (const profile of [{version: 2, files: {}}, {version: 1, files: {'../bad': 'x'}}, {version: 1, files: {'USER.md': 'token=abcdefghijklmnop'}}]) {
    const bytes = Buffer.from(JSON.stringify(profile));
    writeFileSync(archive, bytes);
    assert.throws(() => importProfile(archive, join(dir, 'new'), createHash('sha256').update(bytes).digest('hex')));
  }
});
