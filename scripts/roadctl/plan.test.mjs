// P5.34 early slice: `roadctl plan check FILE` (module plan.mjs). Read only, no model, no network. Fixtures only.
// Run: node --test scripts/roadctl/plan.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HASH_KEY, approvalHash } from './approval-hash.mjs';
import { checkPlan, coalescePlannerTriggers, DEFAULT_MAX_CARDS, planPackageHash, replanPolicy } from './plan.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SELF = path.join(here, '..', 'roadctl.mjs');
const MANDATE = (o = {}) => `---\nmandate: 1\nlevel: ${o.level ?? 'L3'}\nkinds: fix, docs\nmax_size: M\nbudget: cards_per_day=2, runs_per_week=10\n${o.extra ?? ''}---\n\n## Goals\n- G1 (priority 1): finish\n\n## Forbidden\n- main\n`;
const CARD = (id, title) => `---\nid: ${id}\ntitle: ${title}\nstatus: ready\nas_of: 2026-11-10\n---\n\n## Goal\nx\n\n## Acceptance\n- [ ] a1: it works\n`;
const good = (key, over = {}) => ({ key, title: `Task ${key}`, goal: 'do it', criteria: [{ id: 'a1', text: `works ${key}`, check: 'test: node --test x' }], kind: 'fix', size: 'S', env: 'Local', role: 'worker', effects: 'scripts/ only', stop_conditions: 'stop on a red test', roadmap: 'P5.34', mandate_goal: 'G1', ...over });

