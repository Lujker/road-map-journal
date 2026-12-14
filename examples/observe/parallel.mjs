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

export function reserve(db, job, nonce, now, ttl, projects) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const active = db.prepare("SELECT * FROM jobs WHERE state IN ('starting','running')").all();
    const develop = job.edit && Array.isArray(JSON.parse(job.edit).tests);
    const sameProject = other => {
      const a = projects[job.project]?.root, b = projects[other.project]?.root;
      return !a || !b || a === b;
    };
    const pending = db.prepare("SELECT * FROM jobs WHERE state IN ('review','applying','verify')").all();
    const blocked = active.length >= 2 || active.some(other =>
      !develop || !other.edit || !Array.isArray(JSON.parse(other.edit).tests) || (sameProject(other) && conflict(job, other))) ||
      pending.some(other => sameProject(other) && conflict(job, other));
    const updated = !blocked && db.prepare(`UPDATE jobs SET state='starting',updated=?,nonce=NULL
      WHERE id=? AND nonce=? AND state='draft' AND created>?`).run(now, job.id, nonce, now - ttl).changes;
    db.exec('COMMIT');
    return !!updated;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
