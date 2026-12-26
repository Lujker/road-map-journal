import { workerPolicy } from './host-adapters.mjs';
const paths = job => {
  const edit = job.edit && JSON.parse(job.edit);
  return { write: [...JSON.parse(job.files), ...(edit?.create || [])], read: [...(edit?.tests || []), ...(edit?.context || [])] };
};

const overlap = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
const conflict = (a, b) => {
  const left = paths(a), right = paths(b);
  return left.write.some(x => [...right.write, ...right.read].some(y => overlap(x, y))) ||
    right.write.some(x => left.read.some(y => overlap(x, y)));
};

const independentLocalReview = (db, job, other, projects, localOnly) => {
  try {
    const present = value => typeof value === 'string' && value.trim().length > 0;
    const sha = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
    const list = value => Array.isArray(value) && value.every(present);
    if (localOnly !== true || other.state !== 'review' || !present(job.owner) || job.owner !== other.owner ||
        !present(job.project) || job.project !== other.project || !present(projects[job.project]?.root) ||
        !present(projects[job.project]?.trustedBranch) || !sha(job.revision) || !sha(other.revision) ||
        job.revision.toLowerCase() !== other.revision.toLowerCase()) return false;
    const direct = db.prepare('SELECT local_only,merge_allowed FROM direct_jobs WHERE id=?').get(other.id);
    if (direct?.local_only !== 1 || direct?.merge_allowed !== 0) return false;
    const a = JSON.parse(job.edit), b = JSON.parse(other.edit);
    const af = JSON.parse(job.files), bf = JSON.parse(other.files);
    if (!a || !b || !present(a.root) || a.root !== b.root || a.root !== projects[job.project].root ||
        !present(a.branch) || a.branch !== b.branch || a.branch !== projects[job.project].trustedBranch ||
        !list(af) || !list(bf) || !list(a.tests) || !list(b.tests) ||
        !list(a.context ?? []) || !list(b.context ?? []) || !list(a.create ?? []) || !list(b.create ?? []) ||
        !a.tests.length || !b.tests.length || !sha(b.tree) || !present(b.verdict) || !present(b.answer) ||
        (b.reviewErrors != null && (!Array.isArray(b.reviewErrors) || b.reviewErrors.length))) return false;
    const intersections = af.flatMap(x => bf.filter(y => overlap(x, y)).map(y => [x, y]));
    if (intersections.length !== 1 || intersections[0][0] !== intersections[0][1]) return false;
    const aw = [...af, ...(a.create ?? [])], bw = [...bf, ...(b.create ?? [])];
    const ar = [...a.tests, ...(a.context ?? [])], br = [...b.tests, ...(b.context ?? [])];
    const intersects = (left, right) => left.some(x => right.some(y => overlap(x, y)));
    return !intersects(a.tests, b.tests) && !intersects(aw, br) && !intersects(bw, ar) &&
      !intersects(a.create ?? [], bw) && !intersects(b.create ?? [], aw);
  } catch {
    return false;
  }
};

export function capacityReason(db, job, projects, localOnly = false) {
  const active = db.prepare("SELECT * FROM jobs WHERE state IN ('starting','running')").all();
  const sameProject = other => {
    const a = projects[job.project]?.root, b = projects[other.project]?.root;
    return !a || !b || a === b;
  };
  const pending = db.prepare("SELECT * FROM jobs WHERE state IN ('review','applying','verify')").all();
  const develop = job.edit && Array.isArray(JSON.parse(job.edit).tests);
  const validRevision = revision => typeof revision === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(revision);
  if (pending.some(other => {
    if (!(job.edit || other.state !== 'review') || !sameProject(other)) return false;
    if (independentLocalReview(db, job, other, projects, localOnly)) return false;
    if (localOnly === true && develop && other.state === 'review' && other.project === job.project &&
        validRevision(job.revision) && validRevision(other.revision) &&
        job.revision.toLowerCase() !== other.revision.toLowerCase() && other.edit) {
      return conflict(job, { ...other, edit: JSON.stringify({ ...JSON.parse(other.edit), context: [] }) });
    }
    return conflict(job, other);
  })) return 'conflict';
  let busy = active.length >= workerPolicy().parallel;
  for (const other of active) {
    if (!job.edit && !other.edit) {
      if (job.task && job.task === other.task && sameProject(other) && job.files === other.files) return 'conflict';
      continue;
    }
    if (sameProject(other) && conflict(job, other)) return 'conflict';
    if (!develop || !other.edit || !Array.isArray(JSON.parse(other.edit).tests)) busy = true;
  }
  return busy ? 'busy' : null;
}

import { idleAllowed, idleBusy } from './idle-initiative.mjs';

function claim(db, job, nonce, now, ttl, projects, allowQueue) {
  if (nonce===null && !allowQueue) return 'expired';
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = db.prepare(`SELECT * FROM jobs WHERE id=? AND nonce IS ? AND state=?
      AND created>? AND created<=?`).get(job.id, nonce, allowQueue && nonce===null ? 'queued' : 'draft', now - ttl, now);
    let state = 'expired';
    if (current) {
      const source = db.prepare('SELECT jobs.* FROM revisions JOIN jobs ON source=jobs.id WHERE child=?').get(current.id);
      if (source && (source.owner!==current.owner || source.project!==current.project ||
          !['review','failed','blocked','limit'].includes(source.state))) throw Error('Stale revision');
      if (source?.state==='review')
        db.prepare("UPDATE jobs SET state='revising',nonce=NULL WHERE id=?").run(source.id);
      const localOnly = db.prepare('SELECT local_only FROM direct_jobs WHERE id=?').get(current.id)?.local_only === 1;
      const idle=localOnly && db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_work'").get()
        && db.prepare("SELECT id,args FROM local_work WHERE job=? AND delivery='idle' AND owner=?").get(current.id,current.owner);
      // A foreground request can arrive during the last quota or Git read. No worker has started.
      const busy=idle && idleBusy(db,current.owner,idle.id,!current.edit,now);
      if (busy && !source && current.state==='draft') {
        db.prepare("UPDATE jobs SET state='blocked',nonce=NULL,result='Фоновый запуск отложен.',updated=? WHERE id=?").run(now,current.id);
        db.prepare("INSERT INTO local_refusals(job,reason) VALUES(?,'deferred')").run(current.id);
        db.prepare("UPDATE local_work SET phase='ready',job=NULL,next=? WHERE id=? AND phase='bound'").run(now+60000,idle.id);
        db.exec('COMMIT');
        return 'deferred';
      }
      const denied=idle && (busy ||
        !idleAllowed(db,current.owner,JSON.parse(idle.args)) ||
        !db.prepare("SELECT 1 FROM local_leases WHERE owner=? AND state='active' AND expires>?").get(current.owner,now+1800000));
      const reason = denied ? 'conflict' : capacityReason(db, current, projects, localOnly);
      state = !reason ? 'starting' : !idle && allowQueue && !current.edit && reason === 'busy' ? 'queued' : 'conflict';
      if (state==='conflict' && source?.state==='review') {
        db.exec('ROLLBACK');
        return state;
      }
      if (state !== 'conflict') {
        db.prepare('UPDATE jobs SET state=?,updated=?,nonce=NULL WHERE id=?').run(state, now, job.id);
      }
    }
    db.exec('COMMIT');
    return state;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function reserve(db, job, nonce, now, ttl, projects) {
  return claim(db, job, nonce, now, ttl, projects, false) === 'starting';
}

export function reserveOrQueue(db, job, nonce, now, ttl, projects) {
  return claim(db, job, nonce, now, ttl, projects, true);
}
