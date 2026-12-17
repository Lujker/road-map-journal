// Both callers use the same private configuration. Only roadctl decides what is due.
import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

export const valid = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value);
const local = () => JSON.parse(readFileSync(new URL('./local.json', import.meta.url), 'utf8'));

// A portable preset contains no project selection, free text, recipients or permissions.
export function validateBehavior(b, parseHours) {
  if (!b || b.version !== 1 || !['assistant', 'employee', 'coordinator'].includes(b.role) ||
      !['manual', 'suggest', 'authorized'].includes(b.level) || (b.role === 'assistant' && b.level === 'authorized') ||
      Object.keys(b).some(key => !['version', 'role', 'level', 'workHours', 'quietHours'].includes(key)))
    throw Error('Invalid Atlas behavior preset');
  for (const key of ['workHours', 'quietHours']) {
    if (!Object.hasOwn(b, key)) continue;
    const value = b[key];
    if (typeof value !== 'string' || value.length > 160 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) ||
        parseHours(value, { overnight: true }).error) throw Error('Invalid Atlas ' + key);
  }
  return b;
}

export async function allows(config, action, ms = Date.now(), clock) {
  if (!['routine', 'initiative', 'notice'].includes(action)) throw Error('Invalid Atlas action');
  if (!Object.hasOwn(config, 'behavior')) return true; // Pre-preset installations use their existing gates.
  const b = config.behavior;
  if (!clock && (b?.workHours !== undefined || b?.quietHours !== undefined))
    clock = await import(pathToFileURL(join(homedir(), '.local/share/road-map-journal/roadctl.mjs')));
  validateBehavior(b, clock?.parseHours);
  const inside = value => clock.withinHours(value, ms, { overnight: true });
  if (action === 'notice') return b.level !== 'manual' && !(b.quietHours && inside(b.quietHours));
  return b.level === 'authorized' && b.role === (action === 'initiative' ? 'coordinator' : 'employee') &&
    (!b.workHours || inside(b.workHours));
}

export function checkService(config, service) {
  if (service?.workspace !== config.workspace || !Array.isArray(service.projects) || !service.projects.length ||
      service.projects.some(name => !valid(name) || !Object.hasOwn(config.projects, name))) throw Error('Check RMJ service scope');
}

export function launchEnv(config) {
  const home = homedir();
  return { HOME: home, PATH: dirname(process.execPath) + ':' + home + '/.local/bin:/usr/local/bin:/usr/bin:/bin',
    ROADCTL_WORKSPACE: config.workspace, ROADCTL_NODE: process.execPath, ROADCTL_UNATTENDED: '1' };
}

async function invoke(config, project, args) {
  const home = homedir();
  let root = config.workspace;
  if (!isAbsolute(root) || realpathSync(root) !== root) throw Error('Invalid RMJ workspace');
  if (project === null) {
    const { service } = JSON.parse(readFileSync(join(home, '.config/road-map-journal/conductor.json'), 'utf8'));
    checkService(config, service);
  } else {
    root = config.projects[project].root;
    const board = join(config.workspace, 'projects', project, 'board');
    if (!valid(project) || !isAbsolute(root) || realpathSync(root) !== root || realpathSync(board) !== board) throw Error('Invalid RMJ paths');
    args = [...args, '--board', board];
  }
  const env = launchEnv(config);
  const { stdout } = await promisify(execFile)(join(home, '.local/bin/roadctl'), args, { cwd: root, env });
  return stdout;
}

const sources = ['native', 'timer', 'hermes'];
export async function wake(config, source, signal, run = invoke) {
  if (!sources.includes(source)) throw Error('Invalid wake source');
  if (config.initiative !== undefined) {
    if (!sources.includes(config.initiative) || Object.values(config.projects).some(p => p.wake !== undefined))
      throw Error('Choose a single service wake source or per-project routine checks');
    if (config.initiative !== source || !await allows(config, 'initiative') || signal?.aborted) return;
    try { await run(config, null, ['serve', '--once', '--json']); }
    catch (error) {
      // Busy and paused are normal outcomes. Never forward process output into gateway logs.
      if (![5, 6].includes(error.code)) throw Error('Check RMJ service status');
    }
    return;
  }
  const failed = [];
  for (const [name, settings] of Object.entries(config.projects)) {
    if (signal?.aborted) break;
    if (settings.wake !== source) continue;
    if (!await allows(config, 'routine') || signal?.aborted) break;
    if (!valid(config.machine)) throw Error('Missing RMJ environment');
    try { await run(config, name, ['routine', 'run-due', '--env', config.machine]); }
    catch { failed.push(name); }
  }
  if (failed.length) throw Error('Check RMJ routine results for ' + failed.join(', '));
}

export function registerWake(scheduler, load = local, run = invoke) {
  const config = load();
  if (config.initiative !== 'native' && !Object.values(config.projects).some(p => p.wake === 'native')) return;
  if (typeof scheduler?.schedule !== 'function') throw Error('Native scheduling unavailable. Select timer and configure a system timer.');
  let busy = false;
  scheduler.schedule({ id: 'rmj-due', delayMs: 60000, everyMs: 60000, async run() {
    if (busy) return;
    busy = true;
    try { await wake(load(), 'native', scheduler.signal, run); }
    finally { busy = false; }
  } });
}

export function pendingEdit(db, project, root) {
  const previous = db.prepare("SELECT project, edit FROM jobs WHERE edit IS NOT NULL AND state IN ('starting','running','review','applying','verify','interrupted')").all();
  return previous.some(job => job.project === project || JSON.parse(job.edit).root === root);
}

export async function startAssignment(db, config, project, id, guard, run = invoke) {
  if (!valid(project) || !Object.hasOwn(config.projects, project) || typeof id !== 'string' || !/^a-[a-f0-9]{32}$/.test(id)) throw Error();
  const { rmjProfile, root } = config.projects[project];
  if (!valid(rmjProfile)) throw Error();
  if (pendingEdit(db, project, root))
    return 'Сначала сверь предыдущую работу Atlas и незавершённые правки. Запуска не было.';
  guard();
  try {
    const result = JSON.parse(await run(config, project, ['assignment', 'start', id, '--profile', rmjProfile, '--json']));
    if (result.id === id && result.code === 0 && /^r-[a-f0-9]+$/.test(result.run_id) && result.outcome === 'ok')
      return `RMJ · ${project} · ${id} · ${result.run_id} · получен отчёт исполнителя`;
  } catch { /* The process may already have started. Never launch a local replacement. */ }
  return `Проверь поручение RMJ ${project} · ${id} и журнал запусков. Успех не подтверждён.`;
}

// OpenClaw loads the plugin with require(), so its import graph must stay synchronous.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  wake(local(), process.argv[2] === '--hermes' ? 'hermes' : 'timer').catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

// Standalone OpenClaw entry for schedules only. Atlas Control imports registerWake directly.
export default {
  id: 'atlas-wake',
  register(api) {
    api.registerService({ id: 'atlas-wake', apiVersion: 2, start({ scheduler }) { registerWake(scheduler); } });
  },
};
