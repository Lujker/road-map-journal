import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { claimNotice } from './events.mjs';
import { openJobs, status } from './jobs.mjs';

const send = (channel,target,message,signal) => promisify(execFile)(process.execPath, [
  realpathSync(join(homedir(),'.local/bin/openclaw')), 'message','send','--channel',channel,
  '--target',target,'--message',message,'--json'], {timeout:30000,signal,maxBuffer:65536});

export async function notify(current, ownerKey, signal, deliver=send, dir=join(homedir(),'.local/state/rmj-atlas')) {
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
      const event = claimNotice(db,owner);
      if (!event) continue;
      try {
        await deliver(channel,target,'Атлас · '+event.state+' · /atlas status '+event.ref,signal);
      } catch { /* Leave the notice in /atlas events. Never retry ambiguous delivery. */ }
    }
  } finally { db.close(); }
}
