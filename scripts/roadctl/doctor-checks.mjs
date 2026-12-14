// The checks of `roadctl doctor` (P5.9). Every check is a function of one context object and returns a result or a list of results:
//   { id, subject, status: 'ok' | 'warn' | 'fail' | 'skip', detail, hint }
// subject is the board or agent the result is about (null for the machine); skip means "not checked" and says why in detail.
// Rules: a check only reads (files, `git` queries, `PATH`; two optional probes start `wsl.exe` / `ssh` with a harmless command), starts no
// model, and reaches no network unless `ctx.online` is set. A check that throws is reported as a warning by the runner, never as a crash.
// Text that may carry a secret is never built from the environment: environment variables are listed by NAME only.
//
// ctx = { env, home, platform, cwd, flags, agent, online, host, api, runDir, nodeVersion, spawn }
//   api: the helpers of ctx.api in roadctl.mjs (see docs/developing-roadctl.md); spawn: child_process.spawnSync (replaceable in tests)
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { INSTALLED_JSON, declaredVersion, fingerprint, readInstalledJson } from './fingerprint.mjs';
import { readConductor } from './launch.mjs';
import { pacingConfig } from './pacing.mjs';
import { pauseLine, readPause } from './pause.mjs';
import { hookLogPath } from './state.mjs';
import { serveLiveness } from './serve.mjs';
import { nowMs } from './run-store.mjs';

export const STATUSES = ['ok', 'warn', 'fail', 'skip'];
export const CLOCK_TOLERANCE_MS = 5 * 60e3;
export const MIN_NODE_MAJOR = 20; // roadctl is tested on Node 20 and newer
const HARD_MIN_NODE_MAJOR = 18; // structuredClone, fs.cpSync
const PROBE_TIMEOUT_MS = 15000;
const HOST_EXE = { 'claude-code': 'claude', codex: 'codex', hermes: 'hermes' };
const ENTRY_ROOT_NAMES = new Set(['public', 'default', 'default user', 'all users', 'desktop.ini']);

const res = (id, status, detail, hint = null, subject = null) => ({ id, subject, status, detail, hint });
const tilde = (p, home) => (home && (p === home || p.startsWith(home + path.sep)) ? `~${p.slice(home.length)}` : p);
const names = (list, n = 5) => (list.length > n ? `${list.slice(0, n).join(', ')} (+${list.length - n} more)` : list.join(', '));
const same = (a, b) => {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
};

/** First match of `name` on the PATH of `env` (what a non-interactive shell would find): a regular, executable file; null otherwise. */
export function which(name, env, platform = process.platform) {
  const win = platform === 'win32';
  const dirs = String(env.PATH ?? env.Path ?? '').split(win ? ';' : ':').filter(Boolean);
  const exts = win ? ['', ...String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)] : [''];
  for (const d of dirs) {
    for (const e of exts) {
      const p = path.join(d, name + e);
      try {
        if (!fs.statSync(p).isFile()) continue;
        if (!win) fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

/** null when `p` exists with exactly this letter case; { kind: 'case', actual } when only the case differs; { kind: 'missing' } otherwise. */
export function pathProblem(p) {
  const abs = path.resolve(p);
  if (fs.existsSync(abs)) {
    try {
      const real = fs.realpathSync.native(abs);
      if (real !== abs && real.toLowerCase() === abs.toLowerCase()) return { kind: 'case', actual: real }; // a case-insensitive file system
    } catch {
      /* unreadable: treat as present */
    }
    return null;
  }
  // a case-sensitive file system: find the first component that exists only with another letter case
  const root = path.parse(abs).root;
  const parts = path.relative(root, abs).split(path.sep).filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    const next = path.join(cur, parts[i]);
    if (fs.existsSync(next)) {
      cur = next;
      continue;
    }
    let hit = null;
    try {
      hit = fs.readdirSync(cur).find((n) => n.toLowerCase() === parts[i].toLowerCase()) ?? null;
    } catch {
      /* not a directory */
    }
    if (!hit) return { kind: 'missing' };
    const guess = path.join(cur, hit, ...parts.slice(i + 1));
    const deeper = pathProblem(guess);
    return { kind: 'case', actual: deeper?.kind === 'case' ? deeper.actual : guess };
  }
  return { kind: 'missing' };
}

/** The names a WSLENV value lists (`A:B/p:C/u:D/l`): flags after `/` are dropped. */
export function wslenvNames(value) {
  return String(value ?? '').split(':').map((s) => s.split('/')[0].trim()).filter(Boolean);
}

export const isWsl = (env) => Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);

function gitq(ctx, args, cwd) {
  const r = ctx.spawn('git', args, { cwd, encoding: 'utf8', timeout: 8000, env: { ...ctx.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: r.status === 0, out: String(r.stdout ?? '').trim(), err: String(r.stderr ?? '').trim() };
}

const installedDir = (ctx) => path.join(ctx.home, '.local', 'share', 'road-map-journal');
const stateDirOf = (ctx) => path.dirname(ctx.api.tickLedgerPath(ctx.env));

// ---------------------------------------------------------------- this machine: runtime, versions, installed copy

export function checkRuntime(ctx) {
  const out = [];
  const fp = fingerprint(ctx.runDir);
  const kind = fs.existsSync(path.join(ctx.runDir, '..', 'skills', 'road-map-journal')) ? 'a checkout' : 'an installed copy';
  out.push(res('version', 'ok', `roadctl ${ctx.api.VERSION}, sha ${fp.short ?? 'unknown'}, ${fp.count} file(s) in ${tilde(ctx.runDir, ctx.home)} (${kind})`));
  const major = Number(String(ctx.nodeVersion).replace(/^v/, '').split('.')[0]);
  if (!Number.isFinite(major) || major < HARD_MIN_NODE_MAJOR) out.push(res('node', 'fail', `Node ${ctx.nodeVersion} is too old for roadctl`, `install Node ${MIN_NODE_MAJOR} or newer and put it first in PATH`));
  else if (major < MIN_NODE_MAJOR) out.push(res('node', 'warn', `Node ${ctx.nodeVersion}: roadctl is tested on Node ${MIN_NODE_MAJOR} and newer`, `use Node ${MIN_NODE_MAJOR} or newer`));
  else out.push(res('node', 'ok', `Node ${ctx.nodeVersion}`));
  const g = ctx.spawn('git', ['--version'], { encoding: 'utf8', timeout: 8000, env: ctx.env, stdio: ['ignore', 'pipe', 'pipe'] });
  if (g.error || g.status !== 0) out.push(res('git', 'fail', 'git was not found in PATH', 'install git and make it visible to non-interactive shells (cron, ssh commands, wsl.exe -e)'));
  else out.push(res('git', 'ok', String(g.stdout).trim()));
  return out;
}

export function checkInstalledCopy(ctx) {
  const dir = installedDir(ctx);
  const shown = tilde(dir, ctx.home);
  const out = [];
  if (!fs.existsSync(path.join(dir, 'roadctl.mjs'))) {
    return [res('installed-copy', 'warn', `no installed copy at ${shown} (hooks, launchers and scheduled runs point there)`, 'node scripts/update-installed.mjs --roadctl --apply   (from a checkout of road-map-journal)')];
  }
  const fp = fingerprint(dir);
  const rec = readInstalledJson(dir);
  const version = fp.version;
  const parts = [`version ${version ?? 'unknown'}`, `sha ${fp.short}`, `${fp.count} file(s)`];
  let status = 'ok';
  let hint = null;
  const problems = [];
  if (version && ctx.api.compareVersions(version, '0.2.0') === -1) {
    status = 'warn';
    problems.push(`version ${version} is older than 0.2.0 and cannot see "requires" in board/config.json: it would run a board that asks for a newer roadctl`);
    hint = 'update this copy first: node scripts/update-installed.mjs --roadctl --apply';
  } else if (!version) {
    status = 'warn';
    problems.push('the version of the copy could not be read');
  }
  if (!rec) {
    status = 'warn';
    problems.push(`no ${INSTALLED_JSON}: installed by hand or by an older update-installed.mjs, so the recorded checksum is unknown`);
    hint ??= 'node scripts/update-installed.mjs --roadctl --apply   (writes installed.json)';
  } else if (rec.sha !== fp.sha) {
    status = 'warn';
    const changed = Object.keys({ ...rec.files, ...fp.files }).filter((rel) => rec.files?.[rel] !== fp.files[rel]);
    problems.push(`the files differ from what was installed (sha ${String(rec.sha).slice(0, 12)} recorded, ${fp.short} found${changed.length ? `; changed: ${names(changed)}` : ''}): edited by hand or updated in part`);
    hint ??= 'reinstall from a checkout: node scripts/update-installed.mjs --roadctl --apply';
  }
  out.push(res('installed-copy', status, `${shown}: ${parts.join(', ')}${problems.length ? `; ${problems.join('; ')}` : ''}`, hint));
  // modules folder
  if (!fs.existsSync(path.join(dir, 'roadctl', 'index.mjs'))) {
    out.push(res('installed-modules', 'fail', `${shown} has roadctl.mjs but no roadctl/ modules folder (index.mjs): built-in commands work, module commands (doctor and later ones) and hooks of modules do not`, 'node scripts/update-installed.mjs --roadctl --apply   (installs the whole roadctl/ folder)'));
  } else {
    const have = new Set(copyList(dir));
    const missing = copyList(ctx.runDir).filter((rel) => !have.has(rel));
    const recorded = Object.keys(rec?.files ?? {}).filter((rel) => !have.has(rel));
    if (recorded.length) out.push(res('installed-modules', 'fail', `files recorded at install are missing: ${names(recorded)}`, 'node scripts/update-installed.mjs --roadctl --apply'));
    else if (missing.length && !same(dir, ctx.runDir)) out.push(res('installed-modules', 'warn', `the installed copy lacks files this copy has: ${names(missing)}`, 'node scripts/update-installed.mjs --roadctl --apply'));
    else out.push(res('installed-modules', 'ok', `modules folder present (${have.size - 1} module file(s))`));
  }
  // against the copy that runs doctor
  if (same(dir, ctx.runDir)) out.push(res('installed-current', 'ok', 'this is the installed copy'));
  else if (fp.sha === fingerprint(ctx.runDir).sha) out.push(res('installed-current', 'ok', `the installed copy is identical to this copy (sha ${fp.short})`));
  else {
    const here = fingerprint(ctx.runDir);
    const older = version && ctx.api.compareVersions(version, ctx.api.VERSION) === -1;
    out.push(res('installed-current', 'warn', `the installed copy (${version ?? 'unknown'}, sha ${fp.short}) differs from this copy (${ctx.api.VERSION}, sha ${here.short})${older ? ': the installed one is older' : ''}`, 'node scripts/update-installed.mjs --roadctl --apply   (from the checkout you want installed)'));
  }
  return out;
}

const copyList = (dir) => Object.keys(fingerprint(dir).files);

/** The target of a roadctl launcher: a symlink itself, the `exec node '...' "$@"` form written today, or the older `HELPER`/`Installed copy` form. Null when the file is not a launcher. */
export function launcherTarget(file, home = '') {
  try {
    let f = file;
    try {
      f = fs.realpathSync(file);
    } catch {
      /* read the file as given */
    }
    const text = fs.readFileSync(f, 'utf8');
    const exec = /^exec node '(.+)' "\$@"$/m.exec(text);
    if (exec) return exec[1].replaceAll("'\\''", "'");
    const helper = /^HELPER="\$\{ROADCTL_HELPER:-\$HOME\/([^}"]+)\}"/m.exec(text);
    if (helper) return path.join(home || String(process.env.HOME ?? ''), ...helper[1].split('/'));
    const comment = /^# Installed copy:\s*(\S*roadctl\.mjs)/m.exec(text);
    if (comment) return path.resolve(comment[1].replace(/^~(?=$|\/)/, home || String(process.env.HOME ?? '')).replace(/^\$HOME/, home || String(process.env.HOME ?? '')));
    return null;
  } catch {
    return null;
  }
}

