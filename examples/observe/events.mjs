import { createHash } from 'node:crypto';

const significant = "'review','blocked','failed','limit','interrupted','verify','merged','applied'";
const retention = 7 * 86400000;

// A resolved promise is not a receipt. All background deliveries share this
// check after the transport has verified the channel and recipient.
export function confirmedReceipt(value) {
  if (Number.isSafeInteger(value) && value>0) return String(value);
  if (typeof value!=='string' || !value.trim() || /[\p{Cc}\p{Cf}]/u.test(value) ||
      /^-?\d+$/.test(value.trim()) && !/^[1-9]\d*$/.test(value.trim())) throw Error('Delivery unconfirmed');
  return value.trim();
}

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
export function jobLine(event,separator) {
  const ref=typeof event?.ref==='string' && /^[a-f0-9]{10}$/.test(event.ref) ? event.ref : null;
  return jobLabel(event?.state)+separator+(ref?'/atlas status '+ref:'/atlas list');
}

export function noticeText(events) {
  if (!Array.isArray(events) || !events.length) return '🔔 Новых событий нет.';
  return ['🔔 События заданий',...events.map(event=>jobLine(event,' · '))].join('\n');
}

export const needsReview="state IN ('review','verify')";

// A new queue entry must not hide an older unresolved result.
function queueRows(db,owner) {
  return db.prepare(`SELECT ref,state,count(*) OVER () AS total,
      count(*) FILTER (WHERE ${needsReview}) OVER () AS attention
    FROM jobs WHERE owner=?
    AND (state IN ('queued','starting','running','applying','revising','paused') OR ${needsReview})
    ORDER BY CASE state WHEN 'verify' THEN 0 WHEN 'review' THEN 1 ELSE 2 END,
      updated DESC,rowid DESC LIMIT 3`).all(owner);
}

