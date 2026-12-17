import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { boardIdentity, ledgerPaths } from './run-store.mjs';
import { waitFor } from '../testkit/time.mjs';

const cli = fileURLToPath(new URL('../roadctl.mjs', import.meta.url));

test('P5.63 a5: a new process reconciles an interrupted worktree before continuing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-'));
  try {
    const work = path.join(dir, 'work'), board = path.join(dir, 'board');
    fs.mkdirSync(work); fs.mkdirSync(path.join(board, 'cards'), { recursive: true });
    const git = (...args) => { const r = spawnSync('git', args, { cwd: work, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
    git('init', '-q'); git('config', 'user.name', 'test'); git('config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(work, 'feature.txt'), 'base\n'); git('add', '.'); git('commit', '-qm', 'base');
    const sha = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(board, 'config.json'), JSON.stringify({ board_version: 1, title: 'Test', requires: '0.16.0', status_map: {} }));
    fs.writeFileSync(path.join(board, 'cards', 'P5.57.md'), `---\nid: P5.57\ntitle: Policy\nstatus: doing\nas_of: 2026-12-11\napproved: Owner, 2026-12-11, scope=implementation, source=chat: continue\ndelegate: to=worker host=any criteria=a2 by=coordinator accept=by state=claimed at=2026-12-11T09:00:00Z\nclaim: worker at=2026-12-11T09:00:00Z until=2026-12-11T20:00:00Z workdir=${work}\n---\n\n## Goal\nPolicy\n\n## Acceptance\n- [ ] a0: separate owner migration\n- [x] a1: implement\n- [ ] a2: verify and report\n\n## Evidence\n- a1: worker: implementation checked\n\n## Log\n- 2026-12-11 [owner] continue the policy\n- 2026-12-11 [worker] REPORT: a2 implemented; test node --test policy.test.mjs passed on earlier SHA\n`);
    const env = { ...process.env, HOME: dir, ROADCTL_NOW: '2026-12-11T10:00:00Z', XDG_STATE_HOME: path.join(dir, 'state'), XDG_CONFIG_HOME: path.join(dir, 'config'), ROADCTL_REGISTRY: path.join(dir, 'none') };
    const run = (...args) => { const r = spawnSync(process.execPath, [cli, ...args, '--board', board], { cwd: dir, env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
    const input = path.join(dir, 'assignment.json');
    fs.writeFileSync(input, JSON.stringify({ outcome: 'Policy', cards: ['P5.57'], executor: 'worker', completion: 'a1 and a2' }));
    const assignment = run('assignment', 'save', input, '--by', 'Owner');
    run('assignment', 'accept', assignment.id, '--as', 'worker');
    const checked = spawnSync(process.execPath, ['-e', "require('assert').equal(require('fs').readFileSync('feature.txt', 'utf8'), 'base\\n')"], { cwd: work, encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.stderr);
    const worker = spawn(process.execPath, ['-e', `require('fs').appendFileSync('feature.txt', 'edited once\\n'); require('child_process').execFileSync(process.execPath, ['-e', "require('assert').equal(require('fs').readFileSync('feature.txt','utf8'), 'base\\\\nedited once\\\\n')"]); require('fs').writeFileSync('started', 'checked'); setInterval(() => {}, 1000)`], { cwd: work, stdio: 'ignore' });
    const ended = new Promise((resolve) => worker.once('exit', resolve));
    assert.ok(waitFor(() => fs.existsSync(path.join(work, 'started'))));
    const dirtyCheck = spawnSync(process.execPath, ['-e', "require('assert').equal(require('fs').readFileSync('feature.txt', 'utf8'), 'base\\nedited once\\n')"], { cwd: work, encoding: 'utf8' });
    assert.equal(dirtyCheck.status, 0, `dirty worktree check: ${dirtyCheck.stderr}`);
    const checkedDiff = git('diff', 'HEAD', '--no-ext-diff', '--no-textconv');
    worker.kill('SIGTERM'); await ended;
    assert.match(run('assignment', 'show', assignment.id).next, /a2/);
    const result = run('assignment', 'resume', assignment.id, '--json'), state = result.cards[0];
    assert.equal(state.work.sha, sha); assert.match(state.work.diff, /edited once/); assert.equal(state.work.diff.trim(), checkedDiff);
    assert.match(state.work.status, /feature.txt/); assert.match(state.work.status, /started/);
    assert.match(state.discrepancy, /a2/); assert.match(state.next, /a2/);
    assert.equal(state.claim.agent, 'worker'); assert.equal(state.approval.includes('continue'), true);
    assert.equal(state.checks[0].author, 'worker'); assert.match(state.checks[0].text, /earlier SHA/);
    assert.equal(fs.readFileSync(path.join(work, 'feature.txt'), 'utf8'), 'base\nedited once\n');
    const ledger = ledgerPaths(env);
    fs.mkdirSync(ledger.dir, { recursive: true });
    const write = event => fs.appendFileSync(ledger.runs, JSON.stringify(event) + '\n');
    const begin = { event: 'begin', kind: 'task', id: 'P5.57', agent: 'worker', source: 'supervisor',
      project: path.basename(dir), board_id: boardIdentity(board), started: env.ROADCTL_NOW, run_id: 'r-000000000001' };
    const resume = () => run('assignment', 'resume', assignment.id).cards[0];
    write({ ...begin, board_id: boardIdentity(work), run_id: 'r-000000000002' });
    assert.equal(resume().unresolved_local_run, false);
    write(begin);
    assert.equal(resume().last_assignment_run, null);
    assert.match(resume().next, /no final result/);
    write({ event: 'process-started', process_started: env.ROADCTL_NOW, assignment_id: assignment.id, run_id: begin.run_id });
    assert.equal(resume().last_assignment_run.run_id, begin.run_id);
    assert.match(run('assignment', 'show', assignment.id).next, /no final result/);
    write({ event: 'crash', outcome: 'crashed', run_id: begin.run_id });
    assert.match(resume().next, /partial changes/);
    write({ event: 'end', outcome: 'ok', run_id: begin.run_id, finished: env.ROADCTL_NOW });
    assert.equal(resume().last_assignment_run.outcome, 'ok');
    assert.match(resume().next, /a2/);
    // Continue with the first unchecked step without repeating the edit.
    fs.writeFileSync(path.join(work, 'verified'), state.criteria.find((c) => c.mark === ' ' && state.delegation.criteria.includes(c.id)).id);
    assert.equal(fs.readFileSync(path.join(work, 'verified'), 'utf8'), 'a2');
    assert.equal(fs.readFileSync(path.join(work, 'feature.txt'), 'utf8'), 'base\nedited once\n');
    const cardFile = path.join(board, 'cards', 'P5.57.md');
    fs.writeFileSync(cardFile, fs.readFileSync(cardFile, 'utf8').replace('- [ ] a2:', '- [x] a2:'));
    assert.match(run('assignment', 'resume', assignment.id).cards[0].next, /hand off/);
    assert.doesNotMatch(run('assignment', 'show', assignment.id).next, /owner migration/);
    fs.writeFileSync(cardFile, fs.readFileSync(cardFile, 'utf8').replace('## Evidence\n', '## Evidence\n- a2: exit 0 on the checked diff\n'));
    const transition = (...args) => {
      const result = spawnSync(process.execPath, [cli, ...args, '--board', board], { cwd: dir, env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr + result.stdout);
    };
    transition('report', 'P5.57', '--as', 'worker', 'a2 verified');
    transition('accept', 'P5.57', '--as', 'coordinator');
    const accepted = run('assignment', 'show', assignment.id);
    assert.equal(accepted.cards_current[0].delegation, null);
    assert.match(accepted.next, /reconcile the delegation/);
    assert.doesNotMatch(accepted.next, /owner migration/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
