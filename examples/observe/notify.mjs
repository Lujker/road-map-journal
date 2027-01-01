import { copyHints } from './rmj.mjs';
import { skippedText } from './checks.mjs';
import { goalLimits, checkpointControl, resultStatus, uncertainActions, runLabels, savedAnswer, savedQuestions, recentDelivery, waitHint, browserHint, browserProgress } from './assignment.mjs';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { needsReview, claimNotice, hasNotice, noticeText, turnFinished } from './events.mjs';
import { initiativeAccess } from './idle-initiative.mjs';
import { openJobs, status, listCommand, reviewOrder } from './jobs.mjs';
import { restricted, globalAccess } from './host-access.mjs';

// OpenClaw's Telegram command action only routes built-in commands reliably.
// An Atlas callback has a narrow grammar and an authenticated plugin handler.
export const isButton=value=>typeof value==='string' && (listCommand.test(value) || attentionCommand.test(value) || /^(?:activity|lease (?:renew|pause) [1-9]\d{0,14}|open [1-9]\d{0,3}|now|mode|away(?: (?:log(?: (?:[1-9]\d{0,8}|AW\.[0-9a-f]{16}))?|(?:start|stop) [a-f0-9]{16}))?|(?:diff|discard|status) [a-f0-9]{10}|(?:result|more|merge|apply) [a-f0-9]{16}|(?:hold|continue) [a-f0-9]{16}-[a-f0-9]{12})$/.test(value));

export function commandControls(channel,actions) {
  if (!actions?.length || !['telegram','vk'].includes(channel)) return {};
  const buttons=actions.map(([text,args,style])=>{
    if (!isButton(args)) throw Error('Invalid Atlas action');
    return {text,callback_data:(channel==='telegram'?'atlas:':'/atlas ')+args,style};
  });
  return {channelData:{[channel]:{buttons:[buttons]}}};
}

function telegramPresentation(actions) {
  const [row]=commandControls('telegram',actions).channelData.telegram.buttons;
  return {blocks:[{type:'buttons',buttons:row.map(({text,callback_data,style})=>
    ({label:text,action:{type:'callback',value:callback_data},style}))}]};
}

export const send = (channel,target,message,signal,actions) => promisify(execFile)(process.execPath, [
  realpathSync(join(homedir(),'.local/bin/openclaw')), 'message','send','--channel',channel,
  '--target',target,'--message',message,
  ...(actions?.length && channel==='telegram'?['--presentation',JSON.stringify(telegramPresentation(actions))]:[]),
  '--json'], {timeout:30000,signal,maxBuffer:65536});

// The CLI can return the last message ID for a split report while the
// transport names its first part as primary. Both must belong to this send.
function telegramReceipt(p,target,id) {
  const matches=(value,expected)=>value==null || String(value)===expected;
  const validId=value=>(typeof value==='string' || typeof value==='number') && /^[1-9]\d*$/.test(value);
  function valid(proof,message) {
    if (proof==null) return true;
    if (typeof proof!=='object' || Array.isArray(proof)) return false;
    const ids=proof.platformMessageIds ?? [message];
    if (!Array.isArray(ids) || !ids.every(validId) || new Set(ids.map(String)).size!==ids.length ||
        !ids.some(value=>String(value)===message) ||
        !matches(proof.primaryPlatformMessageId,String(ids[0]))) return false;
    const each=(list,check)=>list==null || (Array.isArray(list) && list.length===ids.length &&
      list.every((part,i)=>part && check(part,String(ids[i]))));
    const direct=(row,part)=>typeof row==='object' && !row.error && row.ok!==false && matches(row.channel,'telegram') && matches(row.chatId,target) &&
      matches(row.messageId,part) && valid(row.receipt,part);
    return each(proof.raw,direct) && each(proof.sourceResults,direct) &&
      each(proof.parts,(row,part)=>String(row.platformMessageId)===part && (!row.raw || direct(row.raw,part)));
  }
  const to=p?.result?.target, outcomes=p?.payloadOutcomes;
  return validId(id) && (p?.to==null || [target,'telegram:'+target].includes(String(p.to))) &&
    (!to || (to.kind==='chat' && String(to.id)===target)) &&
    (outcomes==null || (Array.isArray(outcomes) && outcomes.length && outcomes.every(row=>row?.status==='sent'))) &&
    valid(p?.result?.receipt,id) && valid(p?.receipt,id);
}

export function deliveryId(channel,target,{stdout},editId) {
  const r=JSON.parse(stdout);
  const p=r.payload;
  const rawId=r.messageId??p?.messageId;
  const id=typeof rawId==='string' || typeof rawId==='number' ? String(rawId) : '';
  if (editId!==undefined && (channel!=='telegram' || r.handledBy!=='plugin' || p?.ok!==true ||
      String(r.messageId)!==editId || String(p.messageId)!==editId || String(p.chatId)!==target)) throw Error('Edit unconfirmed');
  const conflict=v=>v!=null && (v.ok===false || v.error || v.sentBeforeError ||
    (v.channel!=null && v.channel!==channel) || (v.chatId!=null && String(v.chatId)!==target) ||
    (v.messageId!=null && String(v.messageId)!==id) || (v.deliveryStatus!=null && v.deliveryStatus!=='sent'));
  if (r.action!==(editId===undefined?'send':'edit') || r.channel!==channel || r.dryRun!==false || !/^[1-9]\d*$/.test(id) ||
      [r,p,p?.result].some(conflict) || (channel==='telegram' && !telegramReceipt(p,target,id)))
    throw Error('Delivery unconfirmed');
  return channel+':'+id;
}

