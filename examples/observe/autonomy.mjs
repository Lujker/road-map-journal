import { unit } from './units.mjs';
import { localTick } from './local-run.mjs';
import { send, deliveryId } from './notify.mjs';
import { allows } from './rmj.mjs';
import { revokeAll } from './assignment.mjs';
import { sourceProject } from './projects.mjs';
import { globalAccess, restricted, useTrusted } from './host-access.mjs';
import { eligibleIds, queueControl } from './queue-control.mjs';
import { trustedMerge } from './trusted-merge.mjs';
import { ownerKey } from './rmj.mjs';
import { openJobs, status, resumeQueued } from './jobs.mjs';

export function stopped(db) {
  return !!db.prepare('SELECT 1 FROM atlas_stop').get();
}

export function revoke(db) {
  revokeAll(db);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_leases'").get())
    db.exec("UPDATE local_leases SET state='paused',reason='paused' WHERE state='active'");
  db.exec(`BEGIN IMMEDIATE;
    INSERT OR IGNORE INTO atlas_stop VALUES(1);
    INSERT INTO host_audit SELECT owner,CAST(unixepoch('subsec')*1000 AS INTEGER),'pilot','halted' FROM host_pilot;
    DELETE FROM host_pilot;
    UPDATE direct_jobs SET merge_allowed=0;
    DELETE FROM owner_access WHERE mode='full';
    UPDATE jobs SET state='stopped' WHERE state='queued';
    UPDATE atlas_batches SET state='cancelled' WHERE state IN ('ready','starting','verify');
    COMMIT;`);
  return 'Прямые запуски, очереди Atlas и автослияния остановлены. Уже запущенные процессы и отдельные таймеры RMJ продолжаются. Для возврата /atlas autonomy on.';
}

export async function planBatch(db, config, owner, project, guard, read=eligibleIds) {
  guard();
  const ids = await read(config, project);
  guard();
  if (!ids.length) return 'Нет принятых назначений с разрешением на автозапуск. Проверь паузу и назначения RMJ.';
  const {root,rmjProfile} = config.projects[project];
  const result = db.prepare(`INSERT INTO atlas_batches(project,owner,scope,ids,state,expires)
    VALUES(?,?,?,?,'ready',?) ON CONFLICT(project) DO UPDATE SET owner=excluded.owner,
    scope=excluded.scope,ids=excluded.ids,state='ready',expires=excluded.expires
    WHERE state IN ('done','cancelled','expired')`)
    .run(project,owner,JSON.stringify([config.workspace,root,rmjProfile]),JSON.stringify(ids),Date.now()+3600000);
  return result.changes ? 'Принято назначений RMJ: '+ids.length+'. Запуск по одному с перерывами.' :
    'Очередь уже существует. Проверь состояние перед повтором.';
}

export async function advance(db, config, owner, guard, run=queueControl) {
  db.prepare("UPDATE atlas_batches SET state='expired' WHERE state='ready' AND expires<=?").run(Date.now());
  if (db.prepare('SELECT 1 FROM atlas_break WHERE until_ms>?').get(Date.now())) return;
  const batch = db.prepare("SELECT * FROM atlas_batches WHERE owner=? AND state='ready' ORDER BY expires LIMIT 1").get(owner);
  if (!batch) return;
  const {project,scope,expires} = batch;
  const settings = config.projects[project];
  if (!settings || scope !== JSON.stringify([config.workspace,settings.root,settings.rmjProfile])) return;
  guard(project);
  // Consume before invoking RMJ. A crash during dispatch requires reconciliation, never replay.
  if (!db.prepare(`UPDATE atlas_batches SET state='starting' WHERE project=? AND owner=?
      AND state='ready' AND expires=? AND ids=? AND NOT EXISTS(SELECT 1 FROM atlas_batches WHERE state='starting')`)
      .run(project,owner,expires,batch.ids).changes) return;
  const [assignmentId,...rest] = JSON.parse(batch.ids);
  const check = () => {
    guard(project);
    if (Date.now()>=expires || !db.prepare("SELECT 1 FROM atlas_batches WHERE project=? AND state='starting' AND expires=?").get(project,expires)) throw Error();
  };
  const started=Date.now();
  let wait=0, ok=false;
  try {
    const result = await run(config,'next',project,check,{assignmentId});
    if (Number.isFinite(result?.wait) && result.wait>0) wait=result.wait;
    ok = / · r-[a-f0-9]+ · получен отчёт исполнителя$/.test(result);
  } finally {
    const end=Date.now();
    const delay=wait || (ok ? Math.max(300000,Math.min(1800000,(end-started)/2)) : 3600000);
    db.prepare('INSERT OR REPLACE INTO atlas_break(id,until_ms) VALUES(1,?)').run(end+delay);
    db.prepare(`UPDATE atlas_batches SET state=?,ids=?,expires=? WHERE project=? AND state='starting' AND expires=?`)
      .run(wait ? 'ready' : ok ? (rest.length ? 'ready':'done') : 'verify',
        ok ? JSON.stringify(rest):batch.ids,end+delay+3600000,project,expires);
  }
}

