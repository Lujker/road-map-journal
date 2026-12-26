import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { observeLimits } from './limits.mjs';

const MIN = 60_000;
const now = Date.parse('2026-12-14T12:00:00Z');
const at = (ms) => new Date(ms).toISOString();

// A fixture home with a limits cache and, optionally, a stub standing in for the installed roadctl module.
// No test touches the real home, imports the real module or runs the real probe.
function fixture(t, providers, source) {
  const root = mkdtempSync(join(tmpdir(), 'rmj-limits-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (providers) {
    mkdirSync(join(root, '.cache/road-map-journal'), { recursive: true });
    writeFileSync(join(root, '.cache/road-map-journal/limits.json'), JSON.stringify({ version: 1, providers }));
  }
  if (source) {
    mkdirSync(join(root, '.local/share/road-map-journal'), { recursive: true });
    writeFileSync(join(root, '.local/share/road-map-journal/roadctl.mjs'), source(root));
  }
  return root;
}

test('the whitelist bounds the answer: deepseek is metered, everything else without data is unknown', async t => {
  const root = fixture(t, {
    deepseek: { state: 'known', measured_at: at(now - MIN), windows: [{ name: 'other', used_percent: 5, resets_at: null }] },
    claude: { state: 'known', measured_at: at(now - MIN), windows: [{ name: 'five_hour', used_percent: 5, resets_at: null }] },
  });
  const rows = await observeLimits(['codex', 'z.ai', 'xai-subscription', 'deepseek', 'claude', 'mystery'], { home: root, now });
  assert.deepEqual(rows, [
    { provider: 'codex', state: 'unknown', source: null, measuredAt: null, windows: [] },
    { provider: 'z.ai', state: 'unknown', source: null, measuredAt: null, windows: [] },
    { provider: 'xai-subscription', state: 'unknown', source: null, measuredAt: null, windows: [] },
    { provider: 'deepseek', state: 'metered', source: null, measuredAt: null, windows: [] },
    { provider: 'claude', state: 'unknown', source: null, measuredAt: null, windows: [] },
    { provider: 'mystery', state: 'unknown', source: null, measuredAt: null, windows: [] },
  ]);
});

test('cache answers only fresh whole windows; stale and unknown carry no numbers and no raw fields', async t => {
  const root = fixture(t, {
    codex: {
      state: 'known', error: null, reserve: { seven_day: 10 },
      source: 'codex app-server account/rateLimits/read (no model)',
      measured_at: at(now - 4 * MIN),
      windows: [
        { name: 'seven_day', used_percent: 4.5, resets_at: at(now + 5 * 24 * 60 * MIN) },
        { name: 'five_hour', used_percent: 80, resets_at: at(now - MIN) },
        { name: 'five_hour', used_percent: 120, resets_at: null },
      ],
    },
    'z.ai': { state: 'known', measured_at: at(now - 6 * MIN), windows: [{ name: 'five_hour', used_percent: 1, resets_at: null }] },
    'xai-subscription': { state: 'unknown', error: 'probe failed', measured_at: at(now - MIN), windows: [] },
  });
  const rows = await observeLimits(['codex', 'z.ai', 'xai-subscription'], { home: root, now });
  assert.deepEqual(rows, [
    { provider: 'codex', state: 'observed', source: 'cache', measuredAt: at(now - 4 * MIN),
      windows: [{ name: 'seven_day', remainingPercent: 95.5, resetsAt: at(now + 5 * 24 * 60 * MIN) }] },
    { provider: 'z.ai', state: 'stale', source: 'cache', measuredAt: at(now - 6 * MIN), windows: [] },
    { provider: 'xai-subscription', state: 'unknown', source: null, measuredAt: null, windows: [] },
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /reserve|error|app-server|probe failed/);
});

test('cache freshness includes five minutes but excludes the next millisecond', async t => {
  const measuredAt = at(now - 5 * MIN);
  const root = fixture(t, {
    codex: { state: 'known', measured_at: measuredAt, windows: [{ name: 'five_hour', used_percent: 25, resets_at: null }] },
  });
  assert.deepEqual(await observeLimits(['codex'], { home: root, now }), [
    { provider: 'codex', state: 'observed', source: 'cache', measuredAt,
      windows: [{ name: 'five_hour', remainingPercent: 75, resetsAt: null }] },
  ]);
  assert.deepEqual(await observeLimits(['codex'], { home: root, now: now + 1 }), [
    { provider: 'codex', state: 'stale', source: 'cache', measuredAt, windows: [] },
  ]);
});

test('cache rejects a measurement one millisecond in the future', async t => {
  const measuredAt = at(now + 1);
  const root = fixture(t, {
    codex: { state: 'known', measured_at: measuredAt, windows: [{ name: 'five_hour', used_percent: 25, resets_at: null }] },
  });
  assert.deepEqual(await observeLimits(['codex'], { home: root, now }), [
    { provider: 'codex', state: 'stale', source: 'cache', measuredAt, windows: [] },
  ]);
});

test('liveCodex measures codex once through the installed module with the minimal env', async t => {
  const root = fixture(t,
    {
      codex: { state: 'known', measured_at: at(now - MIN), windows: [{ name: 'seven_day', used_percent: 4, resets_at: null }] },
      'z.ai': { state: 'known', measured_at: at(now - MIN), windows: [{ name: 'five_hour', used_percent: 4, resets_at: null }] },
    },
    (root) => `
      import { appendFileSync } from 'node:fs';
      export function probeProvider(id, cfg, opts) {
        appendFileSync(${JSON.stringify(join(root, 'probe-calls.jsonl'))}, JSON.stringify([id, cfg, opts]) + '\\n');
        return { provider: id, state: 'known', measured_at: ${JSON.stringify(at(now - 1000))},
          windows: [{ name: 'five_hour', used_percent: 10, resets_at: ${JSON.stringify(at(now + 60 * MIN))} }] };
      }
    `);
  const rows = await observeLimits(['codex', 'z.ai'], { liveCodex: true, home: root, now });
  assert.deepEqual(rows.find(r => r.provider === 'codex'), { provider: 'codex', state: 'observed', source: 'codex',
    measuredAt: at(now - 1000), windows: [{ name: 'five_hour', remainingPercent: 90, resetsAt: at(now + 60 * MIN) }] });
  assert.deepEqual(rows.find(r => r.provider === 'z.ai'), { provider: 'z.ai', state: 'observed', source: 'cache',
    measuredAt: at(now - MIN), windows: [{ name: 'five_hour', remainingPercent: 96, resetsAt: null }] });
  const calls = readFileSync(join(root, 'probe-calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 1);
  const [id, cfg, opts] = calls[0];
  assert.equal(id, 'codex');
  assert.deepEqual(cfg, { probe: 'codex' });
  assert.deepEqual(opts, { env: { HOME: root, PATH: root + '/.local/bin:/usr/local/bin:/usr/bin:/bin', ROADCTL_PROBE_TIMEOUT_MS: '6000' } });
});

test('a missing, broken or failed probe falls back to the cache; liveCodex=false never imports the module', async t => {
  const fresh = { state: 'known', measured_at: at(now - MIN), windows: [{ name: 'seven_day', used_percent: 4, resets_at: null }] };
  const fromCache = [{ provider: 'codex', state: 'observed', source: 'cache', measuredAt: at(now - MIN),
    windows: [{ name: 'seven_day', remainingPercent: 96, resetsAt: null }] }];
  const absent = fixture(t, { codex: fresh });
  assert.deepEqual(await observeLimits(['codex'], { liveCodex: true, home: absent, now }), fromCache);
  const broken = fixture(t, { codex: fresh }, () => 'throw new Error("not the real probe");');
  assert.deepEqual(await observeLimits(['codex'], { liveCodex: true, home: broken, now }), fromCache);
  const down = fixture(t, { codex: fresh }, (root) => `
    import { appendFileSync } from 'node:fs';
    export function probeProvider() {
      appendFileSync(${JSON.stringify(join(root, 'probe-calls.jsonl'))}, 'called\\n');
      return { provider: 'codex', state: 'unknown', error: 'down', measured_at: ${JSON.stringify(at(now))}, windows: [] };
    }
  `);
  assert.deepEqual(await observeLimits(['codex'], { liveCodex: true, home: down, now }), fromCache);
  assert.equal(readFileSync(join(down, 'probe-calls.jsonl'), 'utf8'), 'called\n');
  const silent = fixture(t, { codex: fresh }, (root) => `
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(join(root, 'imported.txt'))}, 'imported\\n');
    export function probeProvider() { return { provider: 'codex', state: 'known', windows: [] }; }
  `);
  assert.deepEqual(await observeLimits(['codex'], { liveCodex: false, home: silent, now }), fromCache);
  assert.equal(existsSync(join(silent, 'imported.txt')), false);
});

test('GLM only reports fresh model windows, excluding unrelated tool quotas', async t => {
  const home = fixture(t);
  const path = join(home, '.t3/tools/glm-acp-agent/1.21.1/npm/lib/node_modules/glm-acp-agent');
  mkdirSync(join(path, 'dist/llm'), { recursive: true });
  writeFileSync(join(path, 'package.json'), '{"type":"module"}');
  writeFileSync(join(path, 'dist/llm/quota-client.js'), `
    export class QuotaClient {
      async getUsage() {
        return { checkedAt: '${at(now)}', stale: false, windows: [
          { unit: 'calls', windowDurationMins: 300, usedPercent: 99 },
          { unit: 'credits', windowDurationMins: 300, usedPercent: 21 },
          { unit: 'credits', windowDurationMins: 10080, usedPercent: NaN },
        ] };
      }
    }`);
  const [off] = await observeLimits(['z.ai'], { home, now, liveGlm: 'true' });
  assert.equal(off.state, 'unknown');
  const [live] = await observeLimits(['z.ai'], { home, now, liveGlm: true });
  assert.equal(live.source, 'glm-agent');
  assert.deepEqual(live.windows, [{ name: 'five_hour', remainingPercent: 79, resetsAt: null }]);
  const [old] = await observeLimits(['z.ai'], { home, now: now + 6 * MIN, liveGlm: true });
  assert.equal(old.state, 'unknown');
});

test('a live probe crossing a small backward clock step waits once and still applies the time checks', async t=>{
  let first=now-5, stamp=now, reads=0;
  t.mock.method(Date,'now',()=>++reads===1?first:stamp);
  const home=fixture(t,null,()=>`
    export function probeProvider() {return {provider:'codex',state:'known',measured_at:${JSON.stringify(at(now))},
      windows:[{name:'five_hour',used_percent:25,resets_at:${JSON.stringify(at(now+10))}}]};}
  `);
  const query=async options=>(await observeLimits(['codex'],{home,liveCodex:true,...options}))[0];
  assert.equal((await query()).source,'codex');
  assert.equal(reads,2);
  // A second backward step, a large correction, an explicit observation time and an expired window must all fail closed.
  for(const ms of [-1,-4000,10]) {
    stamp=now+ms;first=ms===-4000 ? stamp : now-5;reads=0;
    assert.notEqual((await query()).state,'observed');
    assert.equal(reads,ms===-4000 ? 2 : 3);
  }
  assert.notEqual((await query({now:now-1})).state,'observed');
});

test('concurrent reads of one subscription coalesce without caching a later launch or another account',async t=>{
  const create=()=>fixture(t,null,root=>`
    import {appendFileSync} from 'node:fs';
    let count=0;
    export async function probeProvider() {
      const n=++count;
      appendFileSync(${JSON.stringify(join(root,'calls'))},'1');
      await new Promise(resolve=>setTimeout(resolve,30));
      if (n===2) throw Error('Temporary outage');
      return {state:'known',measured_at:${JSON.stringify(at(now-1000))},windows:[{name:'five_hour',used_percent:n===1?10:80}]};
    }
  `);
  const a=create(),b=create();
  const read=(home,stamp=now)=>observeLimits(['codex'],{home,liveCodex:true,now:stamp}).then(([r])=>r);
  const calls=home=>readFileSync(join(home,'calls'),'utf8').length;
  const [first,second,other,expired]=await Promise.all([read(a),read(a),read(b),read(a,now+6*MIN)]);
  assert.deepEqual(first,second);
  assert.equal(first.windows[0].remainingPercent,90);
  assert.equal(other.windows[0].remainingPercent,90);
  // A stale live observation falls through to the absent cache.
  assert.equal(expired.state,'unknown');
  assert.deepEqual(expired.windows,[]);
  assert.equal(calls(a),1);assert.equal(calls(b),1);
  assert.equal((await read(a)).state,'unknown');
  assert.equal((await read(a)).windows[0].remainingPercent,20);
  assert.equal(calls(a),3);
});