// An allowlisted private chat can read its own queue without host privileges.
export function channelStatus(db,owner,onlyActive=false) {
  const rows=queueRows(db,owner);
  if (!rows.length && onlyActive) return;
  const watching=db.prepare('SELECT 1 FROM watches WHERE owner=?').get(owner);
  const {total=0,attention=0}=rows[0]??{};
  // Keep the command and its reference on one easy-to-copy line on phones.
  const heading='📋 Задания в этом диалоге'+(total?' · '+total:'')+
    (total>1 && attention?'\n'+(attention===1?'Требует':'Требуют')+' проверки · '+attention:'');
  return [heading,
    ...(total ? rows.map(row=>jobLine(row,'\n')) : ['Сейчас нет активных заданий.']),
    ...(attention?['На проверку · /atlas list review']:[]),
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
  const fresh=db.prepare('INSERT OR IGNORE INTO turn_metrics VALUES(?,?,?,?,?,?,?)').run(owner,hash,initial,mode,started,finished,calls).changes;
  if (waitMs) db.prepare(`INSERT INTO turn_wait VALUES(?,?,?)
    ON CONFLICT(owner,binding_hash) DO UPDATE SET ms=max(ms,excluded.ms)`).run(owner,hash,waitMs);
  db.prepare(`DELETE FROM turn_metrics WHERE owner=? AND rowid IN
    (SELECT rowid FROM turn_metrics WHERE owner=? ORDER BY finished DESC,rowid DESC LIMIT -1 OFFSET 1000)`).run(owner,owner);
  return !!fresh;
}

export function turnStats(db, owner) {
  return db.prepare(`WITH measured AS (
      SELECT mode,initial,calls,coalesce(ms,0) AS wait,finished-started AS elapsed,
        row_number() OVER (PARTITION BY mode ORDER BY finished-started) AS position,
        count(*) OVER (PARTITION BY mode) AS n
      FROM turn_metrics LEFT JOIN turn_wait USING(owner,binding_hash) WHERE owner=?
    ) SELECT mode,count(*) AS turns,avg(elapsed) AS avgMs,avg(calls) AS avgCalls,
      avg(wait) AS avgWaitMs,sum(initial <> 'persistent' AND mode='persistent') AS promotions,
      min(elapsed) FILTER (WHERE position*2>=n) AS p50Ms,
      min(elapsed) FILTER (WHERE position*100>=95*n) AS p95Ms
    FROM measured GROUP BY mode ORDER BY mode`).all(owner);
}

// No owner, model response, project, message or error strings leave the DB.
// Count current work separately from the retained sample of finished turns.
export function metricsText(db,owner,channels,limits) {
  const has=name=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const {total=0,attention=0}=queueRows(db,owner)[0]??{};
  const now=Date.now();
  const goals=has('assignment_progress') && has('assignment_runs') && has('assignment_checklist');
  const current=goals?db.prepare(`SELECT count(*) FILTER(WHERE a.state='open') AS open,
      count(*) FILTER(WHERE r.state='held' AND a.binding=r.binding) AS held,
      count(*) FILTER(WHERE r.state='waiting' AND a.binding=r.binding) AS waiting,
      count(*) FILTER(WHERE a.state='open' AND EXISTS(SELECT 1 FROM assignment_checklist c
        WHERE c.assignment=a.id AND c.outcome='blocked')) AS blocked,
      count(*) FILTER(WHERE r.receipt IS NULL AND r.state='sending' AND r.due>:now) AS sending,
      count(*) FILTER(WHERE r.receipt IS NULL AND (r.state='uncertain' OR
        (r.state='sending' AND coalesce(r.due,0)<=:now))) AS uncertain
    FROM assignment_progress a LEFT JOIN assignment_runs r ON r.assignment=a.id WHERE a.owner=:owner`).get({owner,now}):{};
  const tests=goals && has('assignment_test_receipts') ? db.prepare(`SELECT
      count(*) FILTER (WHERE t.passed=1) AS passed,count(*) FILTER (WHERE t.passed=0) AS failed,
      count(*) FILTER (WHERE t.passed IS NULL) AS pending FROM assignment_test_receipts t
      JOIN assignment_progress a ON t.assignment=a.id WHERE a.owner=? AND a.state='open'`).get(owner):{};
  const local=has('local_work')?db.prepare(`SELECT
      count(*) FILTER(WHERE w.delivery='sending' AND w.next>:now) AS sending,
      count(*) FILTER(WHERE w.delivery='uncertain' OR (w.delivery='sending' AND coalesce(w.next,0)<=:now)
        ${has('idle_history')?`OR (w.delivery='recorded' AND EXISTS (SELECT 1 FROM idle_history h
          WHERE h.id=w.id AND h.owner=w.owner AND h.announced=-1))`:''}) AS uncertain
    FROM local_work w WHERE w.owner=:owner`).get({owner,now}):{};
  const sending=(current.sending??0)+(local.sending??0);
  const uncertain=(current.uncertain??0)+(local.uncertain??0);
  const rows=turnStats(db,owner);
  const time=ms=>ms<1000?Math.round(ms)+' мс':(ms/1000).toFixed(1)+' с';
  const labels={terra:'Terra',glm:'GLM'};
  const quota=limits?.map(r=>labels[r.agent]+' · '+(r.ready?'лимит доступен':
    r.reason==='quota_reserve'?'сохранён резерв':r.reason==='adapter_missing'?'нет подключения':'лимит не подтверждён'));
  const last=db.prepare('SELECT result FROM calls WHERE owner=? AND started BETWEEN ? AND ? ORDER BY started DESC,id DESC LIMIT 1')
    .get(owner,Date.now()-86400000,Date.now());
  const model=!last?'за сутки нет замеров':last.result==='completed'?'последний вызов успешен':
    last.result==='unknown'?'вызов без итога':'последний вызов не завершён успешно';
  return ['🩺 Состояние Atlas',channels,
    'Исполнитель · '+model,...(quota??['Проверить лимиты · /atlas metrics live']),
    'Очередь · '+total+'   Нужна проверка · '+attention,
    attention && 'Посмотреть задания · /atlas list review',
    'Открыто · '+(current.open??0)+'   Ожидание · '+(current.waiting??0)+'   На паузе · '+(current.held??0),
    current.open && ((current.blocked?'С блокировкой · '+current.blocked:'Открытые поручения')+'   /atlas open'),
    'Тесты открытых поручений · успешных запусков '+(tests.passed??0)+' · ошибок '+(tests.failed??0)+' · без итога '+(tests.pending??0),
    sending && '🕒 Жду подтверждения доставки · записей '+sending,
    uncertain && '⚠ Доставка без подтверждения · записей '+uncertain+' · без повторной отправки',
    rows.length?'\n⏱ Время внутри Atlas · без сети канала':'Измерений ходов пока нет.',
    ...rows.map(r=>r.mode+' · ходов '+r.turns+' · медиана '+time(r.p50Ms)+' · 95% до '+time(r.p95Ms)+' · '+
      'вызовов в среднем '+r.avgCalls.toFixed(1)+' · ожидание '+time(r.avgWaitMs)+' · переходов в Persistent '+r.promotions)
  ].filter(Boolean).join('\n');
}
