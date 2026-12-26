import { randomBytes, createHash } from 'node:crypto';

import { readFileSync } from 'node:fs';
import { gitFor, readBase, sensitive } from './checkout.mjs';
import { validTest } from './checks.mjs';

const TTL_MS = 15 * 60 * 1000;

export const goalSchema = {
  criteria: { type: 'array', minItems: 1, maxItems: 40, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 300 } },
  item: { type: 'integer', minimum: 1, maximum: 41 },
  outcome: { type: 'string', enum: ['done', 'blocked', 'pending'] },
  evidence: { type: 'string', maxLength: 600 },
  testRequired: { type: 'boolean', description:'Mark a required test on a checklist item. Include project and tests when known.' },
  repeatTest: { type:'string', description:'hostExec only. Operation ID of a completed test to run again after fixing the same inputs. Never for ambiguous outcomes.' },
  testReceipt: { type: 'string', minLength: 1, maxLength: 200 },
  testJob: { type: 'string', minLength: 1, maxLength: 200 }
};

// Initial intent only selects guidance. Tool permissions and completion always come from the live run.
export function quickTopic(input) {
  if (typeof input!=='string' || input.length>300) return;
  const text=input.trim().toLowerCase().replace(/\s+/g,' ').replace(/[?!.]+$/,'');
  if (/^(?:ну,? (?:и )?)?(?:какой |что за )?(?:сейчас |текущий )?(?:статус|прогресс)(?: сейчас| работы| задачи| поручения)?$/.test(text)) return 'progress';
  if (text==='какая версия' || text==='какая сейчас версия') return;
  const parts=text.split(/[?.!]+\s*/);
  if (parts.every(p=>/^(?:(?:какая|твоя) (?:у тебя )?(?:сейчас )?версия(?: atlas| атласа)?|версия (?:atlas|атласа)|на какой ты (?:сейчас )?версии|включена ли автономность(?: и инициативность)?|когда будут запуски и отч[её]ты(?: самостоятельные)?|когда (?:будет )?следующ(?:ая попытка|ий (?:самостоятельный )?запуск)|какие (?:ожидаются |будут )?(?:самостоятельные запуски|инициативы|запуски и инициативы)|статус (?:atlas|атласа))$/.test(p))) return 'atlas';
}

// An explicit request to compare sources can end in a question about the
// expected result. A question about how to compare them is not a request.
const quotedText=/«[^»]*»|“[^”]*”|"[^"]*"|`[^`]*`/gu;
export function sourceAnalysis(input) {
  const text=input.trim().replace(/\s+/gu,' ');
  const action=/^(?:(?:атлас|atlas|привет|пожалуйста)[\s,!]+){0,3}(сравни(?:те)?|сопоставь(?:те)?|сверь(?:те)?|проверь(?:те)?|проанализируй(?:те)?|изучи(?:те)?|посмотри(?:те)?)(?=[\s,])/iu.exec(text);
  if (!action) return false;
  // Keep quoted filenames, not quoted instructions. Do not treat sources in
  // a separate question, a negation or an indirect request as direct objects.
  const rest=text.slice(action[0].length).replace(quotedText,part=>{
    const file=part.slice(1,-1);
    return /^[\p{L}\d_./-]+\.[\p{L}][\p{L}\d]{0,11}$/u.test(file)?file:' ';
  });
  // A deferred hypothetical or a request for discussion is different from
  // a constraint on an active task such as "не изменяй файлы".
  if (/(?:^|[\s,:])(?:не сейчас|не начинай|не приступай|не выполняй|ничего не делай|не (?:надо|нужно) ничего делать|только (?:обсудим|обсуждение)|(?:если|когда) я (?:попрошу|скажу|разрешу|подтвержу)|(?:можно|нужно|стоит) ли)(?!\p{L})/iu.test(rest)) return false;
  const [subject]=rest.split(/[!?;]|\.(?=\s|$)|[\s,](?:не|как|ли|можно|нужно|зачем|стоит)\s/iu,1);
  if (/(?:^|[\s,])(?:дв[ае]|об[ае]|2|первой и второй|первого и второго) (?:[\p{L}-]+ ){0,2}(?:файл[аы]|выгрузки|проект[аы]|репозитори[яи]|таблицы|ветки|версии|отч[её]т[аы]|журнал[аы])(?=$|[\s,.:!?])/iu.test(subject)) return true;
  if (/^(?:сравни|сопоставь|сверь)/iu.test(action[1]) &&
      (subject.match(/(?:^|[\s,(])[\p{L}\d_./-]+\.[\p{L}][\p{L}\d]{0,11}(?=$|[\s,):!?]|\.(?:\s|$))/giu)??[]).length>=2) return true;
  return /(?:^|[,.!?:]\s*|\sи\s+)(?:верни|пришли|напиши|представь|составь|подготовь) (?:[\p{L}-]+ ){0,2}отч[её]т(?=$|[\s,.:!?])/iu.test(rest);
}

