import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir, uptime } from 'node:os';
import { join } from 'node:path';
import { previewLog, recordLog } from './journal.mjs';

const random = () => randomBytes(12).toString('hex');
function withDrafts(fn) {
  const dir = join(homedir(), '.local/state/rmj-atlas');
  mkdirSync(dir, {recursive:true, mode:0o700});
  const db = new DatabaseSync(join(dir,'journal.sqlite'), {timeout:2000});
  try {
    db.exec('CREATE TABLE IF NOT EXISTS proposals(ref TEXT PRIMARY KEY, proposal TEXT, created INTEGER, owner TEXT, nonce TEXT UNIQUE, grantId TEXT UNIQUE)');
    const now = Date.now();
    db.prepare('DELETE FROM proposals WHERE created<=? OR created>?').run(now - Math.min(600000, uptime()*1000), now);
    return fn(db);
  } finally { db.close(); }
}

export async function propose(config, {project, card, text}) {
  const proposal = await previewLog(config, project, card, text);
  const ref = random();
  withDrafts(db => {
    if (db.prepare('SELECT count(*) n FROM proposals').get().n >= 30) throw Error();
    db.prepare('INSERT INTO proposals(ref,proposal,created) VALUES(?,?,?)').run(ref, JSON.stringify(proposal), Date.now());
  });
  return {project, card, text, preview:'/atlas journal ' + ref};
}

// The MCP model receives a preview reference only. The native owner command
// mints a separate one-use grant and passes it directly to the private stdio server.
export function consume(config, grantId) {
  const row = withDrafts(db => db.prepare('DELETE FROM proposals WHERE grantId=? RETURNING proposal').get(grantId));
  if (!row) throw Error();
  return recordLog(config, JSON.parse(row.proposal));
}

async function submit(config, grantId, guard) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({name:'atlas-owner', version:'1.0'});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath, args:[config.journalServer,'--owner'], stderr:'ignore'}));
    guard();
    const res = await client.callTool({name:'record_log',arguments:{grantId}}, undefined, {timeout:90000});
    return JSON.parse(res.content[0].text);
  } finally { await client.close(); }
}

export async function journalCommand(config, owner, action, key, guard, send = submit) {
  if (!config.journalServer || !/^[a-f0-9]{24}$/.test(key)) throw Error();
  guard();
  if (action === 'journal') {
    const nonce = random();
    const row = withDrafts(db => db.prepare(`UPDATE proposals SET owner=?, nonce=? WHERE ref=? AND
      (owner IS NULL OR owner=?) AND grantId IS NULL RETURNING proposal`).get(owner, nonce, key, owner));
    if (!row) throw Error();
    const p = JSON.parse(row.proposal);
    return [p.project + ' · ' + p.card, JSON.stringify(p.text),
      'Записать в журнал RMJ и синхронизировать с origin', '/atlas record ' + nonce].join('\n');
  }
  if (action !== 'record') throw Error();
  const grant = random();
  if (!withDrafts(db => db.prepare('UPDATE proposals SET grantId=?,nonce=NULL WHERE nonce=? AND owner=?').run(grant,key,owner).changes)) throw Error();
  try {
    const { state } = await send(config, grant, guard);
    return ({ saved:'Запись подтверждена в origin.', duplicate:'Такая запись уже есть.',
      conflict:'Запись заблокирована. Проверь версию карточки и синхронизацию.',
      local:'Запись могла сохраниться локально. Проверь журнал и origin перед повтором.' })[state] || 'Результат неизвестен.';
  } catch { return 'Запись не подтверждена. Проверь журнал и origin перед повтором.'; }
}
