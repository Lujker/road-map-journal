import { accessSync, constants, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir, uptime } from 'node:os';
import { isAbsolute, join } from 'node:path';

const home = homedir();
const binaries = ['codex', 'claude', 'dsh', 'grok', 'pi', 'pi-worker', 'openclaw', 'hermes'];

export function executable(name, dirs = [join(home, '.local/bin'), '/usr/local/bin', '/usr/bin']) {
  for (const dir of dirs) {
    try {
      const file = join(dir, name);
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return realpathSync(file);
    } catch { /* Try the next directory. */ }
  }
}

// Never inspect command arguments, process environments or other users' files.
export function observeHost(roots, proc = '/proc') {
  const available = binaries.map(name => [name, executable(name)]);
  const names = new Map(available.filter(([, path]) => path).map(([name, path]) => [path, name]));
  const host = {
    checkedAt: new Date().toISOString(), bootAt: new Date(Date.now() - uptime() * 1000).toISOString(),
    installed: available.filter(([, path]) => path).map(([name]) => name),
    processes: [], coverage: 'exact executable and project cwd only; absence is inconclusive',
  };
  if (process.platform !== 'linux') return { ...host, state: 'unknown' };
  let entries;
  try { entries = readdirSync(proc); } catch { return { ...host, state: 'unknown' }; }
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const harness = names.get(readlinkSync(join(proc, pid, 'exe')));
      if (!harness) continue;
      const cwd = readlinkSync(join(proc, pid, 'cwd'));
      if (roots.includes(cwd)) host.processes.push({ harness, cwd });
    } catch { /* An exited or inaccessible process is not evidence of availability. */ }
  }
  return { ...host, state: 'observed' };
}

export function inventory(workspace, host) {
  const result = { checkedAt: new Date().toISOString(), registry: 'unknown', agreements: null };
  try {
    const file = join(workspace, 'principles/working-agreements.md');
    if (realpathSync(file) === file) {
      const section = readFileSync(file, 'utf8').split(/^## Подход\s*$/m)[1]?.split(/^## /m)[0];
      result.agreements = section?.trim().slice(0, 3000) || null;
    }
  } catch { /* Optional local agreement. */ }
  try {
    const path = join(workspace, 'agents/registry.json');
    if (!isAbsolute(workspace) || realpathSync(path) !== path) return result;
    const { agents, agent_profiles: profiles, limits } = JSON.parse(readFileSync(path, 'utf8'));
    const executors = Object.entries(agents).filter(([, a]) => a.machine === host);
    const roles = Object.entries(profiles).filter(([, p]) => executors.some(([key]) => key === p.executor))
      .map(([id, { executor, harness, model }]) => ({ id, executor, harness, model }));
    return { ...result, registry: 'observed', profiles: roles,
      agents: executors.map(([id, { provider, roles, can_accept }]) => ({ id, provider, roles, can_accept })),
      defaultReservePercent: { fiveHour: limits?.reserve?.five_hour, sevenDay: limits?.reserve?.seven_day } };
  } catch { return result; }
}
