// Keep the shared CLI and Hub independent of retiring an Atlas profile.
import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { managedMcpFiles } from './atlas-mcp.mjs';
import { browserInstalled } from '../examples/observe/browser-runtime.mjs';
import { inspectAtlas } from './atlas-health.mjs';
import { fingerprint, readInstalledJson } from './roadctl/fingerprint.mjs';
import { compareVersions } from './roadctl.mjs';
import { syncRoadctl } from './update-installed.mjs';

// Read only Atlas receipts, never the clients' settings or authentication data.
export function clientConnections(home) {
  const dir = join(home, '.local/share/atlas/connections');
  const records = {};
  if (!lstatSync(dir, { throwIfNoEntry: false })) return records;
  const message = 'Проверьте локальные записи подключений Atlas.';
  if (realpathSync(dir) !== dir) throw Error(message);
  for (const file of readdirSync(dir)) {
    if (!/^[a-z][a-z0-9-]*\.json$/.test(file)) continue;
    const path = join(dir, file), s = lstatSync(path);
    if (!s.isFile() || s.uid !== process.getuid() || s.nlink !== 1 || (s.mode & 0o077) || s.size > 1048576)
      throw Error(message);
    let data;
    try { data = JSON.parse(readFileSync(path, 'utf8')); } catch { throw Error(message); }
    if (!data?.entries || typeof data.entries !== 'object' || Array.isArray(data.entries)) throw Error(message);
    const entries = Object.keys(data.entries);
    if (entries.some(name => !/^atlas-[a-z0-9-]+$/.test(name))) throw Error(message);
    records[file.slice(0, -5)] = { entries, pending: Boolean(data.pending) };
  }
  return records;
}