export async function stopRevokedLocal(db,config,manage=unit) {
  const jobs=db.prepare(`SELECT j.id,j.owner,j.project FROM jobs j JOIN direct_jobs d USING(id)
    WHERE d.local_only=1 AND j.state IN ('starting','running')`).all();
  for (const job of jobs) {
    const lease=db.prepare('SELECT state,expires FROM local_leases WHERE owner=?').get(job.owner);
    if (!config.directLaunch || stopped(db) || restricted(db,job.owner) || lease?.state!=='active' ||
        Date.now()>=lease.expires || !globalAccess(db,job.owner) ||
        !ownerConfig(db,config,job.owner).reviewedProjects.has(job.project)) {
      const result=await manage('stop',job.id);
      if (result.state==='ended') db.prepare("UPDATE jobs SET state='stopped',updated=? WHERE id=? AND state IN ('starting','running')").run(Date.now(),job.id);
    }
  }
}

export async function maintain(load, current, signal, dir) {
  const initial = load();
  const db = openJobs(dir);
  try {
    await stopRevokedLocal(db,initial);
    if (!initial.directLaunch || stopped(db)) return;
    for (const entry of current().commands?.ownerAllowFrom ?? []) {
      const match = /^(telegram|vk):(\d+)$/.exec(entry);
      if (!match) continue;
      const identify = () => ownerKey(current(),match[1],match[2]);
      const owner = identify();
      if (!owner || restricted(db,owner)) continue;
      const config = ownerConfig(db,initial,owner);
      const guard = project => {
        const live = ownerConfig(db,load(),owner);
        if (signal.aborted || stopped(db) || restricted(db,owner) || identify()!==owner || live.directLaunch!==true ||
            live.workspace!==config.workspace || JSON.stringify(live.projects[project])!==JSON.stringify(config.projects[project])) throw Error();
      };
      for (const job of db.prepare(`SELECT j.* FROM direct_jobs d JOIN jobs j USING(id)
          WHERE j.owner=? AND (j.state IN ('starting','running') OR
          (j.state='review' AND d.merge_allowed=1 AND d.local_only=0 AND j.updated>?))`).all(owner,Date.now()-600000)) {
        if (job.state==='review') {
          const scoped = config.reviewedProjects.has(job.project) ? {...config,reviewedMain:true} : config;
          await trustedMerge(db,scoped,owner,job.ref,guard);
        }
        else await status(db,job);
      }
      await resumeQueued(db,config,owner,guard);
      await advance(db,config,owner,guard);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_leases'").get() &&
          db.prepare("SELECT 1 FROM local_leases WHERE owner=?").get(owner)) {
        const deliver=await allows(config,'notice') ? async text=>{
          if (signal.aborted || stopped(db) || identify()!==owner || restricted(db,owner)) throw Error();
          return deliveryId(match[1],match[2],await send(match[1],match[2],text,signal));
        } : null;
        await localTick(db,config,owner,p=>{
          guard(p);
          if (!globalAccess(db,owner)) throw Error();
        },deliver,{allowWork:await allows(config,'initiative')});
      }
    }
  } finally { db.close(); }
}

