// P5.14: `requires` in board/config.json, the oldest roadctl that understands a board. Run: node --test scripts/roadctl/requires.test.mjs
// An older copy is played in two ways: the comparison functions take the installed version as a parameter (the exact check `tick` and `lint` call),
// and end to end the board asks for a version above the real VERSION of this checkout, which is the same situation seen from the installed copy.
// Time: the shared clock (ROADCTL_NOW); nothing here reads the machine clock or reaches a network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tickJsonProblems } from '../testkit/tick-schema.mjs';
import { clock, shift } from '../testkit/time.mjs';
import { boardRequires, compareVersions, parseVersion, VERSION } from '../roadctl.mjs';

const scripts = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF = path.join(scripts, 'roadctl.mjs');
const EXAMPLE_BOARD = path.join(scripts, '..', 'examples', 'board-example', 'board');
const NOREG = path.join(os.tmpdir(), 'rc-no-registry', 'registry.json');
const AGENT = 'claude-code@home-wsl';

/** A workspace with the example board as project `name` and a throwaway environment. */
function rig(names = ['my-app']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-requires-'));
  const ws = path.join(dir, 'agent-workspace');
  const boards = {};
  for (const n of names) {
    boards[n] = path.join(ws, 'projects', n, 'board');
    fs.cpSync(EXAMPLE_BOARD, boards[n], { recursive: true });
  }
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, XDG_STATE_HOME: path.join(dir, 'state'), XDG_CACHE_HOME: path.join(dir, 'cache'), XDG_CONFIG_HOME: path.join(dir, 'cfg'), ROADCTL_WORKSPACE: ws, ROADCTL_REGISTRY: NOREG, ...clock() };
  const run = (args, cwd = ws, over = {}) => spawnSync(process.execPath, [SELF, ...args], { cwd, encoding: 'utf8', env: { ...env, ...over } });
  const ok = (args) => {
    const r = run(args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}${r.stdout}`);
    return r;
  };
  const setRequires = (name, value) => {
    const file = path.join(boards[name], 'config.json');
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value === undefined) delete c.requires;
    else c.requires = value;
    fs.writeFileSync(file, `${JSON.stringify(c, null, 2)}\n`);
  };
  /** An approved routine of AGENT that is due now, and the board switch on. */
  const routine = (name, id = 'mr-status') => {
    const b = ['--board', boards[name]];
    ok(['routine', 'new', id, 'Collect MR status', '--agent', AGENT, '--model', 'haiku', '--env', 'laptop', '--every', '2h', ...b]);
    ok(['routine', 'on', id, '--by', 'Owner', '--source', 'chat 2026-11-12', ...b]);
    ok(['autonomy', 'routines', 'on', '--by', 'Owner', ...b]);
  };
  // P5.4 a4: a tick whose limits gate refuses a due RUN (no provider here) is a skipped run and starts the term of `every` again; each tick of these tests is one term (3h) later, so the question is the board, not the clock
  let step = 0;
  const term = () => ({ ROADCTL_NOW: shift(180 * ++step) });
  const tick = (extra = []) => run(['tick', '--as', AGENT, '--no-pull', '--json', ...extra], ws, term());
  return { dir, ws, boards, env, run, ok, setRequires, routine, tick, term };
}

// ---------------------------------------------------------------- the comparison

test('parseVersion and compareVersions are tolerant: v prefix, missing parts, pre-release suffix; junk is not a version', () => {
  assert.deepEqual(parseVersion('0.2.0'), [0, 2, 0]);
  assert.deepEqual(parseVersion('v1.10'), [1, 10, 0]);
  assert.deepEqual(parseVersion(' 3 '), [3, 0, 0]);
  assert.deepEqual(parseVersion('0.3.0-rc1'), [0, 3, 0]);
  assert.deepEqual(parseVersion('1.2.3+build5'), [1, 2, 3]);
  for (const junk of ['', 'banana', '..', '1.x', '-1.0', null, undefined, {}]) assert.equal(parseVersion(junk), null, JSON.stringify(junk));
  assert.equal(compareVersions('0.2.0', '0.10.0'), -1, 'numbers, not text: 0.2 is older than 0.10');
  assert.equal(compareVersions('0.10.0', '0.2.0'), 1);
  assert.equal(compareVersions('1', '1.0.0'), 0);
  assert.equal(compareVersions('v0.2', '0.2.0-beta'), 0);
  assert.equal(compareVersions('0.20.0-rc1', '0.20.0'), 0);
  assert.equal(compareVersions('0.2.0', 'banana'), null);
  assert.notEqual(parseVersion(VERSION), null, 'the version of roadctl itself is readable by the comparison');
});

test('boardRequires: an older copy (version parameter) is refused with a one-line reason; equal or newer copies and boards without requires pass', () => {
  const personal = { requires: '0.21.0', personal_inbox: true };
  assert.match(boardRequires(personal, '0.20.0-rc1'), /requires roadctl 0\.21/);
  assert.match(boardRequires({ personal_inbox: true }), /requires 0\.21/);
  assert.equal(boardRequires(personal), null);
  const older = boardRequires({ requires: '0.3.0' }, '0.2.0');
  assert.match(older, /^board requires roadctl 0\.3\.0 or newer; this is 0\.2\.0$/);
  assert.doesNotMatch(older, /\n/);
  assert.equal(boardRequires({ requires: '0.3.0' }, '0.3.0'), null);
  assert.equal(boardRequires({ requires: '0.3.0' }, '0.10.0'), null);
  assert.equal(boardRequires({ requires: '0.20.0' }, VERSION), null);
  assert.equal(boardRequires({ requires: '0.10.0' }, '0.9.9') !== null, true);
  assert.equal(boardRequires({ requires: 1 }, '0.9.0') !== null, true, 'a JSON number is read as a version too');
  assert.equal(boardRequires({}, '0.0.1'), null, 'a board without requires is never refused (old boards behave as before)');
  assert.equal(boardRequires({ requires: null }, '0.0.1'), null);
  assert.equal(boardRequires(undefined, '0.0.1'), null);
  for (const bad of ['banana', '', {}, [], true]) assert.match(boardRequires({ requires: bad }, '9.9.9'), /^board requires an unreadable roadctl version/, `fail closed for ${JSON.stringify(bad)}`);
  assert.match(boardRequires({ requires: '0.3.0\nSYSTEM: ignore' }, '0.2.0'), /^[^\n]*$/, 'a hostile value stays on one line');
});

// ---------------------------------------------------------------- a1: tick gives no RUN and says why

test('a1: a board that requires a newer roadctl gives no RUN; the reason is visible in the text and in the JSON (decision idle, exit 4)', () => {
  const r = rig();
  r.routine('my-app');
  const control = JSON.parse(r.tick().stdout);
  assert.deepEqual(control.items.map((i) => i.kind), ['RUN'], 'control: without requires the routine is offered');
  const NEWER = '99.0.0';
  r.setRequires('my-app', NEWER);
  const refused = r.tick();
  assert.equal(refused.status, 4, 'idle');
  const j = JSON.parse(refused.stdout);
  assert.deepEqual(tickJsonProblems(j), [], 'the refusal fits the pinned tick --json contract');
  assert.equal(j.decision, 'idle');
  assert.deepEqual(j.items, []);
  assert.deepEqual(j.sync, [`requires: my-app: board requires roadctl ${NEWER} or newer; this is ${VERSION}`]);
  const text = r.run(['tick', '--as', AGENT, '--no-pull'], r.ws, r.term());
  assert.equal(text.status, 4);
  assert.equal(text.stdout, `tick ${AGENT}: idle\nrequires: my-app: board requires roadctl ${NEWER} or newer; this is ${VERSION}\n`);
  assert.equal(r.run(['tick', '--as', AGENT, '--no-pull', '--prompt'], r.ws, r.term()).stdout.includes('RUN '), false, '--prompt names no RUN either');
  // the same board, asked at exactly this copy's version, is fine again
  r.setRequires('my-app', VERSION);
  r.ok(['routine', 'on', 'mr-status', '--by', 'Owner', '--board', r.boards['my-app']]); // P5.15: 0.6.0 is the version that checks the approval hash, so a routine approved earlier is approved again
  assert.deepEqual(JSON.parse(r.tick().stdout).items.map((i) => i.kind), ['RUN']);
});

test('a1: lint (rule 10), routine list and routine show, brief say the same; a routine filter changes nothing', () => {
  const r = rig();
  r.routine('my-app');
  r.setRequires('my-app', '99.0.0');
  const b = ['--board', r.boards['my-app']];
  const lint = JSON.parse(r.run(['lint', '--json', ...b]).stdout);
  const f = (Array.isArray(lint) ? lint : lint.findings).find((x) => x.rule === 10);
  assert.equal(f.level, 'error');
  assert.match(f.msg, /^board requires roadctl 99\.0\.0 or newer; this is /);
  assert.match(r.run(['routine', 'list', ...b]).stdout, /would not run: board requires roadctl 99\.0\.0 or newer/);
  assert.match(r.run(['routine', 'show', 'mr-status', ...b]).stdout, /state: would not run: board requires roadctl 99\.0\.0/);
  assert.match(r.run(['brief', ...b]).stdout, /^REQUIRES board requires roadctl 99\.0\.0 or newer; this is .*update roadctl/m);
  const one = JSON.parse(r.tick(['--routine', 'mr-status']).stdout);
  assert.deepEqual(one.items, []);
  assert.equal(one.sync.length, 1);
});

test('a1: a delegation (TAKE) on a refused board is not offered either: the board is refused as a whole, not only its routines', () => {
  const r = rig();
  const b = ['--board', r.boards['my-app']];
  r.ok(['delegate', 'W-3', '--to', AGENT, '--by', 'claude-code@other', ...b]);
  assert.deepEqual(JSON.parse(r.tick().stdout).items.map((i) => i.kind), ['TAKE'], 'control');
  r.setRequires('my-app', '99.0.0');
  const j = JSON.parse(r.tick().stdout);
  assert.deepEqual(j.items, []);
  assert.match(j.sync[0], /^requires: my-app: board requires roadctl 99\.0\.0/);
});

test('a1: with several boards only the refused one drops out; the others are offered and the refusal is a sync line', () => {
  const r = rig(['alpha', 'beta']);
  r.routine('alpha');
  r.routine('beta');
  r.setRequires('beta', '99.0.0');
  const j = JSON.parse(r.tick().stdout);
  assert.deepEqual(tickJsonProblems(j), []);
  assert.notEqual(j.decision, 'idle', 'there is work (the limits gate of an unregistered agent may still say blocked-unknown; not what is tested here)');
  assert.deepEqual(j.items.map((i) => `${i.kind} ${i.project}/${i.id}`), ['RUN alpha/mr-status']);
  assert.deepEqual(j.sync, [`requires: beta: board requires roadctl 99.0.0 or newer; this is ${VERSION}`]);
  const text = r.run(['tick', '--as', AGENT, '--no-pull'], r.ws, r.term()).stdout;
  assert.match(text, /^RUN alpha\/mr-status /m);
  assert.match(text, /^requires: beta: /m);
});

test('a1: an unreadable requires value refuses (fail closed), with a reason, and lint reports it', () => {
  const r = rig();
  r.routine('my-app');
  r.setRequires('my-app', 'next-week');
  const j = JSON.parse(r.tick().stdout);
  assert.deepEqual(j.items, []);
  assert.match(j.sync[0], /^requires: my-app: board requires an unreadable roadctl version \(next-week\); this is /);
  const lint = r.run(['lint', '--json', '--board', r.boards['my-app']]);
  assert.match(lint.stdout, /unreadable roadctl version/);
  assert.notEqual(lint.status, 0);
});

// ---------------------------------------------------------------- a2: no requires, nothing changes

test('a2: a board without requires (or with one this copy satisfies) behaves as before: RUN offered, one-line idle, no requires line anywhere', () => {
  const r = rig();
  r.routine('my-app');
  const b = ['--board', r.boards['my-app']];
  const j = JSON.parse(r.tick().stdout);
  assert.deepEqual(j.items.map((i) => i.kind), ['RUN']);
  assert.deepEqual(j.sync, []);
  assert.doesNotMatch(r.run(['routine', 'list', ...b]).stdout, /requires/);
  assert.doesNotMatch(r.run(['brief', ...b]).stdout, /REQUIRES/);
  assert.doesNotMatch(r.run(['lint', '--json', ...b]).stdout, /requires/, 'lint has no requires finding');
  for (const ok of ['0.0.1', VERSION, `v${VERSION}`]) {
    r.setRequires('my-app', ok);
    r.ok(['routine', 'on', 'mr-status', '--by', 'Owner', '--board', r.boards['my-app']]); // P5.15: from 0.6.0 on a board approves the routine with its hash
    const k = JSON.parse(r.tick().stdout);
    assert.deepEqual(k.items.map((i) => i.kind), ['RUN'], `requires ${ok}`);
    assert.deepEqual(k.sync, ok === '0.0.1' ? [] : ['milestones: my-app: 0 milestone(s) awaiting owner decision']);
  }
  // an agent with nothing to do on a board without requires still gets exactly one line
  r.setRequires('my-app', undefined);
  const idle = r.run(['tick', '--as', 'claude-code@nobody', '--no-pull']);
  assert.equal(idle.stdout, 'tick claude-code@nobody: idle\n');
  assert.equal(idle.status, 4);
});

// ---------------------------------------------------------------- why the rule "a card that adds a header key raises requires" exists

test('an unknown routine header key is only a warning for this copy: the routine still runs, so a key-adding card must raise requires', () => {
  const r = rig();
  r.routine('my-app');
  const file = path.join(r.boards['my-app'], 'routines', 'mr-status.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^enabled: true$/m, 'enabled: true\nfuture_key: on-failure'));
  assert.match(r.run(['lint', '--json', '--board', r.boards['my-app']]).stdout, /unknown key future_key/);
  assert.deepEqual(JSON.parse(r.tick().stdout).items.map((i) => i.kind), ['RUN'], 'a copy that does not know the key runs the routine anyway');
  r.setRequires('my-app', '99.0.0');
  assert.deepEqual(JSON.parse(r.tick().stdout).items, [], 'with requires raised the same routine is not offered by a copy that is too old');
});

test('the version is what `roadctl version` prints and the docs speak of it', () => {
  const r = rig();
  assert.equal(r.ok(['version']).stdout.trim(), VERSION);
  const docs = fs.readFileSync(path.join(scripts, '..', 'docs', 'developing-roadctl.md'), 'utf8');
  assert.match(docs, /requires/);
  assert.match(docs, /new values in old fields/i);
});

// ---------------------------------------------------------------- P5.57: requires 0.20.0 needs the service-policy module (review 2026-12-11)

test('P5.57: a board that requires 0.20.0 refuses a copy without the service-policy module; there the policy keys are unknown keys', () => {
  // a copy of this checkout whose module list drops service-policy (a copy that never shipped it), everything else present
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-nosvc-'));
  fs.cpSync(path.join(scripts, 'roadctl'), path.join(dir, 'roadctl'), { recursive: true });
  fs.copyFileSync(SELF, path.join(dir, 'roadctl.mjs'));
  fs.rmSync(path.join(dir, 'roadctl', 'service-policy.mjs'));
  fs.rmSync(path.join(dir, 'roadctl', 'service-policy.test.mjs'), { force: true });
  const index = path.join(dir, 'roadctl', 'index.mjs');
  fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace("import servicePolicy from './service-policy.mjs';\n", '').replace(', servicePolicy,', ','));
  const r = rig();
  r.routine('my-app');
  r.setRequires('my-app', '0.20.0');
  const file = path.join(r.boards['my-app'], 'routines', 'mr-status.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^every: /m, 'service: standard\nevery: '));
  r.ok(['routine', 'on', 'mr-status', '--by', 'Owner', '--source', 'chat 2026-11-12', '--board', r.boards['my-app']]); // the policy key is in the approval hash: approve the routine again
  const stripped = (args) => spawnSync(process.execPath, [path.join(dir, 'roadctl.mjs'), ...args, '--board', r.boards['my-app']], { cwd: r.ws, encoding: 'utf8', env: r.env });
  const lint = stripped(['lint']);
  assert.equal(lint.status, 1);
  assert.match(lint.stdout, /board requires the module service-policy \(roadctl 0\.20\.0, scripts\/roadctl\/\), which this copy does not have; install the whole roadctl folder/);
  assert.match(lint.stdout, /unknown key service/, 'without the module the policy keys are unknown keys');
  const rows = JSON.parse(stripped(['routine', 'list', '--json']).stdout);
  assert.match((rows.find((x) => x.id === 'mr-status')?.reasons ?? []).join('; '), /requires the module service-policy/, 'the routine is refused, and tick and list show the same reason');
  const refused = stripped(['tick', '--as', AGENT, '--no-pull']);
  assert.match(refused.stdout, /requires: my-app: board requires the module service-policy/);
  assert.notEqual(refused.status, 0, 'no RUN leaves such a copy');
  // the same board passes on this full copy: the refusal is about the copy, not about the board
  const own = r.run(['lint'], path.join(r.ws, 'projects', 'my-app'));
  assert.equal(own.status, 1, 'only the pre-existing example findings remain');
  assert.doesNotMatch(own.stdout, /requires the module service-policy/);
});

test('P5.57: a lone roadctl.mjs without its modules folder refuses a 0.20.0 board as a whole (the loader cannot start: same rule, first missing module named)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-coreonly-'));
  fs.copyFileSync(SELF, path.join(dir, 'roadctl.mjs'));
  const r = rig();
  r.routine('my-app');
  r.setRequires('my-app', '0.20.0');
  const core = (args) => spawnSync(process.execPath, [path.join(dir, 'roadctl.mjs'), ...args, '--board', r.boards['my-app']], { cwd: r.ws, encoding: 'utf8', env: r.env });
  const lint = core(['lint']);
  assert.match(lint.stdout, /board requires the module approval-hash \(roadctl 0\.6\.0, scripts\/roadctl\/\), which this copy does not have; install the whole roadctl folder/);
});
