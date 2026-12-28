#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { projectBinding, roadctlPlan } from './atlas-onboarding.mjs';

const home = homedir();
const target = join(home, '.local/share/atlas-rmj-mcp');
const launcher = join(home, '.local/bin/atlas-rmj-mcp');
const source = new URL('../examples/observe/', import.meta.url);
const files = ['server.mjs', 'observe.mjs', 'portfolio.mjs', 'host.mjs', 't3.mjs', 'git.mjs'];
export const managedMcpFiles = [...files, 'local.json', 'package.json', 'package-lock.json', 'node_modules'];
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const script = `#!/bin/sh\nexport HOME=${quote(home)}\nexec ${quote(process.execPath)} ${quote(join(target, 'server.mjs'))} --tasks-only\n`;
const json = value => JSON.stringify(value, null, 2) + '\n';
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const sameFile = (path, data, mode) => {
  const s = stat(path);
  return s?.isFile() && s.nlink === 1 && s.uid === process.getuid() && (s.mode & 0o777) === mode && readFileSync(path, 'utf8') === data;
};

const version = '1.32.2';
function checkSdk(dir) {
  const root = join(dir, 'node_modules/@modelcontextprotocol/sdk');
  let sdk;
  try { sdk = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')); } catch {}
  if (sdk?.version !== version || ['server/index.js', 'server/stdio.js', 'types.js'].some(file => !stat(join(root, 'dist/esm', file))?.isFile()))
    throw Error('MCP SDK is missing or differs.');
}

const sdkPackage = (standalone=false) => json({ private: true, ...(standalone && { atlasStandalone: true }), dependencies: { '@modelcontextprotocol/sdk': version } });

// Install either the board reader or just its transport. Never merge a tree
// into an existing installation. A failed stage leaves other clients intact.
function installSdk(dir, contents, modulesOnly=false) {
  const stage = mkdtempSync(join(dirname(dir), '.atlas-rmj-mcp-'));
  try {
    chmodSync(stage, 0o700);
    for (const [file, data] of Object.entries(contents)) writeFileSync(join(stage, file), data, { mode: 0o600, flag: 'wx' });
    try { execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: stage, stdio: 'ignore', timeout: 180000 }); }
    catch { throw Error('MCP installation failed. Check npm and registry access.'); }
    checkSdk(stage);
    const from = modulesOnly ? join(stage, 'node_modules') : stage;
    execFileSync('mv', ['-T', '--no-clobber', from, dir]);
    if (stat(from)) throw Error('MCP installation appeared concurrently: ' + dir);
  } finally { if (stat(stage)) rmSync(stage, { recursive: true, force: true }); }
}

// Standalone browser and reader may share the same SDK, never a project or a profile.
export function browserSdk(install=false) {
  const root=join(home,'.local/share/atlas/browser');
  const modules=join(root,'node_modules');
  if (!stat(modules)) {
    if (stat(join(target,'node_modules/@modelcontextprotocol/sdk'))) {
      try {
        checkSdk(target);
        return target;
      } catch (error) {
        if (!install) throw error;
        // A different reader version must not block a standalone install.
      }
    }
    if (!install) throw Error('MCP SDK is missing.');
    mkdirSync(root,{recursive:true,mode:0o700});
    installSdk(modules,{'package.json':sdkPackage()},true);
  }
  checkSdk(root);
  return root;
}

function selected(name) {
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(name)) throw Error('Usage: ./atlas mcp --project NAME [--apply]');
  const path = join(home, '.config/road-map-journal/atlas/local.json');
  const settings = stat(path);
  if (!settings?.isFile() || settings.uid !== process.getuid() || (settings.mode & 0o077) || settings.nlink !== 1)
    throw Error('Expected a private Atlas local.json. Run ./atlas doctor.');
  let input;
  try { input = JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw Error('Check Atlas local.json or run ./atlas first.'); }
  const project = Object.hasOwn(input.projects ?? {}, name) && input.projects[name];
  if (!project || !isAbsolute(input.workspace ?? '') || !isAbsolute(project.root ?? '')) throw Error('Selected project or workspace is invalid in Atlas local.json');
  return { workspace: input.workspace, root: project.root, project: name };
}

function installation({ workspace, root, project: name }, standalone, upgrade) {
  const config = json({ workspace, projects: { [name]: { root, allowWorkDetails: true } } });
  const contents = Object.fromEntries(files.map(file => [file, readFileSync(new URL(file, source), 'utf8')]));
  contents['local.json'] = config;
  contents['package.json'] = sdkPackage(standalone);
  const existing = stat(target);
  if (existing) {
    if (!existing.isDirectory() || existing.uid !== process.getuid() || (existing.mode & 0o777) !== 0o700 ||
        Object.entries(contents).some(([file, data]) => !sameFile(join(target, file), data, 0o600) &&
          !(files.includes(file) && upgrade?.(join(target, file), data, file))))
      throw Error('Existing MCP installation differs or is incomplete: ' + target);
    checkSdk(target);
  }
  if (stat(launcher) && !sameFile(launcher, script, 0o700)) throw Error('Existing MCP launcher differs: ' + launcher);
  return { contents, existing };
}

export function inspectMcp(upgrade) {
  if (!stat(target) && !stat(launcher)) return false;
  const config = JSON.parse(readFileSync(join(target, 'local.json'), 'utf8'));
  const [name] = Object.keys(config.projects);
  const standalone = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).atlasStandalone === true;
  installation(standalone ? projectBinding(config.projects[name].root) : selected(name), standalone, upgrade);
  if (!stat(launcher)) throw Error('Missing MCP launcher.');
  return true;
}

function main() {
  const { values } = parseArgs({ options: { project: { type: 'string' }, root: { type: 'string' }, apply: { type: 'boolean' } } });
  if (!!values.root === !!values.project) throw Error('Usage: ./atlas mcp (--root DIR | --project NAME) [--apply]');
  const standalone = !!values.root;
  const binding = standalone ? projectBinding(values.root) : selected(values.project);
  const name = binding.project;
  if (standalone) {
    const { roadctl, launcher } = roadctlPlan();
    if (roadctl !== 'reuse' || launcher !== 'reuse')
      throw Error('Check ./atlas tools and install roadctl with ./atlas tools --apply first.');
  }
  const { contents, existing } = installation(binding, standalone);
  for (const path of [join(home, '.local/share/road-map-journal/roadctl.mjs'), join(home, '.local/share/road-map-journal/roadctl/owner-questions-data.mjs'), join(home, '.local/bin/roadctl')]) {
    if (!existsSync(path)) throw Error('Required installed roadctl is missing: ' + path);
  }
  if (values.apply) {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(launcher), { recursive: true, mode: 0o700 });
    if (!existing) installSdk(target, contents);
    if (!stat(launcher)) writeFileSync(launcher, script, { mode: 0o700, flag: 'wx' });
  }
  return { mode: values.apply ? 'prepared' : 'preview', project: name, root: binding.root, standalone, directory: target, launcher,
    installation: existing ? 'reuse' : 'install', tools: ['card', 'assignment'], next: 'Preview ./atlas connect HOST for the desired client.' };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { console.log(json(main())); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
