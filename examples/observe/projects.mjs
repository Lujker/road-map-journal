import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

const temporary = /(?:^|[-_.])(?:backups?|staging|stage\d*|reserve|tmp|coordinator)(?:$|[-_.])/i;
const ownedDirectory = path => {
  const stat = lstatSync(path);
  return stat.isDirectory() && stat.uid === process.getuid();
};

// A source checkout may be writable only for a live FULL_ACCESS owner.
export function sourceProject(p) {
  if (p?.fullAccessSource!==true || 'rmjProfile' in p || p.allowEdits===false || p.allowDevelop===false) return p;
  return {...p,allowEdits:true,allowDevelop:true};
}

export function discoverProjects(config) {
  const dir = config.projectDirectory;
  const excluded = config.excludedProjects ?? [];
  if (typeof dir !== 'string' || !isAbsolute(dir) || !Array.isArray(excluded)) return config;
  let entries;
  try {
    if (!ownedDirectory(dir) || realpathSync(dir) !== resolve(dir)) return config;
    entries = readdirSync(dir, { withFileTypes: true });
  } catch { return config; }

  const projects = { ...config.projects };
  const names = new Set(['agent-workspace', ...Object.keys(projects), ...excluded].map(name => String(name).toLowerCase()));
  const roots = new Set();
  for (const path of [config.workspace, ...Object.values(projects).flatMap(p => [p?.root, p?.mainRoot])]) {
    if (typeof path !== 'string' || !isAbsolute(path)) continue;
    roots.add(resolve(path));
    try { roots.add(realpathSync(path)); } catch { /* Preserve missing configured projects. */ }
  }
  for (const entry of entries) {
    const name = entry.name;
    if (!entry.isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name) ||
        temporary.test(name) || names.has(name.toLowerCase()) || name in projects) continue;
    const root = join(dir, name);
    if (roots.has(root)) continue;
    try {
      if (!ownedDirectory(root) || !ownedDirectory(join(root, '.git'))) continue;
    } catch { continue; }
    projects[name] = { root, allowEdits: true, allowDevelop: true };
  }
  return { ...config, projects };
}
