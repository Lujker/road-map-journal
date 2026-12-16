import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

test('Hub fetch installs only the selected Git revision and never replaces an existing checkout', t => {
  if (process.platform !== 'linux') return t.skip('Linux or WSL');
  const home = mkdtempSync(join(tmpdir(), 'atlas-hub-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const src = join(home, 'repo'), dest = join(home, 'new hub'), marker = join(home, 'installed');
  const env = { HOME: home, PATH: [home, dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
  mkdirSync(join(src, 'scripts'), { recursive: true });
  writeFileSync(join(home, 'uv'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: src, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  for (const file of ['gateway.py', 'scripts/start-unix.sh', 'scripts/social-mcp-hub-bridge.mjs'])
    writeFileSync(join(src, file), 'fixture');
  const installer = join(src, 'scripts/install-unix.sh');
  writeFileSync(installer, '#!/bin/sh\necho pinned > "$HOME/installed"\n', { mode: 0o755 });
  git('add', '.');
  git('commit', '-qm', 'pinned');
  const sha = git('rev-parse', 'HEAD');
  writeFileSync(installer, '#!/bin/sh\nexit 1\n');
  git('commit', '-qam', 'later');
  const run = (revision, ...flags) => spawnSync(join(import.meta.dirname, '../atlas'),
    ['hub', dest, '--source', src, '--commit', revision, ...flags], { cwd: home, env, encoding: 'utf8', timeout: 15000 });
  assert.equal(run(sha).status, 0);
  assert.equal(run('a'.repeat(40), '--apply').status, 1);
  assert.ok(!existsSync(dest) && !existsSync(marker));
  const result = run(sha, '--apply');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(marker, 'utf8'), 'pinned\n');
  assert.equal(run(sha, '--apply').status, 1);
  writeFileSync(join(dest, 'scripts/install-unix.sh'), '#!/bin/sh\nexit 1\n');
  const retry = spawnSync(join(import.meta.dirname, '../atlas'), ['hub', dest, '--apply'], { env, encoding: 'utf8' });
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /uv --version.*without the source flags/);
});
