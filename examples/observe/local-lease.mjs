const WEEK = 7 * 24 * 60 * 60 * 1000;

function run(db, owner, now, action, generation, reportId) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_leases (
    owner TEXT PRIMARY KEY, state TEXT NOT NULL, reason TEXT NOT NULL,
    count INTEGER NOT NULL, expires INTEGER NOT NULL, generation INTEGER NOT NULL
  ); CREATE TABLE IF NOT EXISTS local_lease_reports (
    owner TEXT NOT NULL, generation INTEGER NOT NULL, report_id TEXT NOT NULL,
    PRIMARY KEY (owner, generation, report_id)
  )`);
  if (action === 'state') {
    const row=db.prepare('SELECT state,reason,count,expires,generation FROM local_leases WHERE owner=?').get(owner);
    if (row && (row.state!=='active' || now<row.expires)) return {...row};
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    let row = db.prepare('SELECT state, reason, count, expires, generation FROM local_leases WHERE owner = ?').get(owner);
    if (!row) row = { state: 'off', reason: '', count: 0, expires: 0, generation: 0 };
    if (row.state === 'active' && now >= row.expires) {
      row.state = 'paused';
      row.reason = 'expired';
    }
    if (action === 'resume' || (action === 'ack' && row.state === 'active')) {
      row = { state: 'active', reason: '', count: 0, expires: now + WEEK, generation: row.generation + 1 };
    } else if (action === 'pause' && row.state === 'active') {
      row.state = 'paused';
      row.reason = 'paused';
    } else if (action === 'report' && row.state === 'active' && row.generation === generation) {
      const result = db.prepare('INSERT OR IGNORE INTO local_lease_reports (owner, generation, report_id) VALUES (?, ?, ?)').run(owner, generation, reportId);
      if (result.changes) row.count++;
      if (row.count >= 10) {
        row.state = 'paused';
        row.reason = 'reports';
      }
    }
    db.prepare(`INSERT INTO local_leases (owner, state, reason, count, expires, generation)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(owner) DO UPDATE SET
      state=excluded.state, reason=excluded.reason, count=excluded.count,
      expires=excluded.expires, generation=excluded.generation`).run(owner, row.state, row.reason, row.count, row.expires, row.generation);
    db.exec('COMMIT');
    return { ...row };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const resumeLocal = (db, owner, now = Date.now()) => run(db, owner, now, 'resume');
export const localState = (db, owner, now = Date.now()) => run(db, owner, now, 'state');
export const pauseLocal = (db, owner, now = Date.now()) => run(db, owner, now, 'pause');
export const acknowledgeLocal = (db, owner, now = Date.now()) => run(db, owner, now, 'ack');
export const recordReport = (db, owner, generation, reportId, now = Date.now()) => run(db, owner, now, 'report', generation, reportId);
