import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';

const send = (text, state, usage) => process.stdout.write(JSON.stringify({ text: text?.slice(0, ['dsh','dsh-pro'].includes(process.argv[2]) ? 65536 : 12000), state, usage }) + '\n');
async function codex(prompt) {
  const model=process.argv[2]==='astra' ? 'gpt-6.3-astra' : 'gpt-6.1-terra';
  const child = spawn('/runtime/codex', ['exec', '--ephemeral', '--ignore-user-config', '--ignore-rules',
    '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'multi_agent',
    '--sandbox', 'read-only', '--skip-git-repo-check', '--model', model, '--json', '-'],
    { stdio: ['pipe','pipe','ignore'] });
  const exit = new Promise(resolve => {
    child.once('error', () => resolve(-1));
    child.once('close', code => resolve(code));
  });
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  let usage, text = '', limit = false, completed = false;
  for await (const line of createInterface({ input: child.stdout })) {
    const event = JSON.parse(line);
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
      text = event.item.text;
      send(text);
    }
    if (event.type === 'turn.completed') {
      completed = true;
      if (event.usage) usage = {inputTokens:event.usage.input_tokens, outputTokens:event.usage.output_tokens};
    }
    if (['error','turn.failed'].includes(event.type) && /\b429\b|usage.limit|rate.limit/i.test(event.error?.message || event.message)) limit = true;
  }
  const ok = await exit === 0 && completed && text;
  return { state: ok ? 'completed' : limit ? 'limit' : 'failed', text, usage };
}

const prompt = readFileSync(0, 'utf8');
let lastUpdate = 0;
const onProgress = text => {
  const now = Date.now();
  if (now - lastUpdate >= 500) {
    send(text);
    lastUpdate = now;
  }
};
const result = (process.argv[2] === 'terra' || (process.argv[2]==='astra' && process.argv[3]==='review')) ? await codex(prompt)
  : process.argv[2] !== 'glm' ? await (await import('./dsh.mjs')).runDsh(process.argv[2], prompt)
  : await (await import('./glm.mjs')).runGlm({ cwd: '/work', prompt, onProgress, review:process.argv[3]==='review' });
send(result.text, result.state, result.usage);