export function checkLauncher(ctx) {
  if (ctx.platform === 'win32') return res('launcher', 'skip', 'not checked on native Windows (the launcher is a POSIX script)');
  const bin = path.join(ctx.home, '.local', 'bin');
  const file = path.join(bin, 'roadctl');
  const found = which('roadctl', ctx.env, ctx.platform);
  if (!found) {
    if (!fs.existsSync(file)) return res('launcher', 'warn', `no roadctl in PATH and no launcher ${tilde(file, ctx.home)}`, 'node scripts/update-installed.mjs --roadctl --apply   (from a checkout of road-map-journal) writes it; or call the installed file directly');
    const onPath = String(ctx.env.PATH ?? '').split(':').some((d) => d && path.resolve(d) === path.resolve(bin));
    return onPath ? res('launcher', 'warn', `${tilde(file, ctx.home)} exists but roadctl is not found in PATH here`, 'check that the file is executable and this PATH is the one a non-interactive shell gets') : res('launcher', 'warn', `${tilde(file, ctx.home)} exists but ${tilde(bin, ctx.home)} is not in PATH here`, 'add it to PATH for non-interactive shells too (cron, ssh commands, wsl.exe -e), not only in the login profile');
  }
  const target = launcherTarget(found, ctx.home);
  if (!target) return res('launcher', 'ok', `roadctl in PATH is ${tilde(found, ctx.home)} (not roadctl's own launcher, so its target is not read)`);
  if (!fs.existsSync(target)) return res('launcher', 'fail', `roadctl in PATH is ${tilde(found, ctx.home)} -> ${tilde(target, ctx.home)}, which does not exist`, 'reinstall the copy: node scripts/update-installed.mjs --roadctl --apply   (from a checkout of road-map-journal)');
  const dir = path.dirname(target);
  const fp = fingerprint(dir);
  const place = same(dir, installedDir(ctx)) ? 'the installed copy' : same(dir, ctx.runDir) ? 'the copy that runs doctor' : 'another copy';
  const hint = place === 'another copy' ? 'doctor and the agent may run different code: run node scripts/update-installed.mjs --roadctl --apply from the checkout you want, or put that copy first in PATH' : null;
  return res('launcher', hint ? 'warn' : 'ok', `roadctl in PATH is ${tilde(found, ctx.home)} -> ${tilde(target, ctx.home)} (version ${fp.version ?? 'unknown'}, sha ${fp.short ?? 'unknown'}, ${place})`, hint);
}

// ---------------------------------------------------------------- environment: variables, clock, wsl.exe and ssh

