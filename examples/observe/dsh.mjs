import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';

// Pinned headless profile, fresh home. All file operations go through the controller.
export const deepseekModels = { dsh: 'deepseek-flash', 'dsh-pro': 'deepseek-v4-pro' };

export function profile(agent) {
  if (!Object.hasOwn(deepseekModels, agent)) throw Error('Unsupported DSH model');
  const disabled = [
    'hmr','plugin-manager','session-title-llm','session-telemetry-otel','otel','plugin-package-inventory-deepseek',
    'llm-retry','llm-deepseek-account','tool-bash','tool-pwsh','tool-jobs','tool-fs','tool-fs-search',
    'tool-skill','tool-subagent-control','tool-subagent-list-agents','tool-subagent','tool-subagent-fork',
    'tool-workflow','tool-todo','tool-goal','tool-ralph','tool-web','mcp-resources','workflow-ptc','ptc-runtime','plan-mode',
  ];
  return [...disabled.map(id => ({ id, disabled: true })),
    { id: 'agent-default-model', config: { provider: 'deepseek-official', model: deepseekModels[agent] } },
    { id: 'session-log-deepseek', config: { enabled: false } },
    { id: 'llm-deepseek', config: { maxTokens: 6000, thinking: 'disabled' } }];
}

export function parseDsh(err, stdout = '', stderr = '') {
  const events = [];
  let invalid = false;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { invalid = true; }
  }
  const steps = events.filter(e => e?.type === 'status' && e.phase === 'step_end');
  const usage = steps.length === 1 ? steps[0].usage : undefined;
  const fail = (text, state = 'failed') => ({state, text, usage});
  if (err && /\b429\b|rate.limit/i.test(stderr)) return fail('DSH_LIMIT', 'limit');
  if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return fail('DSH_MAX_BUFFER');
  if (err?.killed && err?.signal === 'SIGTERM') return fail('DSH_TIMEOUT');
  if (err) return fail('DSH_PROCESS');
  if (invalid) return fail('DSH_JSON');
  const last = events.at(-1);
  if (last?.type !== 'final' || typeof last.text !== 'string' || !last.text.trim()) return fail('DSH_EMPTY');
  if (last.text.length > 65536) return fail('DSH_TOO_LONG');
  return {state:'completed', text:last.text, usage};
}

export async function runDsh(agent, prompt) {
  const patch = '/tmp/atlas.yml';
  writeFileSync(patch, JSON.stringify(profile(agent)), {flag:'wx', mode:0o600});
  return new Promise(resolve => {
    const child = execFile(process.execPath, ['/runtime/dsh/lib/bin.js', '--profile', 'headless', '--patch', patch, '--json', '-'],
      {timeout: 300000, maxBuffer: 1024 * 1024}, (err, stdout, stderr) => {
        resolve(parseDsh(err, stdout, stderr));
      });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}