function rig({ mandate, cards = {}, reg, requires = '0.8.0' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-plan-'));
  const board = path.join(dir, 'ws', 'projects', 'app', 'board');
  fs.mkdirSync(path.join(board, 'cards'), { recursive: true });
  fs.writeFileSync(path.join(board, 'config.json'), JSON.stringify({ board_version: 1, title: 'App', status_map: {}, requires }));
  for (const [id, t] of Object.entries(cards)) fs.writeFileSync(path.join(board, 'cards', `${id}.md`), CARD(id, t));
  const approve = (t) => `${t.replace(/\n---\n/, `\napproved: Owner, 2026-11-10\n${HASH_KEY}: ${approvalHash(t)}\n---\n`)}`;
  if (mandate) fs.writeFileSync(path.join(board, 'mandate.md'), mandate.approved === false ? mandate.text : approve(mandate.text));
  const regFile = path.join(dir, 'registry.json');
  if (reg) fs.writeFileSync(regFile, JSON.stringify(reg));
  const env = { ...process.env, HOME: dir, USER: 'tester', XDG_STATE_HOME: path.join(dir, 's'), XDG_CONFIG_HOME: path.join(dir, 'c'), ROADCTL_WORKSPACE: path.join(dir, 'ws'), ROADCTL_REGISTRY: reg ? regFile : path.join(dir, 'none.json'), ROADCTL_DATE: '2026-11-10' };
  const snap = () => fs.readdirSync(dir, { recursive: true }).map((f) => `${f}:${fs.statSync(path.join(dir, f)).mtimeMs}`).sort().join('\n');
  const check = (plan, extra = []) => {
    const f = path.join(dir, 'proposal.json');
    fs.writeFileSync(f, typeof plan === 'string' ? plan : JSON.stringify(plan));
    const before = snap();
    const r = spawnSync(process.execPath, [SELF, 'plan', 'check', f, '--board', board, ...extra], { cwd: dir, encoding: 'utf8', env });
    assert.equal(snap(), before, 'plan check writes nothing');
    return r;
  };
  const json = (plan) => { const r = check(plan, ['--json']); return { status: r.status, ...JSON.parse(r.stdout) }; };
  const mandateCheck = () => spawnSync(process.execPath, [SELF, 'mandate', 'check', '--board', board], { cwd: dir, encoding: 'utf8', env });
  const cli = (args, over = {}) => spawnSync(process.execPath, [SELF, ...args, '--board', board], { cwd: dir, encoding: 'utf8', env: { ...env, ...over } });
  const course = () => {
    const f = path.join(dir, 'course-proposal.json'); fs.writeFileSync(f, JSON.stringify({ course: 1, objective: 'ship', added: [], deferred: [] }));
    const preview = cli(['course', 'preview', f, '--json']); assert.equal(preview.status, 0, preview.stderr);
    const token = JSON.parse(preview.stdout).confirmation_hash;
    const confirmed = cli(['course', 'confirm', f, '--hash', token, '--by', 'Owner']); assert.equal(confirmed.status, 0, confirmed.stderr);
    return JSON.parse(cli(['course', 'show']).stdout).course.current;
  };
  const apply = (plan, over = {}) => { const f = path.join(dir, 'apply.json'); fs.writeFileSync(f, JSON.stringify(plan)); return cli(['plan', 'apply', f, '--as', 'planner@home'], over); };
  return { check, json, board, mandateCheck, cli, course, apply, dir, env };
}
const L3 = { text: MANDATE() };
const codes = (r, i = 0) => r.cards[i].reasons.map((x) => x.code);

test('duplicate proposal keys are refused before dependency resolution', () => {
  const r = rig({}).json({ plan: 1, cards: [good('c1', { mandate_goal: '' }), good('c1', { title: 'Other', mandate_goal: '' })] });
  assert.equal(r.status, 1);
  assert.ok(codes(r, 1).includes('duplicate-key'));
});

test('P5.34 a1: correct cards are accepted; inside an approved L3 mandate they are in-mandate, exit 0', () => {
  const r = rig({ mandate: L3 }).json({ plan: 1, cards: [good('c1'), good('c2', { depends_on: ['c1'], mandate_goal: 'G1', criteria: [{ id: 'a1', text: 'other', check: 'review: owner reads it' }] })] });
  assert.equal(r.status, 0);
  assert.equal(r.result, 'proposed');
  assert.deepEqual(r.cards.map((c) => c.result), ['in-mandate', 'in-mandate']);
  assert.equal(r.limit, DEFAULT_MAX_CARDS);
});

test('P5.34 a1: refusal table: no goal, no criterion, no link, unknown goal', () => {
  const r = rig({ mandate: L3 }).json({ plan: 1, cards: [good('c1', { goal: '' }), good('c2', { criteria: [] }), good('c3', { criteria: [{ id: 'a1', text: 'x', check: '' }] }), good('c4', { mandate_goal: '', roadmap: '' }), good('c5', { mandate_goal: 'G9' })] });
  assert.equal(r.status, 1);
  assert.deepEqual(r.cards.map((c) => codes(r, r.cards.indexOf(c))), [['no-goal'], ['no-criterion'], ['no-criterion'], ['no-link'], ['unknown-goal']]);
  assert.ok(r.reasons_table['no-goal'] && r.reasons_table['dependency-cycle'], 'the output carries the table of reasons');
});

test('P5.34 a1: card limit (mandate plan_max_cards, else the built-in default), duplicates, dependencies', () => {
  const m = { text: MANDATE({ extra: 'plan_max_cards: 2\n' }) };
  const r = rig({ mandate: m, cards: { 'P1.1': 'Fix The Login!' } }).json({ plan: 1, cards: [good('c1', { title: 'fix the login' }), good('c2'), good('c3')] });
  assert.equal(r.limit, 2);
  assert.deepEqual(codes(r, 0), ['duplicate']);
  assert.deepEqual(codes(r, 2), ['over-limit']);
  const d = rig({}).json({ plan: 1, cards: [good('c1', { mandate_goal: '' }), good('c2', { title: 'TASK c1', mandate_goal: '' }), good('c3', { title: 'z', depends_on: ['c4', 'P1.1', 'nope'], mandate_goal: '' }), good('c4', { title: 'y', depends_on: ['c3'], mandate_goal: '' })] });
  assert.deepEqual(codes(d, 1), ['duplicate-in-file']);
  assert.deepEqual(codes(d, 2).sort(), ['dependency-cycle', 'unknown-dependency', 'unknown-dependency']);
  assert.deepEqual(codes(d, 3), ['dependency-cycle']);
  const g = rig({ mandate: L3 }).json({ plan: 1, cards: [good('c1'), good('c2', { title: 'another title' })] }); // same goal, same criteria
  assert.deepEqual(codes(g, 1), []);
  const same = rig({ mandate: L3 }).json({ plan: 1, cards: [good('c1'), good('c2', { title: 'another title', criteria: good('c1').criteria })] });
  assert.deepEqual(codes(same, 1), ['duplicate-in-file']);
  assert.deepEqual(rig({}).json({ plan: 1, cards: [good('c1', { depends_on: ['c1'] })] }).cards[0].reasons.map((x) => x.code), ['dependency-cycle']);
});

test('P5.34 a1: kind or size outside the mandate is a valid proposal, not an error; unclear size is not normalised to S', () => {
  const r = rig({ mandate: L3 }).json({ plan: 1, cards: [good('c1', { kind: 'feature' }), good('c2', { size: 'L' }), good('c3', { size: '' }), good('c4', { mandate_goal: '' })] });
  assert.equal(r.status, 0);
  assert.deepEqual(r.cards.map((c) => c.result), ['proposed', 'proposed', 'proposed', 'proposed']);
  assert.match(r.cards[0].notes.join(';'), /outside the mandate/);
  assert.match(r.cards[1].notes.join(';'), /above max_size/);
  assert.match(r.cards[2].notes.join(';'), /no size/);
});

test('P5.34 a1: a milestone section is checked for form only and never applied', () => {
  const ok = rig({}).json({ plan: 1, cards: [good('c1', { mandate_goal: '' })], milestones: [{ title: 'M', cards: ['c1'], meaning: 'm', goal_check: 'g' }] });
  assert.deepEqual([ok.status, ok.milestones], [0, { checked: true, problems: [], applied: false }]);
  const bad = rig({}).json({ plan: 1, cards: [good('c1', { mandate_goal: '' })], milestones: [{ title: 'M', cards: ['zz'], meaning: 'm' }] });
  assert.equal(bad.status, 1);
  assert.equal(bad.file_reasons[0].code, 'bad-milestone');
});

test('P5.34 a1: not a proposal at all is refused with bad-file; text output has the table of reasons', () => {
  const r = rig({});
  assert.equal(r.json('{').status, 1);
  assert.equal(r.json({ plan: 2, cards: [] }).file_reasons[0].code, 'bad-file');
  const t = r.check({ plan: 1, cards: [good('c1', { goal: '' })] });
  assert.equal(t.status, 1);
  assert.match(t.stdout, /refusal reasons:\n\s+no-goal\s+the card has no goal/);
  assert.equal(r.check({ plan: 1, cards: [good('c1')] }).status === 0, true);
});

test('P5.34 a11: without a mandate the only positive result is proposed', () => {
  const r = rig({}).json({ plan: 1, cards: [good('c1')] });
  assert.deepEqual([r.status, r.mandate, r.cards[0].result], [0, null, 'proposed']);
  assert.match(r.cards[0].notes.join(';'), /no mandate/);
});

test('P5.34 a11: L2, unapproved, changed and malformed mandates never give in-mandate', () => {
  for (const m of [{ text: MANDATE({ level: 'L2' }) }, { text: MANDATE(), approved: false }, { text: MANDATE({ extra: 'plan_max_cards: x\n' }) }]) {
    const r = rig({ mandate: m }).json({ plan: 1, cards: [good('c1')] });
    assert.equal(r.cards[0].result, 'proposed', JSON.stringify(m));
  }
  const c = rig({ mandate: L3 });
  fs.appendFileSync(path.join(c.board, 'mandate.md'), '- more\n'); // an edit after approval
  assert.equal(c.json({ plan: 1, cards: [good('c1')] }).cards[0].result, 'proposed');
});

test('P5.34 a11: missing, template or unknown env, role, effects, stop conditions and check methods never become permission', () => {
  const reg = { environments: { Local: { machine: 'm' } }, preference: { worker: ['a@m'] } };
  const m = rig({ mandate: L3, reg });
  assert.equal(m.json({ plan: 1, cards: [good('c1')] }).cards[0].result, 'in-mandate', 'the control: a fully defined card');
  const variants = { env: ['', 'TBD', '(env)', 'Nowhere'], role: ['', 'todo', 'wizard'], effects: ['', 'n/a', '...'], stop_conditions: ['', '<fill in>', 'none'] };
  for (const [k, vs] of Object.entries(variants)) for (const v of vs) assert.equal(m.json({ plan: 1, cards: [good('c1', { [k]: v })] }).cards[0].result, 'proposed', `${k}=${JSON.stringify(v)}`);
  for (const check of ['TBD', 'magic: do it', 'test:', 'just look']) {
    const r = m.json({ plan: 1, cards: [good('c1', { criteria: [{ id: 'a1', text: 'x', check: 'test: ok' }, { id: 'a2', text: 'y', check }] })] });
    assert.equal(r.cards[0].result, 'proposed', check);
  }
  const x = m.json({ plan: 1, cards: [good('c1', { env: 'Nowhere' })] });
  assert.match(x.cards[0].notes.join(';'), /not described in the registry/);
});

test('P5.34 a11: read only: no write, no start; the command is a help-documented read command', () => {
  const r = rig({ mandate: L3 }); // rig.check asserts that no file changed or appeared
  assert.equal(r.check({ plan: 1, cards: [good('c1')] }).status, 0);
  const help = spawnSync(process.execPath, [SELF, 'help', 'plan'], { encoding: 'utf8' });
  assert.match(help.stdout, /\[read\]|read/);
  assert.equal(spawnSync(process.execPath, [SELF, 'plan', 'apply', 'x'], { encoding: 'utf8' }).status, 2);
});

test('P5.34: a mandate with plan_max_cards needs requires 0.11.0, so an older copy on another always-on machine refuses the board instead of reading the mandate as malformed', () => {
  const m = { text: MANDATE({ extra: 'plan_max_cards: 3\n' }) };
  const low = rig({ mandate: m }).mandateCheck();
  assert.match(`${low.stdout}${low.stderr}`, /plan_max_cards needs the board to require roadctl 0\.11\.0/);
  const ok = rig({ mandate: m, requires: '0.11.0' }).mandateCheck();
  assert.doesNotMatch(`${ok.stdout}${ok.stderr}`, /plan_max_cards needs/);
  assert.equal(rig({ mandate: m, requires: '0.11.0' }).json({ plan: 1, cards: [good('c1')] }).cards[0].result, 'in-mandate');
});

test('P5.34 a2-a6 a16: apply writes ready/proposed cards, basis and milestone; a repeated package is a no-op', () => {
  const r = rig({ mandate: L3, requires: '0.18.0' }), c = r.course();
  const plan = { plan: 1, source: 'mandate', basis: { mandate: c.mandate, course: c.revision, generation: c.generation }, cards: [good('P9.1'), good('P9.2', { kind: 'feature', questions: [{ prompt: 'Expand scope?', recommendation: 'Keep it proposed' }] })] };
  const first = r.apply(plan); assert.equal(first.status, 0, first.stderr);
  const one = fs.readFileSync(path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards')).find((x) => x.startsWith('P9.1-'))), 'utf8');
  const two = fs.readFileSync(path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards')).find((x) => x.startsWith('P9.2-'))), 'utf8');
  assert.match(one, /^status: ready$/m); assert.doesNotMatch(one, /by_mandate:/); assert.match(one, new RegExp(`^plan_course: ${c.revision}$`, 'm'));
  assert.match(two, /^status: idea$/m); assert.match(two, /^proposed: sha256-v1:/m); assert.match(two, /recommendation: Keep it proposed/);
  const before = fs.readdirSync(path.join(r.board, 'cards')).sort();
  const again = r.apply(plan); assert.equal(again.status, 0, again.stderr); assert.match(again.stdout, /already applied/); assert.deepEqual(fs.readdirSync(path.join(r.board, 'cards')).sort(), before);
});

test('P5.34 a2 a5 a10: changed mandate yields only proposed, visible in inbox with grilling questions', () => {
  const r = rig({ mandate: L3, requires: '0.18.0' }), c = r.course();
  fs.appendFileSync(path.join(r.board, 'mandate.md'), '\nchanged\n');
  const plan = { plan: 1, basis: { mandate: c.mandate, course: c.revision, generation: c.generation }, cards: [good('P9.1', { questions: [{ prompt: 'Keep this scope?', recommendation: 'Review it with grilling' }] })] };
  // The exact content revision is still the package basis, but changed approval removes auto-admission.
  const current = r.cli(['mandate', 'show', '--json']);
  plan.basis.mandate = JSON.parse(current.stdout).hash;
  fs.writeFileSync(path.join(r.board, 'course.json'), fs.readFileSync(path.join(r.board, 'course.json'), 'utf8').replaceAll(c.mandate, plan.basis.mandate));
  const applied = r.apply(plan); assert.equal(applied.status, 0, applied.stderr);
  const card = fs.readFileSync(path.join(r.board, 'cards', fs.readdirSync(path.join(r.board, 'cards'))[0]), 'utf8');
  assert.match(card, /^status: idea$/m); assert.match(card, /^proposed:/m); assert.doesNotMatch(card, /by_mandate:/);
  const inbox = r.cli(['inbox', '--json']); assert.equal(inbox.status, 0, inbox.stderr);
  assert.ok(JSON.parse(inbox.stdout).items.some((x) => x.type === 'proposed' && x.target === 'P9.1'));
});

test('P5.34 a14-a16: stale basis and a late invalid milestone write nothing; interrupted transaction recovers once', () => {
  const r = rig({ mandate: L3, requires: '0.18.0' }), c = r.course(), basis = { mandate: c.mandate, course: c.revision, generation: c.generation };
  const stale = r.apply({ plan: 1, basis: { ...basis, generation: basis.generation + 1 }, cards: [good('P9.1')] });
  assert.equal(stale.status, 2); assert.equal(fs.readdirSync(path.join(r.board, 'cards')).length, 0);
  const bad = r.apply({ plan: 1, basis, cards: [good('P9.1')], milestones: [{ title: 'M', cards: ['missing'], meaning: 'x', goal_check: 'test' }] });
  assert.notEqual(bad.status, 0); assert.equal(fs.readdirSync(path.join(r.board, 'cards')).length, 0);
  const plan = { plan: 1, basis, cards: [good('P9.1'), good('P9.2', { criteria: [{ id: 'a1', text: 'other', check: 'test: x' }] })] };
  const failed = r.apply(plan, { ROADCTL_TEST_PLAN_FAIL_AFTER: '1' }); assert.notEqual(failed.status, 0);
  const recovered = r.apply(plan); assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(fs.readdirSync(path.join(r.board, 'cards')).filter((x) => /^P9\.[12]-/.test(x)).length, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.board, 'plan.json'))).packages.length, 1);
});

