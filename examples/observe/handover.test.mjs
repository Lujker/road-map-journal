import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../scripts/roadctl.mjs', import.meta.url));

test('one assignment survives a client and machine change; unknown writer prevents takeover', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rmj-handover-'));
  try {
    const origin = path.join(dir, 'origin.git'), first = path.join(dir, 'first'), second = path.join(dir, 'second');
    const git = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    git(dir, 'init', '--bare', '-q', origin);
    git(dir, 'clone', '-q', origin, first);
    git(first, 'config', 'user.name', 'test'); git(first, 'config', 'user.email', 'test@example.invalid');
    const board = path.join(first, 'board'), work = path.join(first, 'work');
    fs.mkdirSync(path.join(board, 'cards'), { recursive: true }); fs.mkdirSync(work);
    fs.writeFileSync(path.join(board, 'config.json'), JSON.stringify({ board_version: 1, title: 'Test', requires: '0.20.0', status_map: {} }));
    fs.writeFileSync(path.join(board, 'cards', 'A.md'), `---\nid: A\ntitle: Result\nstatus: doing\nas_of: 2026-12-01\napproved: Owner, 2026-12-01, scope=implementation, source=chat: continue\ndelegate: to=worker host=any criteria=a1 by=coordinator accept=by state=claimed at=2026-12-01T09:00:00Z\nclaim: worker at=2026-12-01T09:00:00Z until=2026-12-01T20:00:00Z workdir=${work}\n---\n\n## Goal\nKeep the result\n\n## Acceptance\n- [ ] a1: verify result\n\n## Log\n- 2026-12-01 [worker] REPORT: test base passed; verify edited result\n`);
    fs.writeFileSync(path.join(work, 'result.txt'), 'base\n');
    git(first, 'add', '.'); git(first, 'commit', '-qm', 'base'); git(first, 'push', '-qu', 'origin', 'HEAD');
    git(dir, 'clone', '-q', origin, second);
    git(second, 'config', 'user.name', 'test'); git(second, 'config', 'user.email', 'test@example.invalid');
    const env = (machine) => ({ ...process.env, HOME: dir, XDG_STATE_HOME: path.join(dir, `state-${machine}`), XDG_CONFIG_HOME: path.join(dir, `config-${machine}`), ROADCTL_REGISTRY: path.join(dir, 'none'), ROADCTL_NOW: '2026-12-01T10:00:00Z' });
    const run = (root, machine, ...args) => spawnSync(process.execPath, [cli, ...args, '--board', path.join(root, 'board')], { cwd: root, env: env(machine), encoding: 'utf8' });
    const ok = (root, machine, ...args) => { const r = run(root, machine, ...args); assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout; };
    const input = path.join(dir, 'assignment.json');
    fs.writeFileSync(input, JSON.stringify({ outcome: 'Keep the result', cards: ['A'], executor: 'worker', completion: 'verify result' }));
    const id = JSON.parse(ok(first, 'one', 'assignment', 'save', input, '--by', 'Owner')).id;
    ok(first, 'one', 'assignment', 'accept', id, '--as', 'worker');
    fs.appendFileSync(path.join(work, 'result.txt'), 'edit once\n');
    assert.equal(fs.readFileSync(path.join(work, 'result.txt'), 'utf8'), 'base\nedit once\n');
    ok(first, 'one', 'pause', '--reason', 'clarification');
    ok(first, 'one', 'assignment', 'instruct', id, '--by', 'Owner', '--source', 'chat:clarification', '--note', 'Verify the existing edit');
    git(first, 'add', 'board'); git(first, 'commit', '-qm', 'assignment and clarification'); git(first, 'push');
    git(second, 'pull', '-q', '--ff-only');
    const resumed = JSON.parse(ok(second, 'two', 'assignment', 'resume', id));
    assert.equal(resumed.owner_instruction.text, 'Verify the existing edit');
    assert.match(resumed.cards[0].work.diff, /edit once/);
    assert.match(resumed.cards[0].checks[0].text, /test base passed/);
    assert.equal(resumed.assignment.outcome, 'Keep the result');
    ok(second, 'two', 'takeover', 'request', '--to', 'receiver', '--by', 'Owner');
    const takeover = JSON.parse(ok(second, 'two', 'takeover', 'show'));
    const refused = run(second, 'two', 'takeover', 'accept', '--as', 'receiver', '--hash', takeover.hash);
    assert.notEqual(refused.status, 0); assert.match(refused.stdout, /writer has not confirmed stopping/);
    assert.equal(fs.readFileSync(path.join(work, 'result.txt'), 'utf8'), 'base\nedit once\n');
    assert.match(JSON.parse(ok(second, 'two', 'assignment', 'resume', id)).cards[0].next, /takeover/);
    const blocked = run(second, 'two', 'assignment', 'start', id, '--profile', 'test');
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stdout, /takeover requested/, blocked.stderr);
    assert.equal(JSON.parse(blocked.stdout).run_id, null);
    assert.deepEqual(JSON.parse(ok(second, 'two', 'assignment', 'show', id)).runs, []);
    // No writer was started in this fixture, so the owner can cancel the request.
    ok(second, 'two', 'takeover', 'cancel', '--by', 'Owner', '--hash', takeover.hash);
    const continued = JSON.parse(ok(second, 'two', 'assignment', 'resume', id));
    assert.match(continued.cards[0].next, /a1/);
    assert.equal(fs.readFileSync(path.join(work, 'result.txt'), 'utf8'), 'base\nedit once\n');
    ok(first, 'one', 'resume');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