const notSent=Symbol('cancelled before delivery');
const uncertainDelivery='Доставка не подтверждена · ответ сохранён';

function planProgress(db,id) {
  // A final comparison with the owner's goal is a verification phase,
  // not another deliverable. Do not change the denominator at the end.
  const review=db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_goal_reviews'").get() &&
    db.prepare('SELECT item FROM assignment_goal_reviews WHERE assignment=?').get(id);
  // Keep the marks in plan order even when independent steps finish out of
  // sequence. Only positions leave the controller, never titles or evidence.
  const plan=db.prepare(`SELECT outcome,length(trim(evidence))>0 AS evidence
    FROM assignment_checklist WHERE assignment=? AND item IS NOT ? ORDER BY item`).all(id,review?.item??null);
  const pending=[], marks=[];
  let done=0,partial=0,blocked=0;
  const total=plan.length;
  for (const {outcome,evidence} of plan) {
    if (outcome==='done') { done++; marks.push('●'); }
    else if (outcome==='blocked') { blocked++; marks.push('×'); }
    else {
      pending.push(marks.length+1);
      if (evidence) partial++;
      marks.push(evidence?'◐':'○');
    }
  }
  return {review,pending,marks,done,partial,blocked,total};
}

// Direct answers and background edits must agree. Keep the two terminal
// prefixes stable so an upgrade never reopens a card from an older release.
function progressText(db,owner,a,now,live=false,activity) {
  let stage, agent, busy=0, final=true;
  const result=resultStatus(db,a.id,a.state,a.run_state,a.answer);
  if (result==='verified') stage = 'Итог готов';
  else if (a.state === 'archived' || a.run_state === 'stopped') stage = 'Остановлено';
  else if (result==='question') stage = 'Нужен ответ';
  else if (result==='unverified') stage = a.run_state==='sending'?'Передаю ответ':'Требует внимания';
  else if (['paused','local_resumed'].includes(a.run_state)) stage=runLabels[a.run_state];
  else if (a.state === 'open' && a.binding != null && a.binding !== '' && a.binding === a.run_binding) {
    stage = runLabels[a.run_state];
    if (a.run_state === 'active' || a.run_state === 'waiting') {
      const jobs = db.prepare(`SELECT j.id, j.state, j.agent FROM assignment_jobs aj
        JOIN jobs j ON j.id=aj.job
        WHERE aj.assignment=? AND j.owner=? AND j.state IN ('starting','queued','running','applying','revising')
        ORDER BY j.updated DESC, j.id DESC`).all(a.id,owner);
      const [job]=jobs;
      busy=jobs.length;
      if (job) {
        const labels={terra:'Terra',glm:'GLM',astra:'Astra',deepseek:'DeepSeek'};
        if (busy===1 && Object.hasOwn(labels,job.agent)) agent=labels[job.agent];
        const jobStage = {starting:'Запуск', revising:'Исправляю замечания', queued:'В очереди', applying:'Применяю правки'}[job.state];
        if (jobStage) stage = jobStage;
        else if (job.state === 'running' && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='calls'").get()) {
          const call = db.prepare('SELECT role FROM calls WHERE owner=? AND job=? AND duration IS NULL ORDER BY id DESC LIMIT 1').get(owner,job.id);
          stage = {review:'Независимое ревью', implementation:'Готовлю правки', analysis:'Анализ'}[call?.role] ?? stage;
        }
      }
    }
    final = false;
  }
  if (!stage) return;
  const {review,pending,marks,done,partial,blocked,total}=planProgress(db,a.id);
  const read=!final && activity?.(a.binding);
  if (!final && !busy && a.run_state==='active') {
    if (total && total===done) stage=review?'Сверяю итог с исходной целью':'План выполнен · впереди итоговая сверка';
    else if (total && !done && !partial && !blocked) stage=read?.webPages?'Проверяю страницы':read?.files?'Изучаю материалы':'План готов · в работе';
  }
  if (review && !final && !busy && total && done===total && a.run_state==='waiting')
    stage='Ожидание · итоговая сверка ещё не завершена';
  if (review && result==='verified') stage='Итог готов · цель проверена';
  const details=[total && `Готово ${done}/${total} по плану`,partial && 'Частично '+partial,blocked && 'Заблокировано '+blocked];
  const meter=total>0 && total<=10 ? marks.join('')+'  ' : '';
  const lines=[stage+(busy>1?' · активных заданий '+busy:'')];
  if (total) lines.push(meter+details.filter(Boolean).join(' · '));
  if (agent) lines.push('Исполнитель задания · '+agent);
  if (a.run_state==='held') lines.push('План сохранён. Управление · /atlas now');
  if (live && !final && pending.length) {
    const more=pending.length>5?' и ещё '+(pending.length-5):'';
    lines.push('Осталось проверить · '+pending.slice(0,5).map(n=>'№'+n).join(', ')+more);
  }
  // Count accepted pages from this turn only. The quiet card changes once per
  // new file, never once per page. Reading is not proof of completion.
  if (read?.files) lines.push('📄 Открыто файлов · '+read.files+(live && read.pages>read.files?' · фрагментов · '+read.pages:''));
  const web=browserHint(db,owner,a.id,final);
  if (web) {
    lines.push(web);
    // Keep the durable state separate from this turn's activity. Counts
    // are available on request without generating extra edits.
    if (live && read?.webChecks) lines.push('За этот ход проверено условий · '+read.webChecks);
  } else if (read?.webPages) lines.push('🌐 Страниц · '+read.webPages+
    (read.webChecks?' · проверено условий · '+read.webChecks:''));
  // Launches and successful test cases are different quantities. Only show a
  // total when every successful run reported a count, including after upgrades.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_test_receipts'").get()) {
    // Read previous schemas without migrating or loading an unbounded run list.
    const columns=new Set(db.prepare("SELECT name FROM pragma_table_info('assignment_test_receipts')").all().map(c=>c.name));
    const cases=columns.has('passed_count')?'passed_count':'NULL';
    const gaps=columns.has('skipped_count')?'skipped_count':'NULL';
    let {ok,failed,unknown,measured,completed,skipped}=db.prepare(`SELECT
      count(*) FILTER (WHERE passed=1 AND typeof(${cases})='integer' AND ${cases}>0) AS measured,
      total(${cases}) FILTER (WHERE passed=1) AS completed,
      total(${gaps}) FILTER (WHERE passed=1 AND typeof(${gaps})='integer' AND ${gaps}>0) AS skipped,
      count(*) FILTER (WHERE passed=1) AS ok, count(*) FILTER (WHERE passed=0) AS failed,
      count(*) FILTER (WHERE passed IS NULL) AS unknown
      FROM assignment_test_receipts WHERE assignment=?`).get(a.id);
    const running=unknown && !final && db.prepare("SELECT 1 FROM sqlite_master WHERE name='host_operation'").get() &&
      db.prepare("SELECT 1 FROM host_operation h JOIN assignment_test_receipts t ON t.id=h.id WHERE h.owner=? AND h.action='hostTests' AND t.assignment=? AND t.kind='hostTests' AND t.passed IS NULL").get(owner,a.id);
    if (running) {
      unknown--;
      lines[0]='Запущена изолированная проверка';
    }
    const passed=ok===measured && Number.isSafeInteger(completed) && completed;
    if (passed && !failed && !unknown) {
      const ru=new Intl.PluralRules('ru');
      const count=(n,one,few,many)=>n+' '+({one,few}[ru.select(n)] ?? many);
      lines.push('✓ '+count(passed,'тест','теста','тестов')+' за '+count(ok,'запуск','запуска','запусков'));
      if (!final && !busy && !running && a.run_state==='active' && total && !done && !partial && !blocked)
        lines[0]='Сверяю результаты с планом';
    } else if (ok || failed || unknown) {
      lines.push(['Запуски тестов',ok && 'успешно '+ok,failed && 'с ошибкой '+failed,unknown && 'без итога '+unknown].filter(Boolean).join(' · '));
      if (passed) lines.push('Пройдено тестов в успешных запусках · '+passed);
    }
    const omitted=skippedText(skipped,true);
    if (omitted) lines.push(omitted);
  }
  if (!final) {
    const hint=waitHint(db,owner,a.id,live);
    if (hint) lines.push(hint);
    else if (!live && !blocked && a.run_state==='active') lines.push('Отвечать не нужно.');
    if (live) {
      const minutes=Math.max(0,Math.floor((now-a.created)/60000));
      const elapsed=minutes>=60?Math.floor(minutes/60)+' ч '+minutes%60+' мин.':minutes?minutes+' мин.':'меньше минуты';
      lines.push('Прошло '+elapsed,'Код поручения · '+a.id);
    } else {
      // A fixed start time keeps long waits quiet and remains correct offline.
      const start=new Date(a.created).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
      lines.push('Начало · '+start+' МСК');
    }
  } else if (a.run_state==='paused') {
    lines.push('Работа продолжится только после явного возобновления.');
  } else if (a.answer && /^[0-9a-f]{16}$/.test(a.id) && savedAnswer(db,owner,a.id)) {
    if (a.run_state==='uncertain') {
      lines.push(uncertainDelivery);
      if (result==='verified' && (live || needsHint(db,owner,a))) lines.push('Можно написать «Покажи последний итог»');
    }
    else if (live && a.run_state==='sending' && result!=='unverified') lines.push('Отправляю ответ');
    const label=result==='verified'?'Открыть итог':result==='question'?'Открыть вопрос':'Подробности';
    lines.push(label+' · /atlas result '+a.id);
  }
  return {text:lines.join('\n'),final,planned:total>1,finishing:!!review && !!total && done===total && !busy && a.run_state==='active'};
}