test('P5.34 a19: milestone activation requires a fresh review by another canonical model', () => {
  const reg = { providers: { p: { models: { sol: ['Sol'], terra: ['Terra'] } } } };
  const r = rig({ mandate: L3, requires: '0.18.0', reg }), c = r.course();
  const base = { plan: 1, basis: { mandate: c.mandate, course: c.revision, generation: c.generation }, cards: [good('P9.1', { questions: [{ prompt: 'Review?', recommendation: 'Keep proposed if uncertain' }] })], milestones: [{ id: 'M9', title: 'M', cards: ['P9.1'], meaning: 'ship', goal_check: 'test it' }] };
  assert.match(r.apply(base).stderr, /independent plan review/);
  const same = structuredClone(base); same.review = { author_model: 'Sol', reviewer_model: 'Sol', result: 'pass', blockers: [], package_hash: planPackageHash(same) };
  assert.match(r.apply(same).stderr, /different known canonical models/);
  const ok = structuredClone(base); ok.review = { author_model: 'Sol', reviewer_model: 'Terra', result: 'pass', blockers: [], package_hash: planPackageHash(ok) };
  const applied = r.apply(ok); assert.equal(applied.status, 0, applied.stderr); assert.ok(fs.existsSync(path.join(r.board, 'milestones', 'M9.md')));
});

