import { randomBytes } from 'node:crypto';

const TTL_MS = 15 * 60 * 1000;

function prepare(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS assignments (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, goal TEXT NOT NULL,
    state TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS assignments_current_owner
    ON assignments(owner) WHERE state IN ('pending', 'active');`);
  db.prepare('DELETE FROM assignments WHERE created_at < ?').run(Date.now()-86400000);
  db.prepare("UPDATE assignments SET state = 'expired' WHERE state = 'pending' AND created_at <= ?").run(Date.now() - TTL_MS);
}

export function request(db, owner, goal) {
  prepare(db);
  const id = randomBytes(8).toString('hex');
  db.prepare("INSERT INTO assignments (id, owner, goal, state, created_at) VALUES (?, ?, ?, 'pending', ?)").run(id, owner, goal, Date.now());
  return { id, goal, state: 'pending' };
}

export function decide(db, owner, id, allowBoolean) {
  if (typeof allowBoolean !== 'boolean') throw new TypeError('allowBoolean must be a boolean');
  prepare(db);
  const state = allowBoolean ? 'active' : 'denied';
  const result = db.prepare("UPDATE assignments SET state = ? WHERE owner = ? AND id = ? AND state = 'pending' AND created_at > ? RETURNING id, goal, state")
    .get(state, owner, id, Date.now() - TTL_MS);
  return result ? { ...result } : null;
}

export function current(db, owner) {
  prepare(db);
  const result = db.prepare("SELECT id, goal, state FROM assignments WHERE owner = ? AND state IN ('pending', 'active')").get(owner);
  return result ? { ...result } : null;
}

export function close(db, owner, id) {
  prepare(db);
  return db.prepare("UPDATE assignments SET state = 'closed' WHERE owner = ? AND id = ? AND state IN ('pending', 'active')").run(owner, id).changes > 0;
}

export function revokeAll(db) {
  prepare(db);
  return db.prepare("UPDATE assignments SET state = 'revoked' WHERE state IN ('pending', 'active')").run().changes;
}

// A run capability is never a persistent change to the owner's access profile.
export function binding(owner,ctx) {
  if (!owner || !ctx.sessionKey || !ctx.runId) return null;
  return JSON.stringify([owner,ctx.sessionKey,ctx.runId]);
}

export function approved(db,key) {
  if (!key || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assignments'").get()) return false;
  return !!db.prepare("SELECT 1 FROM assignments WHERE owner=? AND state='active' AND created_at>?").get(key,Date.now()-86400000);
}

export function revokeOwner(db,owner) {
  prepare(db);
  db.prepare("UPDATE assignments SET state='revoked' WHERE state IN ('pending','active') AND json_valid(owner) AND json_extract(owner,'$[0]')=?").run(owner);
}

export function registerConsent(api,openJobs,identify,isFull,blocked) {
  const withDb=fn=>{const db=openJobs();try{return fn(db)}finally{db.close()}};
  const switches=new Set();
  api.on?.('before_tool_call',(event,ctx)=>{
    if (event.toolName!=='atlas_task' || !['begin','setMode'].includes(event.params.action)) return;
    const mode=event.params.action==='setMode';
    const call=event.toolCallId??ctx.toolCallId;
    const r=ctx.requester, goal=typeof event.params.task==='string'?event.params.task.trim():'';
    const owner=identify(api.runtime.config.current(),r?.channel??ctx.channelId,r?.senderId);
    const key=binding(owner,ctx);
    const deny={block:true,blockReason:'Нет разрешения на это поручение.'};
    if (!key || r?.senderIsOwner!==true || (ctx.trigger && ctx.trigger!=='user') || ctx.abortSignal?.aborted ||
        (mode ? !call || !['trusted','full-access'].includes(event.params.target) :
        !goal || goal.length>400 || /[\x00-\x1f]/.test(goal))) return deny;
    return withDb(db=>{
      if (blocked(db,owner)) return deny;
      const until=Date.now()+120000;
      if (mode) {
        const target=event.params.target;
        let resolved=false;
        return {requireApproval:{
          title:'Atlas · Переключить режим?',
          description:target==='trusted'?'TRUSTED · запрашивать разрешение на каждое поручение.':
            'FULL_ACCESS · разрешить команды от вашего имени, файлы, сеть и push без подтверждений для будущих поручений до отключения.',
          allowedDecisions:['allow-once','deny'],timeoutMs:120000,
          onResolution(decision) {
            if (resolved) return;
            resolved=true;
            if (decision!=='allow-once' || ctx.abortSignal?.aborted || Date.now()>=until) return;
            const ticket=JSON.stringify([key,call,target]);
            switches.add(ticket);
            setTimeout(()=>switches.delete(ticket),120000).unref();
          }
        }};
      }
      if (isFull(db,owner) || approved(db,key)) return;
      prepare(db);
      if (db.prepare('SELECT 1 FROM assignments WHERE owner=?').get(key)) return deny;
      const item=request(db,key,goal);
      return {requireApproval:{
        title:'Atlas · Разрешить поручение?',
        description:goal+'\nНа этот запуск — команды от вашего имени, файлы, сеть и Git, включая push. Без sudo.',
        allowedDecisions:['allow-once','deny'], timeoutMs:120000,
        onResolution(decision) {
          withDb(db=>decide(db,key,item.id,decision==='allow-once' && Date.now()<until && !ctx.abortSignal?.aborted && !blocked(db,owner)));
        }
      }};
    });
  },{matcher:['atlas_task']});
  api.on?.('agent_end',(_event,ctx)=>{
    if (!ctx.sessionKey || !ctx.runId) return;
    withDb(db=>{
      prepare(db);
      db.prepare("UPDATE assignments SET state='closed' WHERE state IN ('active','pending') AND json_valid(owner) AND json_extract(owner,'$[1]')=? AND json_extract(owner,'$[2]')=?").run(ctx.sessionKey,ctx.runId);
    });
  });
  return (key,call,target)=>switches.delete(JSON.stringify([key,call,target]));
}
