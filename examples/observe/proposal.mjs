import { execFile } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sensitive } from './checkout.mjs';
import { launchEnv, valid } from './rmj.mjs';

const exec = promisify(execFile);
const field = maxLength => ({ type: 'string', minLength: 1, maxLength });
const choice = (...values) => ({ type: 'string', enum: values });
const fields = {
  key: field(48), title: field(160), goal: field(500), effects: field(500),
  acceptance: field(500), check: { ...field(300), description: 'Verification method and command, e.g. test: node --test x.test.mjs' },
  roadmap: { ...field(48), description: 'Existing roadmap item such as P7.4. Omission causes no-link refusal.' },
  stop_conditions: field(300), kind: choice('fix','feature','docs','tests','refactor','research'),
  size: choice('S','M','L'), agent: choice('auto','terra','glm'),
  depends_on: { type: 'array', maxItems: 8, uniqueItems: true, items: field(48) },
};
const required = ['key','title','goal','effects','acceptance','check'];
export const proposalSchema = {
  goal: field(1000),
  subtasks: { type: 'array', minItems: 1, maxItems: 5, items: {
    type: 'object', additionalProperties: false, properties: fields, required,
  } },
};

function clean(value, spec) {
  if (typeof value !== 'string' || !value.trim() || value.length > spec.maxLength ||
      /[\u0000-\u001f\u007f]/.test(value) || sensitive.test(value) ||
      (spec.enum && !spec.enum.includes(value))) throw Error('Invalid proposal field');
  return value.trim();
}

function card(item) {
  if (!item || !required.every(k => Object.hasOwn(item, k)) ||
      Object.keys(item).some(k => !Object.hasOwn(fields, k))) throw Error('Invalid subtask');
  const { depends_on = [], ...rest } = item;
  if (!valid(item.key) || !Array.isArray(depends_on) || depends_on.length > fields.depends_on.maxItems ||
      new Set(depends_on).size !== depends_on.length || depends_on.some(d => !valid(d) || d.length > 48))
    throw Error('Invalid proposal keys');
  const { acceptance, check, ...values } = Object.fromEntries(Object.entries(rest).map(([k,v]) => [k, clean(v, fields[k])]));
  return { kind: 'fix', size: 'S', env: 'Local', role: 'worker', agent: 'auto',
    stop_conditions: 'Stop on failed checks or changes beyond effects.', ...values,
    criteria: [{ id: 'a1', text: acceptance, check }], depends_on };
}

function related(rows, goal) {
  const words = [...new Set(goal.toLowerCase().match(/[\p{L}\d.]{3,}/gu))];
  return rows.filter(r => valid(r.id) && typeof r.title === 'string' && !sensitive.test(r.title))
    .map(({ id, title, status }) => ({ id, title: title.slice(0,160), status,
      score: words.filter(w => (id + ' ' + title).toLowerCase().includes(w)).length }))
    .filter(r => r.score).sort((a,b) => b.score - a.score).slice(0,5).map(({ score, ...row }) => row);
}

export async function propose(config, args, guard) {
  guard();
  const { project, subtasks } = args;
  const goal = clean(args.goal, proposalSchema.goal);
  if (!valid(project) || !Object.hasOwn(config.projects, project) || !valid(config.projects[project].rmjProfile))
    throw Error('Expected managed project');
  const { root } = config.projects[project];
  const board = join(config.workspace, 'projects', project, 'board');
  if (realpathSync(board) !== board || realpathSync(root) !== root) throw Error('Invalid RMJ paths');
  if (subtasks !== undefined && (!Array.isArray(subtasks) || !subtasks.length || subtasks.length > proposalSchema.subtasks.maxItems))
    throw Error('Invalid subtask count');
  const cards = subtasks?.map(card);
  const read = async (...cmd) => {
    guard();
    const options = { cwd: root, env: launchEnv(config), timeout: 15000, maxBuffer: 8 << 20 };
    const { stdout, code } = await exec(join(homedir(), '.local/bin/roadctl'), [...cmd, '--json', '--board', board], options)
      .catch(e => { if (e.code === 1 && cmd[0] === 'plan' && e.stdout) return e; throw Error('RMJ read failed'); });
    guard();
    const result = JSON.parse(stdout);
    if (code && result.result !== 'refused') throw Error('RMJ check failed');
    return result;
  };
  const response = { applied: false, project, goal, related: related(await read('list'), goal) };
  if (!cards) return response;
  // The requested agent is advisory metadata only. Never invoke plan apply or an executor.
  const proposal = { plan: 1, source: 'channel', cards };
  const dir = mkdtempSync(join(tmpdir(), 'atlas-plan-'));
  try {
    const file = join(dir, 'plan.json');
    writeFileSync(file, JSON.stringify(proposal), { flag: 'wx', mode: 0o600 });
    const { result, limit, file_reasons, cards: checked } = await read('plan', 'check', file);
    return { ...response, proposal, check: { result, limit, file_reasons,
      cards: checked.map(({ key, result, reasons, notes }) => ({ key, result, reasons, notes })) } };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