test('P5.34 a15 a20: every trigger coalesces into one reason set', () => {
  assert.deepEqual(coalescePlannerTriggers({ ready: 0, ready_buffer: 2, completion: true, return: true, dependency: true, failure: true, course: true, milestone: true, periodic: true }), ['ready-buffer', 'completion', 'return', 'dependency', 'failure', 'course', 'milestone', 'periodic']);
  assert.deepEqual(coalescePlannerTriggers({ ready: 3, ready_buffer: 2 }), []);
});

test('P5.34 a7 a15: tick table — empty, busy before/after weekly, and both conditions produce at most one planner item', () => {
  const agent = 'planner@home', reg = { agents: { [agent]: { host: 'codex', roles: ['orchestrator'] } } };
  const r = rig({ mandate: L3, requires: '0.18.0', reg }), c = r.course(), config = path.join(r.board, 'config.json');
  fs.writeFileSync(path.join(path.dirname(r.board), 'ROADMAP.md'), '# Roadmap data\n');
  const cfg = JSON.parse(fs.readFileSync(config)); cfg.planner = { agent, ready_buffer: 1, every_days: 7 }; fs.writeFileSync(config, JSON.stringify(cfg));
  const tick = (at) => JSON.parse(r.cli(['tick', '--as', agent, '--no-pull', '--json'], { ROADCTL_NOW: at }).stdout).items.filter((x) => x.kind === 'PLANNER');
  const empty = tick('2026-11-10T12:00:00Z'); assert.equal(empty.length, 1, 'empty + first periodic coalesce');
  assert.match(empty[0].data.roadmap, /Roadmap data/); assert.ok(Array.isArray(empty[0].data.cards));
  fs.writeFileSync(path.join(r.board, 'cards', 'B.md'), CARD('B', 'buffer'));
  fs.writeFileSync(path.join(r.board, 'plan.json'), JSON.stringify({ version: 1, generation: c.generation, packages: [], last_planner_at: '2026-11-10T10:00:00Z' }));
  assert.equal(tick('2026-11-11T10:00:00Z').length, 0, 'busy buffer before weekly');
  assert.equal(tick('2026-11-18T10:00:00Z').length, 1, 'busy buffer after weekly');
  fs.rmSync(path.join(r.board, 'cards', 'B.md'));
  assert.equal(tick('2026-11-18T10:00:00Z').length, 1, 'empty and weekly still one');
});

