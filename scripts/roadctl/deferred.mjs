// Deferred nested assignments (P5.60 a4). With service.max_heavy (default 1) the real chain serve → heavy
// orchestrator → `supervise --card` blocks itself: the nested supervise cannot get the only heavy slot while the
// parent run that synchronously waits for it holds it, and waiting would deadlock it in turn. An unattended nested
// supervise that is refused for that reason therefore hands its assignment to its parent supervisor:
//   - the nesting is proven from the live process tree (a /proc ppid walk onto the lock of an active heavy
//     supervisor run), never from an environment value (a copied ROADCTL_RUN_ID proves nothing, P5.60 forged run);
//   - the assignment is recorded as `deferred-<parent run>-<pid>.json` in the machine state directory: the exact
//     supervise invocation (flags, command, stdin prompt) that a fresh `supervise` re-validates and re-admits;
//   - after the parent run has ended and its slot is released, the parent supervisor runs the items named after
//     its own run one at a time. At most max_heavy heavy commands ever run at once, and the parent command, while
//     it waits for the nested supervise, does no heavy work of its own.
// A detached supervisor (ROADCTL_SUPERVISE_CHILD) and a manual supervisor are never deferred: the first could run
// beside its parent, the second keeps its bounded wait. If the parent supervisor dies before the pickup, the item
// is dropped by the stale purge and the board recovers the work (claim lease, handoff) like after any crash.
import fs from 'node:fs';
import path from 'node:path';
import { ledgerPaths, readRuns, runKey } from './run-store.mjs';

const RUN_ID_RE = /^r-[0-9a-f]{12}$/;
const ITEM_RE = /^deferred-(r-[0-9a-f]{12})-(\d+)\.json$/;
const MAX_ITEM_BYTES = 2 * 1024 * 1024;
const MAX_ARGV = 64;
const MAX_ARG = 4096;
const MAX_STDIN = 1024 * 1024;
const FORBIDDEN_FLAGS = ['--reset', '--detach', '--auto-profile', '--while-paused', '--json'];

const itemFile = (dir, parent, pid) => path.join(dir, `deferred-${parent}-${pid}.json`);

/** Structural shape only; the argv is fully re-validated by parseArgs when the deferred run actually starts. Flags before `--` must be run-defining ones. */
export function validItem(item) {
  if (item?.v !== 1 || !RUN_ID_RE.test(item.parent ?? '')) return false;
  if (typeof item.cwd !== 'string' || !path.isAbsolute(item.cwd)) return false;
  if (item.stdin !== null && (typeof item.stdin !== 'string' || item.stdin.length > MAX_STDIN)) return false;
  if (!Array.isArray(item.argv) || item.argv.length > MAX_ARGV) return false;
  const sep = item.argv.indexOf('--');
  if (sep < 0 || item.argv.length - sep - 1 < 1) return false;
  const flags = item.argv.slice(0, sep), rest = item.argv.slice(sep + 1);
  return flags.every((arg) => typeof arg === 'string' && arg.length <= MAX_ARG && !FORBIDDEN_FLAGS.includes(arg))
    && rest.every((arg) => typeof arg === 'string' && arg.length <= MAX_ARG);
}

/** Record the assignment; false when the item is out of shape or the state directory is not writable. */
export function writeDeferred(dir, item) {
  const file = itemFile(dir, item.parent, process.pid);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    if (!validItem(item) || Buffer.byteLength(JSON.stringify(item)) > MAX_ITEM_BYTES) return false;
    fs.writeFileSync(tmp, JSON.stringify(item), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    fs.rmSync(tmp, { force: true });
    return false;
  }
}

const ppidOf = (pid) => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(' ')[1]);
  } catch { return 0; }
};

/** The nearest ancestor that supervises an active heavy run (source supervisor, model not `none`), or null. Read-only: a wrong or stale lock only fails to match. */
export function ancestorHeavyRun(env = process.env) {
  if (process.platform === 'win32') return null;
  let dir;
  let locks;
  try {
    dir = ledgerPaths(env).dir;
    locks = fs.readdirSync(dir).filter((name) => /^supervise-.*\.lock$/.test(name));
  } catch { return null; }
  const keyOf = new Map(); // supervisor pid -> its run key
  for (const name of locks) {
    const file = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > 10 * 60 * 1000) continue; // no fresh pulse: not a live supervisor
      const info = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Number.isInteger(info?.pid) && info.pid > 1 && typeof info.key === 'string') keyOf.set(info.pid, info.key);
    } catch { continue; }
  }
  let runs = null;
  const activeHeavy = (key) => {
    try { runs ??= readRuns(env); } catch { return null; } // an unreadable ledger proves nothing: not eligible
    return [...runs.values()].find((r) => runKey(r) === key && r.outcome === 'started' && r.source === 'supervisor' && r.model !== 'none') ?? null;
  };
  for (let pid = process.ppid, n = 0; Number.isInteger(pid) && pid > 1 && n < 64; n++) {
    const key = keyOf.get(pid);
    if (key !== undefined) {
      const rec = activeHeavy(key);
      if (rec) return rec;
    }
    pid = ppidOf(pid);
  }
  return null;
}

/** The items named after `runId`, oldest first; the caller executes them and unlinks each after its run. */
export function collectDeferred(dir, runId) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const own = [];
  for (const name of names) {
    if (!ITEM_RE.test(name)) continue;
    const file = path.join(dir, name);
    let item = null;
    try { item = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; } // unreadable: left to the stale purge
    if (validItem(item) && item.parent === runId) own.push({ ...item, file });
  }
  return own.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '') || a.file.localeCompare(b.file));
}

/** Drop items whose run is no longer open and that no supervisor could still pick up (older than the takeover window). A load failure keeps everything. */
export function purgeDeferred(env, dir, { staleMs, now = Date.now() } = {}) {
  let names;
  try { names = fs.readdirSync(dir).filter((name) => ITEM_RE.test(name)); } catch { return; }
  if (!names.length) return;
  let runs = null;
  try { runs = readRuns(env); } catch { return; }
  for (const name of names) {
    const file = path.join(dir, name);
    let age;
    try { age = now - fs.statSync(file).mtimeMs; } catch { continue; }
    if (age <= staleMs) continue; // fresh: a live supervisor may still pick it up
    let item = null;
    try { item = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* drop by age */ }
    const rec = validItem(item) ? runs.get(item.parent) : null;
    if (!rec || rec.outcome !== 'started') fs.rmSync(file, { force: true });
  }
}
