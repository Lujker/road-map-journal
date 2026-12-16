#!/usr/bin/env node
// Prepare one private installation. Only the owner activates the chosen trigger.
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { findBoard } from './roadctl.mjs';
import { launcherTarget } from './roadctl/doctor-checks.mjs';
import { readConductor } from './roadctl/launch.mjs';
import { syncLauncher, syncRoadctl } from './update-installed.mjs';
import { executable } from '../examples/observe/host.mjs';
import { checkService, valid } from '../examples/observe/rmj.mjs';

const roles = {
  assistant: 'Help on request. Suggest a useful next step and use the host for reminders.',
  employee: 'Follow the agreed recurring duties. Report exceptions and ask before expanding scope.',
  coordinator: 'Use RMJ to check project status, advance authorized work and surface owner decisions.',
};
const usage = 'node scripts/setup-atlas.mjs [assistant|employee|coordinator] [--root DIR ...] [--host openclaw|cli] [--machine NAME] [--apply]';
const home = homedir();
const directory = join(home, '.config/road-map-journal/atlas');
const json = obj => JSON.stringify(obj, null, 2) + '\n';
const example = file => readFileSync(new URL('../examples/' + file, import.meta.url), 'utf8');

function projectConfig(roots, source, role, machine) {
  const config = { projects: Object.create(null) };
  for (const path of roots) {
    const root = realpathSync(path);
    if (!statSync(root).isDirectory()) throw Error('Expected a project directory');
    const board = findBoard(root);
    if (!board) throw Error('No RMJ board for ' + root + '. Check roadctl where or omit --root for assistant.');
    const project = basename(dirname(board));
    const workspace = dirname(dirname(dirname(board)));
    if (!valid(project) || join(workspace, 'projects', project, 'board') !== realpathSync(board) ||
        (config.workspace && workspace !== config.workspace) || Object.hasOwn(config.projects, project))
      throw Error('Choose distinct projects in one central RMJ workspace');
    config.workspace = workspace;
    config.projects[project] = { root };
    if (role === 'employee') config.projects[project].wake = source;
  }
  if (role === 'employee') {
    config.machine = machine ?? hostname();
    if (!valid(config.machine)) throw Error('Invalid routine environment, set --machine');
  }
  if (role === 'coordinator') {
    const setup = readConductor({ HOME: home, PATH: process.env.PATH });
    if (setup.state !== 'ok') throw Error(setup.reason + '. Configure the RMJ conductor first.');
    const { service, profiles } = setup.conductor;
    checkService(config, service);
    if (!service.profile || !Object.hasOwn(profiles ?? {}, service.profile)) throw Error('Set a valid service.profile in conductor.json');
    config.initiative = source;
  }
  return config;
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    host: { type: 'string' }, root: { type: 'string', multiple: true }, machine: { type: 'string' },
    apply: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  const role = positionals[0] ?? 'assistant';
  if (positionals.length > 1 || !Object.hasOwn(roles, role) || (role !== 'employee' && values.machine !== undefined) ||
      (values.host !== undefined && !['openclaw', 'cli'].includes(values.host))) throw Error(usage);
  if (process.platform !== 'linux' || Number(process.versions.node.split('.')[0]) < 24) throw Error('Requires Linux or WSL and Node 24+');
  const dirs = [join(home, '.local/bin'), ...(process.env.PATH ?? '').split(':').filter(isAbsolute)];
  const available = ['openclaw', 'codex', 'dsh', 'systemctl'].filter(name => executable(name, dirs));
  const host = values.host ?? (available.includes('openclaw') ? 'openclaw' : 'cli');
  const source = role === 'assistant' ? 'off' : host === 'openclaw' ? 'native' : 'timer';
  if (source === 'native' && !available.includes('openclaw')) throw Error('OpenClaw not found. Check PATH or choose --host cli.');
  const roots = values.root ?? (role === 'assistant' ? [] : [process.cwd()]);
  const config = projectConfig(roots, source, role, values.machine);
  const files = { 'local.json': json(config), 'profile.md': '# Atlas · ' + role + ' · v1\n\n' + roles[role] + '\n' };
  let next = 'Use the short profile in your host if desired. Run roadctl where in a project.';
  if (source === 'native') {
    files['index.mjs'] = example('observe/rmj.mjs');
    files['openclaw.plugin.json'] = json({ id: 'atlas-wake', name: 'Atlas wake', activation: { onStartup: true },
      configSchema: { type: 'object', properties: {}, additionalProperties: false } });
    next = 'After checking existing schedules, allow atlas-wake and add ' + directory + '/index.mjs to OpenClaw plugins.load.paths. Restart the host.';
  }
  if (source === 'timer') {
    if (/["\\$%\r\n]/.test(process.execPath)) throw Error('Use a plain absolute Node path for systemd');
    files['rmj.mjs'] = example('observe/rmj.mjs');
    files['rmj-routines.timer'] = example('scheduler/rmj-routines.timer');
    files['rmj-routines.service'] = '[Unit]\nDescription=Atlas scheduled RMJ check\n\n[Service]\nType=oneshot\nUMask=0077\n' +
      'ExecStart="' + process.execPath + '" "%h/.config/road-map-journal/atlas/rmj.mjs"\n';
    next = 'Check existing timers before linking the prepared user units. Without systemd, schedule the same Node command once a minute.';
  }

  const unitDir = join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd/user');
  const existingTimers = ['rmj-routines.timer', 'roadctl-conductor.timer'].filter(name => existsSync(join(unitDir, name)));
  if (source !== 'off' && existingTimers.length)
    next = 'Existing unit files found (activity unknown). Reconcile or stop old triggers before activating Atlas. ' + next;

  const helper = join(home, '.local/share/road-map-journal/roadctl.mjs');
  const launcher = syncLauncher(home, helper, { apply: false });
  if (launcher.action !== 'install' && launcherTarget(launcher.file, home) !== helper) throw Error('Existing roadctl launcher differs. Review scripts/update-installed.mjs --roadctl.');
  const install = !existsSync(helper);
  if (install && ['roadctl', 'installed.json'].some(file => lstatSync(join(dirname(helper), file), { throwIfNoEntry: false })))
    throw Error('Partial roadctl installation. Review scripts/update-installed.mjs --roadctl.');
  if (!install) accessSync(helper, constants.R_OK);
  if (launcher.action !== 'install') accessSync(launcher.file, constants.X_OK);
  const existing = lstatSync(directory, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || Object.entries(files).some(([file, data]) => {
    const path = join(directory, file);
    return !lstatSync(path, { throwIfNoEntry: false })?.isFile() || readFileSync(path, 'utf8') !== data;
  }))) throw Error('Existing Atlas setup differs. Review ' + directory + ' before changing it. No files replaced.');
  if (values.apply) {
    if (install) syncRoadctl(home, join(import.meta.dirname, 'roadctl.mjs'));
    if (launcher.action === 'install') syncLauncher(home, helper);
    if (!existing) {
      mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
      mkdirSync(directory, { mode: 0o700 });
      for (const [file, data] of Object.entries(files)) writeFileSync(join(directory, file), data, { flag: 'wx', mode: 0o600 });
    }
  }
  console.log(json({ mode: values.apply ? 'prepared' : 'preview', role, host, source, available, existingTimers, directory,
    roadctl: install ? 'install' : 'reuse', launcher: launcher.action === 'install' ? 'install' : 'reuse', hint: launcher.hint,
    config, files: Object.keys(files), next }));
}

try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
