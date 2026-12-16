import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./atlas-mcp.mjs', import.meta.url));
test('preview, install, reuse, and conflicts preserve existing files', t => {
  if (process.platform !== 'linux') return t.skip('Atlas runs on Linux or WSL');
  const home = mkdtempSync(join(tmpdir(), 'atlas-mcp-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const configDir = join(home, '.config/road-map-journal/atlas');
  const bin = join(home, '.local/bin');
  mkdirSync(configDir, { recursive: true }); mkdirSync(bin, { recursive: true });
  mkdirSync(join(home, '.local/share'), { recursive: true });
  symlinkSync(fileURLToPath(new URL('.', import.meta.url)), join(home, '.local/share/road-map-journal'));
  writeFileSync(join(bin, 'roadctl'), 'placeholder');
  const npm = join(home, 'npm');
  writeFileSync(npm, `#!/bin/sh
sdk=node_modules/@modelcontextprotocol/sdk/dist/esm
mkdir -p "$sdk/server"
touch "$sdk/server/index.js" "$sdk/server/stdio.js" "$sdk/types.js"
printf '{"version":"1.32.2"}' > node_modules/@modelcontextprotocol/sdk/package.json
printf x >> "$HOME/npm-runs"
`);
  chmodSync(npm, 0o700);
  writeFileSync(join(configDir, 'local.json'), JSON.stringify({ workspace: home, projects: { demo: { root: home }, other: { root: home, allowWorkDetails: true } } }), { mode: 0o600 });
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { HOME: home, PATH: home + ':' + process.env.PATH } });
  const preview = run('--project', 'demo');
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).mode, 'preview');
  assert.equal(run('--project', 'missing', '--apply').status, 1);
  const working = readFileSync(npm);
  writeFileSync(npm, '#!/bin/sh\nexit 1\n');
  assert.equal(run('--project', 'demo', '--apply').status, 1);
  assert.deepEqual(readdirSync(join(home, '.local/share')), ['road-map-journal']);
  assert.equal(existsSync(join(bin, 'atlas-rmj-mcp')), false);
  writeFileSync(npm, working);
  const installed = run('--project', 'demo', '--apply');
  assert.equal(installed.status, 0, installed.stderr);
  const target = join(home, '.local/share/atlas-rmj-mcp');
  assert.deepEqual(JSON.parse(readFileSync(join(target, 'local.json'))).projects, { demo: { root: home, allowWorkDetails: true } });
  assert.equal(run('--project', 'demo', '--apply').status, 0);
  assert.equal(readFileSync(join(home, 'npm-runs'), 'utf8'), 'x');
  assert.equal(run('--project', 'other', '--apply').status, 1);
  const launcher = join(bin, 'atlas-rmj-mcp');
  rmSync(launcher);
  assert.equal(run('--project', 'demo', '--apply').status, 0);
  assert.equal(readFileSync(join(home, 'npm-runs'), 'utf8'), 'x');
  const entry = join(target, 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js');
  rmSync(entry);
  assert.match(run('--project', 'demo', '--apply').stderr, /SDK/);
  writeFileSync(entry, '');
  writeFileSync(launcher, 'foreign');
  assert.equal(run('--project', 'demo', '--apply').status, 1);
  assert.equal(readFileSync(launcher, 'utf8'), 'foreign');
});