export function checkEnvironment(ctx) {
  const out = [];
  const set = Object.keys(ctx.env).filter((k) => k.startsWith('ROADCTL_')).sort();
  const knobs = set.filter((k) => ['ROADCTL_NOW', 'ROADCTL_DATE'].includes(k));
  out.push(res('env', knobs.length ? 'warn' : 'ok', set.length ? `ROADCTL_* set (names only): ${set.join(', ')}` : 'no ROADCTL_* variable is set', knobs.length ? `${knobs.join(' and ')} replace${knobs.length === 1 ? 's' : ''} the clock or the date of roadctl: meant for tests; unset ${knobs.length === 1 ? 'it' : 'them'} on a machine that runs routines` : null));
  const wsl = isWsl(ctx.env);
  if (ctx.platform === 'win32' || wsl || ctx.env.WSLENV !== undefined) {
    const listed = new Set(wslenvNames(ctx.env.WSLENV));
    const unlisted = set.filter((k) => !listed.has(k));
    if (!set.length) out.push(res('wsl-env', 'ok', `no ROADCTL_* variable to pass; WSLENV ${listed.size ? `lists ${names([...listed])}` : 'is empty'}`));
    else if (unlisted.length) out.push(res('wsl-env', 'warn', `set here but not in WSLENV: ${unlisted.join(', ')}; a command started through wsl.exe does not receive them`, `add them to WSLENV (names separated by ':', for example ${unlisted[0]}/u)`));
    else out.push(res('wsl-env', 'ok', `every ROADCTL_* variable set here is listed in WSLENV`));
    out.push(wslProbe(ctx));
  } else {
    out.push(res('wsl-env', 'skip', 'not WSL and not Windows: WSLENV does not apply'));
  }
  out.push(sshProbe(ctx));
  return out;
}

/** Start `wsl.exe -e sh -c 'echo "$VAR"'` with a probe variable that WSLENV is told to carry: proves the transport itself passes variables. */
function wslProbe(ctx) {
  const exe = which('wsl.exe', ctx.env, ctx.platform);
  if (!exe) return res('wsl-probe', 'skip', 'wsl.exe is not in PATH: not probed');
  const name = 'ROADCTL_DOCTOR_PROBE';
  const env = { ...ctx.env, [name]: 'probe-ok', WSLENV: [...new Set([...wslenvNames(ctx.env.WSLENV), name])].join(':') };
  const r = ctx.spawn(exe, ['-e', 'sh', '-c', `echo "$${name}"`], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, env, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error || r.status !== 0) return res('wsl-probe', 'warn', `wsl.exe could not run a command (${r.error ? r.error.code ?? 'error' : `exit ${r.status}`})`, 'check that the distribution starts: wsl.exe -e true');
  return String(r.stdout).trim() === 'probe-ok'
    ? res('wsl-probe', 'ok', 'a variable listed in WSLENV reached a command started through wsl.exe')
    : res('wsl-probe', 'warn', 'a variable listed in WSLENV did NOT reach a command started through wsl.exe', 'pass ROADCTL_* explicitly in the command (wsl.exe -e env ROADCTL_X=... roadctl ...) or fix WSLENV');
}