export function maintain(options, { remove, from, apply }) {
  const { directory, home } = options;
  const changes = [];
  function upgrade(path, data, file) {
    const manifest = file === 'openclaw.plugin.json';
    if (!from || (!manifest && !file.endsWith('.mjs'))) return false;
    const s = lstatSync(path);
    if (!s.isFile() || s.uid !== process.getuid() || s.nlink !== 1 || (s.mode & 0o777) !== 0o600 || realpathSync(path) !== path) return false;
    // Earlier employee installs used the same generated manifest as wake-only installs.
    const before = manifest ? options.triggerFiles('native').files[file] : readFileSync(join(from, 'examples/observe', file), 'utf8');
    if (readFileSync(path, 'utf8') !== before) return false;
    changes.push({ path, data, before });
    return true;
  }
  const health = inspectAtlas({ ...options, upgrade });
  if (!health.ok) throw Error([...health.problems, ...health.missing, 'Check ./atlas doctor before maintenance.'].join(' '));
  const result = { mode: apply ? 'applied' : 'preview', action: remove ? 'remove' : 'update' };
  if (remove) {
    const files = health.profile ? readdirSync(directory) : [];
    const mcp = join(home, '.local/share/atlas-rmj-mcp');
    const mcpFiles = health.mcp ? readdirSync(mcp) : [];
    const clients = Object.values(clientConnections(home));
    if (clients.some(c => c.pending || c.entries.some(name => name !== 'atlas-browser')) ||
        [...files, ...mcpFiles].some(file => file.includes('.bak-atlas-')))
      throw Error('Undo client registrations first with ./atlas connect HOST --undo.');
    const known = ['profile.md', 'local.json', ...health.readers.map(name => 'hub-' + name + '.json'), ...Object.keys(options.triggerFiles(health.source, health.tasksProject && !health.tasksLocal).files)];
    if (files.some(file => !known.includes(file))) throw Error('Review extra files in the Atlas directory.');
    const paths = health.profile ? [directory] : [];
    if (health.mcp) paths.push(join(home, '.local/bin/atlas-rmj-mcp'), mcp);
    if (mcpFiles.some(file => !managedMcpFiles.includes(file))) throw Error('Review extra MCP files.');
    if (paths.some(path => realpathSync(path) !== path)) throw Error('Review redirected installation paths.');
    // A standalone browser may be borrowing the reader's SDK. Preserve the
    // one installed copy when retiring the board, without running a downloader.
    const browser = join(home, '.local/share/atlas/browser');
    const transport = join(browser, 'node_modules'), source = join(mcp, 'node_modules');
    const keep = health.mcp && !lstatSync(transport, { throwIfNoEntry:false }) &&
      (browserInstalled() || clients.some(c => c.entries.includes('atlas-browser')));
    if (keep) {
      const dir = lstatSync(browser, { throwIfNoEntry:false });
      if (!dir?.isDirectory() || realpathSync(browser) !== browser ||
          dir.uid !== process.getuid() || (dir.mode & 0o022) ||
          !lstatSync(source).isDirectory() || realpathSync(source) !== source)
        throw Error('Review the shared browser SDK directories.');
    }
    const archives = [];
    let moved = false;
    if (apply) {
      try {
        if (keep) {
          renameSync(source, transport);
          moved = true;
        }
        for (const path of paths) {
          const saved = join(mkdtempSync(path + '.retired-'), 'original');
          renameSync(path, saved);
          archives.push(saved);
        }
      } catch (error) {
        while (archives.length) {
          const index = archives.length - 1;
          renameSync(archives.pop(), paths[index]);
        }
        if (moved) renameSync(transport, source);
        throw error;
      }
    }
    return { ...result, paths, archives, ...(keep && { move: { from: source, to: transport } }),
      kept: ['roadctl', 'Hub', ...(keep ? ['browser MCP SDK'] : [])], next: 'Stop host schedules before removal. Retired files remain private on this machine.' };
  }

  const lib = join(home, '.local/share/road-map-journal');
  const current = readInstalledJson(lib);
  const target = fingerprint(import.meta.dirname);
  const order = compareVersions(current.version, target.version);
  if (order === null || order > 0) throw Error('Cannot safely upgrade this roadctl version.');
  const source = join(import.meta.dirname, 'roadctl.mjs');
  const plan = syncRoadctl(home, source, false).files.filter(f => f.action !== 'unchanged');
  for (const { rel, action } of plan) {
    const path = join(lib, rel);
    const s = lstatSync(path, { throwIfNoEntry: false });
    if (action === 'install' ? s : !s?.isFile() || s.nlink !== 1 || s.uid !== process.getuid() || !Object.hasOwn(current.files, rel))
      throw Error('Unexpected installed file. Review ' + rel);
  }
  const report = { ...result, roadctl: { installed: current.version, target: target.version, changes: plan },
    files: changes.map(c => relative(home, c.path)) };
  if (!apply || (!changes.length && !plan.length)) return report;
  if (realpathSync(lib) !== lib || realpathSync(join(lib, 'roadctl')) !== join(lib, 'roadctl') ||
      realpathSync(join(lib, 'installed.json')) !== join(lib, 'installed.json') || fingerprint(lib).sha !== current.sha)
    throw Error('Installed roadctl changed. Check ./atlas doctor.');
  if (plan.length) syncRoadctl(home, source);
  if (changes.length) {
    const backup = mkdtempSync((health.profile ? directory : join(home, '.local/share/atlas-rmj-mcp')) + '.before-update-');
    report.backup = backup;
    writeFileSync(join(backup, 'files.json'), JSON.stringify(report.files), { mode: 0o600, flag: 'wx' });
    for (const [i, { path, before, data }] of changes.entries()) {
      if (readFileSync(path, 'utf8') !== before) throw Error('File changed during update.');
      writeFileSync(join(backup, String(i)), before, { mode: 0o600, flag: 'wx' });
      const stage = path + '.atlas-new';
      writeFileSync(stage, data, { mode: 0o600, flag: 'wx' });
      renameSync(stage, path);
    }
  }
  if (!inspectAtlas(options).ok) throw Error('Post-update check failed. Review ./atlas doctor.');
  return report;
}
