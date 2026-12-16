import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { wake } from './rmj.mjs';
import { routeSnapshot } from '../../scripts/roadctl/serve.mjs';

test('tool catalog payload is measured on demand against the full catalog', t => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const observe = join(dir, 'observe');
  cpSync(new URL('.', import.meta.url), observe, { recursive: true, filter: src => !src.endsWith('/local.json') });
  writeFileSync(join(observe, 'local.json'), JSON.stringify({ projects: { demo: { allowWorkDetails: true } }, allowJournal: true }));
  const sdk = join(dir, 'node_modules/@modelcontextprotocol/sdk');
  mkdirSync(join(sdk, 'server'), { recursive: true });
  writeFileSync(join(sdk, 'package.json'), JSON.stringify({ type: 'module', exports: { './server/index.js': './server/index.js', './server/stdio.js': './server/stdio.js', './types.js': './types.js' } }));
  writeFileSync(join(sdk, 'server/index.js'), `export class Server { setRequestHandler(schema, fn) { if (schema === 'list') this.list = fn; } async connect() { console.log(JSON.stringify(await this.list())); } }`);
  writeFileSync(join(sdk, 'server/stdio.js'), 'export class StdioServerTransport {}');
  writeFileSync(join(sdk, 'types.js'), `export const ListToolsRequestSchema = 'list', CallToolRequestSchema = 'call';`);
  const catalog = (...args) => {
    const result = spawnSync(process.execPath, [join(observe, 'server.mjs'), ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).tools;
  };
  const full = catalog(), onDemand = catalog('--tasks-only');
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  assert.deepEqual(onDemand.map(t => t.name), ['card', 'assignment']);
  assert.deepEqual(onDemand, full.filter(t => ['card', 'assignment'].includes(t.name)));
  assert.ok(bytes(onDemand) < bytes(full));
  t.diagnostic(`JSON tool array UTF-8 bytes: on-demand=${bytes(onDemand)}, full=${bytes(full)} (demo fixture)`);
});

test('idle and recovery wake route only actionable RMJ decisions', async t => {
  const config = { initiative: 'native', projects: { demo: {} } };
  let modelCalls = 0, turns = 0, pending = false;
  const action = { kind: 'TAKE', project: 'demo', id: 'W-1' };
  const route = { profile: {}, paused: () => false, describeRoutine: () => assert.fail(),
    describeService: () => ({}), supervise: () => { modelCalls++; pending = false; } };
  const run = async (_, project, args) => {
    assert.equal(project, null);
    assert.deepEqual(args, ['serve', '--once', '--json']);
    turns++;
    await routeSnapshot({ items: pending ? [action] : [], boardDirs: { demo: '/fixture' } }, route);
  };
  for (let i = 0; i < 5; i++) await wake(config, 'native', undefined, run);
  assert.equal(modelCalls, 0);
  pending = true;
  await wake(config, 'native', undefined, run);
  await wake(config, 'native', undefined, run);
  assert.equal(modelCalls, 1);
  t.diagnostic(`fixture: 5 idle turns=0 model calls; recovery and repeat=1 model call; ${turns} RMJ turns`);
});