// Never return an older answer just because the latest request is unfinished.
// Row order survives corrections to the wall clock.
function latestRun(db,owner,session) {
  if (!session || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_runs'").get()) return;
  return db.prepare(`SELECT a.id,a.created,a.state,a.binding,r.binding AS run_binding,
    r.state AS run_state,length(trim(r.receipt))>0 AS delivered,r.answer
    FROM assignment_progress a JOIN assignment_runs r ON r.assignment=a.id
    WHERE a.owner=? AND json_valid(r.binding) AND json_extract(r.binding,'$[0]')=a.owner
      AND json_extract(r.binding,'$[1]')=? ORDER BY a.rowid DESC LIMIT 1`).get(owner,session);
}

const goalPageSize=8;
function dialogGoals(db,owner,session,personal,limit=-1,offset=0,pending=false) {
  return db.prepare(`WITH visible AS (
    SELECT a.rowid AS seq,a.id,a.created,a.state AS goal,a.binding,r.binding AS run,r.state,r.receipt,r.answer
    FROM assignment_progress a LEFT JOIN assignment_runs r ON r.assignment=a.id
    WHERE a.owner=? AND (a.state='open' OR (? AND a.state='closed' AND r.state IN ('complete','uncertain','sending') AND r.receipt IS NULL))
      AND (a.binding IS NULL OR r.binding IS NULL OR a.binding=r.binding)
  ) SELECT *,count(*) OVER () AS n FROM visible
    WHERE CASE WHEN coalesce(binding,run) IS NULL THEN ?
      WHEN json_valid(coalesce(binding,run)) THEN json_extract(coalesce(binding,run),'$[0]')=?
        AND json_extract(coalesce(binding,run),'$[1]')=? ELSE 0 END
    ORDER BY (binding IS NOT NULL) DESC,seq DESC LIMIT ? OFFSET ?`).all(owner,+pending,+personal,owner,session,limit,offset);
}

// Read the same owner-visible views as /open and /list review. A job id
// alone is not a relationship. Never group requests by title or date.
function attentionRows(db,owner,session,personal,config) {
  const has=name=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const goals=has('assignment_progress')?dialogGoals(db,owner,session,personal,-1,0,true):[];
  const byGoal=new Map(goals.map(g=>[g.id,g]));
  const links=new Map();
  if (has('assignment_jobs')) {
    const direct=`SELECT j.id AS job,l.assignment FROM jobs j JOIN assignment_jobs l ON l.job=j.id AND l.ref=j.ref AND l.project=j.project
      JOIN assignment_progress a ON a.id=l.assignment AND a.owner=j.owner WHERE j.owner=:owner AND a.state='open' AND j.${needsReview}`;
    const plans=has('assignment_local_plans') && has('local_steps') && has('local_work')
      ? ` UNION SELECT j.id,p.assignment FROM jobs j JOIN local_work w ON w.job=j.id AND w.owner=j.owner
        JOIN local_steps s ON s.work=w.id JOIN assignment_local_plans p ON p.plan=s.plan
        JOIN assignment_progress a ON a.id=p.assignment AND a.owner=j.owner WHERE j.owner=:owner AND a.state='open' AND j.${needsReview}` : '';
    for (const {job,assignment} of db.prepare(direct+plans).all({owner})) {
      if (!links.has(job)) links.set(job,new Set());
      links.get(job).add(assignment);
    }
  }
  const rows=[];
  const add=(rank,title,reason,label,args,ref)=>rows.push({rank,title,reason,label,args,ref});
  const reviews=db.prepare(`SELECT id,ref,state FROM jobs WHERE owner=? AND ${needsReview}
    ORDER BY ${reviewOrder}`).all(owner);
  const initiatives=reviews.length && initiativeAccess(db,owner,config);
  for (const job of reviews) {
    if (initiatives.get(job.id)===false) continue;
    const group=links.get(job.id);
    if (group) {
      // A link to a goal in another conversation is never an unbound
      // review. Group only confirmed links visible in this conversation.
      for (const id of group) {
        const g=byGoal.get(id);
        if (g) (g.jobs??=[]).push(job);
      }
      continue;
    }
    if (personal) showReview(job);
  }
  function showReview(job) {
    const verify=job.state==='verify';
    const ref=typeof job.ref==='string' && /^[a-f0-9]{10}$/.test(job.ref)?job.ref:'';
    const initiative=initiatives.get(job.id);
    add(verify?0:3,verify?'⚠️ Сверьте результат записи':initiative?'💡 Инициатива на проверке':'📋 Правка на рассмотрении',
      verify?'Неизвестно, завершилась ли запись. Повторять её нельзя.':
        initiative?'Есть локальная правка. Решение о применении за вами.':'Сверьте изменения перед применением.',
      'К проверке',ref?'status '+ref:'list review');
  }
  let index=0;
  for (const g of goals) {
    const {id,binding,run,state,answer,jobs}=g;
    const page=g.goal==='open'?Math.floor(index++/goalPageSize)+1:1;
    const active=binding && binding===run && ['active','waiting','checking','held'].includes(state);
    const legacy=!binding && !answer && savedQuestions(db,owner,id);
    const question=legacy || resultStatus(db,id,g.goal,state,answer)==='question';
    const saved=/^[a-f0-9]{16}$/.test(id) && (legacy || answer?.trim() && ['sent','question','complete','sending','uncertain'].includes(state));
    const view=saved?'result '+id:'open '+page, label=saved?'Открыть ответ':'Сверить план';
    const ref=/^[a-f0-9]{16}$/.test(id)?id:'';
    if (!active && g.goal==='open' && (uncertainActions(db,id) || browserProgress(db,owner,id)?.reason==='uncertain'))
      add(0,'⚠️ Сверьте исход действия','Нет подтверждения операции. Повтор не запущен.',label,view,ref);
    else if (jobs?.[0].state==='verify') showReview(jobs[0]);
    else if (state==='uncertain')
      add(1,'⚠️ Сверьте историю диалога',(g.goal==='closed'?'Итог проверен. ':'')+
        'Доставка ответа не подтверждена. Повторно не отправляю.',label,view,ref);
    else if (g.goal==='closed' && state==='complete' && saved)
      add(6,'✅ Итог готов','Доставка ещё не подтверждена. Отвечать не нужно.','Открыть итог',view,ref);
    else if (state==='sending')
      add(6,'⏳ Ответа от вас не требуется','Жду подтверждения доставки от канала.','Обновить','attention',ref);
    else if (question && saved)
      add(2,'💬 Нужен ваш ответ','Откройте вопрос и ответьте в этом диалоге.','Открыть вопрос',view,ref);
    else if (jobs) showReview(jobs[0]);
    else if (state==='stopped') continue;
    else if (state==='paused' || state==='held')
      add(4,'⏸ Решение за вами','Работа на паузе. План сохранён.','Посмотреть план','open '+page,ref);
    else if (active) {
      const wait=waitHint(db,owner,id);
      const {total,done}=planProgress(db,id);
      const reason=state==='checking'?'Сверяю результат.':'Продолжу самостоятельно.';
      add(6,wait?'⏳ Ожидание':state==='waiting'?'⏳ Жду исполнителя':'🔄 Работа продолжается',
        (wait || reason+' Отвечать не нужно.')+(total?'\nГотово '+done+' из '+total+'.':''),'Ход работы','now',ref);
    } else add(5,'🔎 Нужна сверка','Поручение осталось открытым. Итог не подтверждён.',label,view,ref);
  }
  if (!rows.length) {
    const last=latestRun(db,owner,session);
    if (last?.state==='closed' && (!last.binding || last.binding===last.run_binding) && last.run_state==='sent' && last.delivered && last.answer?.trim() && /^[a-f0-9]{16}$/.test(last.id))
      add(7,'✅ Всё готово','Последний итог проверен. Канал подтвердил доставку.','Открыть итог','result '+last.id,last.id);
  }
  return rows.sort((a,b)=>a.rank-b.rank);
}

export const attentionCommand=/^attention(?: ([1-9]\d{0,8}))?$/;
export function attentionText(db,owner,session,personal=false,page=1,controls,config) {
  const empty='✅ Сейчас ваше участие не требуется.\nНет открытых поручений и правок на проверку.';
  if (!owner || !session) return empty;
  const snapshot=!db.isTransaction;
  let rows;
  if (snapshot) db.exec('BEGIN');
  try { rows=attentionRows(db,owner,session,personal,config); }
  finally { if (snapshot) db.exec('ROLLBACK'); }
  if (!rows.length) return empty;
  const size=3,last=Math.ceil(rows.length/size),shown=rows.slice((page-1)*size,page*size);
  const actions=[],lines=[];
  const link=(title,args,primary=false)=>{
    lines.push(title+' · /atlas '+args);
    actions.push([title,args,primary?'primary':undefined]);
  };
  if (!shown.length) {
    lines.push('Список изменился.');
    link('Последняя страница','attention '+last);
  } else {
    const [main,...rest]=shown;
    lines.push(main.title,main.reason);
    if (main.ref && !main.args.endsWith(' '+main.ref)) lines.push('№ '+main.ref);
    link(main.label,main.args,true);
    if (rows.length>1) lines.push('','Всего · '+rows.length+(last>1?'   Страница '+page+' из '+last:''));
    let previous;
    for (const {title,ref,args} of rest) {
      const code=ref && !args.endsWith(' '+ref);
      if (code || title!==previous) lines.push('',title+(code?' · '+ref:''));
      lines.push('/atlas '+args);
      previous=code?undefined:title;
    }
    if (page>1) link('Назад','attention '+(page-1));
    if (page<last) link('Далее','attention '+(page+1));
  }
  controls?.(actions);
  return lines.join('\n');
}

// A delivery receipt proves transport, not goal completion. Never infer permission
// to restart from an old checklist. Legacy rows without a run have no session
// binding and are visible only in the authenticated default personal chat.
export function openGoalsText(db,owner,session,personal=false,page=1) {
  const empty='В этом диалоге нет незавершённых поручений.';
  if (!owner || !session || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_progress'").get()) return empty;
  const limit=goalPageSize;
  const rows=dialogGoals(db,owner,session,personal,limit,(page-1)*limit);
  if (!rows.length) return page===1 ? empty : 'Страница недоступна. Начните с «Открытые поручения».';
  const lines=['📋 Незавершённые поручения · '+rows[0].n];
  for (const {id,created,binding,run,state,answer,receipt} of rows) {
    const {total,done,blocked}=planProgress(db,id);
    const result=resultStatus(db,id,'open',state,answer);
    const time=new Date(created).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
    const progress=total?done+'/'+total:'без плана';
    const current=binding && binding===run && ['active','waiting','checking','held'].includes(state);
    const question=!answer && blocked && !binding && savedQuestions(db,owner,id);
    const available=question || answer?.trim() && ['sent','question','complete','sending','uncertain'].includes(state);
    let status;
    if (current) status=runLabels[state];
    else if (uncertainActions(db,id) || browserProgress(db,owner,id)?.reason==='uncertain')
      status='⚠️ Исход действия неизвестен · нужна сверка';
    else if (state==='stopped') status='Остановлено владельцем';
    else if (state==='paused' || state==='local_resumed') status=runLabels[state];
    else if (state==='sending' || state==='uncertain') status='Доставка не подтверждена';
    else if (result==='question' || question) status='💬 Нужен ответ';
    else if (result==='unverified') status=receipt?.trim()?'Отправлено · итог не проверен':'Итог не проверен';
    else status=run?'Работа прервана · нужна сверка':'Нет записи запуска · сверить план';
    lines.push('',time+' · '+progress+' · '+status);
    if (blocked) lines.push('Заблокировано · '+blocked);
    const play=current && state==='held' && checkpointControl(db,owner,session,id);
    lines.push(available?'/atlas result '+id:play?'Продолжить · /atlas '+play.args:'№ '+id);
  }
  const left=rows[0].n-page*limit;
  if (left>0) lines.push('','Ещё '+left+' · /atlas open '+(page+1));
  lines.push('','Время по Москве. Команда /atlas result открывает ответ. Для сверки плана укажите номер поручения.');
  return lines.join('\n');
}

function inSession(binding,owner,session) {
  try {
    const key=JSON.parse(binding);
    return Array.isArray(key) && key[0]===owner && key[1]===session;
  } catch { return false; }
}

export function resultText(db,owner,{id,session,personal=false}) {
  if (id && session) {
    const row=db.prepare(`SELECT coalesce(a.binding,r.binding) AS binding FROM assignment_progress a
      LEFT JOIN assignment_runs r ON r.assignment=a.id WHERE a.owner=? AND a.id=?
      AND (a.binding IS NULL OR r.binding IS NULL OR a.binding=r.binding)`).get(owner,id);
    if (!row || (row.binding==null ? !personal : !inSession(row.binding,owner,session)))
      return 'Сохранённого ответа для этого поручения нет.';
  }
  if (!id) {
    const last=latestRun(db,owner,session);
    if (!last || last.state==='archived') return 'В этом диалоге нет сохранённого итога.';
    if (last.binding!=null) return 'Итога по последнему поручению пока нет. Спросите «Прогресс?»';
    id=last.id;
  }
  const saved=savedAnswer(db,owner,id);
  if (!saved) {
    const questions=savedQuestions(db,owner,id);
    return questions ? '💬 Вопрос из плана · '+id+'\n\n'+questions : 'Сохранённого ответа для этого поручения нет.';
  }
  const delivery=saved.confirmed?'Отправка подтверждена':saved.state==='uncertain'?'Доставка не подтверждена':'Канал ещё не подтвердил отправку';
  const status=resultStatus(db,id,saved.goal,saved.state,saved.answer);
  const title=status==='verified'?'✅ Итог проверен':status==='question'?'💬 Нужен ответ':'⚠️ Результат не подтверждён';
  return title+' · '+id+'\n'+delivery+'\n\n'+saved.answer;
}

export function sessionProgress(db,owner,session,now=Date.now(),recent=false,activity,controls) {
  if (!session || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_progress'").get()) return;
  const rows=db.prepare(`SELECT a.id,a.created,a.state,a.binding,r.binding AS run_binding,r.state AS run_state
    FROM assignment_progress a JOIN assignment_runs r ON r.assignment=a.id AND r.binding=a.binding
    WHERE a.owner=? AND a.state='open' AND json_valid(a.binding) AND json_extract(a.binding,'$[0]')=a.owner AND json_extract(a.binding,'$[1]')=?
      AND r.state IN ('active','waiting','checking','held') ORDER BY a.rowid DESC LIMIT 4`).all(owner,session);
  const current=rows.map(a=>{
    const text=progressText(db,owner,a,now,true,activity)?.text;
    if (!text || !controls || !['waiting','held'].includes(a.run_state)) return text;
    const action=checkpointControl(db,owner,session,a.id);
    if (!action) return text;
    if (rows.length===1) controls.push([action.label,action.args]);
    return text+'\n'+action.label+' · /atlas '+action.args;
  }).filter(Boolean).join('\n\n');
  if (current || !recent) return current;

  const last=latestRun(db,owner,session);
  if (!last || last.binding!=null || last.state==='archived') return '';
  const answer=last.answer?.trim();
  if (last.state==='open') {
    // An unresolved question or pause remains actionable even after a restart.
    if (!['paused','local_resumed'].includes(last.run_state) &&
        (!answer || !['question','sent','sending','uncertain'].includes(last.run_state))) return '';
  } else {
    if (last.state!=='closed' || !answer ||
        db.prepare("SELECT 1 FROM assignment_checklist WHERE assignment=? AND outcome<>'done' LIMIT 1").get(last.id)) return '';
    if (last.run_state==='sent') {
      const ended=turnFinished(db,owner,last.run_binding);
      if (!last.delivered || !ended || ended>now || now-ended>300000) return '';
    } else if (last.delivered || !['uncertain','sending'].includes(last.run_state)) return '';
  }
  return 'Последнее поручение в диалоге\n'+progressText(db,owner,last,now,true).text;
}

// A short task may finish before a card exists. Only an attempted handoff
// with a missing receipt warrants a retrieval hint. Never resend its body.
function needsHint(db,owner,a) {
  if (a.run_state!=='uncertain' || a.binding!=null || a.receipt!=null ||
      !a.answer?.trim() || !/^[0-9a-f]{16}$/.test(a.id) || !recentDelivery(db,a.run_binding)) return false;
  let key;
  try { key=JSON.parse(a.run_binding); } catch { return false; }
  return Array.isArray(key) && key[0]===owner && typeof key[1]==='string' &&
    latestRun(db,owner,key[1])?.id===a.id;
}

export const telegramPlanMs=4500;
export async function progressCard(db, owner, deliver, guard=() => true,channel='telegram',activity,firstBinding) {
  if (!['telegram','vk'].includes(channel)) return;
  const snapshot=channel==='vk';
  const required = ['assignment_progress','assignment_runs','assignment_checklist','assignment_jobs','jobs'];
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  if (!required.every(name => table.get(name))) return;
  db.exec(`CREATE TABLE IF NOT EXISTS progress_cards (
    owner TEXT NOT NULL, assignment NOT NULL, message_id TEXT,
    rendered TEXT NOT NULL, attempted TEXT NOT NULL, busy INTEGER NOT NULL,
    PRIMARY KEY(owner, assignment)
  )`);
  const now = Date.now();
  const rows = db.prepare(`SELECT a.id, a.goal, a.created, a.state, a.binding,
      r.state AS run_state, r.binding AS run_binding, r.answer, r.receipt,
      c.message_id, c.rendered, c.attempted, c.busy,
      c.assignment AS card_assignment
    FROM assignment_progress a
    LEFT JOIN assignment_runs r ON r.assignment=a.id
    LEFT JOIN progress_cards c ON c.owner=a.owner AND c.assignment=a.id
    WHERE a.owner=? AND (a.state='open' OR
      (a.state='closed' AND c.assignment IS NULL AND r.state='uncertain' AND r.receipt IS NULL) OR
      (c.assignment IS NOT NULL AND
      (c.busy<>0 OR c.rendered<>c.attempted OR
       (a.state='closed' AND (c.rendered NOT LIKE '📋 **Ход поручения**' || char(10) || 'Итог готов%' OR
         -- Only reconcile the receipt of a card already linked to this answer.
         (instr(c.rendered,'/atlas result ' || a.id)>0 AND length(trim(r.answer))>0 AND
          ((r.state='uncertain' AND instr(c.rendered,?)=0) OR
           (r.state='sent' AND length(trim(r.receipt))>0 AND instr(c.rendered,?)>0))))) OR
       (a.state='archived' AND c.rendered NOT LIKE '📋 **Ход поручения**' || char(10) || 'Остановлено%'))))`).all(owner,uncertainDelivery,uncertainDelivery);
  for (const a of rows) {
    if (firstBinding!==undefined && (snapshot || !firstBinding || a.binding!==firstBinding ||
        a.card_assignment!=null || a.run_state!=='active' || a.state!=='open')) continue;
    if (goalLimits(a.goal??'').silent || a.run_state==='stopped') continue;
    const exists = a.card_assignment != null;
    // The VK plugin cannot edit a sent message. Offer a single dated
    // checkpoint for opted-in long jobs, never a stream of stale cards.
    if (snapshot && exists) continue;
    if (exists && (typeof a.message_id !== 'string' || !/^[1-9][0-9]*$/.test(a.message_id))) continue;
    if (a.busy && now-a.busy < 90000) continue;
    const hint=!exists && needsHint(db,owner,a);
    // The timer and regular tick share the same durable claim.
    const first=!exists && !hint;
    if (first && (a.state!=='open' || now-a.created<(snapshot?30000:telegramPlanMs))) continue;
    const card=progressText(db,owner,a,now,false,activity);
    if (!card || (first && (card.final || card.finishing ||
        (!card.planned && (firstBinding!==undefined || now-a.created<(snapshot?60000:15000)))))) continue;
    const text=snapshot
      ? '📋 Ход поручения на '+new Date(now).toLocaleTimeString('ru-RU',{timeZone:'Europe/Moscow',hour:'2-digit',minute:'2-digit'})+' МСК\n'+
        card.text+'\nОбновить · /atlas now'
      : copyHints({text:'📋 **Ход поручения**\n'+card.text+(!card.final && a.run_state!=='held'?'\nПодробнее · /atlas now':'')},'telegram').text;
    if (exists && a.attempted === text) continue;
    if (!await guard(a.binding,exists,hint)) continue;
    // Both loading the transport and formatting a send can yield to the final answer.
    const fresh=()=>{
      const current=db.prepare(`SELECT a.id,a.goal,a.created,a.state,a.binding,r.state AS run_state,
        r.binding AS run_binding,r.answer,r.receipt FROM assignment_progress a
        LEFT JOIN assignment_runs r ON r.assignment=a.id WHERE a.id=? AND a.owner=?`).get(a.id,owner);
      if (!current || current.goal!==a.goal || current.state!==a.state || current.binding!==a.binding ||
          current.run_state!==a.run_state || current.run_binding!==a.run_binding) return false;
      if (hint && !needsHint(db,owner,current)) return false;
      const latest=progressText(db,owner,current,now,false,activity);
      return latest?.final===card.final && latest.text===card.text;
    };
    if (!fresh()) continue;
    const claim = Math.max(1, Date.now());
    const claimed = exists
      ? db.prepare('UPDATE progress_cards SET busy=?, attempted=? WHERE owner=? AND assignment=? AND busy=? AND message_id=? AND rendered=? AND attempted=?').run(claim,text,owner,a.id,a.busy,a.message_id,a.rendered,a.attempted).changes
      : db.prepare("INSERT OR IGNORE INTO progress_cards(owner,assignment,rendered,attempted,busy) VALUES(?,?,'',?,?)").run(owner,a.id,text,claim).changes;
    if (!claimed) continue;
    try {
      const id = await deliver(text,exists ? a.message_id : undefined,fresh,a.binding);
      if (!exists && id===notSent) {
        db.prepare("DELETE FROM progress_cards WHERE owner=? AND assignment=? AND busy=? AND attempted=? AND message_id IS NULL AND rendered=''")
          .run(owner,a.id,claim,text);
        continue;
      }
      if (typeof id !== 'string' || !/^[1-9][0-9]*$/.test(id) || (exists && id !== a.message_id)) throw Error('Delivery unconfirmed');
      db.prepare('UPDATE progress_cards SET message_id=?, rendered=?, busy=0 WHERE owner=? AND assignment=? AND busy=? AND attempted=?').run(id,text,owner,a.id,claim,text);
    } catch {
      if (exists) db.prepare('UPDATE progress_cards SET busy=0 WHERE owner=? AND assignment=? AND busy=? AND attempted=?').run(owner,a.id,claim,text);
    }
  }
}

export async function notify(current, ownerKey, signal, deliver=send, dir=join(homedir(),'.local/state/rmj-atlas'), allowNotice=() => true, opts={}) {
  if (signal.aborted || !existsSync(join(dir,'jobs.sqlite'))) return;
  const db = openJobs(dir);
  try {
    const watching = db.prepare('SELECT 1 FROM watches WHERE owner=?');
    for (const entry of current().commands?.ownerAllowFrom ?? []) {
      const match = /^(telegram|vk):(\d+)$/.exec(entry);
      if (!match) continue;
      const [,channel,target] = match;
      const owner = ownerKey(current(),channel,target);
      const first=opts.first;
      if (!owner || (first && (channel!=='telegram' || first.owner!==owner || !first.binding || !first.current()))) continue;
      if (channel === 'telegram' || watching.get(owner)) {
        try {
          let adapter;
          const access=opts.access ?? globalAccess;
          // The VK transport may already be updating a native progress message.
          // Preserve a retrieval hint for a lost final response in either mode.
          const active=hint=>!signal.aborted && (!first || first.current()) && ownerKey(current(),channel,target)===owner &&
            (channel!=='vk' || hint || current().channels?.vk?.streaming?.mode!=='progress') &&
            !db.prepare('SELECT 1 FROM atlas_stop').get() && !restricted(db,owner) &&
            (channel==='telegram' || !!watching.get(owner));
          await progressCard(db,owner,async (text,id,fresh,binding) => {
            if (channel==='vk') return deliveryId(channel,target,await deliver(channel,target,text,signal)).slice(channel.length+1);
            // Prefer the already connected transport. Once invoked, a missing
            // or mismatched receipt is uncertain and must not trigger a retry.
            if (!id && adapter?.sendText) {
              // A stale first card may be vetoed during adapter preparation.
              // Once any request was authorized its outcome can be ambiguous.
              const expired=Error('Progress expired');
              let authorized=false,receipt;
              const assertDirectAdapterHandoff=()=>{
                if (!active() || access(db,owner,binding)!==true || !fresh()) throw expired;
                authorized=true;
              };
              try {
                receipt=await adapter.sendText({cfg:current(),to:target,text,silent:true,
                  signal:AbortSignal.any([signal,AbortSignal.timeout(10000)]),assertDirectAdapterHandoff});
              } catch (error) {
                if (!authorized && error===expired) return notSent;
                throw error;
              }
              if (receipt?.channel!==channel || receipt.outcome || receipt.target?.kind!=='chat' ||
                  String(receipt.target.id)!==target) throw Error('Delivery unconfirmed');
              return receipt.messageId;
            }
            const run=opts.exec ?? promisify(execFile);
            const args=['message',id ? 'edit' : 'send','--channel',channel,'--target',target];
            if (id) args.push('--message-id',id);
            args.push('--message',text);
            if (!id) args.push('--silent');
            args.push('--json');
            const result=await run(process.execPath,[join(homedir(),'.local/bin/openclaw'),...args],{timeout:30000,signal,maxBuffer:65536});
            return deliveryId(channel,target,result,id).slice(channel.length+1);
          },async (binding,exists,hint) => {
            if (!await allowNotice() || !active(hint)) return false;
            if (channel==='telegram' && !exists && opts.outbound?.loadAdapter && !adapter) {
              try { adapter=await opts.outbound.loadAdapter(channel); }
              catch { return false; } // Nothing sent or claimed. Wait for a healthy transport.
            }
            return await access(db,owner,binding) && active(hint);
          },channel,opts.activity,first?.binding);
        } catch { /* Progress delivery must not interrupt ordinary notices. */ }
      }
      if (first || !watching.get(owner)) continue;
      for (const job of db.prepare("SELECT * FROM jobs WHERE owner=? AND state IN ('starting','running')").all(owner))
        await status(db,job);
      if (signal.aborted || ownerKey(current(),channel,target) !== owner) continue;
      if (!hasNotice(db,owner)) continue;
      const allowed = await allowNotice();
      if (!allowed || signal.aborted || ownerKey(current(),channel,target) !== owner) continue;
      const events = claimNotice(db,owner);
      if (!events.length) continue;
      const message = noticeText(events);
      try {
        await deliver(channel,target,copyHints({text:message},channel).text,signal);
      } catch { /* Leave the notice in /atlas events. Never retry ambiguous delivery. */ }
    }
  } finally { db.close(); }
}
