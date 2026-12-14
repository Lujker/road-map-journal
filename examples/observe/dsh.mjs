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

export async function runDsh(agent, prompt) {
  const patch = '/tmp/atlas.yml';
  writeFileSync(patch, JSON.stringify(profile(agent)), {flag:'wx', mode:0o600});
  return new Promise(resolve => {
    const child = execFile(process.execPath, ['/runtime/dsh/lib/bin.js', '--profile', 'headless', '--patch', patch, '--json', '-'],
      {timeout: 300000, maxBuffer: 128 * 1024}, (err, stdout, stderr) => {
        try {
          if (err) throw Error();
          const events = stdout.trim().split('\n').map(line => JSON.parse(line));
          const steps = events.filter(e => e.type === 'status' && e.phase === 'step_end');
          const last = events.at(-1);
          if (last?.type !== 'final' || !last.text?.trim() || last.text.length > 12000) throw Error();
          resolve({state:'completed', text:last.text, usage:steps.length === 1 ? steps[0].usage : undefined});
        } catch { resolve({state:/\b429\b|rate.limit/i.test(stderr) ? 'limit' : 'failed', text:''}); }
      });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}
