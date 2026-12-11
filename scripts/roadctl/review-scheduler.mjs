// Local scheduled-review cursor and pending batch are committed together.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stateDir } from './state.mjs';

export function reviewQueueFile(board, env) {
  const tag = crypto.createHash('sha256').update(fs.realpathSync(board)).digest('hex');
  return path.join(stateDir(env), 'project-reviews', `${tag}.queue.json`);
}

export function readReviewQueue(board, env) {
  try {
    const state = JSON.parse(fs.readFileSync(reviewQueueFile(board, env), 'utf8'));
    if (state.version !== 1 || typeof state.cursor !== 'string' || !Array.isArray(state.pending) || !Array.isArray(state.findings)) throw new Error('invalid scheduled review state');
    return state;
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

export function saveReviewQueue(board, env, state) {
  const file = reviewQueueFile(board, env), tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 }); fs.renameSync(tmp, file); }
  finally { fs.rmSync(tmp, { force: true }); }
}

export function appendReview(queue, review, baselineFiles = queue?.review?.sources.files) {
  const changes = new Map((queue?.pending ?? []).map(item => [item.id, item]));
  for (const item of review.sources.changes) changes.set(item.id, item);
  for (const [kind, file] of Object.entries(review.sources.files ?? {})) {
    const prior = baselineFiles?.[kind];
    if (baselineFiles ? prior?.path === file.path && prior?.hash === file.hash : !file.changed) continue;
    const id = `${kind}:${file.hash}`;
    changes.set(id, { id, kind, path: file.path, hash: file.hash });
  }
  const findings = new Map((queue?.findings ?? []).map(item => [item.id, item]));
  for (const item of review.findings) {
    if (item.evidence?.some(event => changes.has(event.id))) findings.set(item.id, item);
  }
  return { version: 1, cursor: review.sources.cursor.next, pending: [...changes.values()], findings: [...findings.values()], last_scan: review.generated, last_model: queue?.last_model ?? null, review };
}

// A supervisor can finish just before the conductor exits. The saved token acknowledges only its own batch.
export function acknowledgeReview(queue, analysis) {
  if (!queue?.attempt || queue.attempt !== analysis?.token || queue.cursor !== analysis.cursor) return queue;
  return { ...queue, attempt: null, pending: [], findings: [], last_model: analysis.generated };
}
