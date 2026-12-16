import { execFileSync } from 'node:child_process';
import { homedir, uptime } from 'node:os';
import { dirname, join, isAbsolute } from 'node:path';
import { realpathSync } from 'node:fs';
import { observeHost, inventory } from './host.mjs';
import { observeT3 } from './t3.mjs';
import { observeGit } from './git.mjs';

export function road(board, ...args) {
  const home = homedir();
  return JSON.parse(execFileSync(join(home, '.local/bin/roadctl'), [...args, '--board', board, '--json'], {
    cwd: home, timeout: 10000, maxBuffer: 2 ** 21, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { HOME: home, PATH: dirname(process.execPath) + ':' + home + '/.local/bin:/usr/local/bin:/usr/bin:/bin', ROADCTL_UNATTENDED: '1' },
  }));
}

function readBoard(workspace, name, detail) {
  const dir = join(workspace, 'projects', name, 'board');
  try {
    if (realpathSync(dir) !== dir) return null;
    if (detail) {
      const snapshot = road(dir, 'project', 'snapshot', '--consumer', 'session', '--view', 'skill');
      // Keep portfolio candidates and machine-wide provider caches out of single-board reads.
      delete snapshot.selection;
      if (snapshot.execution) delete snapshot.execution.limits;
      return snapshot;
    }
    const [{ counts, delegations }] = road(dir, 'status');
    return { counts, delegations };
  } catch { return null; }
}

export function evidence(snapshot, now = Date.now(), boot = now - uptime() * 1000, t3, worktrees = []) {
  if (!Array.isArray(snapshot?.active)) return { state: 'unknown' };
  const claims = snapshot.active.filter(c => c.status === 'doing' || c.claim).map(({ id, status, claim }) => {
    const until = Date.parse(claim?.until);
    const start = Date.parse(claim?.at);
    const state = !Number.isFinite(until) ? 'unknown' : until <= now ? 'expired'
      : !Number.isFinite(start) || start > now ? 'unknown' : start < boot ? 'pre-boot' : 'unexpired';
    const entry = { id, status, agent: claim?.agent, until: claim?.until, state };
    if (state !== 'unexpired' || !claim.agent || !claim.workdir || !t3?.activeComplete ||
        !worktrees.some(w => w.path === claim.workdir)) return entry;
    // A unique match is circumstantial. A lease has no T3 identifier.
    const matches = t3.sessions.filter(s => live(s) && s.workspace === claim.workdir);
    const shared = snapshot.active.some(other => other.id !== id && other.claim?.workdir === claim.workdir &&
      Date.parse(other.claim.until) > now);
    if (matches.length > 1 || shared) entry.ambiguous = true;
    else if (matches.length === 1 && !matches[0].workspaceMismatch && matches[0].executor === claim.agent && Date.parse(matches[0].startedAt) >= start)
      entry.candidateSession = matches[0].id;
    return entry;
  });
  const e = snapshot.execution;
  return { state: 'observed', claims, lastRecord: e?.observed_at ? {
    action: e.action, observedAt: e.observed_at, agent: e.actual?.agent, model: e.actual?.model,
    beforeBoot: Date.parse(e.observed_at) < boot,
  } : null };
}

// Query the configured public workflow only. Never send local paths, refs or SHAs.
export async function ciStatus(ci, main, request = fetch) {
  if (!ci) return { state: 'not-configured' };
  const checkedAt = new Date().toISOString();
  try {
    const { repo, workflow, branch } = ci;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[\w.-]+\.ya?ml$/.test(workflow)) throw Error();
    const url = new URL('https://api.github.com/repos/' + repo + '/actions/workflows/' + workflow + '/runs');
    url.search = new URLSearchParams({ branch, event: 'push', per_page: 1 });
    const res = await request(url, { signal: AbortSignal.timeout(4000), redirect: 'error' });
    if (!res.ok) throw Error();
    const [run] = (await res.json()).workflow_runs;
    if (!run?.head_sha) throw Error();
    return { state: 'observed', checkedAt, head: run.head_sha, status: run.status, conclusion: run.conclusion,
      updatedAt: run.updated_at, matchesHead: main?.head ? run.head_sha === main.head : null };
  } catch { return { state: 'unknown', checkedAt }; }
}

const live = s => s.state === 'running' || s.state === 'waiting';

