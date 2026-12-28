// Inspect local files only. A healthy installation says nothing about a live login or scheduler.
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { inspectMcp } from './atlas-mcp.mjs';
import { parseHours } from './roadctl.mjs';
import { fingerprint, readInstalledJson } from './roadctl/fingerprint.mjs';
import { launcherTarget } from './roadctl/doctor-checks.mjs';
import { launcherContent, syncRoadctl } from './update-installed.mjs';
import { preparedReader } from './atlas-onboarding.mjs';
import { validateBehavior } from '../examples/observe/rmj.mjs';

const stat = path => lstatSync(path, { throwIfNoEntry: false });
const text = path => readFileSync(path, 'utf8');
const privateFile = path => {
  const s = stat(path);
  return s?.isFile() && s.size && s.uid === process.getuid() && !(s.mode & 0o077) && s.nlink === 1;
};

export function inspectAtlas(options) {
  const { home, directory, available, projectConfig, triggerFiles, apply, upgrade } = options;
  const problems = [], warnings = [], pending = [];
  let source, tasksProject, tasksLocal;
  const add = (path, data, mode = 0o600) => {
    if (stat(path) || !stat(dirname(path))?.isDirectory() || realpathSync(dirname(path)) !== dirname(path)) problems.push('Check ' + relative(home, path));
    else pending.push({ path, data, mode });
  };
  const dir = stat(directory);
  const profile = !!dir;
  if (!profile && !stat(join(home, '.local/share/road-map-journal/installed.json')))
    return { ok: false, profile, problems: ['Atlas is not installed. Run ./atlas or ./atlas tools.'], missing: [] };
  if (dir && (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) || realpathSync(directory) !== directory))
    return { ok: false, problems: ['Expected a private Atlas directory.'], missing: [] };
  if (!profile) source = 'off';
  else {
    const local = join(directory, 'local.json');
    if (!privateFile(join(directory, 'profile.md'))) problems.push('Check profile.md and its permissions. Restore personal settings from backup.');
    try {
      if (!privateFile(local)) throw Error();
      const config = JSON.parse(text(local));
      const { role, level } = validateBehavior(config.behavior, parseHours);
      const entries = Object.entries(config.projects);
      const scheduled = level === 'authorized';
      source = !scheduled ? 'off' : role === 'coordinator' ? config.initiative : entries[0]?.[1].wake;
      if (typeof config.projects !== 'object' || Array.isArray(config.projects) || (scheduled && (!entries.length || !['native', 'timer', 'hermes'].includes(source))) ||
          config.initiative !== (scheduled && role === 'coordinator' ? source : undefined) ||
          entries.some(([, p]) => p.wake !== (scheduled && role === 'employee' ? source : undefined))) throw Error();
      const expected = projectConfig(entries.map(([, p]) => p.root), source, role, config.machine, undefined, warnings);
      if (config.workspace !== expected.workspace || entries.some(([name, p]) => expected.projects[name]?.root !== p.root) ||
          (scheduled && role === 'employee' && expected.machine !== config.machine)) throw Error();
      tasksProject = config.tasksProject;
      tasksLocal = config.tasksLocal;
      if (tasksLocal !== undefined && (tasksLocal !== true || !tasksProject || source === 'native')) throw Error();
      if (tasksProject !== undefined && (role !== 'employee' || (!tasksLocal && !['off', 'native'].includes(source)) ||
          typeof tasksProject !== 'string' || !Object.hasOwn(config.projects, tasksProject))) throw Error();
      const host = tasksProject && !tasksLocal ? 'openclaw' : { native: 'openclaw', hermes: 'hermes' }[source];
      if (host && !available.includes(host)) problems.push('Missing host: ' + host);
      const { files } = triggerFiles(source, tasksProject && !tasksLocal);
      for (const file of ['openclaw.plugin.json', 'atlas-rmj.sh', 'rmj-routines.timer']) {
        if (!Object.hasOwn(files, file) && stat(join(directory, file))) problems.push('Review another wake source: ' + file);
      }
      for (const [file, data] of Object.entries(files)) {
        const path = join(directory, file);
        if (!stat(path)) add(path, data);
        else if (!privateFile(path) || (text(path) !== data && !upgrade?.(path, data, file === 'index.mjs' ? 'rmj.mjs' : file))) problems.push('Review modified trigger file: ' + file);
      }
    } catch {
      source = undefined;
      problems.push('Check local.json, project mappings, scheduler and conductor settings.');
    }
  }

  const lib = join(home, '.local/share/road-map-journal');
  const helper = join(lib, 'roadctl.mjs');
  const launcher = join(home, '.local/bin/roadctl');
  const record = readInstalledJson(lib);
  const current = fingerprint(lib);
  if (!record?.sha) problems.push('Missing roadctl installation record. Review scripts/update-installed.mjs --roadctl.');
  else if (current.sha !== record.sha) {
    const original = fingerprint(import.meta.dirname);
    const plan = syncRoadctl(home, join(import.meta.dirname, 'roadctl.mjs'), false);
    if (original.sha !== record.sha || plan.files.some(f => !['unchanged', 'install'].includes(f.action)))
      problems.push('Modified roadctl files or incompatible checkout. Run roadctl doctor.');
    else for (const file of Object.keys(original.files)) {
      const path = join(lib, file);
      if (!stat(path)) add(path, readFileSync(join(import.meta.dirname, file)));
      else if (!stat(path).isFile()) problems.push('Unexpected roadctl file: ' + file);
    }
  }
  if (!stat(launcher)) add(launcher, launcherContent(helper), 0o755);
  else if (!stat(launcher).isFile() || !(stat(launcher).mode & 0o111) || launcherTarget(launcher, home) !== helper)
    problems.push('Check the existing roadctl launcher.');

  const readers = [];
  for (const file of profile ? readdirSync(directory).sort() : []) {
    const match = /^hub-reader(?:-(.*))?\.json$/.exec(file);
    if (!match) continue;
    try {
      preparedReader(directory, match[1]);
      readers.push(file.slice(4, -5));
    } catch { problems.push('Check Hub reader settings, bridge and private reader-token for ' + file); }
  }
  const reader = readers.includes('reader');
  let mcp = false;
  try { mcp = inspectMcp(upgrade); }
  catch { problems.push('Review the MCP installation with ./atlas mcp --root DIR or --project NAME.'); }
  const missing = pending.map(item => relative(home, item.path));
  if (apply && !problems.length && missing.length) {
    for (const { path, data, mode } of pending) writeFileSync(path, data, { mode, flag: 'wx' });
    return { ...inspectAtlas({ ...options, apply: false }), restored: missing };
  }
  return { ok: !problems.length && !missing.length, profile, source, tasksProject, tasksLocal, reader, readers, mcp, problems, warnings, missing,
    next: problems.length ? 'Resolve the reported issues first.' : missing.length ? 'Review ./atlas repair before ./atlas repair --apply.'
      : !profile ? mcp ? 'Standalone RMJ server checked. Use ./atlas connect HOST.' : 'Standalone roadctl checked. Run roadctl where.'
      : 'Files checked. Confirm activation separately in the selected host.' };
}