// A channel owner may opt into reviewed local main merges only for an existing development project.
export function setAccess(db,config,owner,project,mode) {
  if (project==='all') {
    if (!config.directLaunch || !['full','manual'].includes(mode) || (mode==='full' && stopped(db))) throw Error();
    const global=globalAccess(db,owner);
    if (global && mode==='full') return ownerConfig(db,config,owner).reviewedProjects.size;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (global) useTrusted(db,owner);
      let count=0;
      const existing = db.prepare('SELECT mode FROM owner_access WHERE owner=? AND project=? AND root=?');
      const put = db.prepare('INSERT OR REPLACE INTO owner_access(owner,project,root,mode) VALUES(?,?,?,?)');
      const revokePending = db.prepare('UPDATE direct_jobs SET merge_allowed=0 WHERE id IN (SELECT id FROM jobs WHERE owner=? AND project=?)');
      for (const [name,p] of Object.entries(config.projects)) {
        if (!p || typeof p.root!=='string' || p.allowDevelop!==true || p.allowEdits!==true ||
            'rmjProfile' in p || 'trustedMerge' in p || 'trustedBranch' in p || 'reviewedMain' in p) continue;
        if (mode==='full' && existing.get(owner,name,p.root)?.mode==='manual') continue;
        // Bulk disable must not turn every entry into a permanent per-project exception.
        if (mode==='manual' && existing.get(owner,name,p.root)?.mode!=='manual')
          db.prepare('DELETE FROM owner_access WHERE owner=? AND project=?').run(owner,name);
        else put.run(owner,name,p.root,mode);
        revokePending.run(owner,name);
        count++;
      }
      db.exec('COMMIT');
      return count;
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  const p = globalAccess(db,owner)?sourceProject(config.projects[project]):config.projects[project];
  if (!Object.hasOwn(config.projects,project) || !config.directLaunch || !['full','manual'].includes(mode)) throw Error();
  if (mode==='full' && (stopped(db) || !p.allowDevelop || !p.allowEdits || 'rmjProfile' in p ||
      'trustedMerge' in p || 'trustedBranch' in p || 'reviewedMain' in p)) throw Error();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (mode==='full' && globalAccess(db,owner))
      db.prepare('DELETE FROM owner_access WHERE owner=? AND project=?').run(owner,project);
    else db.prepare('INSERT OR REPLACE INTO owner_access(owner,project,root,mode) VALUES(?,?,?,?)').run(owner,project,p.root,mode);
    db.prepare('UPDATE direct_jobs SET merge_allowed=0 WHERE id IN (SELECT id FROM jobs WHERE owner=? AND project=?)').run(owner,project);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function ownerConfig(db,config,owner,assignmentKey) {
  const projects = {...config.projects};
  const reviewedProjects = new Set();
  const overrides=db.prepare('SELECT * FROM owner_access WHERE owner=?').all(owner);
  if (restricted(db,owner)) return {...config,projects,reviewedProjects,directLaunch:false};
  const global=globalAccess(db,owner,assignmentKey);
  const entries=new Map(overrides.map(row=>[row.project,row]));
  for (const project of Object.keys(projects)) {
    const entry=entries.get(project);
    if (global && entry?.mode!=='manual') projects[project]=sourceProject(projects[project]);
    const p=projects[project];
    const mode=global ? (entry?.mode==='manual'?'manual':'full') :
      (entry?.root===p?.root?entry?.mode:null);
    if (!p || 'rmjProfile' in p) continue;
    if (mode==='manual') projects[project] = {...p,trustedMerge:false};
    else if (mode==='full' && p.allowDevelop===true && p.allowEdits===true &&
        !('trustedMerge' in p || 'trustedBranch' in p || 'reviewedMain' in p)) {
      const branch=global && p.fullAccessSource===true ? (p.sourceBranch??'main') : 'main';
      projects[project] = {...p,trustedMerge:true,trustedBranch:branch,reviewedMain:branch==='main'};
      reviewedProjects.add(project);
    }
  }
  return {...config,projects,reviewedProjects,assignmentKey,fullAccess:global};
}