export function summarizeT3(t3, detail, executors = {}) {
  const counts = new Map();
  for (const s of t3.sessions) {
    const key = s.sessionIdle ? 'idle' : s.state;
    if (key === 'ended') continue;
    if (!counts.has(s.provider)) counts.set(s.provider, { provider: s.provider, running: 0, waiting: 0, idle: 0, stale: 0, unknown: 0 });
    counts.get(s.provider)[key]++;
  }
  const active = t3.sessions.filter(live);
  const priority = s => s.state === 'waiting' ? 0 : s.state === 'running' ? 1 : s.sessionIdle ? 2 : s.state === 'stale' ? 3 : 4;
  const items = t3.sessions.toSorted((a, b) => priority(a) - priority(b)).slice(0, Math.min(20, active.length + (detail ? 6 : 1)));
  const mapped = row => Object.hasOwn(executors, row.provider) ? { ...row, executor: executors[row.provider] } : row;
  return { state: t3.state, checkedAt: t3.checkedAt, runningReported: t3.state === 'observed' ? active.filter(s => s.state === 'running').length : null,
    activity: [...counts.values()].map(mapped),
    activeComplete: t3.state === 'observed' && !(t3.activeLimited ?? t3.limited) && active.length <= items.length,
    truncated: Boolean(t3.limited) || t3.sessions.length > items.length, sessions: items.map(mapped) };
}

export async function query(config, tool, args = {}) {
  const { workspace, projects, machine } = config;
  const name = args?.project;
  if (!['status', 'observe', 'inventory'].includes(tool) || !args || typeof args !== 'object' ||
      Array.isArray(args) || Object.keys(args).some(k => tool === 'inventory' ? k !== 'limits' || typeof args[k] !== 'boolean' : k !== 'project') ||
      (name !== undefined && (typeof name !== 'string' || !Object.hasOwn(projects, name)))) throw Error('Unsupported request');
  const names = name === undefined ? Object.keys(projects) : [name];
  for (const id of names) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id) || !isAbsolute(projects[id].root)) throw Error('Invalid configuration');
  }
  if (tool === 'inventory') {
    const result = inventory(workspace, machine);
    if (args.limits) {
      const { observeLimits } = await import('./limits.mjs');
      const providers = new Set(result.agents?.map(a => a.provider).filter(p => typeof p === 'string'));
      result.limits = await observeLimits([...providers], { liveCodex: config.liveCodex === true, liveGlm: config.liveGlm === true });
    }
    return result;
  }
  if (tool === 'status') {
    if (name) return readBoard(workspace, name, true) ?? { state: 'unknown' };
    return names.map(project => ({ project, ...(readBoard(workspace, project, false) ?? { state: 'unknown' }) }));
  }
  const host = observeHost(names.map(id => projects[id].root));
  const sessions = root => summarizeT3(observeT3(root), Boolean(name), config.executors);
  if (!name) return { host, projects: names.map(project => ({ project, ...sessions(projects[project].root) })) };
  const { root, ci } = projects[name];
  const git = observeGit(root);
  const t3 = sessions(root);
  const board = evidence(readBoard(workspace, name, true), Date.now(), Date.parse(host.bootAt), t3, git.worktrees);
  const warnings = [];
  if (board.claims?.some(c => ['expired', 'pre-boot'].includes(c.state))) warnings.push('recheck-claims');
  if (board.claims?.some(c => c.ambiguous)) warnings.push('ambiguous-assignment');
  if (board.lastRecord?.beforeBoot) warnings.push('pre-boot-record');
  if (t3.activity.some(a => a.waiting)) warnings.push('pending-response');
  if (t3.activity.some(a => a.stale)) warnings.push('recheck-sessions');
  if (t3.sessions.some(s => s.staleReason === 'inactivity')) warnings.push('possible-stall');
  const active = t3.sessions.filter(live);
  if (active.some(s => s.workspaceMismatch)) warnings.push('session-workspace-mismatch');
  if (new Set(active.map(s => s.workspace)).size < active.length) warnings.push('shared-working-directory');
  const main = git.worktrees.find(t => t.path === root);
  // A large set of dormant worktrees should not crowd out live session evidence.
  const relevant = new Set([root, ...t3.sessions.map(s => s.workspace)]);
  git.totalWorktrees = git.worktrees.length;
  git.worktrees = git.worktrees.filter(w => relevant.has(w.path));
  const checks = await ciStatus(ci, main);
  if (checks.matchesHead === false) warnings.push('different-ci-revision');
  if (main?.dirty) warnings.push('uncommitted-changes');
  return { project: name, host, board, git, t3, warnings, ci: checks };
}
