const significant = "'review','blocked','failed','limit','interrupted','verify','merged','applied'";
const retention = 7 * 86400000;

// Capture real transitions atomically. Viewing a diff changes updated but is not a new event.
export function eventSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS events(
      id TEXT PRIMARY KEY, owner TEXT, job_id TEXT UNIQUE, ref TEXT, project TEXT, state TEXT, gen INTEGER,
      at INTEGER, seen INTEGER DEFAULT 0, announced INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS events_at ON events(owner, at);
    CREATE TABLE IF NOT EXISTS watches(owner TEXT PRIMARY KEY, since INTEGER);
    CREATE TRIGGER IF NOT EXISTS atlas_event AFTER UPDATE OF state ON jobs WHEN old.state <> new.state BEGIN
      DELETE FROM events WHERE job_id=new.id;
      INSERT INTO events(id,owner,job_id,ref,project,state,gen,at)
        SELECT lower(hex(randomblob(8))),new.owner,new.id,new.ref,new.project,new.state,new.created,new.updated
        WHERE new.state IN (${significant});
      DELETE FROM events WHERE owner=new.owner AND id IN (
        SELECT id FROM events WHERE owner=new.owner ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET 20);
    END;
    CREATE TRIGGER IF NOT EXISTS atlas_remove AFTER DELETE ON jobs BEGIN
      DELETE FROM events WHERE job_id=old.id;
    END;`);
}

export function syncEvents(db, owner) {
  db.prepare('DELETE FROM events WHERE owner=? AND at<?').run(owner, Date.now()-retention);
}

export const listEvents = (db, owner) =>
  db.prepare('SELECT id,ref,project,state,at FROM events WHERE owner=? AND seen=0 AND at>=? ORDER BY at DESC,rowid DESC LIMIT 10')
    .all(owner, Date.now()-retention);

export const ackEvent = (db, owner, id) =>
  !!db.prepare('UPDATE events SET seen=1 WHERE id=? AND owner=? AND seen=0').run(id, owner).changes;

export function eventCommand(db, owner, action, key) {
  syncEvents(db, owner);
  if (action === 'ack' && key) return ackEvent(db,owner,key) ? 'Прочитано.' : 'Событие недоступно.';
  if (action === 'watch' && key === 'on') db.prepare('INSERT OR IGNORE INTO watches VALUES(?,?)').run(owner,Date.now());
  else if (action === 'watch' && key === 'off') db.prepare('DELETE FROM watches WHERE owner=?').run(owner);
  else if (key) throw Error();
  const on = db.prepare('SELECT 1 FROM watches WHERE owner=?').get(owner);
  const items = listEvents(db,owner).map(e => [e.project,e.state,'/atlas status '+e.ref,'/atlas ack '+e.id].join(' · '));
  return ['Оповещения в этом канале '+(on ? 'включены' : 'выключены')+' · /atlas watch '+(on ? 'off' : 'on'),
    ...items.length ? items : ['Новых событий нет.']].join('\n');
}

const pending = `SELECT e.id FROM events e JOIN watches w ON e.owner=w.owner
    WHERE e.owner=? AND e.at>w.since AND e.at>=? AND e.seen=0 AND e.announced=0`;

export function hasNotice(db, owner) {
  return Boolean(db.prepare(`${pending} LIMIT 1`).get(owner, Date.now()-retention));
}

// Claim before sending. Ambiguous delivery must not cause repeated messages.
export function claimNotice(db, owner) {
  return db.prepare(`UPDATE events SET announced=1 WHERE id IN (
    ${pending}
    ORDER BY e.at,e.rowid LIMIT 20) RETURNING ref,state,at`).all(owner,Date.now()-retention)
    .sort((a,b) => a.at-b.at);
}
