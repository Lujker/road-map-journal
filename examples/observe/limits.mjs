import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const FRESH_MS = 5 * 60 * 1000;

// This is the worker floor for a new job, separate from the owner's CLI reserve.
export const workerReserve = 30;
export const quotaMessages = Object.freeze({
  quota: 'Резерв подписки не подтверждён.',
  quota_reserve: 'Остаток подписки не выше ' + workerReserve + '%. Резерв сохранён.',
  unverified: 'Не удалось получить лимиты подписки.',
  adapter_missing: 'Нет подключения к модели.'
});

export function quotaCause(unavailable = []) {
  const has = reason => unavailable.some(item => item.reason === reason);
  if (has('quota_reserve')) return 'quota_reserve';
  if (has('unverified') || has('stale')) return 'unverified';
  return has('adapter_missing') ? 'adapter_missing' : 'quota';
}

const round2 = (x) => Math.round(x * 100) / 100;
const iso = (t) => new Date(t).toISOString();
const row = (provider, state, source = null, measuredAt = null, windows = []) => ({ provider, state, source, measuredAt, windows });

// The canonical window form: a used share 0..100 with a reset still ahead (or none), the name normalized
// the way roadctl parses command output. Everything else is expired or broken and stays out.
function freshWindows(windows, now) {
  const out = [];
  for (const w of Array.isArray(windows) ? windows : []) {
    let reset = null;
    if (w?.resets_at !== undefined && w.resets_at !== null) {
      const t = typeof w.resets_at === 'string' ? Date.parse(w.resets_at) : NaN;
      if (!Number.isFinite(t) || t <= now) continue;
      reset = iso(t);
    }
    const used = w?.used_percent;
    if (!Number.isFinite(used) || used < 0 || used > 100) continue;
    const name = w.name === 'five_hour' || w.name === 'seven_day' ? w.name : 'other';
    out.push({ name, remainingPercent: round2(100 - used), resetsAt: reset });
  }
  return out;
}

function readStore(home) {
  try {
    const providers = JSON.parse(readFileSync(join(home, '.cache/road-map-journal/limits.json'), 'utf8'))?.providers;
    return providers && typeof providers === 'object' ? providers : null;
  } catch { return null; }
}

async function probeCodex(home) {
  const { probeProvider } = await import(join(home, '.local/share/road-map-journal/roadctl.mjs'));
  return probeProvider('codex', { probe: 'codex' }, {
    env: { HOME: home, PATH: `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin`, ROADCTL_PROBE_TIMEOUT_MS: '6000' },
  });
}

// Pin the reviewed T3 client. Never follow a user-supplied import path or send a prompt.
async function probeGlm(home) {
  const { QuotaClient } = await import(join(home,
    '.t3/tools/glm-acp-agent/1.21.1/npm/lib/node_modules/glm-acp-agent/dist/llm/quota-client.js'));
  const snapshot = await new QuotaClient({ timeoutMs: 6000 }).getUsage();
  if (snapshot.unavailable || snapshot.stale !== false) return null;
  const windows = snapshot.windows.filter(w => w.unit !== 'calls' && [300, 10080].includes(w.windowDurationMins))
    .map(w => ({ name: w.windowDurationMins === 300 ? 'five_hour' : 'seven_day',
      used_percent: w.usedPercent, resets_at: w.resetsAt }));
  return { provider: 'z.ai', state: 'known', measured_at: snapshot.checkedAt, windows };
}

function measurement(provider, source, entry, now) {
  if (entry?.state !== 'known' || (entry.provider != null && entry.provider !== provider)) return row(provider, 'unknown');
  const measured = typeof entry.measured_at === 'string' ? Date.parse(entry.measured_at) : NaN;
  const windows = now >= measured && now - measured <= FRESH_MS ? freshWindows(entry.windows, now) : [];
  return row(provider, windows.length ? 'observed' : 'stale', source, Number.isFinite(measured) ? iso(measured) : null, windows);
}

// Share only an in-flight call to the same installation. A later launch
// and the worker's independent review always get a new live measurement.
const inFlight=new Map();
function liveProbe(home,codex) {
  const key=JSON.stringify([home,codex]);
  if (!inFlight.has(key)) {
    const pending=(codex?probeCodex(home):probeGlm(home)).finally(()=>inFlight.delete(key));
    inFlight.set(key,pending);
  }
  return inFlight.get(key);
}

// Only fixed account queries. Never execute a command or model probe from the registry.
export async function observeLimits(providers, { liveCodex = false, liveGlm = false, home = homedir(), now } = {}) {
  let store;
  return Promise.all(providers.map(async provider => {
    if (provider === 'deepseek') return row(provider, 'metered');
    if (!['codex', 'z.ai', 'xai-subscription'].includes(provider)) return row(provider, 'unknown');
    const codex = provider === 'codex' && liveCodex === true;
    if (codex || (provider === 'z.ai' && liveGlm === true)) {
      try {
        const probe = await liveProbe(home,codex);
        // A live provider may timestamp at request start. If wall time stepped
        // back, wait once, never admit a future measurement or extend a window.
        let at = now ?? Date.now();
        const skew = Date.parse(probe?.measured_at) - at;
        if (now == null && probe?.state === 'known' && skew > 0 && skew <= 2000) {
          await delay(skew + 1);
          at = Date.now();
        }
        const result = measurement(provider, codex ? 'codex' : 'glm-agent', probe, at);
        if (result.state === 'observed') return result;
      } catch { /* Missing client or failed lookup. Only the provider's cache may answer. */ }
    }
    if (store === undefined) store = readStore(home);
    return measurement(provider, 'cache', store?.[provider], now ?? Date.now());
  }));
}