test('P5.34 a17 a18: horizon permits coarse future outcomes; change boundary is explicit', () => {
  const board = { config: { status_map: {} }, cards: [] }, plan = { plan: 1, cards: [good('c1')], horizon: { current: ['c1'], next: ['risk found'], later: ['project outcome'] } };
  assert.equal(checkPlan(plan, { board, mandate: null }).result, 'proposed');
  assert.equal(checkPlan({ ...plan, horizon: { current: ['missing'], next: [], later: [] } }, { board, mandate: null }).file_reasons[0].code, 'bad-horizon');
  assert.deepEqual(['ready', 'doing', 'done'].map((status) => replanPolicy({ status })), ['apply', 'checkpoint', 'preserve']);
  assert.equal(replanPolicy({ status: 'ready', result_changed: true }), 'proposal');
  assert.equal(replanPolicy({ status: 'ready', critical_path: true }), 'proposal');
});

test('P5.34 a18: apply may reorder an unstarted dependency; active work refuses until checkpoint', () => {
  const ready = rig({ mandate: L3, requires: '0.18.0', cards: { B: 'Existing' } }), c = ready.course(), basis = { mandate: c.mandate, course: c.revision, generation: c.generation };
  const ok = ready.apply({ plan: 1, basis, cards: [], changes: [{ id: 'B', depends_on: ['A'] }] }); assert.equal(ok.status, 0, ok.stderr);
  assert.match(fs.readFileSync(path.join(ready.board, 'cards', 'B.md'), 'utf8'), /^depends_on: A$/m);
  const active = rig({ mandate: L3, requires: '0.18.0', cards: { B: 'Existing' } }), ac = active.course();
  fs.writeFileSync(path.join(active.board, 'cards', 'B.md'), CARD('B', 'Existing').replace('status: ready', 'status: doing'));
  const refused = active.apply({ plan: 1, basis: { mandate: ac.mandate, course: ac.revision, generation: ac.generation }, cards: [], changes: [{ id: 'B', depends_on: ['A'] }] });
  assert.match(refused.stderr, /active-change/); assert.doesNotMatch(fs.readFileSync(path.join(active.board, 'cards', 'B.md'), 'utf8'), /depends_on:/);
});


test('plan check and apply reject dependency header injection without changing cards', () => {
  const r = rig({ mandate: L3, requires: '0.18.0', cards: { B: 'Existing' } }), c = r.course();
  const file = path.join(r.board, 'cards', 'B.md'), before = fs.readFileSync(file, 'utf8');
  for (const dependency of ['A\nstatus: doing', 'A\r\napproved: Owner', 'A\u0000', 'A\u007f', 42]) {
    const plan = { plan: 1, basis: { mandate: c.mandate, course: c.revision, generation: c.generation }, cards: [], changes: [{ id: 'B', depends_on: [dependency] }] };
    const checked = r.json(plan);
    assert.notEqual(checked.status, 0);
    assert.ok(checked.file_reasons.some((x) => x.code === 'bad-dependency'));
    assert.notEqual(r.apply(plan).status, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(fs.existsSync(path.join(r.board, 'plan.json')), false);
  }
});
