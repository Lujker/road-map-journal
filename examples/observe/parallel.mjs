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
    if (localOnly === true && develop && other.state === 'review' && other.project === job.project &&
        validRevision(job.revision) && validRevision(other.revision) &&
        job.revision.toLowerCase() !== other.revision.toLowerCase() && other.edit) {
      return conflict(job, { ...other, edit: JSON.stringify({ ...JSON.parse(other.edit), context: [] }) });
    }
    return conflict(job, other);
  })) return 'conflict';
  let busy = active.length >= 2;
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
      const reason = capacityReason(db, current, projects, localOnly);
      state = !reason ? 'starting' : allowQueue && !current.edit && reason === 'busy' ? 'queued' : 'conflict';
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
