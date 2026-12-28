import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./atlas-mcp.mjs', import.meta.url));
const npmFixture = `#!/bin/sh
sdk=node_modules/@modelcontextprotocol/sdk/dist/esm
mkdir -p "$sdk/server"
touch "$sdk/server/index.js" "$sdk/server/stdio.js" "$sdk/types.js"
printf '{"version":"1.32.2"}' > node_modules/@modelcontextprotocol/sdk/package.json
printf x >> "$HOME/npm-runs"
`;

test('browser reuses a compatible reader SDK without replacing other installations', t=>{
  if (process.platform !== 'linux') return t.skip('Atlas runs on Linux or WSL');
  const home=mkdtempSync(join(tmpdir(),'atlas-browser-test-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const root=join(home,'.local/share/atlas/browser');
  const reader=join(home,'.local/share/atlas-rmj-mcp');
  const npm=join(home,'npm');
  const sdk=(apply=false)=>spawnSync(process.execPath,['--input-type=module','-e',
    "import {browserSdk} from './atlas-mcp.mjs';console.log(browserSdk("+apply+"));"],
    {cwd:import.meta.dirname,encoding:'utf8',env:{HOME:home,PATH:home+':/usr/bin:/bin'}});
  assert.equal(sdk().status,1);
  assert(!existsSync(root));
  writeFileSync(npm,'#!/bin/sh\nexit 3\n',{mode:0o700});
  assert.equal(sdk(true).status,1);
  assert.deepEqual(readdirSync(root),[]);
  const dir=join(reader,'node_modules/@modelcontextprotocol/sdk');
  mkdirSync(join(dir,'dist/esm/server'),{recursive:true});
  for (const f of ['server/index.js','server/stdio.js','types.js']) writeFileSync(join(dir,'dist/esm',f),'');
  writeFileSync(join(dir,'package.json'),'{"version":"1.32.2"}');
  assert.equal(sdk(true).stdout.trim(),reader);
  assert.deepEqual(readdirSync(root),[]);
  writeFileSync(join(dir,'package.json'),'{"version":"0.0.0"}');
  assert.equal(sdk().status,1);
  writeFileSync(npm, npmFixture);
  assert.equal(sdk(true).stdout.trim(),root);
  assert.equal(sdk(true).stdout.trim(),root);
  assert.equal(readFileSync(join(home,'npm-runs'),'utf8'),'x');
  assert.equal(readFileSync(join(dir,'package.json'),'utf8'),'{"version":"0.0.0"}');
  const file=join(root,'node_modules/@modelcontextprotocol/sdk/package.json');
  writeFileSync(file,'{}');
  assert.equal(sdk(true).status,1);
  assert.equal(readFileSync(file,'utf8'),'{}');
  assert.equal(readFileSync(join(home,'npm-runs'),'utf8'),'x');
  assert(!existsSync(join(home,'.config')));
});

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
  writeFileSync(npm, npmFixture);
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
