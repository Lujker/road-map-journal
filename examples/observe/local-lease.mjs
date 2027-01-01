import { createHash } from 'node:crypto';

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
    if (action==='renewReminder' || action==='pauseReminder') {
      action=row.state==='active' && row.generation===generation
        ? (action==='renewReminder'?'extend':'pauseGrant') : 'state';
    }
    if (action==='pause') stopAway(db,owner,'pause');
    if (action === 'resume' || action === 'extend' || ((action === 'ack' || (action === 'reply' && row.generation===generation)) && row.state === 'active' && row.count>0)) {
      row = { state: 'active', reason: '', count: 0, expires: now + WEEK, generation: row.generation + 1 };
    } else if ((action === 'pause' || action === 'pauseGrant') && row.state === 'active') {
      row.state = 'paused';
      row.reason = 'paused';
    } else if (action === 'report' && row.state === 'active' && row.generation === generation) {
      const result = db.prepare('INSERT OR IGNORE INTO local_lease_reports (owner, generation, report_id) VALUES (?, ?, ?)').run(owner, generation, reportId);
      if (result.changes) row.count++;
      // Report count is statistical and does not change lease state.
    }
    db.prepare(`INSERT INTO local_leases (owner, state, reason, count, expires, generation)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(owner) DO UPDATE SET
      state=excluded.state, reason=excluded.reason, count=excluded.count,
      expires=excluded.expires, generation=excluded.generation`).run(owner, row.state, row.reason, row.count, row.expires, row.generation);
    if (action==='resume' && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assignment_runs'").get())
      db.prepare(`UPDATE assignment_runs SET state='local_resumed' WHERE state='paused' AND assignment IN
        (SELECT id FROM assignment_progress WHERE owner=? AND binding IS NULL AND state='open')`).run(owner);
    db.exec('COMMIT');
    return { ...row };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const decideReminder = (db,owner,generation,choice) =>
  run(db,owner,Date.now(),choice==='renew'?'renewReminder':'pauseReminder',generation);
export const resumeLocal = (db, owner, now = Date.now()) => run(db, owner, now, 'resume');
export const localState = (db, owner, now = Date.now()) => run(db, owner, now, 'state');
export const pauseLocal = (db, owner, now = Date.now()) => run(db, owner, now, 'pause');
export const acknowledgeLocal = (db, owner, now = Date.now()) => run(db, owner, now, 'ack');
export const recordReport = (db, owner, generation, reportId, now = Date.now()) => run(db, owner, now, 'report', generation, reportId);

// Only direct, non-replayed replies to a report from this lease renew it.
export function replyToReport(db,owner,event,ctx) {
  // A preference, decision reminder or detail shortcut is not a lease response.
  if (/^(?:\/atlas(?:@\w+)?\s+(?:feedback|later|feed|receipt|history|week|ideas|resources)\b|(?:подробнее|детали|покажи подробности)[.!?]?$)/iu.test(String(event.content??event.text??'').trim()) ||
      event.isForwarded || ctx.isForwarded || event.isGroup || ctx.isGroup || event.forwardedFrom || ctx.forwardedFrom) return false;
  const id=String(event.senderId??'').replace(/^telegram:/,'');
  const sameChat=v=>String(v??'').replace(/^telegram:/,'')===id;
  if (!owner || ctx.channelId!=='telegram' || (ctx.accountId??'default')!=='default' ||
      !/^\d+$/.test(id) || !sameChat(event.from) || !sameChat(ctx.conversationId) ||
      !/^[1-9]\d*$/.test(event.messageId) || !/^[1-9]\d*$/.test(event.replyToId) ||
      BigInt(event.messageId)<=BigInt(event.replyToId) ||
      !db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_lease_reports'").get()) return false;
  const s=localState(db,owner);
  if (s.state!=='active' || !s.count ||
      !db.prepare('SELECT 1 FROM local_lease_reports WHERE owner=? AND generation=? AND report_id=?')
        .get(owner,s.generation,'telegram:'+event.replyToId)) return false;
  return run(db,owner,Date.now(),'reply',s.generation).generation===s.generation+1;
}

// One explicit owner instruction scopes an open-ended series. Never renew the
// general seven-day grant: only rows belonging to this series may use it.
export function awaySchema(db) {
  const columns=new Set(db.prepare("PRAGMA table_info(local_work)").all().map(row=>row.name));
  for (const name of ['analysis_id','away','road'])
    if (!columns.has(name))
      db.exec('ALTER TABLE local_work ADD COLUMN '+name+' TEXT');
  // A compact verified count outlives the detailed job's retention window.
  for (const name of ['passed','skipped']) if (!columns.has(name))
    db.exec('ALTER TABLE local_work ADD COLUMN '+name+' INTEGER');
  db.exec(`CREATE TABLE IF NOT EXISTS away_runs(
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, scope TEXT NOT NULL,
    grant_hash TEXT NOT NULL, board TEXT NOT NULL, state TEXT NOT NULL,
    created INTEGER NOT NULL, started INTEGER, ended INTEGER,
    due INTEGER NOT NULL DEFAULT 0, misses INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '');
    CREATE UNIQUE INDEX IF NOT EXISTS away_owner ON away_runs(owner) WHERE state IN ('pending','active');
    CREATE UNIQUE INDEX IF NOT EXISTS away_project ON away_runs(project) WHERE state='active';
    CREATE INDEX IF NOT EXISTS away_work ON local_work(away,owner) WHERE away IS NOT NULL;`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('away_runs') WHERE name='cursor'").get())
    db.exec('ALTER TABLE away_runs ADD COLUMN cursor TEXT');
}
export const hasAway=db=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='away_runs'").get();
export function awayRun(db,owner) {
  return hasAway(db) ? db.prepare("SELECT * FROM away_runs WHERE owner=? AND state IN ('pending','active')").get(owner) : undefined;
}

// The opaque grant is never copied into the work queue or into the roadmap.
export function awayGrant(db,owner) {
  const grant=db.prepare(`SELECT instance,boot,issued,token,scope FROM host_pilot WHERE owner=?
      AND NOT EXISTS(SELECT 1 FROM atlas_stop)
      AND NOT EXISTS(SELECT 1 FROM restricted_owners WHERE owner=?)`).get(owner,owner);
  if (!grant?.token || !grant.scope?.startsWith('owner-v1:')) return;
  return createHash('sha256').update(JSON.stringify(grant)).digest('hex');
}
export function awayAllowed(db,owner,row) {
  if (!row?.away || !hasAway(db)) return false;
  const run=awayRun(db,owner);
  return run?.state==='active' && run.id===row.away && run.scope===row.scope &&
    run.project===JSON.parse(row.args).project && run.grant_hash===awayGrant(db,owner);
}

// Used at reservation, process startup, calls inside a worker and revocation.
// A cancelled series may never fall back to the ordinary local permission.
export function localPermission(db,owner,row,until=Date.now()) {
  if (row?.phase==='done') return false;
  if (row?.away) return awayAllowed(db,owner,row);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_leases'").get()) return false;
  return !!db.prepare("SELECT 1 FROM local_leases WHERE owner=? AND state='active' AND expires>?").get(owner,until);
}

// Release only reservations proven to have no job. An interrupted launch
// and every attempt reaching a worker keep their original identity.
export function releaseUnstarted(db,owner,id) {
  const item=db.prepare(`SELECT road FROM local_work WHERE owner=? AND id=? AND away IS NOT NULL
    AND phase='ready' AND job IS NULL AND road IS NOT NULL AND road<>'closed'`).get(owner,id);
  if (!item) return;
  const {held}=JSON.parse(item.road);
  if (!held?.length) return;
  db.prepare("DELETE FROM idle_pairs WHERE owner=? AND hash IN (SELECT value FROM json_each(?))")
    .run(owner,JSON.stringify(held));
  // Retain the cancelled record and allow the same unchanged task in a new series.
  db.prepare("UPDATE local_work SET args=json_set(args,'$.cancelledBeforeStart',id) WHERE id=? AND owner=?").run(id,owner);
}

export function stopAway(db,owner,reason='owner',id) {
  if (!hasAway(db)) return false;
  db.exec('SAVEPOINT stop_away');
  try {
    const stopped=db.prepare(`UPDATE away_runs SET state='stopped',ended=?,reason=?,due=0
      WHERE owner=? AND state IN ('pending','active') AND (? IS NULL OR id=?) RETURNING id`)
      .get(Date.now(),reason,owner,id??null,id??null);
    if (stopped) {
      for (const {id} of db.prepare("SELECT id FROM local_work WHERE away=? AND owner=? AND phase='ready' AND job IS NULL")
          .all(stopped.id,owner)) releaseUnstarted(db,owner,id);
      // Freeze completed work under the same write lock as revocation. A
      // worker finishing after the stop cannot cross this boundary.
      if (reason==='owner' || reason==='pause')
        db.prepare(`UPDATE local_work SET phase='done' WHERE owner=? AND away=? AND phase='bound'
          AND delivery='idle' AND job IN (SELECT id FROM jobs WHERE owner=? AND state IN ('completed','review'))`)
          .run(owner,stopped.id,owner);
      // The watchdog sees phase=done even if the gateway goes away after commit.
      db.prepare(`UPDATE local_work SET phase='done',delivery='internal',reason='Серия остановлена.'
        WHERE owner=? AND away=? AND phase<>'done'`).run(owner,stopped.id);
      db.prepare(`UPDATE jobs SET state='stopped',nonce=NULL,updated=? WHERE owner=? AND state IN ('draft','queued')
          AND id IN (SELECT job FROM local_work WHERE owner=? AND away=?)`).run(Date.now(),owner,owner,stopped.id);
    }
    db.exec('RELEASE stop_away');
    return !!stopped;
  } catch (e) {
    db.exec('ROLLBACK TO stop_away; RELEASE stop_away');
    throw e;
  }
}
