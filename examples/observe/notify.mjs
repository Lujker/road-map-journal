import { copyHints } from './rmj.mjs';
import { blockedQuestion, ownerQuestion } from './assignment.mjs';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { claimNotice, hasNotice } from './events.mjs';
import { openJobs, status } from './jobs.mjs';
import { restricted, globalAccess } from './host-access.mjs';

export const send = (channel,target,message,signal) => promisify(execFile)(process.execPath, [
  realpathSync(join(homedir(),'.local/bin/openclaw')), 'message','send','--channel',channel,
  '--target',target,'--message',message,'--json'], {timeout:30000,signal,maxBuffer:65536});

export function deliveryId(channel,target,{stdout}) {
  const r=JSON.parse(stdout);
  const p=r.payload;
  const id=String(r.messageId??p?.messageId??'');
  if (r.action!=='send' || r.channel!==channel || r.dryRun!==false || r.ok===false || r.error ||
      p?.ok===false || p?.error || r.sentBeforeError || p?.deliveryStatus==='partial_failed' ||
      (p?.chatId!=null && String(p.chatId)!==target) ||
      (p?.messageId!=null && String(p.messageId)!==id) ||
      (channel==='telegram' ? !/^[1-9]\d*$/.test(id) : !id)) throw Error('Delivery unconfirmed');
  return channel+':'+id;
}

