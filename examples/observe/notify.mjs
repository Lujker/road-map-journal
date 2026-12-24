import { copyHints } from './rmj.mjs';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { claimNotice, hasNotice } from './events.mjs';
import { openJobs, status } from './jobs.mjs';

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

export async function notify(current, ownerKey, signal, deliver=send, dir=join(homedir(),'.local/state/rmj-atlas'), allowNotice=() => true) {
  if (signal.aborted || !existsSync(join(dir,'jobs.sqlite'))) return;
  const db = openJobs(dir);
  try {
    const watching = db.prepare('SELECT 1 FROM watches WHERE owner=?');
    for (const entry of current().commands?.ownerAllowFrom ?? []) {
      const match = /^(telegram|vk):(\d+)$/.exec(entry);
      if (!match) continue;
      const [,channel,target] = match;
      const owner = ownerKey(current(),channel,target);
      if (!owner || !watching.get(owner)) continue;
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
