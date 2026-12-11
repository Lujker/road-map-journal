import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acknowledgeReview, appendReview, readReviewQueue, saveReviewQueue } from './review-scheduler.mjs';

test('scheduled cursor and pending batch survive restart together and deduplicate', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-queue-'));
  try {
    const board = path.join(root, 'board'); fs.mkdirSync(board);
    const env = { XDG_STATE_HOME: path.join(root, 'state') };
    const review = { generated: '2026-01-01T00:00:00Z', sources: { cursor: { next: 'cursor-1' }, changes: [{ id: 'one' }] }, findings: [{ id: 'problem', key: 'urgent', evidence: [{ id: 'one' }] }] };
    saveReviewQueue(board, env, appendReview(null, review));
    const recovered = readReviewQueue(board, env);
    const interrupted = { ...recovered, attempt: 'model-run' };
    const result = { cursor: recovered.cursor, token: 'model-run', generated: review.generated };
    assert.deepEqual(acknowledgeReview(interrupted, result).pending, []);
    assert.deepEqual(acknowledgeReview(interrupted, { ...result, token: 'other' }), interrupted);
    assert.equal(recovered.cursor, 'cursor-1'); assert.equal(recovered.pending.length, 1);
    const next = appendReview(recovered, { ...review, sources: { cursor: { next: 'cursor-2' }, changes: [{ id: 'one' }, { id: 'two' }] } });
    saveReviewQueue(board, env, next);
    assert.deepEqual(readReviewQueue(board, env).pending.map(item => item.id), ['one', 'two']);
    assert.equal(readReviewQueue(board, env).cursor, 'cursor-2');
    const manual = { ...review, sources: { ...review.sources, files: { journal: { path: '/journal', hash: 'changed', changed: false } } } };
    assert.ok(appendReview(null, manual, { journal: { path: '/journal', hash: 'original' } }).pending.some(change => change.id === 'journal:changed'));
    assert.ok(appendReview(recovered, manual, {}).pending.some(change => change.id === 'journal:changed'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('serve scans enabled inherited reviews on an idle isolated workspace', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-serve-'));
  try {
    const cli = fileURLToPath(new URL('../roadctl.mjs', import.meta.url));
    const example = fileURLToPath(new URL('../../examples/board-example/board', import.meta.url));
    const workspace = path.join(root, 'workspace'), board = path.join(workspace, 'projects', 'one', 'board');
    fs.cpSync(example, board, { recursive: true });
    const config = path.join(root, 'config', 'road-map-journal'); fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'conductor.json'), JSON.stringify({ templates: { 'worker@test': { argv: ['false'] } }, profiles: { service: { agent: 'worker@test', model: 'fake', attempt: { timeout: '1m' } } }, service: { workspace, profile: 'service' } }), { mode: 0o600 });
    const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, 'config'), XDG_STATE_HOME: path.join(root, 'state'), XDG_CACHE_HOME: path.join(root, 'cache'), ROADCTL_REGISTRY: path.join(root, 'no-registry'), ROADCTL_HOST: 'test', ROADCTL_WORKSPACE: workspace, ROADCTL_NOW: '2026-01-01T12:00:00Z' };
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8' });
    const journal = path.join(root, 'journal.md');
    fs.writeFileSync(journal, 'initial journal');
    assert.equal(run('project', 'review', 'run', '--journal', journal, '--board', board).status, 0);
    let r = run('project', 'review', 'on', '--all', '--by', 'Owner', '--board', board); assert.equal(r.status, 0, r.stderr);
    fs.writeFileSync(journal, 'updated journal');
    assert.equal(run('project', 'review', 'run', '--board', board).status, 0);
    r = run('serve', '--once', '--json'); assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(readReviewQueue(board, env)?.pending.some(change => change.kind === 'journal'));
    const other = path.join(workspace, 'projects', 'two', 'board'); fs.cpSync(example, other, { recursive: true });
    r = run('serve', '--once', '--json'); assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(readReviewQueue(other, env)?.cursor, 'new board inherits common setting');
    assert.deepEqual(JSON.parse(r.stdout).started, []);
    r = run('project', 'review', 'run', '--board', board); assert.equal(r.status, 0, r.stderr);
    r = run('serve', '--once', '--json'); assert.equal(r.status, 0, r.stderr + r.stdout, 'manual review does not poison subsequent service turns');
    const runAt = (at, ...args) => spawnSync(process.execPath, [cli, ...args], { cwd: root, env: { ...env, ROADCTL_NOW: at }, encoding: 'utf8' });
    r = runAt('2026-01-01T12:01:00Z', 'project', 'review', 'off', '--by', 'Owner', '--board', board); assert.equal(r.status, 0, r.stderr);
    r = runAt('2026-01-01T12:02:00Z', 'project', 'review', 'on', '--by', 'Owner', '--board', board); assert.equal(r.status, 0, r.stderr);
    r = runAt('2026-01-01T12:02:00Z', 'serve', '--once', '--json'); assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(readReviewQueue(board, env).connected_at, /^2026-01-01T12:02:00/);
    fs.writeFileSync(env.ROADCTL_REGISTRY, JSON.stringify({ version: 1, agents: { 'worker@test': { host: 'local', provider: 'test', roles: ['orchestrator'], budget: true } }, providers: { test: { kind: 'api' } } }));
    const cfg = path.join(board, 'config.json'), boardConfig = JSON.parse(fs.readFileSync(cfg, 'utf8'));
    boardConfig.autonomy = { enabled: true, routines: false, agents: ['worker@test'], queue: [] }; fs.writeFileSync(cfg, JSON.stringify(boardConfig));
    const worker = path.join(root, 'worker.cjs');
    fs.writeFileSync(worker, `const fs=require('fs'),cp=require('child_process'); let p=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', x=>p+=x); process.stdin.on('end',()=>{ fs.writeFileSync(${JSON.stringify(path.join(root, 'last-prompt.txt'))},p); const revision=p.match(/revision must be "([^"]+)"/)[1]; const cursor=p.match(/cursor must be "([^"]+)"/)[1]; const token=p.match(/token must be "([^"]+)"/)[1]; const file=${JSON.stringify(path.join(root, 'result.json'))}; fs.writeFileSync(file,JSON.stringify({revision,cursor,token,analysis:'reviewed'})); let r=cp.spawnSync(process.execPath,[${JSON.stringify(cli)},'project','review','result','--file',file,'--board',${JSON.stringify(board)}],{env:process.env,encoding:'utf8'}); if(r.status) {process.stderr.write(r.stderr);process.exit(1)} r=cp.spawnSync(process.execPath,[${JSON.stringify(cli)},'run','done','--as','worker@test','--result','ok','--did','review'],{env:process.env,encoding:'utf8'}); if(r.status){process.stderr.write(r.stderr);process.exit(1)} });`);
    const conductorFile = path.join(config, 'conductor.json'), conductor = JSON.parse(fs.readFileSync(conductorFile, 'utf8'));
    conductor.templates['worker@test'].argv = [process.execPath, worker]; fs.writeFileSync(conductorFile, JSON.stringify(conductor));
    r = runAt('2026-01-01T12:02:00Z', 'project', 'review', 'on', '--periodic', '--every', '5m', '--by', 'Owner', '--board', board); assert.equal(r.status, 0, r.stderr);
    const later = spawnSync(process.execPath, [cli, 'serve', '--once', '--json'], { cwd: root, env: { ...env, ROADCTL_NOW: '2026-01-01T12:08:00Z' }, encoding: 'utf8' });
    assert.equal(later.status, 0, later.stderr + later.stdout);
    const show = run('project', 'review', 'show', '--json', '--board', board); assert.equal(show.status, 0, show.stderr);
    assert.equal(JSON.parse(show.stdout).analysis.text, 'reviewed');
    assert.equal(readReviewQueue(board, env).pending.length, 0);
    r = runAt('2026-01-01T12:09:00Z', 'project', 'review', 'on', '--no-periodic', '--urgent', 'disk', '--by', 'Owner', '--board', board);
    assert.equal(r.status, 0, r.stderr);
    r = runAt('2026-01-01T12:09:00Z', 'log', 'W-1', 'REPORT: did: checked | problem: unknown: disk: space needed [run=r-123456789ab2 host=test]', '--author', 'worker', '--board', board);
    assert.equal(r.status, 0, r.stderr);
    r = runAt('2026-01-01T12:09:00Z', 'serve', '--once', '--json');
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.deepEqual(JSON.parse(r.stdout).started, [['REVIEW', 'one', 'urgent']]);
    const prompt = fs.readFileSync(path.join(root, 'last-prompt.txt'), 'utf8');
    assert.doesNotMatch(prompt, /"text":"reviewed"/, 'a delivered review does not re-enter the next model prompt');
    r = runAt('2026-01-01T12:10:00Z', 'serve', '--once', '--json');
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.deepEqual(JSON.parse(r.stdout).started, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
