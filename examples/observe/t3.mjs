import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { homedir, uptime } from 'node:os';
import { isAbsolute, join } from 'node:path';

// Provider IDs can embed internal routing identifiers. Stable tags suffice for comparison.
const tag = id => createHash('sha256').update(id).digest('hex').slice(0, 12);
const defaultDb = join(homedir(), '.t3/userdata/statev2.sqlite');

export function observeT3(root, dbPath = defaultDb, uptimeMs = uptime() * 1000) {
  const checkedAt = new Date().toISOString();
  const unknown = { state: 'unknown', checkedAt, sessions: [] };
  if (typeof root !== 'string' || !isAbsolute(root)) return unknown;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    const hasColumn = (table, column) => db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === column);
    const idleMetadata = hasColumn('orchestration_v2_projection_provider_threads', 'status') &&
      hasColumn('orchestration_v2_projection_provider_sessions', 'status') &&
      hasColumn('orchestration_v2_projection_provider_sessions', 'updated_at');
    const requests = hasTable('orchestration_v2_projection_runtime_requests');
    const items = hasTable('orchestration_v2_projection_turn_items');
    const hasCwd = hasColumn('orchestration_v2_projection_provider_sessions', 'payload_json');
    const rows = db.prepare(`
      SELECT pt.provider_thread_id AS id, pt.provider,
             json_extract(turn.payload_json, '$.model') AS turnModel, ps.model AS sessionModel,
             json_extract(t.payload_json, '$.createdBy') AS threadCreatedBy,
             ${hasCwd ? "json_extract(ps.payload_json, '$.cwd')" : 'NULL'} AS cwd,
             COALESCE(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS workspace,
             json_extract(t.payload_json, '$.modelSelection.model') AS requestedModel,
             pt.updated_at AS providerUpdatedAt,
             ${idleMetadata ? 'pt.status' : 'NULL'} AS providerStatus,
             ${idleMetadata ? 'ps.status' : 'NULL'} AS sessionStatus,
             ${idleMetadata ? 'ps.updated_at' : 'NULL'} AS sessionUpdatedAt,
             turn.status AS turnStatus, turn.started_at AS turnStartedAt,
             turn.completed_at AS turnCompletedAt,
             ${items ? `(SELECT MAX(i.updated_at) FROM orchestration_v2_projection_turn_items i
               WHERE i.provider_turn_id = turn.provider_turn_id)` : 'NULL'} AS turnUpdatedAt,
             ${requests ? `(SELECT r.kind FROM orchestration_v2_projection_runtime_requests r
               WHERE r.provider_turn_id = turn.provider_turn_id AND r.status = 'pending'
                 AND r.kind IN ('user_input', 'command', 'file-read', 'file-change', 'mcp-elicitation', 'permission')
               ORDER BY r.created_at DESC LIMIT 1)` : 'NULL'} AS requestKind,
             sa.status AS subagentStatus, sa.updated_at AS subagentUpdatedAt,
             sa.origin, sa.parent_node_id AS parentNodeId
      FROM orchestration_v2_projection_provider_threads pt
      JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
      JOIN projection_projects p ON p.project_id = t.project_id
      LEFT JOIN orchestration_v2_projection_provider_sessions ps
        ON ps.provider_session_id = pt.provider_session_id
      LEFT JOIN orchestration_v2_projection_provider_turns turn
        ON turn.provider_turn_id = (SELECT x.provider_turn_id FROM orchestration_v2_projection_provider_turns x
          WHERE x.provider_thread_id = pt.provider_thread_id ORDER BY x.ordinal DESC LIMIT 1)
      LEFT JOIN orchestration_v2_projection_subagents sa
        ON sa.subagent_id = (SELECT x.subagent_id FROM orchestration_v2_projection_subagents x
          WHERE x.child_thread_id = t.thread_id OR x.provider_thread_id = pt.provider_thread_id ORDER BY x.updated_at DESC LIMIT 1)
      WHERE p.workspace_root = ? AND p.deleted_at IS NULL AND t.deleted_at IS NULL
      ORDER BY (turn.status = 'running' OR sa.status IN ('running', 'waiting')) DESC, pt.updated_at DESC LIMIT 101
    `).all(root);
    // One lookahead row distinguishes clipped activity from clipped terminal history.
    const extra = rows.length > 100 ? rows.pop() : null;
    const sessions = rows.map(row => {
      const turnIsNewer = Date.parse(row.turnStartedAt) > Date.parse(row.subagentUpdatedAt);
      const reportedState = (turnIsNewer ? row.turnStatus : row.subagentStatus) || row.turnStatus;
      const updatedAt = [row.providerUpdatedAt, row.subagentUpdatedAt, row.turnCompletedAt, row.turnStartedAt, row.turnUpdatedAt]
        .filter(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))
        .sort((a, b) => Date.parse(b) - Date.parse(a))[0] || null;
      let state = 'unknown';
      let staleReason;
      let waitingFor;
      if (['completed', 'failed', 'cancelled', 'interrupted'].includes(reportedState)) state = 'ended';
      else if (['running', 'waiting'].includes(reportedState) && updatedAt) {
        const age = Date.parse(checkedAt) - Date.parse(updatedAt);
        if (age < 0 || age > uptimeMs) {
          state = 'stale';
          staleReason = age < 0 ? 'clock' : 'pre-boot';
        } else if (row.turnStatus === 'running' && row.requestKind) {
          state = 'waiting';
          waitingFor = row.requestKind === 'user_input' ? 'input' : 'approval';
        } else if (age > 3600000) {
          // shortcut: an hour without metadata activity is stale until T3 exposes a heartbeat.
          state = 'stale';
          staleReason = 'inactivity';
        } else if (reportedState === 'running') state = 'running';
      }
      const idleAge = [row.providerUpdatedAt, row.sessionUpdatedAt].map(value => Date.parse(checkedAt) - Date.parse(value));
      const sessionIdle = state === 'ended' && row.providerStatus === 'idle' && row.sessionStatus === 'ready' &&
        idleAge.every(age => Number.isFinite(age) && age >= 0 && age <= 300000 && age <= uptimeMs);
      const workspace = row.workspace;
      return { id: tag(row.id), provider: row.provider, model: row.turnModel ?? row.sessionModel,
        modelSource: row.turnModel ? 'turn' : row.sessionModel ? 'session' : null, requestedModel: row.requestedModel, workspace,
        ...(['user', 'agent', 'system'].includes(row.threadCreatedBy) ? { threadCreatedBy: row.threadCreatedBy } : {}),
        ...(row.cwd && row.cwd !== workspace ? { workspaceMismatch: true } : {}),
        startedAt: row.turnStartedAt, updatedAt, state, reportedState: reportedState || null,
        ...(sessionIdle ? { sessionIdle: true } : {}), ...(waitingFor ? { waitingFor } : {}), ...(staleReason ? { staleReason } : {}),
        ...(row.origin ? { origin: row.origin } : {}), ...(row.parentNodeId ? { parentNodeId: tag(row.parentNodeId) } : {}) };
    });
    return { state: 'observed', checkedAt, sessions, limited: Boolean(extra),
      activeLimited: extra?.turnStatus === 'running' || ['running', 'waiting'].includes(extra?.subagentStatus) };
  } catch {
    return unknown;
  } finally {
    db?.close();
  }
}
