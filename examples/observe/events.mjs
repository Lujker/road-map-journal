import { createHash } from 'node:crypto';

const significant = "'review','blocked','failed','limit','interrupted','verify','merged','applied'";
const retention = 7 * 86400000;

const jobLabels = Object.freeze({
  draft:'📝 Черновик', queued:'🕒 В очереди', starting:'⏳ Запуск', running:'⚙️ В работе',
  paused:'⏸ Пауза', review:'🔎 Ожидает проверки', revising:'🔧 Исправляется',
  done:'✅ Завершено', completed:'✅ Завершено', merged:'✅ Слито локально',
  applied:'📄 Правки применены', applying:'⏳ Применяются правки',
  blocked:'⛔ Заблокировано', failed:'❌ Ошибка', limit:'⏳ Достигнут лимит',
  interrupted:'⚠️ Прервано', verify:'⚠️ Нужна проверка результата',
  stopped:'⏹ Остановлено', expired:'⌛ Срок истёк', cancelled:'⏹ Отменено',
  superseded:'↪️ Заменено', discarded:'🗑 Отклонено', unknown:'❔ Исход неизвестен',
  unavailable:'❔ Состояние недоступно'
});

export function jobLabel(state) {
  return typeof state==='string' && Object.hasOwn(jobLabels,state) ? jobLabels[state] : '❔ Состояние неизвестно';
}

// Notifications contain only fixed labels and a validated public reference.
function jobLine(event,separator) {
  const ref=typeof event?.ref==='string' && /^[a-f0-9]{10}$/.test(event.ref) ? event.ref : null;
  return jobLabel(event?.state)+separator+(ref?'/atlas status '+ref:'/atlas list');
}

export function noticeText(events) {
  if (!Array.isArray(events) || !events.length) return '🔔 Новых событий нет.';
  return ['🔔 События заданий',...events.map(event=>jobLine(event,' · '))].join('\n');
}

// An allowlisted private chat can read its own queue without host privileges.
export function channelStatus(db,owner,onlyActive=false) {
  // A new queue entry must not hide an older unresolved result.
  const rows=db.prepare(`SELECT ref,state,count(*) OVER () AS total,
      count(*) FILTER (WHERE state IN ('review','verify')) OVER () AS attention
    FROM jobs WHERE owner=?
    AND state IN ('queued','starting','running','applying','revising','paused','review','verify')
    ORDER BY CASE state WHEN 'verify' THEN 0 WHEN 'review' THEN 1 ELSE 2 END,
      updated DESC,rowid DESC LIMIT 3`).all(owner);
  if (!rows.length && onlyActive) return;
  const watching=db.prepare('SELECT 1 FROM watches WHERE owner=?').get(owner);
  const {total=0,attention=0}=rows[0]??{};
  // Keep the command and its reference on one easy-to-copy line on phones.
  const heading='📋 Задания в этом диалоге'+(total?' · '+total:'')+
    (total>1 && attention?'\n'+(attention===1?'Требует':'Требуют')+' проверки · '+attention:'');
  return [heading,
    ...(total ? rows.map(row=>jobLine(row,'\n')) : ['Сейчас нет активных заданий.']),
    total>rows.length ? 'Все задания · /atlas list' : 'История · /atlas list',
    watching?'🔔 Оповещения включены\n/atlas events':'🔕 Оповещения выключены\n/atlas watch on'
  ].join('\n\n');
}

// Capture real transitions atomically. Viewing a diff changes updated but is not a new event.
export function eventSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS turn_metrics(
      owner TEXT NOT NULL, binding_hash TEXT NOT NULL, initial TEXT NOT NULL, mode TEXT NOT NULL,
      started INTEGER NOT NULL, finished INTEGER NOT NULL, calls INTEGER NOT NULL,
      PRIMARY KEY(owner,binding_hash));
    CREATE TABLE IF NOT EXISTS turn_wait(owner TEXT NOT NULL, binding_hash TEXT NOT NULL, ms INTEGER NOT NULL, PRIMARY KEY(owner,binding_hash));
    CREATE TRIGGER IF NOT EXISTS forget_wait AFTER DELETE ON turn_metrics BEGIN
      DELETE FROM turn_wait WHERE owner=old.owner AND binding_hash=old.binding_hash; END;
    CREATE TABLE IF NOT EXISTS events(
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
  const items = listEvents(db,owner).map(e => [jobLabel(e.state)+' · '+e.state, e.project, '/atlas status '+e.ref, '/atlas ack '+e.id].join(' · '));
  return ['🔔 События · оповещения '+(on ? 'включены' : 'выключены'), '/atlas watch '+(on ? 'off' : 'on'),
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

const turnHash=key=>createHash('sha256').update(key).digest('hex');

export function turnFinished(db,owner,key) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='turn_metrics'").get()) return;
  return db.prepare("SELECT finished FROM turn_metrics WHERE owner=? AND binding_hash=? AND mode='persistent'").get(owner,turnHash(key))?.finished;
}

export function recordTurn(db, owner, key, {initial, mode, started, finished, calls, waitMs=0}) {
  const modes = ['chat','quick','action','persistent'];
  if (!modes.includes(initial) || !modes.includes(mode) || !Number.isSafeInteger(started) ||
      !Number.isSafeInteger(finished) || finished < started || !Number.isSafeInteger(calls) || calls < 0 ||
      typeof key !== 'string' || typeof owner !== 'string') throw Error('Invalid turn metrics');
  if (!Number.isSafeInteger(waitMs) || waitMs<0) throw Error('Invalid wait time');
  const hash = turnHash(key);
  db.prepare('INSERT OR IGNORE INTO turn_metrics VALUES(?,?,?,?,?,?,?)').run(owner,hash,initial,mode,started,finished,calls);
  if (waitMs) db.prepare(`INSERT INTO turn_wait VALUES(?,?,?)
    ON CONFLICT(owner,binding_hash) DO UPDATE SET ms=max(ms,excluded.ms)`).run(owner,hash,waitMs);
  db.prepare(`DELETE FROM turn_metrics WHERE owner=? AND rowid IN
    (SELECT rowid FROM turn_metrics WHERE owner=? ORDER BY finished DESC,rowid DESC LIMIT -1 OFFSET 1000)`).run(owner,owner);
}

export function turnStats(db, owner) {
  return db.prepare(`SELECT mode, count(*) AS turns, avg(finished-started) AS avgMs,
    avg(calls) AS avgCalls, avg(coalesce(ms,0)) AS avgWaitMs, sum(initial <> 'persistent' AND mode = 'persistent') AS promotions
    FROM turn_metrics LEFT JOIN turn_wait USING(owner,binding_hash) WHERE owner=? GROUP BY mode ORDER BY mode`).all(owner);
}
