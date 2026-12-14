import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observeT3 } from './t3.mjs';

test('observes only the requested project and reports T3 states conservatively', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3-observe-'));
  const path = join(dir, 'state.sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, deleted_at TEXT);
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, deleted_at TEXT, payload_json TEXT DEFAULT '{}');
      CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT, thread_id TEXT, provider TEXT, provider_session_id TEXT, updated_at TEXT);
      CREATE TABLE orchestration_v2_projection_provider_sessions (provider_session_id TEXT, model TEXT);
      CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT, provider_thread_id TEXT, ordinal INTEGER, status TEXT, started_at TEXT, completed_at TEXT, payload_json TEXT DEFAULT '{}');
      CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT, provider_thread_id TEXT, status TEXT, updated_at TEXT, origin TEXT, parent_node_id TEXT, child_thread_id TEXT);
      INSERT INTO projection_projects VALUES ('p', '/allowed', NULL), ('other', '/allowed-other', NULL);
      INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,deleted_at) VALUES ('t', 'p', NULL), ('other', 'other', NULL), ('worktree', 'p', NULL);
      INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('s', 'model');
    `);
    db.exec(`UPDATE orchestration_v2_projection_threads SET payload_json='{"modelSelection":{"model":"requested"}}' WHERE thread_id='t';
             UPDATE orchestration_v2_projection_threads SET payload_json='{"worktreePath":"/elsewhere"}' WHERE thread_id='worktree';`);
    const now = new Date().toISOString();
    const old = '2000-01-01T00:00:00.000Z';
    const thread = db.prepare('INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id,thread_id,provider,provider_session_id,updated_at) VALUES (?, ?, ?, ?, ?)');
    const turn = db.prepare('INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, 1, ?, ?, ?, NULL)');
    for (const [id, status, date, owner] of [['fresh', 'running', now, 't'], ['stale', 'running', old, 't'], ['done', 'completed', now, 't'], ['other', 'running', now, 'other'], ['worktree', 'running', now, 'worktree']]) {
      thread.run(id, owner, 'test', 's', date);
      turn.run(id, id, status, date, status === 'completed' ? date : null);
    }
    db.prepare('INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?, ?, NULL)').run('sub', 'fresh', 'running', now, 'delegate', 'parent');
    const result = observeT3('/allowed', path);
    assert.equal(result.state, 'observed');
    const sessions = {};
    for (const id of ['done', 'fresh', 'stale', 'worktree', 'other']) {
      const session = result.sessions.find(s => s.id === createHash('sha256').update(id).digest('hex').slice(0, 12));
      if (session) sessions[id] = session;
    }
    assert.deepEqual(Object.keys(sessions).sort(), ['done', 'fresh', 'stale', 'worktree']);
    assert.equal(sessions.fresh.state, 'running');
    assert.equal(sessions.fresh.origin, 'delegate');
    assert.equal(sessions.fresh.model, 'model');
    assert.equal(sessions.fresh.modelSource, 'session');
    assert.equal(sessions.fresh.requestedModel, 'requested');
    assert.equal(sessions.worktree.workspace, '/elsewhere');
    assert.equal(sessions.stale.state, 'stale');
    assert.equal(sessions.stale.staleReason, 'pre-boot');
    assert.equal(sessions.done.state, 'ended');
    db.exec(`
      ALTER TABLE orchestration_v2_projection_provider_sessions ADD COLUMN payload_json TEXT;
      UPDATE orchestration_v2_projection_provider_sessions SET payload_json='{"cwd":"/private"}';
      UPDATE orchestration_v2_projection_threads SET payload_json='{"createdBy":"agent"}' WHERE thread_id='t';
      UPDATE orchestration_v2_projection_provider_turns SET payload_json='{"model":"executed"}' WHERE provider_turn_id='fresh';
      CREATE TABLE orchestration_v2_projection_runtime_requests (provider_turn_id TEXT, kind TEXT, status TEXT, created_at TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items (provider_turn_id TEXT, updated_at TEXT);
      INSERT INTO orchestration_v2_projection_runtime_requests VALUES
        ('fresh', 'user_input', 'pending', '2000-01-01'),
        ('done', 'command', 'pending', '2000-01-01'),
        ('stale', 'permission', 'pending', '2000-01-01');
    `);
    let next = observeT3('/allowed', path).sessions;
    const byId = id => next.find(s => s.id === createHash('sha256').update(id).digest('hex').slice(0, 12));
    assert.equal(byId('fresh').state, 'waiting');
    assert.equal(byId('fresh').waitingFor, 'input');
    assert.equal(byId('fresh').modelSource, 'turn');
    assert.equal(byId('fresh').model, 'executed');
    assert.equal(byId('fresh').threadCreatedBy, 'agent');
    assert.equal(byId('fresh').workspaceMismatch, true);
    assert.doesNotMatch(JSON.stringify(next), /private/);
    assert.equal(byId('done').state, 'ended');
    assert.equal(byId('stale').state, 'stale');
    db.exec(`UPDATE orchestration_v2_projection_runtime_requests SET kind='file-change' WHERE provider_turn_id='fresh';
             UPDATE orchestration_v2_projection_runtime_requests SET status='resolved' WHERE provider_turn_id='stale';`);
    next = observeT3('/allowed', path).sessions;
    assert.equal(byId('fresh').waitingFor, 'approval');
    db.prepare("INSERT INTO orchestration_v2_projection_provider_turns VALUES ('new', 'fresh', 2, 'running', ?, NULL, NULL)").run(now);
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?)').run('stale', now);
    next = observeT3('/allowed', path).sessions;
    assert.equal(byId('fresh').state, 'running');
    assert.equal(byId('stale').state, 'running');
    db.prepare('UPDATE orchestration_v2_projection_turn_items SET updated_at = ?').run('2999-01-01T00:00:00.000Z');
    next = observeT3('/allowed', path).sessions;
    assert.equal(byId('stale').staleReason, 'clock');
    db.prepare("UPDATE orchestration_v2_projection_subagents SET status='completed', updated_at=? WHERE subagent_id='sub'").run(old);
    next = observeT3('/allowed', path).sessions;
    assert.equal(byId('fresh').state, 'running');
    db.exec(`ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN status TEXT;
             ALTER TABLE orchestration_v2_projection_provider_sessions ADD COLUMN status TEXT;
             ALTER TABLE orchestration_v2_projection_provider_sessions ADD COLUMN updated_at TEXT;`);
    db.prepare("UPDATE orchestration_v2_projection_provider_threads SET status='idle' WHERE provider_thread_id='done'").run();
    db.prepare("UPDATE orchestration_v2_projection_provider_sessions SET status='ready', updated_at=?").run(now);
    next = observeT3('/allowed', path).sessions;
    assert.equal(byId('done').sessionIdle, true);
    db.prepare("UPDATE orchestration_v2_projection_provider_sessions SET updated_at=?").run(old);
    next = observeT3('/allowed', path).sessions;
    assert.equal(byId('done').sessionIdle, undefined);
    db.prepare("UPDATE orchestration_v2_projection_provider_sessions SET updated_at=?").run('2999-01-01T00:00:00.000Z');
    next = observeT3('/allowed', path).sessions;
    assert.equal(byId('done').sessionIdle, undefined);
    const quiet = new Date(Date.now() - 3700000).toISOString();
    thread.run('quiet', 't', 'test', 's', quiet);
    turn.run('quiet', 'quiet', 'running', quiet, null);
    db.exec('BEGIN');
    for (let i = 0; i < 100; i++) {
      thread.run('end' + i, 't', 'test', 's', now);
      turn.run('end' + i, 'end' + i, 'completed', now, now);
    }
    db.exec('COMMIT');
    const longRunning = observeT3('/allowed', path, 7200000);
    assert.equal(longRunning.limited, true);
    assert.equal(longRunning.activeLimited, false);
    next = longRunning.sessions;
    assert.equal(byId('quiet').staleReason, 'inactivity');
    next = observeT3('/allowed', path, 60000).sessions;
    assert.equal(byId('quiet').staleReason, 'pre-boot');
    db.exec("UPDATE orchestration_v2_projection_provider_turns SET status='running' WHERE status='completed'");
    assert.equal(observeT3('/allowed', path).activeLimited, true);
    assert.equal(observeT3('relative', path).state, 'unknown');
    assert.equal(observeT3('/allowed', join(dir, 'missing')).state, 'unknown');
    assert.equal(observeT3('/allowed', ':memory:').state, 'unknown');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