/** ssh carries environment variables only when the server allows them (AcceptEnv) or the remote command sets them: opt-in, it contacts a host. */
function sshProbe(ctx) {
  if (!ctx.host) return res('ssh-env', 'skip', 'not probed: ssh passes ROADCTL_* only if the server accepts them or the remote command sets them; use --online --host HOST to test a host');
  const name = 'ROADCTL_DOCTOR_PROBE';
  const exe = which('ssh', ctx.env, ctx.platform);
  if (!exe) return res('ssh-env', 'fail', 'ssh was not found in PATH', 'install an ssh client', ctx.host);
  const r = ctx.spawn(exe, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', `SendEnv=${name}`, '--', ctx.host, `echo "$${name}"`], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, env: { ...ctx.env, [name]: 'probe-ok' }, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error || r.status === 255) return res('ssh-env', 'warn', `could not reach ${ctx.host} over ssh (key login without a prompt is needed)`, 'check ssh access from this machine: ssh -o BatchMode=yes HOST true', ctx.host);
  return String(r.stdout).trim() === 'probe-ok'
    ? res('ssh-env', 'ok', `${ctx.host}: the server passes a ROADCTL_* variable (AcceptEnv)`, null, ctx.host)
    : res('ssh-env', 'warn', `${ctx.host}: the server does not pass ROADCTL_* variables sent with SendEnv`, 'set them in the remote command itself: ssh HOST \'ROADCTL_X=value roadctl ...\'', ctx.host);
}

export function checkClock(ctx) {
  const now = ctx.api.nowMs();
  const fixed = Boolean(ctx.env.ROADCTL_NOW);
  const seen = new Set();
  const behind = [];
  let checked = 0;
  for (const b of boardsOf(ctx)) {
    const sc = ctx.api.syncContext({ dir: b.dir, project: path.dirname(b.dir) });
    if (!sc || seen.has(sc.root)) continue;
    seen.add(sc.root);
    const g = gitq(ctx, ['log', '-1', '--format=%ct', '@{u}'], sc.root);
    if (!g.ok || !/^\d+$/.test(g.out)) continue;
    checked++;
    const skew = Number(g.out) * 1000 - now;
    if (skew > CLOCK_TOLERANCE_MS) behind.push({ name: b.name, minutes: Math.round(skew / 60e3) });
  }
  const source = fixed ? 'ROADCTL_NOW' : 'the machine clock';
  if (behind.length) {
    const worst = Math.max(...behind.map((x) => x.minutes));
    return res('clock', 'warn', `${source} is at least ${worst} minute(s) behind the newest commit of origin (${names(behind.map((x) => x.name))}); last_run + every and lease times are judged by this clock`, fixed ? 'unset ROADCTL_NOW' : 'set the machine clock from a time server (WSL: wsl.exe --shutdown, then start again, resets a drifted VM clock)');
  }
  if (!checked) return res('clock', 'skip', `${source}: no repository with a fetched upstream to compare with`);
  return res('clock', 'ok', `${source} is not behind the newest fetched commit of origin (${checked} repository(ies))`);
}

// ---------------------------------------------------------------- paths and state directories

export function checkPaths(ctx) {
  const problems = [];
  let checked = 0;
  const look = (what, p) => {
    if (!p) return;
    checked++;
    const q = pathProblem(p);
    if (!q) return;
    if (q.kind === 'case') problems.push(`${what}: ${tilde(path.resolve(p), ctx.home)} has the wrong letter case, the path on disk is ${tilde(q.actual, ctx.home)}`);
    else problems.push(`${what}: ${tilde(path.resolve(p), ctx.home)} does not exist`);
  };
  const ws = ctx.env.ROADCTL_WORKSPACE?.trim();
  if (ws) look('ROADCTL_WORKSPACE', ws);
  if (ws && !fs.existsSync(path.join(ws, 'projects')) && fs.existsSync(ws)) problems.push(`ROADCTL_WORKSPACE: ${tilde(ws, ctx.home)} has no projects/ folder, so it is not used as a workspace`);
  try {
    const pointer = fs.readFileSync(path.join(installedDir(ctx), 'workspace'), 'utf8').trim().split(/\r?\n/)[0];
    look('workspace pointer file', pointer);
  } catch {
    /* optional */
  }
  if (ctx.env.ROADCTL_REGISTRY?.trim()) look('ROADCTL_REGISTRY', ctx.env.ROADCTL_REGISTRY.trim());
  let text = '';
  try {
    text = fs.readFileSync(ctx.api.userBoardsFile(ctx.env), 'utf8');
  } catch {
    /* no user list */
  }
  for (const line of text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) look('boards list', path.join(line, 'config.json'));
  if (ctx.flags.board) look('--board', path.join(String(ctx.flags.board), 'config.json'));
  if (problems.length) return res('paths', 'warn', problems.join('; '), 'fix the path (letter case matters on Linux and in WSL), or remove the entry: roadctl boards remove <dir>');
  return res('paths', 'ok', checked ? `${checked} configured path(s) exist with the right letter case` : 'no workspace, pointer, registry or boards list configured (a board in the project folder is found by searching upwards)');
}

function writableOrCreatable(p) {
  let cur = path.resolve(p);
  for (;;) {
    if (fs.existsSync(cur)) {
      try {
        fs.accessSync(cur, fs.constants.W_OK);
        return { ok: true, exists: cur === path.resolve(p) };
      } catch {
        return { ok: false, exists: cur === path.resolve(p) };
      }
    }
    const up = path.dirname(cur);
    if (up === cur) return { ok: false, exists: false };
    cur = up;
  }
}

export function checkState(ctx) {
  const out = [];
  const dir = stateDirOf(ctx);
  const w = writableOrCreatable(dir);
  const shown = tilde(dir, ctx.home);
  if (!w.ok) out.push(res('state-dir', 'warn', `state directory ${shown} ${w.exists ? 'is not writable' : 'cannot be created'}: tick cannot acquire its lock or keep a ledger`, 'make it writable, or point XDG_STATE_HOME at a writable place'));
  else if (!w.exists) out.push(res('state-dir', 'ok', `state directory ${shown} does not exist yet; it is created by the first tick`));
  else {
    const locks = fs.readdirSync(dir).filter((n) => /^tick-.*\.lock$/.test(n));
    out.push(res('state-dir', 'ok', `state directory ${shown} is writable${locks.length ? `; lock file(s): ${names(locks)}` : ''}`));
  }
  const pz = readPause(dir, ctx.api.nowMs()); // P5.5: a forgotten pause is the usual reason for "nothing runs"; reported only when the file exists
  if (pz?.state === 'paused') out.push(res('pause', 'warn', `this machine is paused: ${pauseLine(pz)}; roadctl tick starts nothing here (exit 6)`, 'roadctl resume (the pause is local to this state directory; another machine or the WSL/Windows twin is not affected)'));
  else if (pz) out.push(res('pause', 'ok', `an expired pause file (until ${pz.until}) is in ${shown}; it is ignored, roadctl resume removes it`));
  const cache = ctx.api.limitsCachePath(ctx.env);
  try {
    const age = Math.round((ctx.api.nowMs() - fs.statSync(cache).mtimeMs) / 60e3);
    out.push(res('limits-cache', 'ok', `limits cache ${tilde(cache, ctx.home)} read ${age >= 0 ? `${age} minute(s) ago` : 'at a time later than the clock'} (doctor never polls limits)`));
  } catch {
    out.push(res('limits-cache', 'skip', `no limits cache at ${tilde(cache, ctx.home)} (doctor never polls limits; roadctl limits does)`));
  }
  out.push(checkTwoStateDirs(ctx, dir));
  return out;
}

/** WSL and native Windows keep separate state directories (locks, ledger, limits confirmations); a scheduler may use one and a person the other. */
function checkTwoStateDirs(ctx, dir) {
  const hermes = path.join(ctx.home, '.road-map-journal');
  const extra = fs.existsSync(hermes) ? ` A Hermes monitor state directory also exists: ${tilde(hermes, ctx.home)} (its own, not shared).` : '';
  if (isWsl(ctx.env)) {
    const homes = [];
    if (ctx.env.ROADCTL_WINDOWS_HOME?.trim()) homes.push(ctx.env.ROADCTL_WINDOWS_HOME.trim());
    else {
      try {
        for (const e of fs.readdirSync('/mnt/c/Users', { withFileTypes: true })) if (e.isDirectory() && !ENTRY_ROOT_NAMES.has(e.name.toLowerCase())) homes.push(path.join('/mnt/c/Users', e.name));
      } catch {
        /* no Windows drive mounted */
      }
    }
    const found = homes.map((h) => path.join(h, '.local', 'state', 'road-map-journal')).filter((d) => fs.existsSync(d) && !same(d, dir));
    if (found.length) return res('state-dirs', 'warn', `two state directories: this WSL one ${tilde(dir, ctx.home)} and the native Windows one ${names(found)}; locks, the ledger, a pause and limit confirmations are not shared between them, so a tick from Windows and a tick from WSL do not see each other`, 'decide which side runs the scheduler and use only that one (the other: delete the directory or never call roadctl there)');
    return res('state-dirs', 'ok', `one state directory (${tilde(dir, ctx.home)}); no native Windows one found${homes.length ? '' : ' (no Windows home located: set ROADCTL_WINDOWS_HOME to check)'}.${extra}`);
  }
  if (ctx.platform === 'win32') return res('state-dirs', 'skip', `native Windows: this state directory is ${tilde(dir, ctx.home)}; the WSL one lives in the WSL home and is not looked at from here. Run roadctl doctor inside WSL too.${extra}`);
  return res('state-dirs', 'ok', `one state directory (${tilde(dir, ctx.home)}); the check for a second one applies to WSL and Windows.${extra}`);
}

// ---------------------------------------------------------------- registry and executors

export function loadRegistryResult(ctx) {
  try {
    return { reg: ctx.api.loadRegistry(ctx.env), error: null };
  } catch (e) {
    return { reg: null, error: String(e.message ?? e).replace(/\s+/g, ' ').slice(0, 300) };
  }
}

export function checkRegistry(ctx, loaded) {
  const where = tilde(ctx.api.registryPath(ctx.env), ctx.home);
  if (loaded.error) return res('registry', 'fail', loaded.error, `fix or remove ${where}: tick, limits and delegation stop with exit 2 while it is broken`);
  if (!loaded.reg) return res('registry', 'skip', `no registry (optional; looked at ${where})`);
  const table = ctx.api.providerTable(loaded.reg);
  const bad = Object.entries(loaded.reg.agents).filter(([, a]) => a?.provider !== undefined && !Object.hasOwn(table, a.provider)).map(([n, a]) => `${n} names provider ${a.provider}`);
  if (bad.length) return res('registry', 'fail', `${where}: ${names(bad)}, which is not in "providers"`, 'add the provider to "providers" or fix the name');
  return res('registry', 'ok', `${where} is readable: ${Object.keys(loaded.reg.agents).length} agent(s), providers ${Object.keys(table).join(', ')}`);
}

export function checkExecutors(ctx, loaded) {
  const exes = ['claude', 'codex', 'hermes'];
  if (!ctx.agent) {
    const found = exes.filter((e) => which(e, ctx.env, ctx.platform));
    return res('executors', 'skip', `no --agent given, so no executor is required (found in PATH: ${found.length ? found.join(', ') : 'none of claude, codex, hermes'}; not found: ${exes.filter((e) => !found.includes(e)).join(', ') || 'none'})`, 'roadctl doctor --agent <name> checks the one that runs here');
  }
  const a = ctx.agent;
  const reg = loaded.reg;
  const out = [];
  const entry = reg?.agents?.[a];
  if (reg && !entry) out.push(res('agent', 'warn', `${a} is not in the registry (${tilde(reg.path, ctx.home)}); its host is guessed from its name`, 'add it under "agents" in the registry, or check the spelling', a));
  else if (!reg) out.push(res('agent', 'skip', 'no registry: the host is guessed from the agent name', null, a));
  else out.push(res('agent', 'ok', `${a} is in the registry (host ${entry.host ?? 'unset'})`, null, a));
  const host = ctx.api.hostOfAgent(a, reg);
  const exe = HOST_EXE[host];
  if (exe) {
    const p = which(exe, ctx.env, ctx.platform);
    out.push(p ? res('executor', 'ok', `${exe} found at ${tilde(p, ctx.home)} (host ${host})`, null, a) : res('executor', 'fail', `${exe} was not found in PATH (host ${host}): a run for ${a} cannot start here`, `install ${exe}, or add its directory to PATH for non-interactive shells (cron, ssh, wsl.exe -e); PATH here is ${ctx.env.PATH ? 'set' : 'empty'}`, a));
  } else if (host === 'script') out.push(res('executor', 'ok', `${a} is a script agent: no model executor needed`, null, a));
  else out.push(res('executor', 'warn', `unknown host ${host}: cannot tell which command ${a} runs`, 'name the host in the registry: "host": "claude-code" | "codex" | "hermes" | "script"', a));
  const launch = typeof entry?.launch === 'string' ? ctx.api.splitCommand(entry.launch)[0] : null;
  if (launch && launch !== exe && !which(launch, ctx.env, ctx.platform)) out.push(res('launch', 'warn', `the registry's launch command for ${a} starts ${launch}, which is not in PATH`, 'install it or fix "launch" (roadctl itself never runs it)', a));
  const provider = entry?.provider;
  const pv = provider ? ctx.api.providerTable(reg)[provider] : null;
  if (pv?.probe === 'command' && pv.command) {
    const first = ctx.api.splitCommand(pv.command)[0];
    if (first && !which(first, ctx.env, ctx.platform)) out.push(res('limits-command', 'warn', `the limits command of provider ${provider} (${first}) is not in PATH: limits would be unknown and tick would block`, 'install it or fix the provider "command"', a));
  }
  return out;
}

// ---------------------------------------------------------------- boards

/** Known boards plus the board found from the working directory (or --board), without duplicates. */
export function boardsOf(ctx) {
  if (ctx._boards) return ctx._boards;
  const list = [];
  const add = (dir, name) => {
    if (!dir || list.some((b) => same(b.dir, dir))) return;
    list.push({ dir, name: name ?? path.basename(path.dirname(dir)) });
  };
  for (const b of ctx.api.knownBoards(ctx.env)) add(b.dir, b.name);
  try {
    add(ctx.api.findBoard(ctx.cwd, ctx.flags.board ? String(ctx.flags.board) : undefined, ctx.env));
  } catch {
    /* --board without config.json is reported by checkPaths */
  }
  ctx._boards = list;
  return list;
}

// ---------------------------------------------------------------- setup (P5.47): one-step onboarding

/** The name the agent runs under: ROADCTL_AS resolves to an executor (or a profile, a variant, an orchestrator/profile pair) in the registry, so claim and report work. */
export function checkAgentName(ctx, loaded) {
  const name = String(ctx.env.ROADCTL_AS ?? '').trim();
  if (!name) return res('agent-name', 'skip', 'ROADCTL_AS is not set: claim, report, tick and the limit checkpoint then need --as every time', 'set ROADCTL_AS once per session: export ROADCTL_AS=<executor|profile|orchestrator/profile> (see references/setup.md)');
  if (!loaded.reg) return res('agent-name', 'skip', `ROADCTL_AS=${name} is set but no registry resolves it (looked at ${tilde(ctx.api.registryPath(ctx.env), ctx.home)})`, 'set ROADCTL_AS to an executor, or add the registry (see references/executors.md)');
  const r = ctx.api.resolveAs(name, loaded.reg);
  if (r.error) return res('agent-name', 'fail', `ROADCTL_AS=${name} does not resolve: ${r.error}`, r.hint ?? 'use an executor, a profile or an orchestrator/profile pair from the registry (see references/executors.md)');
  const who = `${r.executor}${r.profile ? ` (profile ${r.profile})` : ''}${r.orchestrator ? ` under ${r.orchestrator}` : ''}`;
  return res('agent-name', 'ok', `ROADCTL_AS=${name} resolves to ${who}`);
}

/** `install`: the hook-install flags that write the file this check reads (Claude: --user, the project-local file is not what is checked; Codex and Hermes hooks are user-level already). */
const HOOK_KINDS = [
  { kind: 'claude', install: '--claude --user', exe: 'claude', dir: (ctx) => path.join(ctx.env.CLAUDE_CONFIG_DIR?.trim() || ctx.home, '.claude'), file: 'settings.json', marker: 'session-start' },
  { kind: 'codex', install: '--codex', exe: 'codex', dir: (ctx) => path.join(ctx.env.CODEX_HOME?.trim() || ctx.home, '.codex'), file: 'hooks.json', marker: 'roadctl' },
  { kind: 'hermes', install: '--hermes', exe: 'hermes', dir: (ctx) => path.join(ctx.env.HERMES_HOME?.trim() || ctx.home, '.hermes'), file: 'config.yaml', marker: '# roadctl-managed begin' },
];

/** Hook runs recorded by `roadctl hook` (P5.50): a settings file proves configuration; only this log proves the host called a hook. */
export function hookRuns(ctx) {
  try {
    return fs.readFileSync(hookLogPath(ctx.env), 'utf8').split('\n').filter(Boolean).flatMap((line) => {
      try {
        const r = JSON.parse(line);
        return typeof r?.at === 'string' && typeof r?.event === 'string' && typeof r?.host === 'string' ? [{ at: r.at, event: r.event, host: r.host }] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/** The roadctl hooks (session-start / pre-compact / stop, and the limit-stop observer) for each harness whose command is in PATH. A configured file is reported apart from a confirmed run: doctor reads the record `roadctl hook` writes (P5.50). */
export function checkHooks(ctx) {
  const out = [];
  const runs = hookRuns(ctx);
  for (const h of HOOK_KINDS) {
    if (!which(h.exe, ctx.env, ctx.platform)) {
      out.push(res('hooks', 'skip', `${h.exe} is not in PATH: no ${h.kind} hooks to check`, `install ${h.exe}, or run roadctl hook-install ${h.install} --apply on the machine where it runs`));
      continue;
    }
    const file = path.join(h.dir(ctx), h.file);
    const installed = (() => { try { return fs.readFileSync(file, 'utf8').includes(h.marker); } catch { return false; } })();
    const fired = runs.filter((r) => r.host === h.kind).at(-1) ?? null;
    if (!installed) {
      out.push(res('hooks', 'warn', `${h.kind} is in PATH but its roadctl hooks are not installed at ${tilde(file, ctx.home)}${fired ? ` (a hook run was recorded at ${fired.at}, from a file that is gone now)` : ''}`, `roadctl hook-install ${h.install} --apply`, h.kind));
    } else if (!fired) {
      out.push(res('hooks', 'warn', `${h.kind} hooks are configured at ${tilde(file, ctx.home)}, but no hook run has been recorded: this proves the configuration only, not that ${h.kind} calls it`, `start a new ${h.kind} session in a project with a board, work normally, then run roadctl doctor again; if no run appears, review the hooks in ${h.kind === 'claude' ? '/hooks' : h.kind === 'codex' ? 'the Codex hook settings' : 'the Hermes config'}. The record is written by the roadctl a hook calls: install this copy first with node scripts/update-installed.mjs --roadctl --apply`, h.kind));
    } else {
      out.push(res('hooks', 'ok', `${h.kind} hooks are configured at ${tilde(file, ctx.home)} and confirmed: ${fired.event} ran at ${fired.at}`, null, h.kind));
    }
  }
  return out;
}

/** The installed skill (the instruction set that tells an agent to use roadctl): present and not older than the copy that runs doctor. */
export function checkSkill(ctx) {
  const version = (file) => { try { return /^\s*version: "([^"]+)"/m.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? null; } catch { return null; } };
  const here = path.join(ctx.runDir, '..', 'skills', 'road-map-journal', 'SKILL.md');
  const hereVersion = fs.existsSync(here) ? version(here) : null;
  const locations = [
    path.join(ctx.home, '.agents', 'skills', 'road-map-journal', 'SKILL.md'),
    path.join(ctx.home, '.claude', 'skills', 'road-map-journal', 'SKILL.md'),
    path.join(ctx.home, '.codex', 'skills', 'road-map-journal', 'SKILL.md'),
  ];
  const found = locations.find((f) => fs.existsSync(f));
  if (!found) return res('skill', 'warn', `no installed skill found (looked in ~/.agents/skills, ~/.claude/skills and ~/.codex/skills)`, 'install the skill: npx skills add Lujker/road-map-journal --skill road-map-journal');
  const v = version(found);
  if (!v) return res('skill', 'warn', `the installed skill at ${tilde(found, ctx.home)} has no readable version`, 'reinstall it: npx skills add Lujker/road-map-journal --skill road-map-journal');
  if (hereVersion && v !== hereVersion) return res('skill', 'warn', `the installed skill is ${v}, this copy ships ${hereVersion}`, 'node scripts/update-installed.mjs --apply   (from a checkout of road-map-journal)');
  return res('skill', 'ok', `skill road-map-journal ${v} at ${tilde(found, ctx.home)}`);
}

export function checkBoards(ctx, loaded) {
  const out = [];
  let current = null;
  try {
    current = ctx.api.findBoard(ctx.cwd, ctx.flags.board ? String(ctx.flags.board) : undefined, ctx.env);
  } catch {
    current = null; // --board without config.json is reported by checkPaths
  }
  out.push(current
    ? res('board-current', 'ok', `board for ${tilde(ctx.cwd, ctx.home)} is ${tilde(current, ctx.home)}`, null, path.basename(path.dirname(current)))
    : res('board-current', 'warn', `no board found for ${tilde(ctx.cwd, ctx.home)}${ctx.flags.board ? ` (--board ${tilde(String(ctx.flags.board), ctx.home)})` : ''}`, 'run from a project with a board, pass --board DIR, or: roadctl boards add <dir>'));
  const boards = boardsOf(ctx);
  if (!boards.length) {
    out.push(res('boards', 'warn', 'no board found (no board/config.json above the working directory, no workspace, no boards list)', 'run from a project with a board, or: roadctl boards add <dir>, or set ROADCTL_WORKSPACE'));
    return out;
  }
  const listed = boards.slice(0, 8).map((b) => `${b.name} (${tilde(b.dir, ctx.home)})`);
  out.push(res('boards', 'ok', `${boards.length} board(s): ${listed.join(', ')}${boards.length > listed.length ? ` (+${boards.length - listed.length} more)` : ''}`));
  const inst = installedDir(ctx);
  const installedVersion = fs.existsSync(path.join(inst, 'roadctl.mjs')) ? declaredVersion(inst) : null;
  const roots = new Set();
  for (const b of boards) {
    let board;
    try {
      board = ctx.api.loadBoard(b.dir);
    } catch (e) {
      out.push(res('board-load', 'fail', `${tilde(b.dir, ctx.home)}: cannot be read (${String(e.message ?? e).replace(/\s+/g, ' ').slice(0, 160)})`, 'check board/config.json and run roadctl lint --board DIR', b.name));
      continue;
    }
    const needs = ctx.api.boardRequires(board.config);
    if (needs) out.push(res('board-requires', 'fail', `${needs}: this copy refuses the board (tick offers nothing from it)`, 'update roadctl: node scripts/update-installed.mjs --roadctl --apply, from a checkout that has the needed version', b.name));
    else out.push(res('board-requires', 'ok', board.config.requires === undefined ? 'no "requires": any copy may use this board' : `requires ${board.config.requires}; this copy is ${ctx.api.VERSION}`, null, b.name));
    if (installedVersion && !same(inst, ctx.runDir)) {
      const inNeeds = ctx.api.boardRequires(board.config, installedVersion);
      if (inNeeds) out.push(res('board-requires-installed', 'fail', `the installed copy (${installedVersion}) is too old: ${inNeeds}`, 'board requires a newer copy: node scripts/update-installed.mjs --roadctl --apply', b.name));
    }
    out.push(...gitChecks(ctx, board, b, roots));
    out.push(routineCheck(ctx, board, b, loaded));
  }
  return out;
}

function gitChecks(ctx, board, b, roots) {
  const sc = ctx.api.syncContext(board);
  if (!sc) return [res('board-git', 'skip', 'the board is not in a git repository (nothing to commit or push)', null, b.name)];
  const out = [];
  const g = gitq(ctx, ['rev-parse', '--absolute-git-dir'], sc.root);
  if (g.ok && g.out) {
    let writable = true;
    try {
      fs.accessSync(g.out, fs.constants.W_OK);
    } catch {
      writable = false;
    }
    const lock = fs.existsSync(path.join(g.out, 'index.lock'));
    if (!writable) out.push(res('board-git', 'fail', `${tilde(g.out, ctx.home)} is not writable by this user: roadctl save and pull cannot commit`, 'fix the ownership or permissions of the repository (a clone made by another user or by root)', b.name));
    else if (lock) out.push(res('board-git', 'warn', `${tilde(path.join(g.out, 'index.lock'), ctx.home)} exists: a git command is running or crashed; commits are refused until it is gone`, 'make sure no git process is running, then remove the lock file', b.name));
    else out.push(res('board-git', 'ok', `${tilde(g.out, ctx.home)} is writable`, null, b.name));
  } else out.push(res('board-git', 'warn', 'git could not tell where the repository directory is', null, b.name));
  const st = ctx.api.syncState(board);
  const bits = [];
  if (st.pending > 0) bits.push(`${st.pending} uncommitted change(s)`);
  if (st.behind > 0) bits.push(`behind origin by ${st.behind} commit(s) as last fetched`);
  if (st.ahead > 0) bits.push(`${st.ahead} commit(s) not pushed`);
  if (bits.length) out.push(res('board-sync', 'warn', bits.join('; '), 'roadctl pull, then roadctl save (a person decides what is committed)', b.name));
  else if (['no-remote', 'no-upstream'].includes(st.state)) out.push(res('board-sync', 'skip', st.state === 'no-remote' ? 'the repository has no remote (local only)' : 'the branch has no upstream', null, b.name));
  else out.push(res('board-sync', 'ok', 'nothing uncommitted, nothing to push', null, b.name));
  if (ctx.online && !roots.has(sc.root)) {
    roots.add(sc.root);
    const r = ctx.spawn('git', ['ls-remote', '--heads', 'origin'], { cwd: sc.root, encoding: 'utf8', timeout: 15000, env: { ...ctx.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: ctx.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=8' }, stdio: ['ignore', 'pipe', 'pipe'] });
    out.push(r.status === 0 ? res('origin-reachable', 'ok', 'origin answers (git ls-remote, read only)', null, b.name) : res('origin-reachable', 'warn', 'origin did not answer', 'check the network, the remote URL and the key (roadctl pull works offline-tolerantly, but nothing is shared)', b.name));
  }
  return out;
}

function routineCheck(ctx, board, b, loaded) {
  if (!board.routines?.length) return res('routines', 'skip', 'no routines on this board', null, b.name);
  const rows = ctx.api.routineRows(board, ctx.api.nowMs());
  const problems = [];
  const benign = /^(outside hours|disabled|board switch off)$/;
  for (const r of rows) {
    const bad = r.reasons.filter((x) => !benign.test(x));
    if (r.enabled && bad.length) problems.push(`${r.id ?? r.file}: ${bad.join('; ')}`);
    if (loaded.reg && r.agent && !loaded.reg.agents[r.agent]) problems.push(`${r.id ?? r.file}: agent ${r.agent} is not in the registry`);
  }
  const enabled = rows.filter((r) => r.enabled);
  if (enabled.length && rows.some((r) => r.enabled && r.reasons.includes('board switch off'))) problems.push(`${enabled.length} routine(s) enabled but the board switch is off (roadctl autonomy routines on, owner only)`);
  const mine = ctx.agent ? rows.filter((r) => r.agent === ctx.agent).length : null;
  const tail = `${rows.length} routine(s), ${enabled.length} enabled${mine === null ? '' : `, ${mine} for ${ctx.agent}`}`;
  if (problems.length) return res('routines', 'warn', `${tail}; inconsistent: ${names(problems, 4)}`, 'roadctl routine list shows why each one would not run', b.name);
  return res('routines', 'ok', tail, null, b.name);
}

/** P5.7: the local launch templates (conductor.json): present, safe to trust (not in git, not writable by others), valid, and the files they name exist. Absent is fine: `routine launch` then refuses. */
export function checkLaunch(ctx, loaded) {
  const c = readConductor(ctx.env, ctx.platform);
  const shown = tilde(c.file, ctx.home);
  if (c.state === 'missing') return res('launch-templates', 'skip', `no ${shown}: roadctl routine launch refuses until a template exists (nothing is taken from the registry or from git)`, 'create it, see docs/roadctl.md "Launch description"');
  if (c.state === 'git' || c.state === 'unsafe') return res('launch-templates', 'fail', c.reason.replace(c.file, shown), c.state === 'git' ? 'move the file out of the repository: templates are a command, and agents write git' : `chmod go-w ${shown}   (and keep it owned by you)`);
  if (c.state === 'invalid') return res('launch-templates', 'fail', c.reason.replace(c.file, shown), 'fix the file; roadctl launch refuses until it is valid');
  const { templates = {}, profiles = {} } = c.conductor;
  const files = [...Object.values(templates), ...Object.values(profiles)].flatMap((x) => [x.mcp_config, x.settings]).filter(Boolean);
  const gone = [...new Set(files)].filter((f) => !fs.existsSync(f));
  const out = [];
  if (gone.length) out.push(res('launch-templates', 'warn', `${shown} names files that do not exist: ${names(gone.map((f) => tilde(f, ctx.home)))}`, 'create them or fix the paths (the strict MCP list and the settings file are passed to the agent)'));
  else out.push(res('launch-templates', 'ok', `${shown}: ${Object.keys(templates).length} template(s), ${Object.keys(profiles).length} profile(s), permissions and paths fine`));
  if (ctx.agent) {
    const host = ctx.api.hostOfAgent(ctx.agent, loaded.reg);
    out.push(templates[ctx.agent] || templates[host] ? res('launch-template', 'ok', `a template exists for ${ctx.agent}`, null, ctx.agent) : res('launch-template', 'warn', `no template for ${ctx.agent} (looked for templates.${ctx.agent} and templates.${host}): roadctl routine launch refuses for it`, 'add one to conductor.json', ctx.agent));
  }
  return out;
}

/** The git work tree that holds `dir` (real path), or null. */
function repoRootOf(ctx, dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const g = gitq(ctx, ['rev-parse', '--show-toplevel'], dir);
  if (!g.ok || !g.out) return null;
  try {
    return fs.realpathSync(g.out);
  } catch {
    return g.out;
  }
}

/**
 * P5.29 a3: the service (P5.25) works in a clone of its own. Its configuration is the `service` object of the local conductor.json: `workspace` (the folder
 * of the clone the service reads and commits in) and, optionally, `owner_clone` (the clone the owner works in). The owner's clone is `owner_clone`, else the
 * default workspace of the owner: the pointer file and ~/projects/agent-workspace (not ROADCTL_WORKSPACE: a service started with its own clone sets that variable).
 * Same repository: warn, because a pull, a commit and an owner's uncommitted edit would meet in one working tree.
 */
export function checkServiceClone(ctx) {
  const c = readConductor(ctx.env, ctx.platform);
  if (c.state !== 'ok') return res('service-clone', 'skip', 'no usable conductor.json: nothing says where the service works (see the launch-templates line)');
  const svc = c.conductor.service;
  if (svc === undefined) return res('service-clone', 'skip', 'conductor.json has no "service" section: no service clone is configured yet', 'when the service is set up, give it a clone of its own: "service": { "workspace": "/path/to/service-clone" }');
  const shown = tilde(svc.workspace, ctx.home);
  const root = repoRootOf(ctx, svc.workspace);
  if (!root) return res('service-clone', 'warn', `service.workspace ${shown} is not a git clone (or does not exist): the service cannot pull or commit there`, 'clone the boards repository into that folder: git clone ORIGIN FOLDER');
  const owners = [];
  const add = (d) => {
    const r = repoRootOf(ctx, d);
    if (r && !owners.includes(r)) owners.push(r);
  };
  if (svc.owner_clone) {
    add(svc.owner_clone);
    if (!owners.length) return res('service-clone', 'warn', `service.owner_clone ${tilde(svc.owner_clone, ctx.home)} is not a git clone (or does not exist): doctor cannot tell whether ${shown} is a clone of its own`, 'fix owner_clone to the clone the owner works in, or remove it to use the default workspace of the owner');
  } else {
    try {
      add(fs.readFileSync(path.join(ctx.home, '.local', 'share', 'road-map-journal', 'workspace'), 'utf8').trim().split(/\r?\n/)[0]);
    } catch {
      /* optional pointer file */
    }
    add(path.join(ctx.home, 'projects', 'agent-workspace'));
    add(path.join(ctx.home, 'Projects', 'agent-workspace'));
  }
  if (owners.includes(root)) return res('service-clone', 'warn', `service.workspace ${shown} is the working clone of the owner (${tilde(root, ctx.home)}): the service and the owner would pull, commit and edit in one working tree`, 'give the service a clone of its own: git clone ORIGIN SERVICE_FOLDER, and point service.workspace at it; both clones share the remote and meet through pull and save');
  return res('service-clone', 'ok', `the service works in ${shown}, a clone of its own (not the working clone of the owner)`);
}

export function checkConductorScheduler(ctx, loaded) {
  const dir = path.join(ctx.env.XDG_CONFIG_HOME || path.join(ctx.home, '.config'), 'systemd', 'user');
  const present = ['roadctl-conductor.service', 'roadctl-conductor.timer'].map(n => fs.existsSync(path.join(dir, n)));
  const out = [res('conductor-install', present.every(Boolean) ? 'ok' : present.some(Boolean) ? 'warn' : 'skip', present.every(Boolean) ? 'conductor service and timer unit files installed (activation not checked)' : present.some(Boolean) ? 'conductor installation incomplete: service or timer unit missing' : 'conductor service and timer unit files absent')];
  if (!present.every(Boolean)) return out;
  const c = readConductor(ctx.env);
  const name = c.state === 'ok' && c.conductor.profiles?.[c.conductor.service?.profile]?.agent;
  const resolve = n => { if (!n || !loaded.reg) return null; const r = ctx.api.resolveAs(n, loaded.reg); return r.error ? null : r.executor; };
  const service = resolve(name);
  let jobs;
  try { const data = JSON.parse(fs.readFileSync(path.join(ctx.env.HERMES_HOME?.trim() || path.join(ctx.home, '.hermes'), 'cron', 'jobs.json'), 'utf8')); jobs = Array.isArray(data) ? data : data.jobs; if (!Array.isArray(jobs)) throw new Error(); }
  catch (e) { if (e.code === 'ENOENT') return out; return [...out, res('conductor-hermes', 'warn', 'Hermes jobs unreadable: agent unknown')]; }
  for (const job of jobs.filter(j => j.enabled === true)) {
    const prompt = typeof job.prompt === 'string' ? job.prompt.trim() : '';
    let match = !job.script && !job.monitor_script && !job.monitor_url && prompt.match(/^roadctl\s+tick\s+--as\s+([A-Za-z0-9_.@/-]+)(?:\s+--[A-Za-z0-9-]+(?:\s+[A-Za-z0-9_./:@-]+)?)*$/);
    if (typeof job.monitor_script === 'string' && !job.script) {
      try {
        const root = fs.realpathSync(path.join(ctx.env.HERMES_HOME?.trim() || path.join(ctx.home, '.hermes'), 'scripts'));
        const file = fs.realpathSync(path.resolve(root, job.monitor_script));
        if (!file.startsWith(root + path.sep)) throw new Error();
        const source = fs.readFileSync(file, 'utf8');
        const m = source.match(/^AGENT = "([A-Za-z0-9_.@/-]+)"$/m);
        const hash = m && createHash('sha256').update(source.replace(m[0], 'AGENT = "<agent>"')).digest('hex');
        // shortcut: only unmodified documented templates are recognized; extend when their behavior can be verified safely.
        if (['8f2ef6361d459a2e39f4d849b8d984a8573a7f90366f1391e28752e006e8c719', '1007031bd26a514310abdf90cc2ca13d718038480126514fa9e314948d593815', '77755996529ce291eb25edbebb430a9808d56167d69a5694c579d8a00feeed14'].includes(hash)) match = m;
      } catch { /* unknown monitor */ }
    }
    const agent = match && resolve(match[1]);
    if (!agent || !service) out.push(res('conductor-hermes', 'warn', 'active Hermes job: agent unknown; cannot check for duplicate launcher'));
    else if (agent === service) out.push(res('conductor-hermes', 'warn', `active Hermes job and conductor use the same agent ${agent}`));
    else out.push(res('conductor-hermes', 'ok', 'active Hermes job uses a different agent'));
  }
  return out;
}

export function checkPacing(ctx) {
  const cfg = pacingConfig(ctx.env);
  if (!cfg) return res('shift-pacing', 'skip', 'shift pacing is not configured');
  const duration = (v) => /^\d+[smhd]$/.test(v ?? '') ? Number(v.slice(0, -1)) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[v.at(-1)]) : 0;
  const timeouts = Object.values(cfg.conductor.profiles ?? {}).map((p) => duration(p?.attempt?.timeout));
  for (const b of boardsOf(ctx)) try { timeouts.push(...ctx.api.loadBoard(b.dir).routines.map((r) => duration(r.header.timeout ?? '2h'))); } catch { /* board checks report unreadable boards */ }
  const longest = Math.max(0, ...timeouts);
  return cfg.max + longest > cfg.every
    ? res('shift-pacing', 'warn', `shift_max ${cfg.max_text} plus longest attempt timeout exceeds shift_every ${cfg.every_text}`, 'shorten shift_max or the attempt timeout; an active run is never cut')
    : res('shift-pacing', 'ok', `shifts every ${cfg.every_text}, open for ${cfg.max_text}`);
}

export const CHECKS = [
  ['telegram-health', (ctx) => {
    let health;
    try { health = JSON.parse(fs.readFileSync(path.join(stateDirOf(ctx), 'personal', 'chat.sqlite.telegram-health.json'), 'utf8')); }
    catch (e) { return res('telegram-health', e.code === 'ENOENT' ? 'skip' : 'warn', e.code === 'ENOENT' ? 'Telegram health file absent' : 'Telegram health file unreadable or invalid'); }
    const valid = health && typeof health === 'object' && !Array.isArray(health) &&
      (health.last_poll === null || (Number.isFinite(health.last_poll) && health.last_poll >= 0)) &&
      Number.isSafeInteger(health.unknown) && health.unknown >= 0 && Number.isSafeInteger(health.pending) && health.pending >= 0 &&
      ['starting', 'online', 'retrying', 'error'].includes(health.state);
    const age = valid && health.last_poll !== null ? nowMs(ctx.env) - health.last_poll * 1000 : Infinity;
    const fresh = age >= 0 && age <= 150000;
    const out = [res('telegram-health', valid && health.state === 'online' && fresh ? 'ok' : 'warn', valid ? `state ${health.state}, last poll ${fresh ? 'fresh' : 'missing or stale'}, pending ${health.pending}` : 'invalid Telegram health data')];
    if (Number.isSafeInteger(health?.unknown) && health.unknown > 0) out.push(res('telegram-unknown', 'warn', `${health.unknown} Telegram result(s) have unknown outcome`));
    return out;
  }],
  ['conductor-liveness', (ctx) => {
    const now = nowMs(ctx.env), live = serveLiveness(ctx.env, now);
    const limit = ctx.flags['liveness-max-age'];
    if (limit !== undefined && (typeof limit !== 'string' || !/^\d+[smhd]$/.test(limit))) throw new Error('--liveness-max-age needs a duration such as 2h');
    const max = limit ? Number(limit.slice(0, -1)) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[limit.at(-1)]) : null;
    const age = live.last ? now - Date.parse(live.last) : null;
    return res('conductor-liveness', age === null || (max !== null && age > max) ? 'warn' : 'ok', `last turn ${live.last ?? 'unknown'}, age ${age === null ? 'unknown' : Math.floor(age / 1000) + 's'}, turns in 24h ${live.turns_24h}`);
  }],
  ['runtime', checkRuntime],
  ['installed-copy', checkInstalledCopy],
  ['launcher', checkLauncher],
  ['environment', checkEnvironment],
  ['clock', checkClock],
  ['paths', checkPaths],
  ['state', checkState],
  ['registry', (ctx, loaded) => checkRegistry(ctx, loaded)],
  ['executors', (ctx, loaded) => checkExecutors(ctx, loaded)],
  ['agent-name', (ctx, loaded) => checkAgentName(ctx, loaded)],
  ['hooks', checkHooks],
  ['skill', checkSkill],
  ['launch-templates', (ctx, loaded) => checkLaunch(ctx, loaded)],
  ['service-clone', checkServiceClone],
  ['conductor-install', checkConductorScheduler],
  ['shift-pacing', checkPacing],
  ['boards', (ctx, loaded) => checkBoards(ctx, loaded)],
];