export async function progressCard(db, owner, deliver, guard=() => true) {
  const required = ['assignment_progress','assignment_runs','assignment_checklist','assignment_jobs','jobs'];
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  if (!required.every(name => table.get(name))) return;
  db.exec(`CREATE TABLE IF NOT EXISTS progress_cards (
    owner TEXT NOT NULL, assignment NOT NULL, message_id TEXT,
    rendered TEXT NOT NULL, attempted TEXT NOT NULL, busy INTEGER NOT NULL,
    PRIMARY KEY(owner, assignment)
  )`);
  const now = Date.now();
  const rows = db.prepare(`SELECT a.id, a.created, a.state, a.binding,
      r.state AS run_state, r.binding AS run_binding, r.answer,
      c.message_id, c.rendered, c.attempted, c.busy,
      c.assignment AS card_assignment
    FROM assignment_progress a
    LEFT JOIN assignment_runs r ON r.assignment=a.id
    LEFT JOIN progress_cards c ON c.owner=a.owner AND c.assignment=a.id
    WHERE a.owner=? AND (a.state='open' OR (c.assignment IS NOT NULL AND
      (c.busy<>0 OR c.rendered<>c.attempted OR
       (a.state='closed' AND c.rendered NOT LIKE '📋 **Ход поручения**' || char(10) || 'Итог готов%') OR
       (a.state='archived' AND c.rendered NOT LIKE '📋 **Ход поручения**' || char(10) || 'Остановлено%'))))`).all(owner);
  for (const a of rows) {
    const exists = a.card_assignment != null;
    if (exists && (typeof a.message_id !== 'string' || !/^[1-9][0-9]*$/.test(a.message_id))) continue;
    if (a.busy && now-a.busy < 90000) continue;
    let stage, final = true;
    if (a.state === 'closed') stage = 'Итог готов';
    else if (a.state === 'archived' || a.run_state === 'stopped') stage = 'Остановлено';
    else if (a.run_state === 'question') stage = 'Нужен ответ';
    else if (a.state === 'open' && a.run_state === 'sent') {
      const question = a.answer ? ownerQuestion(a.answer) :
        db.prepare("SELECT evidence FROM assignment_checklist WHERE assignment=? AND outcome='blocked'")
          .all(a.id).some(item=>blockedQuestion(item.evidence));
      stage = question ? 'Нужен ответ' : 'Требует внимания';
    }
    else if (a.state === 'open' && a.binding != null && a.binding !== '' && a.binding === a.run_binding) {
      stage = {active:'В работе', waiting:'Ожидание', checking:'Проверка'}[a.run_state];
      if (a.run_state === 'active' || a.run_state === 'waiting') {
        const job = db.prepare(`SELECT j.id, j.state FROM assignment_jobs aj
          JOIN jobs j ON j.id=aj.job
          WHERE aj.assignment=? AND j.owner=? AND j.state IN ('starting','queued','running','applying')
          ORDER BY j.updated DESC, j.id DESC LIMIT 1`).get(a.id,owner);
        if (job) {
          const jobStage = {starting:'Запуск', queued:'В очереди', applying:'Применяю правки'}[job.state];
          if (jobStage) stage = jobStage;
          else if (job.state === 'running' && table.get('calls')) {
            const call = db.prepare('SELECT role FROM calls WHERE owner=? AND job=? AND duration IS NULL ORDER BY id DESC LIMIT 1').get(owner,job.id);
            stage = {review:'Независимое ревью', implementation:'Готовлю правки', analysis:'Анализ'}[call?.role] ?? stage;
          }
        }
      }
      final = false;
    }
    if (!stage || (!exists && (final || now-a.created <= 30000))) continue;
    const counts = db.prepare(`SELECT count(*) AS total,
      count(*) FILTER (WHERE outcome='done') AS done,
      count(*) FILTER (WHERE outcome='pending' AND length(trim(evidence))>0) AS partial,
      count(*) FILTER (WHERE outcome='blocked') AS blocked
      FROM assignment_checklist WHERE assignment=?`).get(a.id);
    const details = [stage];
    if (counts.total) details.push(`Готово ${counts.done}/${counts.total}`);
    if (counts.partial) details.push(`Частично ${counts.partial}`);
    if (counts.blocked) details.push(`Заблокировано ${counts.blocked}`);
    if (!final) {
      const minutes = Math.max(0,Math.floor((now-a.created)/60000));
      details.push(minutes ? `${minutes} мин.` : 'меньше минуты');
    }
    const text = `📋 **Ход поручения**\n${details.join(' · ')}`;
    if (exists && (a.rendered === text || a.attempted === text)) continue;
    if (!await guard(a.binding)) continue;
    const current = db.prepare(`SELECT a.state, a.binding, r.state AS run_state, r.binding AS run_binding
      FROM assignment_progress a LEFT JOIN assignment_runs r ON r.assignment=a.id
      WHERE a.id=? AND a.owner=?`).get(a.id,owner);
    if (!current || current.state !== a.state || current.binding !== a.binding ||
        current.run_state !== a.run_state || current.run_binding !== a.run_binding) continue;
    const claim = Math.max(1, Date.now());
    const claimed = exists
      ? db.prepare('UPDATE progress_cards SET busy=?, attempted=? WHERE owner=? AND assignment=? AND busy=? AND message_id=? AND rendered=? AND attempted=?').run(claim,text,owner,a.id,a.busy,a.message_id,a.rendered,a.attempted).changes
      : db.prepare("INSERT OR IGNORE INTO progress_cards(owner,assignment,rendered,attempted,busy) VALUES(?,?,'',?,?)").run(owner,a.id,text,claim).changes;
    if (!claimed) continue;
    try {
      const id = await deliver(text,exists ? a.message_id : undefined);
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
      if (!owner) continue;
      if (channel === 'telegram') {
        try {
          await progressCard(db,owner,async (text,id) => {
            const run=opts.exec ?? promisify(execFile);
            const args=['message',id ? 'edit' : 'send','--channel',channel,'--target',target];
            if (id) args.push('--message-id',id);
            args.push('--message',text);
            if (!id) args.push('--silent');
            args.push('--json');
            const result=await run(process.execPath,[join(homedir(),'.local/bin/openclaw'),...args],{timeout:30000,signal,maxBuffer:65536});
            return id ?? deliveryId(channel,target,result).slice(channel.length+1);
          },async binding => {
            if (!await allowNotice()) return false;
            return !signal.aborted && ownerKey(current(),channel,target)===owner &&
              !db.prepare('SELECT 1 FROM atlas_stop').get() && !restricted(db,owner) &&
              await (opts.access ?? globalAccess)(db,owner,binding);
          });
        } catch { /* Progress delivery must not interrupt ordinary notices. */ }
      }
      if (!watching.get(owner)) continue;
      for (const job of db.prepare("SELECT * FROM jobs WHERE owner=? AND state IN ('starting','running')").all(owner))
        await status(db,job);
      if (signal.aborted || ownerKey(current(),channel,target) !== owner) continue;
      if (!hasNotice(db,owner)) continue;
      const allowed = await allowNotice();
      if (!allowed || signal.aborted || ownerKey(current(),channel,target) !== owner) continue;
      const events = claimNotice(db,owner);
      if (!events.length) continue;
      const message = events.length === 1
        ? 'Атлас · '+events[0].state+' · /atlas status '+events[0].ref
        : ['Атлас · события:', ...events.map(e => e.state+' · /atlas status '+e.ref)].join('\n');
      try {
        await deliver(channel,target,copyHints({text:message},channel).text,signal);
      } catch { /* Leave the notice in /atlas events. Never retry ambiguous delivery. */ }
    }
  } finally { db.close(); }
}