export function initialMode(input) {
  const text=input.trim().replace(/\s+/gu,' ');
  if (quickTopic(text)) return 'quick';
  if (/^(?:поставь (?:очередь|автономность) на паузу|(?:приостанови|останови|возобнови) (?:очередь|автономность|инициативу)|pause|resume)[.!]?$/iu.test(text)) return 'action';
  // This is a hint, never permission. Quoted instructions and negated verbs
  // must not hide a separate positive request or start work by themselves.
  if (sourceAnalysis(text)) return 'persistent';
  let intent=text.replace(quotedText,' ')
    .replace(/(?:^|[\s,])(?:не (?:надо |нужно |стоит )?|никогда не |do not |don't )[\p{L}-]+/giu,' ');
  if (/^(?:можно ли|стоит ли|нужно ли|как (?:мне|можно|бы)|объясни|давай обсудим|что значит|what does|how (?:do|can)|is it possible to)(?=[\s,.?!]|$)/iu.test(intent)) {
    const next=/(?:[?!.;]\s+|,\s*(?:а\s+)?(?:потом|затем)\s+)/iu.exec(intent);
    if (!next) return 'chat';
    intent=intent.slice(next.index+next[0].length);
  }
  // An owner can request an audit without asking for changes. Preserve that
  // distinction in the original goal even when the introduction is informal.
  if (/(?:^|[\s,])(?:проведи(?:те)?|выполни(?:те)?|помоги(?:те)?(?: мне)? (?:провести|сделать)|нуж(?:ен|но)) (?:[\p{L}-]+ ){0,3}(?:анализ|аудит|исследование|разбор)(?=$|[\s,.:!?])/iu.test(intent) ||
      /(?:посмотри|изучи|проверь|оцени|проанализируй).*(?:анализ и|критическ[\p{L}]* оценк|рекомендаци[\p{L}]* по|план исправлений)/iu.test(intent) ||
      /(?:^|[\s,])(?:прогони|запусти|прогнать|запустить|run) (?:[\p{L}-]+ ){0,2}(?:тесты|тестирование|tests|pytest)(?=$|[\s,.:!?])/iu.test(intent) ||
      /(?:^|[\s,])(?:чтобы|чтоб) ты (?:сам )?(?:исправил|сделал|обновил|выпустил|реализовал|доработал|дов[её]л)(?=$|[\s,.:!?])/iu.test(intent)) return 'persistent';
  const words=intent.toLowerCase().match(/[\p{L}]+/gu)??[];
  if (words.some(w=>/^(?:исправь|исправим|исправить|подготовь|доработай|добавь|перепроверь|заверши|отремонтируй|собери|восстанови|выполни|доделай|доделывай|реализуй|реализуем|реализацию|опубликуй|публикуй|обнови|обновим|обновляй|выпусти|выпустим|внедри|почини|сделай|сделаем|разработай|продолжай|продолжи|запушь|засинхри|засинхрим|устрани|добейся|разберись|следи|отслеживай|дождись|deploy|implement|fix|monitor)$/.test(w))) return 'persistent';
  if (/(?:доведи до|начни (?:новое )?поручение|(?:проверь|сравни|найди|посмотри|проанализируй)(?!\p{L}).*(?:выдай отч[её]т|составь отч[её]т|(?:сравни|найди)(?!\p{L})|до завершения|доказательств|посчитай|разниц[уы]|прогони|подтверди))/iu.test(intent)) return 'persistent';
  if (words.some(w=>/^(?:проверь|посмотри|покажи|статус|версия|инициативность|автономность|когда|сколько|проверить|status|check)$/.test(w))) return 'quick';
  return 'chat';
}

export const guidance={
  chat:'Chat. Answer from context when sufficient. Do not start work for a discussion.',
  quick:'Quick. Use the narrowest relevant read. For Atlas use localStatus, for current work discoverAssignments. Avoid portfolio scans and source inspection unless requested or needed.',
  action:'Action. Use the dedicated control once within existing permissions, verify its result and answer. Do not replay an uncertain operation.',
  persistent:'Persistent. For a real multi-step assignment use begin, checklist and end. Resume an existing goal by ref. Respect stop and continue until verified or genuinely blocked.'
};

const durableActions=new Set(['begin','checklist','launch','persistentPlan','localGoal','revise','recheck','integrate','finish','merge','push','hostExec','batch','next']);
const singleActions=new Set(['localPause','localAck','localResume','localPreference','setMode','halt','rollback','journalLog','fileCreate','fileCopy','serviceStart','serviceStop','serviceRestart','prepare','localPlan']);
export function advanceMode(mode,action) {
  if (mode==='persistent' || durableActions.has(action)) return 'persistent';
  if (mode==='action' || singleActions.has(action)) return 'action';
  return 'quick';
}

export const goalHelp = 'For Persistent assignments and protected operations (hostExec and development), begin with a concise task (up to 400 characters) naming the project, desired result and publication constraints. Preserve every requirement from the original message in the checklist. For a reply to a blocker recover the same assignment via discoverAssignments and begin with ref only (omit task). Use the saved original outcome and all owner amendments. Record required tests early with testRequired=true, project and tests on a pending item and link a successful hostTests operation (preferred) or a plain hostExec test runner (project, testsPassed=true) as testReceipt, or the linked tested job ref as testJob. Missing receipt: read discoverAssignments.testReceipts. Never retry an unknown operation. After a fix in a new binding, repeatTest may reference the previous completed hostExec test operation. Supply the verified final answer in end.content for crash recovery. For a read-only comparison or analysis of committed files use checklist with resumeAnalysis=true, project and 1-4 committed files. This schedules a single read-only analysis only if interrupted with pending work under an active local lease. Refresh this checkpoint after owner changes. Never register files outside the goal. Ordinary conversation, state reads and specialized single-step actions do not require goals. After begin ALWAYS use checklist criteria for all owner requirements. Update each checklist item immediately after verification. Mark done only with evidence for the entire criterion. Record partial evidence as pending; add missing scope to criteria. Do not stop at an intermediate result. Always compare the final review item to the original request, adding missing criteria. Never ask whether to continue. Call end and follow next: plan, continue, wait or inspect means continue in the same run. After an interim report, failure or empty patch, continue toward the goal or an owner question without duplicating work. Mark blocked only if nothing actionable remains; use evidence "Пробовал: <текст>; Нужен владелец: <вопрос>?".';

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

function closeConsent(db,key) {
  return db.prepare("UPDATE assignments SET state='closed' WHERE owner=? AND state IN ('pending','active')").run(key).changes>0;
}

export function revokeAll(db) {
  return atomic(db,()=>{
    prepare(db);
    detachAll(db);
    return db.prepare("UPDATE assignments SET state = 'revoked' WHERE state IN ('pending', 'active')").run().changes;
  });
}

function atomic(db,fn) {
  db.exec('SAVEPOINT assignment_revoke');
  try { const result=fn(); db.exec('RELEASE assignment_revoke'); return result; }
  catch (error) { db.exec('ROLLBACK TO assignment_revoke; RELEASE assignment_revoke'); throw error; }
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
  atomic(db,()=>{
    prepare(db);
    prepareProgress(db);
    stopSuspended(db,owner);
    detach(db,'owner=?',owner);
    db.prepare("UPDATE assignments SET state='revoked' WHERE state IN ('pending','active') AND json_valid(owner) AND json_extract(owner,'$[0]')=?").run(owner);
  });
}

// An explicit reference resolves only within the authenticated owner. The
// previous assignment is data, never a capability for the next turn.
export function referencedGoal(db,owner,ref) {
  if (typeof ref!=='string' || !/^[0-9a-f]{16}$/.test(ref)) return;
  prepareProgress(db);
  return db.prepare("SELECT goal FROM assignment_progress WHERE id=? AND owner=? AND state='open'").get(ref,owner)?.goal;
}

export function amendGoal(db,owner,key,note) {
  if (!note || quickTopic(note) || /^(?:продолжай|продолжи|continue|стоп|stop)[.!\s]*$/iu.test(note)) return;
  return atomic(db,()=>{
    prepareProgress(db);
    const item=db.prepare(`SELECT a.id,a.goal FROM assignment_progress a JOIN assignment_runs r
      ON r.assignment=a.id AND r.binding=a.binding WHERE a.owner=? AND a.binding=? AND a.state='open' AND r.state='active'`).get(owner,key);
    if (!item || item.goal===note) return;
    const addition='\nДополнение владельца · '+note;
    if (item.goal.includes(addition)) return;
    if (item.goal.length+addition.length>12000) return false;
    db.prepare('UPDATE assignment_progress SET goal=goal||? WHERE id=?').run(addition,item.id);
    db.prepare('UPDATE assignment_runs SET inspection=NULL WHERE assignment=?').run(item.id);
    // Previous final review cannot cover an amendment made after the review.
    db.prepare(`UPDATE assignment_checklist SET outcome='pending',evidence=NULL WHERE assignment=?
      AND item=(SELECT item FROM assignment_goal_reviews WHERE assignment=?)`).run(item.id,item.id);
    return true;
  });
}

export function registerConsent(api,openJobs,identify,isFull,blocked,onEnd,onStop,missedGoal) {
  const withDb=fn=>{const db=openJobs();try{return fn(db)}finally{db.close()}};
  const switches=new Set();
  api.on?.('before_tool_call',(event,ctx)=>{
    if (event.toolName!=='atlas_task' || !['begin','setMode'].includes(event.params.action)) return;
    const mode=event.params.action==='setMode';
    const call=event.toolCallId??ctx.toolCallId;
    const r=ctx.requester, ref=event.params.ref, task=typeof event.params.task==='string'?event.params.task.trim():'';
    const owner=identify(api.runtime.config.current(),r?.channel??ctx.channelId,r?.senderId);
    const key=binding(owner,ctx);
    const deny={block:true,blockReason:'Нет разрешения на это поручение.'};
    if (!key || r?.senderIsOwner!==true || (ctx.trigger && ctx.trigger!=='user') || ctx.abortSignal?.aborted ||
        (mode ? !call || !['trusted','full-access'].includes(event.params.target) :
        ref===undefined && (!task || task.length>400 || /[\x00-\x1f]/.test(task)))) return deny;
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
      const goal=ref===undefined?task:referencedGoal(db,owner,ref);
      if (!goal || goal.length>12000 || sensitive.test(goal)) return deny;
      if (isFull(db,owner) || approved(db,key)) return;
      if (ref!==undefined && task && task!==goal) return deny;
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
  api.on?.('before_agent_finalize',(event,ctx)=>{
    if ((ctx.trigger !== undefined && ctx.trigger !== 'user') || ctx.abortSignal?.aborted || !ctx.sessionKey || !ctx.runId) return;
    const config=api.runtime.config.current();
    const r=ctx.requester;
    const sender=r?.senderId;
    return withDb(db=>{
      prepareProgress(db);
      const candidates=new Set();
      if (sender !== undefined && sender !== null && sender !== '') {
        const owner=identify(config,r?.channel??ctx.channelId,sender);
        if (owner) candidates.add(owner);
      } else {
        const allow=config?.commands?.ownerAllowFrom;
        if (Array.isArray(allow)) for (const entry of allow) {
          if (typeof entry !== 'string') continue;
          const match=/^(telegram|vk):(.+)$/.exec(entry);
          if (!match || (ctx.channelId && ctx.channelId !== match[1])) continue;
          const owner=identify(config,match[1],match[2]);
          if (owner) candidates.add(owner);
        }
      }
      const matches=[...candidates].filter(owner=>{
        const key=binding(owner,ctx);
        return key && db.prepare("SELECT 1 FROM assignment_progress WHERE owner=? AND binding=? AND state='open'").get(owner,key);
      });
      if (!matches.length && candidates.size===1 && ctx.requester?.senderIsOwner===true) {
        const [owner]=candidates;
        if (isFull(db,owner) && !blocked(db,owner) && missedGoal?.(ctx,owner))
          return {action:'revise',reason:'Уточни, осталось ли поручение без исполнения.',retry:{idempotencyKey:'atlas-start',maxAttempts:1,
            instruction:'If this was an actionable assignment, begin it, record all requirements and do the work. For a question, refusal, missing permission or discussion just answer. Never infer consent from routing.'}};
      }
      if (matches.length!==1) return;
      const owner=matches[0], key=binding(owner,ctx);
      if (blocked(db,owner) || !(isFull(db,owner) || approved(db,key))) return;
      return {action:'revise',reason:'Поручение ещё открыто.',retry:{instruction:'Продолжи поручение через checklist и end после промежуточного отчёта, сбоя или пустого патча до достижения цели или вопроса владельцу, не запуская дублирующие задачи.',idempotencyKey:'atlas-goal',maxAttempts:3}};
    });
  });
  // Telegram can omit runId. Match receipts by digest and the original binding.
  api.on?.('reply_payload_sending',(event,ctx)=>{
    const session=ctx.sessionKey??event.sessionKey, run=ctx.runId??event.runId;
    if (event.payload?.isError || event.kind==='tool') return;
    if (!session || !run) {
      // Durable dispatch can omit runId. Never guess a receipt across runs.
      // An ambiguous handoff disarms retries, but preserves the saved answer.
      if (event.kind!=='final') return;
      return withDb(db=>atomic(db,()=>{
        prepareProgress(db);
        const text=event.payload?.text;
        const rows=db.prepare(`SELECT assignment,binding,answer FROM assignment_runs WHERE direct_ready=1 AND receipt IS NULL
          AND state IN ('complete','question') AND (? IS NULL OR json_extract(binding,'$[1]')=?)
          AND (? IS NULL OR json_extract(binding,'$[2]')=?) AND (? OR answer=?)`)
          .all(session??null,session??null,run??null,run??null,Number(!!session || !!run),typeof text==='string'?text:null);
        const exact=rows.filter(r=>r.answer===text);
        for (const row of exact.length?exact:rows) {
          const known=exact.length===1 && !!session;
          db.prepare(`UPDATE assignment_runs SET state=?,direct_ready=NULL,due=?
            WHERE assignment=? AND binding=? AND direct_ready=1`)
            .run(known?'sending':'uncertain',known?Date.now()+180000:0,row.assignment,row.binding);
          if (known) pendingDelivery(db,row.binding,text);
        }
      }));
    }
    return withDb(db=>{
      prepareProgress(db);
      if (db.prepare(`SELECT 1 FROM assignment_progress a JOIN assignment_runs r ON r.assignment=a.id AND r.binding=a.binding
          WHERE a.state='open' AND r.state IN ('active','waiting','checking')
          AND json_extract(r.binding,'$[1]')=? AND json_extract(r.binding,'$[2]')=?`).get(session,run))
        return {cancel:true,reason:'Atlas is still working on this assignment'};
      if (event.kind==='final') atomic(db,()=>{
        const rows=db.prepare(`SELECT binding FROM assignment_runs WHERE state IN ('complete','question')
          AND json_extract(binding,'$[1]')=? AND json_extract(binding,'$[2]')=? LIMIT 2`).all(session,run);
        if (rows.length!==1) return;
        const key=rows[0].binding;
        // A missing receipt after this boundary is ambiguous, including media.
        db.prepare(`UPDATE assignment_runs SET state='sending',direct_ready=NULL,due=?
          WHERE binding=? AND direct_ready=1 AND receipt IS NULL`).run(Date.now()+180000,key);
        if (typeof event.payload?.text==='string' && event.payload.text)
          pendingDelivery(db,key,event.payload.text);
      });
    });
  });
  api.on?.('message_sent',(event,ctx)=>{
    const session=ctx.sessionKey??event.sessionKey, channel=ctx.channelId??event.channelId;
    const run=ctx.runId??event.runId;
    if (!['telegram','vk'].includes(channel) || !event.messageId || event.success!==true) return;
    if (channel==='telegram' && !/^[1-9]\d*$/.test(String(event.messageId))) return;
    if (typeof event.content!=='string' || !event.content || (!run && channel!=='telegram')) return;
    const owner=event.to && identify?.(api.runtime.config.current(),channel,event.to);
    if ((event.to && !owner) || (!session && (!owner || !/^Атлас · [0-9a-f]{16}\n/.test(event.content)))) return;
    withDb(db=>atomic(db,()=>{
      prepareProgress(db);
      const matches=db.prepare(`SELECT binding FROM assignment_delivery WHERE (? IS NULL OR json_extract(binding,'$[1]')=?)
        AND (? IS NULL OR json_extract(binding,'$[0]')=?) AND at>=?
        AND digest=? AND (? IS NULL OR json_extract(binding,'$[2]')=?) LIMIT 2`)
        .all(session??null,session??null,owner||null,owner||null,Date.now()-3600000,digest(event.content),run??null,run??null);
      if (matches.length!==1) return;
      db.prepare(`UPDATE assignment_runs SET state='sent',receipt=?,direct_ready=NULL,due=0 WHERE binding=? AND receipt IS NULL
        AND state IN ('complete','question','sending','uncertain')`).run(channel+':'+event.messageId,matches[0].binding);
    }));
  });
  api.on?.('agent_end',(_event,ctx)=>{
    onEnd?.(ctx);
    const anchor=ctx.completedTurn;
    if (!ctx.sessionKey || !ctx.runId || !anchor?.sessionId || !anchor.entryId) return;
    withDb(db=>{
      prepareProgress(db);
      db.prepare(`UPDATE assignment_runs SET anchor=? WHERE state IN ('active','waiting')
        AND json_extract(binding,'$[1]')=? AND json_extract(binding,'$[2]')=?`)
        .run(JSON.stringify(anchor),ctx.sessionKey,ctx.runId);
    });
  });
  api.agent?.events?.registerAgentEventSubscription?.({
    id:'atlas-assignment-settled', streams:['lifecycle'], phases:['end','error'], payload:'metadata',
    handle({sessionKey,runId,data}) {
      if (!sessionKey || !runId || data?.executionSettled!==true || data.yielded) return;
      onEnd?.({sessionKey,runId});
      withDb(db=>{
        prepareProgress(db);
        // Settlement does not prove delivery. Allow late handoff, then expose
        // an unconfirmed outcome in this process without blind retransmission.
        db.prepare(`UPDATE assignment_runs SET due=? WHERE direct_ready=1 AND due=0
          AND json_extract(binding,'$[1]')=? AND json_extract(binding,'$[2]')=?`).run(Date.now()+180000,sessionKey,runId);
        db.prepare(`UPDATE assignment_runs SET state='waiting' WHERE state='active'
          AND json_extract(binding,'$[1]')=? AND json_extract(binding,'$[2]')=?`).run(sessionKey,runId);
      });
    }
  });
  api.on?.('session_end',({sessionKey,reason})=>{
    if (!sessionKey || !['new','reset','deleted'].includes(reason)) return;
    onStop?.([],[{sessionKey}]);
    withDb(db=>{
      prepareProgress(db);
      const runs=db.prepare("SELECT json_extract(binding,'$[2]') run FROM assignment_runs WHERE json_extract(binding,'$[1]')=?").all(sessionKey);
      atomic(db,()=>stopRuns(db,runs.map(r=>r.run)));
    });
  });
  function stopRuns(db,runIds) {
    prepare(db);
    prepareProgress(db);
    const ids=JSON.stringify(runIds);
    stopSuspended(db,null,ids);
    db.prepare(`UPDATE assignment_runs SET state='stopped' WHERE state IN ('active','waiting','checking')
      AND json_extract(binding,'$[2]') IN (SELECT value FROM json_each(?))`).run(ids);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_steps'").get()) {
      db.prepare(`UPDATE local_work SET phase='done',reason='Остановлено владельцем.'
        WHERE phase IN ('ready','waiting','claim','bound') AND id IN (
          SELECT s.work FROM local_steps s JOIN assignment_local_plans l ON l.plan=s.plan
          JOIN assignment_progress a ON a.id=l.assignment WHERE a.state='open' AND a.owner=local_work.owner
          AND json_extract(a.binding,'$[2]') IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM assignment_local_plans ll JOIN assignment_progress aa ON aa.id=ll.assignment
            WHERE ll.plan=s.plan AND aa.id<>a.id AND aa.state='open' AND aa.binding IS NOT NULL))`).run(ids);
    }
    detachRuns(db,runIds);
    db.prepare("UPDATE assignments SET state='closed' WHERE state IN ('active','pending') AND json_valid(owner) AND json_extract(owner,'$[2]') IN (SELECT value FROM json_each(?))").run(ids);
  }
  api.on?.('run_stopped',({runIds=[],sessions=[]})=>{
    if (!runIds.length && !sessions.length) return;
    onStop?.(runIds,sessions);
    withDb(db=>atomic(db,()=>{
      prepareProgress(db);
      const waiting=db.prepare(`SELECT json_extract(binding,'$[2]') run FROM assignment_runs
        WHERE (direct_ready=1 OR state IN ('waiting','checking','paused','local_resumed') OR (state='active' AND gateway<>?)) AND json_extract(binding,'$[1]')=?`);
      stopRuns(db,[...runIds,...sessions.flatMap(s=>waiting.all(gateway,s.sessionKey).map(r=>r.run))]);
    }));
  });
  return (key,call,target)=>switches.delete(JSON.stringify([key,call,target]));
}


function stopSuspended(db,owner=null,runs=null) {
  db.prepare(`UPDATE assignment_runs SET direct_ready=NULL WHERE direct_ready=1
    AND assignment IN (SELECT id FROM assignment_progress WHERE (? IS NULL OR owner=?))
    AND (? IS NULL OR json_extract(binding,'$[2]') IN (SELECT value FROM json_each(?)))`).run(owner,owner,runs,runs);
  const stopped=db.prepare(`UPDATE assignment_runs SET state='stopped'
    WHERE state IN ('paused','local_resumed') AND assignment IN (
      SELECT id FROM assignment_progress WHERE (? IS NULL OR owner=?) AND binding IS NULL)
      AND (? IS NULL OR json_extract(binding,'$[2]') IN (SELECT value FROM json_each(?))) RETURNING assignment`)
    .all(owner,owner,runs,runs);
  if (!stopped.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_steps'").get()) return;
  db.prepare(`UPDATE local_work SET phase='done',delivery='assignment' WHERE phase<>'done' AND id IN (
    SELECT s.work FROM local_steps s JOIN assignment_local_plans l ON l.plan=s.plan
    WHERE l.assignment IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM assignment_local_plans x JOIN assignment_progress a ON a.id=x.assignment
      WHERE x.plan=s.plan AND a.state='open' AND a.binding IS NOT NULL))`).run(JSON.stringify(stopped.map(r=>r.assignment)));
}

function prepareProgress(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS assignment_progress (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, goal TEXT NOT NULL, binding TEXT UNIQUE,
    state TEXT NOT NULL, created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS assignment_runs (
    assignment TEXT PRIMARY KEY, binding TEXT NOT NULL, gateway TEXT NOT NULL,
    state TEXT NOT NULL, attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0, receipt TEXT, anchor TEXT, answer TEXT, delay_reason TEXT
  );
  CREATE TABLE IF NOT EXISTS assignment_delivery (
    binding TEXT NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(binding,digest)
  );
  CREATE TABLE IF NOT EXISTS assignment_commands (
    id TEXT PRIMARY KEY, assignment TEXT NOT NULL, binding TEXT NOT NULL, call TEXT NOT NULL,
    fingerprint TEXT NOT NULL, exit_code INTEGER, UNIQUE(binding,call)
  );
  CREATE TABLE IF NOT EXISTS assignment_jobs (
    assignment TEXT NOT NULL, job TEXT NOT NULL, ref TEXT NOT NULL, project TEXT NOT NULL, PRIMARY KEY(assignment,job)
  );
  CREATE TABLE IF NOT EXISTS assignment_local_plans (assignment TEXT NOT NULL, plan TEXT NOT NULL, PRIMARY KEY(assignment,plan));
  CREATE TABLE IF NOT EXISTS assignment_launches (assignment TEXT NOT NULL, fingerprint TEXT NOT NULL, ref TEXT, project TEXT, PRIMARY KEY(assignment,fingerprint));
  CREATE TABLE IF NOT EXISTS assignment_goal_reviews (assignment TEXT PRIMARY KEY, item INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS assignment_waits (assignment TEXT NOT NULL, ref TEXT NOT NULL, PRIMARY KEY(assignment,ref));
  CREATE TABLE IF NOT EXISTS assignment_test_receipts (
    id TEXT PRIMARY KEY, assignment TEXT NOT NULL, kind TEXT NOT NULL, project TEXT, inputs TEXT, revision TEXT, passed INTEGER
  );
  CREATE TABLE IF NOT EXISTS assignment_test_scope (
    assignment TEXT NOT NULL, item INTEGER NOT NULL, project TEXT NOT NULL, inputs TEXT NOT NULL, PRIMARY KEY(assignment,item)
  );
  CREATE TABLE IF NOT EXISTS assignment_test_proofs (
    assignment TEXT NOT NULL, item INTEGER NOT NULL, required INTEGER NOT NULL DEFAULT 0,
    receipt TEXT, job TEXT, PRIMARY KEY(assignment,item)
  );
  CREATE TABLE IF NOT EXISTS assignment_checklist (
    assignment TEXT NOT NULL, item INTEGER NOT NULL, title TEXT NOT NULL,
    outcome TEXT NOT NULL, evidence TEXT, PRIMARY KEY(assignment,item), UNIQUE(assignment,title)
  );`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('assignment_runs') WHERE name='inspection'").get())
    db.exec('ALTER TABLE assignment_runs ADD COLUMN inspection TEXT');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('assignment_runs') WHERE name='direct_ready'").get())
    db.exec('ALTER TABLE assignment_runs ADD COLUMN direct_ready INTEGER');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('assignment_runs') WHERE name='previous_receipt'").get())
    db.exec('ALTER TABLE assignment_runs ADD COLUMN previous_receipt TEXT');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('assignment_runs') WHERE name='delay_reason'").get())
    db.exec('ALTER TABLE assignment_runs ADD COLUMN delay_reason TEXT');
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='events'").get())
    db.exec(`CREATE TRIGGER IF NOT EXISTS assignment_suppress AFTER INSERT ON events
      WHEN EXISTS(SELECT 1 FROM assignment_jobs j JOIN assignment_progress a ON a.id=j.assignment
        JOIN assignment_runs r ON r.assignment=a.id AND r.binding=a.binding
        WHERE j.job=new.job_id AND a.owner=new.owner AND a.state='open' AND r.state IN ('active','waiting','checking'))
      BEGIN UPDATE events SET announced=1 WHERE id=new.id; END;`);
}

export const digest=text=>createHash('sha256').update(text).digest('hex');

export function pendingDelivery(db,key,text) {
  db.prepare('DELETE FROM assignment_delivery WHERE at<?').run(Date.now()-3600000);
  db.prepare('INSERT OR IGNORE INTO assignment_delivery VALUES(?,?,?)').run(key,digest(text),Date.now());
}

// An invocation ID may be inherited. A live, distinct process must not lose
// ownership just because another Gateway can see the same SQLite database.
function incarnation(pid) {
  const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
  const start=readFileSync('/proc/'+pid+'/stat','utf8').split(') ').at(-1).split(' ')[19];
  return 'linux:'+pid+':'+start+':'+boot;
}
export const gateway=(()=>{
  if (process.platform==='linux') try {return incarnation(process.pid);} catch {}
  return process.env.INVOCATION_ID || String(process.pid);
})();
export function ownsRun(value) {
  if (value===gateway) return true;
  const pid=/^linux:([1-9]\d*):\d+:[\da-f-]+$/.exec(value)?.[1];
  if (!pid) return false;
  try { return value===incarnation(pid); }
  catch (error) { return !['ENOENT','ESRCH'].includes(error.code); }
}

export function beginProgress(db, owner, key, goal, id, persistent=false) {
  return atomic(db,()=>{
    const assignment=attach(db,owner,key,goal,id);
    if (persistent) db.prepare(`INSERT INTO assignment_runs(assignment,binding,gateway,state) VALUES(?,?,?,'active')
      ON CONFLICT(assignment) DO UPDATE SET binding=excluded.binding,gateway=excluded.gateway,state='active',attempts=0,due=0,previous_receipt=coalesce(receipt,previous_receipt),receipt=NULL,anchor=NULL,answer=NULL,delay_reason=NULL,direct_ready=NULL,inspection=NULL
      WHERE binding<>excluded.binding`).run(assignment,key,gateway);
    return assignment;
  });
}

export function ensureProgress(db,owner,key,goal) {
  return atomic(db,()=>{
    prepareProgress(db);
    const existing=db.prepare("SELECT id FROM assignment_progress WHERE owner=? AND binding=? AND state='open'").get(owner,key);
    if (existing) return existing.id;
    if (db.prepare('SELECT 1 FROM assignment_runs WHERE binding=?').get(key)) throw Error('Run ended');
    if (!goal) return;
    return beginProgress(db,owner,key,goal,undefined,true);
  });
}

export const runLabels={active:'В работе',waiting:'Ожидание',checking:'Проверка',paused:'Локальный план приостановлен',local_resumed:'Отчёт через локальный план'};

export function resultStatus(db,id,goal,state,answer) {
  if (goal==='closed') return 'verified';
  if (state==='question') return 'question';
  if (!['inspect','sending','sent','uncertain'].includes(state)) return 'pending';
  return asksOwner(db,id,answer)?'question':'unverified';
}

// Public progress cards use a fixed vocabulary. Never surface provider errors,
// repository paths or user input from a retry record.
export function waitHint(db,owner,id) {
  const has=(table,columns)=>{
    const fields=new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(r=>r.name));
    return columns.every(field=>fields.has(field));
  };
  if (!has('assignment_runs',['due','delay_reason'])) return;
  const row=db.prepare(`SELECT r.due,r.delay_reason AS reason FROM assignment_progress a JOIN assignment_runs r
    ON a.id=r.assignment AND a.binding=r.binding WHERE a.id=? AND a.owner=? AND a.state='open' AND r.state IN ('active','waiting')`).get(id,owner);
  if (!row) return;
  const labels={quota_reserve:'Бережём резерв подписки',unverified:'Не удалось получить лимиты',retry:'Повторная сверка'};
  let reason=Object.hasOwn(labels,row.reason) && labels[row.reason], due=row.due;
  if (!reason && has('local_work',['phase','tries','next','reason','owner']) && has('local_steps',['plan','work']) &&
      has('assignment_local_plans',['assignment','plan'])) {
    const work=db.prepare(`SELECT w.next,w.reason FROM local_work w JOIN local_steps s ON s.work=w.id
      JOIN assignment_local_plans l ON l.plan=s.plan WHERE l.assignment=? AND w.owner=? AND w.tries>0 AND w.phase='ready'
      AND NOT EXISTS(SELECT 1 FROM local_steps other JOIN local_work busy ON busy.id=other.work
        WHERE other.plan=s.plan AND busy.phase IN ('bound','claim'))
      ORDER BY w.next LIMIT 1`).get(id,owner);
    if (!work) return;
    reason=/лимиты ревьюера GLM/u.test(work.reason)?'Проверяю лимиты ревьюера GLM':
      /резерв|лимит|квот/iu.test(work.reason)?'Проверяю лимиты':/занят/iu.test(work.reason)?'Жду исполнителя':
      /конфликт|пересеч/iu.test(work.reason)?'Жду завершения связанных правок':'Повторная проверка шага';
    due=work.next;
  }
  if (!reason || !Number.isSafeInteger(due) || due<=0 || due>8640000000000000) return;
  const time=new Date(due).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
  return reason+(due>Date.now()?' · проверка не раньше '+time+' МСК':' · проверю при первой возможности')+' · отвечать не нужно';
}

export function recoveryStatus(db,owner) {
  prepareProgress(db);
  const rows=db.prepare(`SELECT r.assignment,r.state,r.receipt,r.previous_receipt AS previousReceipt,r.answer,r.attempts,r.delay_reason AS delayReason,
      a.state AS goalState,
      CASE WHEN r.receipt IS NOT NULL THEN 'confirmed' WHEN r.state IN ('sending','uncertain') THEN r.state ELSE 'pending' END AS deliveryStatus,
      CASE WHEN r.state='waiting' AND r.due>0 THEN r.due END AS nextCheck
    FROM assignment_runs r JOIN assignment_progress a ON r.assignment=a.id
    WHERE a.owner=? AND a.state<>'archived' AND (r.state IN ('paused','local_resumed','uncertain','inspect','sending','sent','complete','question')
      OR (a.state='open' AND a.binding=r.binding AND r.state IN ('active','waiting','checking')))
    ORDER BY (a.binding IS NOT NULL AND a.binding=r.binding) DESC,(a.state='open') DESC,a.created DESC LIMIT 10`).all(owner);
  for (const row of rows)
    row.resultStatus=resultStatus(db,row.assignment,row.goalState,row.state,row.answer);
  return rows;
}

function attach(db, owner, key, goal, id) {
  if (!key) throw Error();
  prepareProgress(db);
  const existing=db.prepare("SELECT id,goal FROM assignment_progress WHERE binding=? AND owner=? AND state='open'").get(key,owner);
  if (existing) {
    if ((id && id!==existing.id) || goal!==existing.goal) throw Error();
    return existing.id;
  }
  // A repeated instruction may request fresh work. Only an explicit ref resumes a detached goal.
  if (id) {
    const prior=db.prepare(`SELECT r.gateway FROM assignment_runs r JOIN assignment_progress a
      ON a.id=r.assignment AND a.binding=r.binding WHERE a.id=? AND a.owner=? AND r.state='active'`).get(id,owner);
    if (prior && ownsRun(prior.gateway)) throw Error('Run still active');
    const result=db.prepare(`UPDATE assignment_progress SET binding=? WHERE id=? AND owner=? AND state='open' AND goal=?
      AND NOT EXISTS (SELECT 1 FROM assignment_runs r WHERE r.assignment=assignment_progress.id
        AND r.binding=assignment_progress.binding AND r.gateway=? AND (r.state='active' OR (r.state='checking' AND r.due>?)))
      RETURNING id`).get(key,id,owner,goal,gateway,Date.now());
    if (!result) throw Error();
    return result.id;
  }
  id=randomBytes(8).toString('hex');
  db.prepare("INSERT INTO assignment_progress VALUES(?,?,?,?,'open',?)").run(id,owner,goal,key,Date.now());
  return id;
}

function checklistItems(db, id) {
  return db.prepare(`SELECT c.item,c.title,c.outcome,c.evidence,p.required,s.project,s.inputs,p.receipt,p.job
    FROM assignment_checklist c LEFT JOIN assignment_test_proofs p ON p.assignment=c.assignment AND p.item=c.item
    LEFT JOIN assignment_test_scope s ON s.assignment=c.assignment AND s.item=c.item
    WHERE c.assignment=? ORDER BY c.item`).all(id).map(({required,project,inputs,receipt,job,...row})=>({...row,
      ...(required?{testRequired:true}:{}),...(project?{project,tests:JSON.parse(inputs)}:{}),
      ...(receipt?{testReceipt:receipt}:{}),...(job?{testJob:job}:{})}));
}

export const substantive = text => !!text?.trim() && !/^(проверено|готово|сделано|verified|reviewed|resolved|done|checked|ok)[.!\s]*$/i.test(text.trim());

export function checklist(db, owner, key, args={}, inspection) {
  if (!args || typeof args!=='object' || Array.isArray(args)) throw new TypeError('invalid arguments');
  return atomic(db,()=>{
    prepareProgress(db);
    const progress=key && db.prepare("SELECT id FROM assignment_progress WHERE owner=? AND binding=? AND state='open'").get(owner,key);
    if (!progress) throw Error('assignment not found');
    const id=progress.id;
    if (args.criteria!==undefined) {
      if (!Array.isArray(args.criteria) || args.criteria.length<1 || args.criteria.length>40 ||
          args.criteria.some(title=>typeof title!=='string' || !title.trim() || Array.from(title).length>300)) throw new TypeError('invalid criteria');
      const criteria=args.criteria.map(title=>title.trim());
      if (new Set(criteria).size!==criteria.length) throw new TypeError('invalid criteria');
      const existing=checklistItems(db,id);
      const review=db.prepare('SELECT item FROM assignment_goal_reviews WHERE assignment=?').get(id);
      if (existing.length-(review ? 1 : 0)+criteria.length>40 || criteria.some(title=>existing.some(item=>item.title.trim()===title))) throw Error('duplicate or too many criteria');
      const insert=db.prepare("INSERT INTO assignment_checklist VALUES(?,?,?,'pending',NULL)");
      const last=existing.reduce((max,item)=>Math.max(max,item.item),0);
      criteria.forEach((title,index)=>insert.run(id,last+index+1,title));
      if (review) db.prepare("UPDATE assignment_checklist SET outcome='pending',evidence=NULL WHERE assignment=? AND item=?").run(id,review.item);
    }
    if (args.item!==undefined || args.outcome!==undefined || args.evidence!==undefined || args.testRequired!==undefined || args.testReceipt!==undefined || args.testJob!==undefined) {
      if (!Number.isInteger(args.item) || args.item<1 || args.item>41 || !['done','blocked','pending'].includes(args.outcome) ||
          (args.outcome!=='pending' && (typeof args.evidence!=='string' || !args.evidence.trim())) ||
          (args.evidence!==undefined && (typeof args.evidence!=='string' || Array.from(args.evidence).length>600))) throw new TypeError('invalid outcome');
      const previous=db.prepare('SELECT title,outcome,evidence FROM assignment_checklist WHERE assignment=? AND item=?').get(id,args.item);
      if (!previous) throw Error('item not found');
      if ((args.testRequired!==undefined && typeof args.testRequired!=='boolean') ||
          [args.testReceipt,args.testJob].some(v=>v!==undefined && (typeof v!=='string' || !v.trim() || v.length>200)) ||
          (args.testReceipt!==undefined && args.testJob!==undefined)) throw new TypeError('invalid test proof');
      if (args.testReceipt!==undefined || args.testJob!==undefined || args.testRequired!==undefined) {
        if (args.testRequired && args.tests!==undefined) {
          if (typeof args.project!=='string' || !/^[\w.-]{1,140}$/.test(args.project) || !Array.isArray(args.tests) ||
              !args.tests.length || args.tests.length>4 || new Set(args.tests).size!==args.tests.length || !args.tests.every(validTest) ||
              sensitive.test(JSON.stringify([args.project,args.tests]))) throw new TypeError('invalid test scope');
          const inputs=JSON.stringify([...args.tests].sort());
          db.prepare('INSERT OR IGNORE INTO assignment_test_scope VALUES(?,?,?,?)').run(id,args.item,args.project,inputs);
          if (!db.prepare('SELECT 1 FROM assignment_test_scope WHERE assignment=? AND item=? AND project=? AND inputs=?')
              .get(id,args.item,args.project,inputs)) throw new TypeError('test scope already set');
        }
        const scope=testScope(db,id,{item:args.item,title:previous.title});
        const receipt=args.testReceipt;
        if (receipt!==undefined && !successfulTestReceipt(db,id,receipt,scope))
          throw new TypeError('successful assignment test receipt required');
        if (args.testJob!==undefined && !successfulTestJob(db,owner,id,args.testJob,scope))
          throw new TypeError('successful assignment test job required');
        db.prepare(`INSERT INTO assignment_test_proofs(assignment,item,required,receipt,job) VALUES(?,?,?,?,?)
          ON CONFLICT(assignment,item) DO UPDATE SET required=max(required,excluded.required),
          receipt=CASE WHEN ? THEN excluded.receipt ELSE receipt END,job=CASE WHEN ? THEN excluded.job ELSE job END`)
          .run(id,args.item,Number(args.testRequired===true || receipt!==undefined || args.testJob!==undefined),receipt??null,args.testJob??null,
            Number(receipt!==undefined || args.testJob!==undefined),Number(receipt!==undefined || args.testJob!==undefined));
      }
      const evidence=args.evidence ?? null;
      if (args.outcome==='done' && !substantive(evidence)) throw new TypeError('substantive evidence required');
      db.prepare('UPDATE assignment_checklist SET outcome=?, evidence=? WHERE assignment=? AND item=?').run(args.outcome,evidence,id,args.item);
      const review=db.prepare('SELECT item FROM assignment_goal_reviews WHERE assignment=?').get(id);
      if (review && review.item!==args.item && (previous.outcome!==args.outcome || previous.evidence!==evidence || args.testReceipt!==undefined || args.testJob!==undefined))
        db.prepare("UPDATE assignment_checklist SET outcome='pending',evidence=NULL WHERE assignment=? AND item=?").run(id,review.item);
    }
    if (inspection!==undefined && !db.prepare(`UPDATE assignment_runs SET inspection=? WHERE assignment=? AND binding=?
      AND state='active' AND gateway=?`).run(inspection,id,key,gateway).changes) throw Error('Inactive assignment');
    const items=checklistItems(db,id);
    const next=items.some(item=>item.outcome==='pending')?'continue':items.some(item=>item.outcome==='blocked')?'blocked':items.length?'ready':'plan';
    return {items,next};
  });
}

export function linkLocalPlan(db, owner, key, planId) {
  prepareProgress(db);
  if (!key) return;
  const result=db.prepare(`INSERT OR IGNORE INTO assignment_local_plans(assignment,plan)
    SELECT a.id,p.id FROM assignment_progress a JOIN local_plans p ON p.id=? AND p.owner=a.owner
    WHERE a.owner=? AND a.binding=? AND a.state='open'`).run(planId,owner,key);
  if (result.changes) db.prepare(`UPDATE assignment_checklist SET outcome='pending',evidence=NULL
    WHERE (assignment,item) IN (SELECT r.assignment,r.item FROM assignment_goal_reviews r
      JOIN assignment_progress a ON a.id=r.assignment WHERE a.owner=? AND a.binding=? AND a.state='open')`).run(owner,key);
}

// Keep every result, but don't repeat the same task and files on each revision.
// Only a later, linked merge on the same inputs can resolve a failed attempt.
export function jobFacts(db,owner,jobs) {
  const read=db.prepare(`SELECT j.task,j.agent,j.files,j.result,p.ref AS source
    FROM jobs j LEFT JOIN revisions r ON r.child=j.id
    LEFT JOIN jobs p ON p.id=coalesce(r.source,j.parent) AND p.owner=j.owner AND p.project=j.project
      AND p.revision=j.revision AND p.task=j.task AND p.files=j.files
      AND CASE WHEN json_valid(p.edit) AND json_valid(j.edit) THEN
        json_extract(p.edit,'$.tests')=json_extract(j.edit,'$.tests') AND
        json_extract(p.edit,'$.root','$.branch','$.context','$.create','$.page')=
        json_extract(j.edit,'$.root','$.branch','$.context','$.create','$.page') END
    WHERE j.owner=? AND j.ref=?`);
  const seen=new Map(), merged=new Map();
  for (const job of jobs) {
    const {source,...details}=read.get(owner,job.ref) ?? {};
    const parent=seen.get(source);
    if (parent) {
      details.retryOf=parent.retryOf ?? source;
      delete details.task;
      delete details.files;
    }
    seen.set(job.ref,{...job,...details});
  }
  const records=[...seen.values()];
  for (let i=records.length-1;i>=0;i--) {
    const job=records[i], root=job.retryOf ?? job.ref;
    if (job.retryOf && job.state==='merged' && !merged.has(root)) merged.set(root,job.ref);
    if (merged.has(root) && ['failed','interrupted','applied','blocked','superseded'].includes(job.state)) job.resolvedBy=merged.get(root);
  }
  return records;
}

function testEvidence(db,id) {
  const rows=db.prepare(`SELECT id,kind,project,inputs,revision,passed FROM assignment_test_receipts
    WHERE assignment=? ORDER BY rowid DESC LIMIT 40`).all(id);
  if (!rows.length) return {};
  return {testReceipts:rows.map(row=>{
    const verified=successfulTestReceipt(db,id,row.id);
    // Keep host input private: only validated project aliases, test filenames
    // and revision IDs are recorded, never commands or runner output.
    const state=verified?'completed':row.passed===0?'failed':'unverified';
    const result=[row.project,row.inputs,row.revision?.slice(0,12),verified?'проверка пройдена':'нет подтверждения'].filter(Boolean).join(' · ');
    return {sourceId:'test:'+row.id,operation:row.id,kind:row.kind,project:row.project,state,result};
  })};
}

export function discoverProgress(db, owner, id=null) {
  prepareProgress(db);
  return db.prepare("SELECT id,goal, binding IS NOT NULL AS attached FROM assignment_progress WHERE owner=? AND state='open' AND (? IS NULL OR id=?) ORDER BY created DESC").all(owner,id,id).map(item=>({
    id:item.id,goal:item.goal,attached:!!item.attached,
    items:checklistItems(db,item.id),...testEvidence(db,item.id),
    jobs:db.prepare(`SELECT assignment_jobs.ref,assignment_jobs.project,COALESCE(jobs.state,'unavailable') AS state FROM assignment_jobs LEFT JOIN jobs ON jobs.id=assignment_jobs.job AND jobs.owner=?
      WHERE assignment_jobs.assignment=? ORDER BY assignment_jobs.rowid`).all(owner,item.id).map(job=>({...job,
      next:job.state==='unavailable'?'inspect':(job.state==='verify'?'inspect':['starting','running','queued','applying','revising'].includes(job.state)?'wait':'recover')})),
    plans:db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_plans'").get()
      ? db.prepare(`SELECT p.id,COUNT(CASE WHEN s.position IS NOT NULL AND (w.id IS NULL OR w.phase IS NULL OR w.phase<>'done') THEN 1 END) AS unfinished
          FROM assignment_local_plans a JOIN local_plans p ON p.id=a.plan AND p.owner=?
          LEFT JOIN local_steps s ON s.plan=p.id LEFT JOIN local_work w ON w.id=s.work AND w.owner=p.owner
          WHERE a.assignment=? GROUP BY p.id ORDER BY a.rowid`).all(owner,item.id).map(plan=>({...plan}))
      : [],
    commands:db.prepare(`SELECT id,exit_code AS exitCode FROM assignment_commands WHERE assignment=? ORDER BY rowid`).all(item.id),
    uncertain:db.prepare(`SELECT (SELECT count(*) FROM assignment_launches WHERE assignment=? AND ref IS NULL)
      + (SELECT count(*) FROM assignment_commands WHERE assignment=? AND exit_code IS NULL) AS n`).get(item.id,item.id).n,
    next:'inspect',resume:'begin'
  }));
}

export function launchFingerprint(args) {
  return digest(JSON.stringify([args.project,args.agent,args.task,args.mode ?? 'analysis',args.files ?? [],args.create ?? [],args.tests,args.context ?? [],args.page]));
}

export function trackLaunch(db, owner, key, args) {
  prepareProgress(db);
  const item=db.prepare("SELECT id FROM assignment_progress WHERE owner=? AND binding=? AND state='open'").get(owner,key);
  if (!item) return null;
  const fingerprint=launchFingerprint(args);
  return {id:item.id,fingerprint,owner,key,replay:!!db.prepare("SELECT 1 FROM assignment_launches WHERE assignment=? AND fingerprint=?").get(item.id,fingerprint)};
}

export function linkLaunch(db, progress, ref) {
  if (!progress) return true;
  const {id,fingerprint,owner,key}=progress;
  if (!db.prepare("SELECT 1 FROM assignment_progress WHERE id=? AND owner=? AND binding=? AND state='open'").get(id,owner,key)) throw Error('assignment detached');
  if (!db.prepare('INSERT OR IGNORE INTO assignment_launches(assignment,fingerprint,ref,project) SELECT ?,?,ref,project FROM jobs WHERE owner=? AND ref=?').run(id,fingerprint,owner,ref).changes) return false;
  db.prepare('INSERT OR IGNORE INTO assignment_jobs SELECT ?,id,ref,project FROM jobs WHERE owner=? AND ref=?').run(id,owner,ref);
  return true;
}

// A revision/recheck belongs to the active run only when its source does.
export function linkFollowup(db,owner,key,source,ref) {
  if (!key || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_jobs'").get()) return;
  db.prepare(`INSERT OR IGNORE INTO assignment_jobs
    SELECT a.id,j.id,j.ref,j.project FROM assignment_progress a
    JOIN assignment_jobs parent ON parent.assignment=a.id AND parent.job=?
    JOIN jobs j ON j.owner=a.owner AND j.project=parent.project AND j.ref=?
    WHERE a.owner=? AND a.binding=? AND a.state='open'`).run(source,ref,owner,key);
}

// An empty ref records end -> wait. A concrete ref records entry into wait, not completion.
export function recordWait(db,owner,key,ref) {
  if (!key || typeof ref!=='string') return;
  prepareProgress(db);
  db.prepare(`INSERT OR IGNORE INTO assignment_waits
    SELECT id,? FROM assignment_progress WHERE owner=? AND binding=? AND state='open'
      AND (?='' OR EXISTS(SELECT 1 FROM assignment_jobs WHERE assignment=id AND ref=?)
        OR EXISTS(SELECT 1 FROM assignment_local_plans WHERE assignment=id AND plan=?))`)
    .run(ref,owner,key,ref,ref,ref);
}

export function ownerQuestion(text) {
  if (/(?:^|[.!:\n]\s*)(?:хотите,? чтобы я продолжил[аи]?|делаем дальше|продолжаем работу|(?:should|shall|may|can) (?:i|we) (?:proceed|go on|keep going))\s*\?$/iu.test(text.trim())) return false;
  return /^[^?]+\?$/.test(text.trim()) &&
    !/(?:^|[.!:\n]\s*)(?:(?:можно|мне|нужно|стоит|ли|давайте|вы хотите,? чтобы я|могу|я)\s+)*продолж(?:ить|ать|аем|им|ал|ил)(?:\s|[?])/i.test(text.trim()) &&
    !/(?:^|[.!:\n]\s*)(?:(?:can|shall|should|may|do you want)\s+(?:i|me to)\s+)?continue\b/i.test(text.trim());
}

export function asksOwner(db,id,answer) {
  return answer ? ownerQuestion(answer) :
    db.prepare("SELECT evidence FROM assignment_checklist WHERE assignment=? AND outcome='blocked'")
      .all(id).some(item=>blockedQuestion(item.evidence));
}

function blockedQuestion(evidence) {
  const question=/^Пробовал:\s*\S[\s\S]*?;\s*Нужен владелец:\s*([\s\S]+)$/.exec(evidence??'')?.[1];
  return !!question && ownerQuestion(question);
}

// Bind command evidence to the state of tracked files, without storing
// patches, command lines or local paths. The isolated hostTests uses HEAD.
export function testSnapshot(root) {
  try {
    const {revision}=readBase(root,[]);
    const patch=gitFor(root)('diff','--no-ext-diff','--no-textconv','--binary','HEAD','--');
    return patch.length?revision+':'+digest(patch):revision;
  } catch { return null; }
}

function namedTests(text) {
  return (text.match(/(?<![\w./-])[\w./-]+\.(?:[cm]?js|py)\b/gu)??[]).map(t=>t.replace(/^\.\//u,'')).filter(validTest);
}
function testScope(db,id,item) {
  const saved=db.prepare('SELECT project,inputs FROM assignment_test_scope WHERE assignment=? AND item=?').get(id,item.item);
  const named=namedTests(item.title);
  return {project:saved?.project,tests:[...new Set([...named,...(saved?JSON.parse(saved.inputs):[])])]};
}
function matchesScope(scope,project,tests) {
  return (!scope?.project || scope.project===project) &&
    (!scope?.tests.length || (Array.isArray(tests) && scope.tests.every(t=>tests.includes(t))));
}
function successfulTestReceipt(db,id,receipt,scope,config) {
  const row=db.prepare(`SELECT t.* FROM assignment_test_receipts t LEFT JOIN assignment_commands c ON c.id=t.id AND c.assignment=t.assignment
    WHERE t.assignment=? AND t.id=? AND NOT EXISTS (
      SELECT 1 FROM assignment_test_receipts recent
      WHERE recent.assignment=t.assignment AND recent.project=t.project AND recent.rowid>t.rowid AND recent.passed IS NOT 1
        AND EXISTS(SELECT 1 FROM json_each(t.inputs) old JOIN json_each(recent.inputs) newer ON old.value=newer.value)
    ) AND ((t.kind='hostTests' AND t.passed=1 AND t.revision IS NOT NULL AND
      NOT EXISTS(SELECT 1 FROM assignment_test_receipts later WHERE later.assignment=t.assignment AND later.kind=t.kind
        AND later.project=t.project AND later.inputs=t.inputs AND later.rowid>t.rowid)) OR
      (t.kind='hostExec' AND t.passed=1 AND c.exit_code=0 AND NOT EXISTS(SELECT 1 FROM assignment_commands later
        WHERE later.assignment=t.assignment AND later.fingerprint=c.fingerprint AND later.rowid>c.rowid)))`).get(id,receipt);
  try { if (!row || !matchesScope(scope,row.project,JSON.parse(row.inputs??'[]'))) return false; }
  catch { return false; }
  if (!config || !row.project) return true;
  if (!row.revision || !Object.hasOwn(config.projects,row.project)) return false;
  const root=config.projects[row.project]?.root;
  if (row.kind==='hostExec') return testSnapshot(root)===row.revision;
  try { return readBase(root,JSON.parse(row.inputs)).revision===row.revision; }
  catch { return false; }
}

// Test completion requires a concrete successful execution, not a model's attestation.
// The wording check is a fallback for existing goals; callers can mark a requirement explicitly.
function testInstructions(text='') {
  // Keep the case and dots of literal file paths. Interpret each instruction
  // separately so an exception cannot waive an unrelated test run.
  return text.split(/[?!;\n]|\.(?=\s|$)|(?:,\s*)?(?:\bbut|\bthen|(?<!\p{L})но|(?<!\p{L})затем)\s+/iu).filter(clause=>{
    const part=clause.toLowerCase();
    const term=/(?:^|[^\p{L}\d_])(?:тест(?:ы|ов|ам|ами|ах|а|у|ирование|ирования)?|tests?|testing|pytest)(?=$|[^\p{L}\d_])/u;
    if (!term.test(part) && !namedTests(clause).length) return false;
    if (/(?:не\s+(?:запус|прогон|прогна|выполня|провод|проверя)|без\s+(?:запуска|тест|прогона)|do not run|don't run|without (?:running|tests))/u.test(part)) return false;
    if (/(?:как\s+(?:мне\s+)?(?:запустить|прогнать|проверить)|как\s+прошли|прошли\s+ли|how (?:do i|to) run)/u.test(part)) return false;
    return /(?:^|[^\p{L}])(?:запус(?:т|к)|прогон|прогна|прой|прош(?:ли|ёл|ел|ла|ло)(?!\p{L})|проход|успеш|(?:выполн[\p{L}]*|(?:проверь(?:те)?|проверить)(?!\s+(?:статус|список|причин|результат|истори|дат[уы]|время|настройк|отч[её]т))|проведи(?:те)?)\s+(?:[\p{L}]+\s+){0,2}тест|run\b|ran\b|pass(?:ed|ing)?\b|execut(?:e|ed|ing)\b)/u.test(part);
  });
}
export function successfulTestJob(db,owner,id,ref,scope) {
  const columns=db.prepare("SELECT name FROM pragma_table_info('jobs')").all().map(r=>r.name);
  if (!columns.includes('edit') || !columns.includes('result')) return false;
  const planTables=db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('local_steps','local_work')").get().n===2;
  const planLink=planTables ? ` OR EXISTS(SELECT 1 FROM assignment_local_plans a JOIN local_steps s ON s.plan=a.plan
      JOIN local_work w ON w.id=s.work WHERE a.assignment=? AND w.owner=j.owner AND w.job=j.id)` : '';
  const query=`SELECT j.state,j.edit,j.result,j.project FROM jobs j WHERE j.owner=? AND j.ref=? AND (
    EXISTS(SELECT 1 FROM assignment_jobs a WHERE a.assignment=? AND a.job=j.id)${planLink})`;
  const job=planTables ? db.prepare(query).get(owner,ref,id,id) : db.prepare(query).get(owner,ref,id);
  if (!job || !['review','merged'].includes(job.state)) return false;
  try {
    const edit=JSON.parse(job.edit);
    return matchesScope(scope,job.project,edit.tests) && Array.isArray(edit.tests) && edit.tests.length>0 && !!edit.tree && !!edit.verdict && !!edit.answer &&
      !edit.reviewErrors?.length && typeof job.result==='string' && job.result.includes('Проверки прошли · '+edit.tests.join(', '));
  } catch { return false; }
}

export function completionAssurance(db,owner,id,progress,review,proofJobs=new Map(),config,proofReceipts=new Map()) {
  const records=db.prepare("SELECT 1 FROM sqlite_master WHERE name='revisions'").get() ? jobFacts(db,owner,progress.jobs) : progress.jobs;
  const replacement=j=>j.resolvedBy || records.find(r=>r.retryOf===(j.retryOf??j.ref) && successfulTestJob(db,owner,id,r.ref))?.ref;
  const bad=records.find(j=>!['done','merged','completed','review'].includes(j.state) && !replacement(j));
  if (bad) return {next:'inspect',ref:bad.ref,project:bad.project,
    instruction:'Проверь исход задания через recover; исправь причину и свяжи успешную повторную проверку с прежним заданием, либо укажи конкретный вопрос владельцу в blocked.'};
  const workColumns=db.prepare("SELECT name FROM pragma_table_info('local_work')").all().map(r=>r.name);
  if (workColumns.includes('args') && workColumns.includes('job')) {
    const steps=db.prepare(`SELECT p.id AS plan,p.project,p.initiative,s.position,w.args,w.phase,j.ref,j.state,j.edit,j.result FROM assignment_local_plans a
      JOIN local_plans p ON p.id=a.plan AND p.owner=? JOIN local_steps s ON s.plan=p.id
      LEFT JOIN local_work w ON w.id=s.work AND w.owner=p.owner LEFT JOIN jobs j ON j.id=w.job AND j.owner=w.owner
      WHERE a.assignment=?`).all(owner,id);
    for (const step of steps) {
      let good=false;
      try { const edit=JSON.parse(step.edit); good=step.phase==='done' &&
        ((step.state==='review' && edit?.tree && edit?.verdict && edit?.answer && !edit.reviewErrors?.length) ||
         (step.state==='completed' && (step.initiative || (step.result?.trim() && JSON.parse(step.args).mode==='analysis')))); } catch {}
      if (!good) {
        const old=records.find(j=>j.ref===step.ref);
        let resolved=old && replacement(old);
        // A step that never got a job can be repaired by a successful linked job with identical inputs.
        if (!resolved && step.args) try {
          const spec=JSON.parse(step.args);
          resolved=records.find(j=>{
            if (!successfulTestJob(db,owner,id,j.ref)) return false;
            const candidate=db.prepare('SELECT task,files,edit,project FROM jobs WHERE owner=? AND ref=?').get(owner,j.ref);
            const edit=JSON.parse(candidate.edit);
            return candidate.project===step.project && candidate.task===spec.task && candidate.files===JSON.stringify(spec.files) &&
              ['create','context'].every(k=>JSON.stringify(edit[k]??[])===JSON.stringify(spec[k]??[])) &&
              JSON.stringify(edit.tests)===JSON.stringify(spec.tests);
          })?.ref;
        } catch {}
        if (!resolved || !successfulTestJob(db,owner,id,resolved)) {
          let repair;
          try {
            const {task,files,tests,create,context}=JSON.parse(step.args);
            if (typeof task==='string' && Array.isArray(files) && Array.isArray(tests)) repair={project:step.project,task,files,tests,create,context};
          } catch {}
          return {next:'inspect',plan:step.plan,...(repair?{repair}:{}),
            instruction:'Шаг '+step.position+' заблокирован. Используй repair для связанного launch и проверки; если нужны права или выбор владельца, задай конкретный вопрос в blocked.'};
        }
      }
    }
  }
  const items=progress.items.filter(i=>i.item!==review);
  const marked=db.prepare('SELECT item,required,receipt,job FROM assignment_test_proofs WHERE assignment=?').all(id);
  const requested=testInstructions(progress.goal);
  const uncovered=new Set(requested.flatMap(namedTests));
  const required=items.filter(i=>testInstructions(i.title).length || marked.some(p=>p.item===i.item && p.required));
  if (!required.length && requested.length) {
    if (!items.length) return {next:'plan'};
    required.push(items.find(i=>marked.some(p=>p.item===i.item && (p.receipt || p.job)) || proofJobs.has(i.item) || proofReceipts.has(i.item)) ?? items[0]);
  }
  for (const item of required) {
    const proof=marked.find(p=>p.item===item.item);
    const scope=testScope(db,id,item);
    const operation=proofReceipts.get(item.item) || proof?.receipt;
    const receipt=operation && successfulTestReceipt(db,id,operation,scope,config);
    const job=proofJobs.get(item.item) || proof?.job;
    if (!receipt && !(job && successfulTestJob(db,owner,id,job,scope))) return {next:'continue',item,scope,
      instruction:'Запусти подходящий hostTests и укажи его operation в testReceipt; либо используй operation простой тестовой команды hostExec или testJob проверенного задания. Если проверка недоступна, укажи конкретный вопрос владельцу в blocked.'};
    // A shortened checklist cannot silently drop files from the original
    // request. Separate items may supply separate, independently verified runs.
    if (uncovered.size) {
      const covered=receipt ?
        db.prepare('SELECT inputs FROM assignment_test_receipts WHERE id=? AND assignment=?').get(operation,id).inputs :
        db.prepare("SELECT json_extract(edit,'$.tests') AS inputs FROM jobs WHERE owner=? AND ref=?").get(owner,job).inputs;
      for (const file of JSON.parse(covered??'[]')) uncovered.delete(file);
    }
  }
  if (uncovered.size) return {next:'continue',item:required[0],scope:{tests:[...uncovered]},
    instruction:'Не подтверждены все перечисленные владельцем тесты. Добавь отдельный пункт для каждого пропущенного набора, выполни и привяжи проверку.'};
  return null;
}

// A direct reply is handed to OpenClaw only after end. Arm recovery in
// that same transaction; an older complete row has no such proof.
function finalText(content,items) {
  const clean=text=>typeof text==='string' && !sensitive.test(text) && !text.includes('\0') && text.trim();
  const result=clean(content) || items.map(i=>clean(i.evidence)).filter(Boolean).join('\n');
  if (!result) return 'Проверка завершена. Подробности скрыты из-за возможных конфиденциальных данных.';
  return result.length<=3200?result:result.slice(0,3140)+'\nЧасть отчёта сокращена.';
}

export function savedAnswer(db,owner,id) {
  prepareProgress(db);
  return db.prepare(`SELECT r.answer,r.state,r.receipt IS NOT NULL AS confirmed FROM assignment_runs r
    JOIN assignment_progress a ON a.id=r.assignment WHERE a.id=? AND a.owner=? AND a.state<>'archived'
    AND r.state IN ('complete','sent','sending','uncertain','question') AND r.answer IS NOT NULL`).get(id,owner);
}

export function claimUnsent(db,owner) {
  prepareProgress(db);
  return atomic(db,()=>{
    const row=db.prepare(`SELECT r.binding,r.assignment,r.answer,r.gateway FROM assignment_runs r JOIN assignment_progress a ON a.id=r.assignment
      WHERE a.owner=? AND a.binding IS NULL AND r.direct_ready=1 AND r.gateway<>? AND r.receipt IS NULL
      AND ((a.state='closed' AND r.state='complete') OR (a.state='open' AND r.state='question'))
      AND length(r.answer)>0 ORDER BY a.created`).all(owner,gateway).find(r=>!ownsRun(r.gateway));
    if (!row || sensitive.test(row.answer)) return;
    if (!db.prepare(`UPDATE assignment_runs SET state='sending',gateway=?,direct_ready=NULL,due=?
        WHERE assignment=? AND binding=? AND direct_ready=1 AND receipt IS NULL`)
        .run(gateway,Date.now()+180000,row.assignment,row.binding).changes) return;
    const text='Атлас · '+row.assignment+'\n'+row.answer;
    pendingDelivery(db,row.binding,text);
    return {id:row.assignment,key:row.binding,text};
  });
}

export function finishGoal(db, owner, key, ref, archive=false, content, config) {
  return atomic(db,()=>{
    prepare(db);
    prepareProgress(db);
    const bound=key && db.prepare("SELECT id FROM assignment_progress WHERE owner=? AND binding=? AND state='open'").get(owner,key);
    // TRUSTED has no background grant. Retain the answer as a read-only
    // receipt without arming automatic work or inheriting a previous grant.
    const saveReply=(state,answer)=>{
      if (db.prepare(`UPDATE assignment_runs SET state=?,answer=?,direct_ready=1,due=0
          WHERE assignment=? AND binding=? AND state='active'`).run(state,answer,bound.id,key).changes) return;
      if (approved(db,key)) db.prepare(`INSERT INTO assignment_runs(assignment,binding,gateway,state,answer)
          VALUES(?,?,?,?,?) ON CONFLICT(assignment) DO UPDATE SET binding=excluded.binding,gateway=excluded.gateway,
          state=excluded.state,answer=excluded.answer,previous_receipt=coalesce(receipt,previous_receipt),receipt=NULL,
          due=0,direct_ready=NULL,anchor=NULL,inspection=NULL,attempts=0,delay_reason=NULL`).run(bound.id,key,gateway,state,answer);
    };
    if (archive && ref && key) {
      const [a]=discoverProgress(db,owner,ref);
      if (a && !a.attached && !a.uncertain && !a.jobs.some(j=>j.next!=='recover') && !a.plans.some(p=>p.unfinished)) {
        const changed=db.prepare("UPDATE assignment_progress SET state='archived' WHERE id=? AND owner=? AND binding IS NULL AND state='open'").run(ref,owner);
        if (changed.changes) return {closed:true,next:'archived'};
      }
    }
    if (ref || archive) return {closed:false,next:'inspect'};
    if (bound) {
      const [progress]=discoverProgress(db,owner,bound.id);
      const plan=progress.plans.find(p=>p.unfinished>0);
      if (plan) {
        const lease=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_leases'").get()
          && db.prepare('SELECT state,expires FROM local_leases WHERE owner=?').get(owner);
        const remaining=lease?.expires-Date.now();
        if (lease?.state==='active' && remaining>0) {
          if (remaining>1800000) return {closed:false,next:'wait',plan:plan.id};
          const running=db.prepare(`SELECT p.id FROM assignment_local_plans a
            JOIN local_plans p ON p.id=a.plan AND p.owner=?
            JOIN local_steps s ON s.plan=p.id
            JOIN local_work w ON w.id=s.work AND w.owner=p.owner
            WHERE a.assignment=? AND w.phase IN ('claim','bound') ORDER BY a.rowid LIMIT 1`).get(owner,bound.id);
          if (running) return {closed:false,next:'wait',plan:running.id};
        }
        db.prepare("UPDATE assignment_runs SET state='paused' WHERE assignment=? AND binding=?").run(bound.id,key);
        db.prepare("UPDATE assignment_progress SET binding=NULL WHERE id=? AND owner=? AND binding=? AND state='open'").run(bound.id,owner,key);
        closeConsent(db,key);
        return {closed:false,next:'blocked'};
      }
      if (progress.uncertain || progress.jobs.some(job=>job.state==='unavailable' || !['starting','running','queued','applying','verify','revising','done','applied','interrupted','failed','cancelled','blocked','merged','completed','review','discarded','stopped','superseded','limit','expired'].includes(job.state))) return {closed:false,next:'inspect'};
      const ambiguous=progress.jobs.find(j=>j.state==='verify');
      if (ambiguous) return {closed:false,next:'inspect',ref:ambiguous.ref,project:ambiguous.project,
        instruction:'Проверь Git, ветку, HEAD и дерево. Подтверди уже созданный коммит через merge только при наличии прав. Не повторяй запись. Если исход нельзя установить, сообщи о блокировке.'};
      if (progress.jobs.some(job=>job.next==='wait')) return {closed:false,next:'wait'};
      if (!progress.items.length) return {closed:false,next:'plan'};
      const review=db.prepare('SELECT item FROM assignment_goal_reviews WHERE assignment=?').get(bound.id);
      const ordinaryPending=progress.items.find(item=>item.item!==review?.item && item.outcome==='pending');
      if (ordinaryPending) return {closed:false,next:'continue',item:ordinaryPending};
      const blockedItems=progress.items.filter(item=>item.outcome==='blocked');
      if (blockedItems.length) {
        const invalid=blockedItems.find(item=>!blockedQuestion(item.evidence));
        if (invalid) return {closed:false,next:'continue',item:invalid,instruction:'Укажите evidence: Пробовал: <текст>; Нужен владелец: <вопрос>?'};
        const question=blockedItems[0].evidence.split('Нужен владелец:').at(-1).trim();
        saveReply('question',finalText(question,blockedItems));
        db.prepare("UPDATE assignment_progress SET binding=NULL WHERE id=? AND owner=? AND binding=? AND state='open'").run(bound.id,owner,key);
        closeConsent(db,key);
        return {closed:false,next:'blocked'};
      }
      const problem=completionAssurance(db,owner,bound.id,progress,review?.item,undefined,config);
      if (problem) return {closed:false,...problem};
      if (!review) {
        const number=progress.items.reduce((max,item)=>Math.max(max,item.item),0)+1;
        if (number>41) return {closed:false,next:'inspect'};
        const goal=db.prepare('SELECT goal FROM assignment_progress WHERE id=?').get(bound.id).goal;
        const base=Array.from('Сверить исходную цель с доказательством: '+goal);
        const titles=new Set(progress.items.map(item=>item.title));
        let title=base.slice(0,300).join('');
        for (let suffix=1; titles.has(title); suffix++) {
          const ending=' #'+suffix;
          title=base.slice(0,300-ending.length).join('')+ending;
        }
        db.prepare("INSERT INTO assignment_checklist VALUES(?,?,?,'pending',NULL)").run(bound.id,number,title);
        db.prepare('INSERT INTO assignment_goal_reviews VALUES(?,?)').run(bound.id,number);
        progress.items=checklistItems(db,bound.id);
      }
      const pending=progress.items.find(item=>item.outcome==='pending');
      if (pending) return {closed:false,next:'continue',item:pending};
      if (!progress.items.every(item=>item.outcome==='done')) return {closed:false,next:'inspect'};
      saveReply('complete',finalText(content,progress.items));
      endProgress(db,owner,key);
      closeConsent(db,key);
      return {closed:true,next:'ready'};
    }
    const closed=!!key && closeConsent(db,key);
    return {closed,next:closed?'ready':'inspect'};
  });
}

export function endProgress(db, owner, key) {
  prepareProgress(db);
  return db.prepare("UPDATE assignment_progress SET state='closed',binding=NULL WHERE owner=? AND binding=? AND state='open'").run(owner,key).changes>0;
}

function detach(db,where,...params) {
  const detached=db.prepare(`UPDATE assignment_progress SET binding=NULL WHERE state='open' AND binding IS NOT NULL AND ${where}
    RETURNING id`).all(...params);
  if (!detached.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='direct_jobs'").get()) return;
  // A second live assignment may still need the same deduplicated job.
  db.prepare(`UPDATE jobs SET state='stopped',nonce=NULL,updated=? WHERE state IN ('draft','queued')
    AND id IN (SELECT j.job FROM assignment_jobs j JOIN direct_jobs d ON d.id=j.job
      WHERE d.local_only=0 AND j.assignment IN (SELECT value FROM json_each(?)))
    AND NOT EXISTS (SELECT 1 FROM assignment_jobs j JOIN assignment_progress a ON a.id=j.assignment
      WHERE j.job=jobs.id AND a.owner=jobs.owner AND a.state='open' AND a.binding IS NOT NULL)`)
    .run(Date.now(),JSON.stringify(detached.map(a=>a.id)));
}

export function detachRuns(db, runIds) {
  prepareProgress(db);
  detach(db,"json_valid(binding) AND json_extract(binding,'$[2]') IN (SELECT value FROM json_each(?))",JSON.stringify(runIds));
}

export function detachAll(db) {
  prepareProgress(db);
  stopSuspended(db);
  detach(db,'1');
}
