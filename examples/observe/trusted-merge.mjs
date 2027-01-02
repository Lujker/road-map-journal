import { runChecks } from './checks.mjs';
import { developInWorktree } from './worktree.mjs';
import { uptime } from 'node:os';
import { codexReview } from './select-agent.mjs';
import { proposal, writeReviewed } from './review.mjs';
import { gitFor } from './checkout.mjs';

export async function trustedMerge(db, config, owner, ref, guard, explicit=false) {
  const job = db.prepare(`SELECT j.* FROM jobs j JOIN direct_jobs d ON j.id=d.id
    WHERE d.local_only=0 AND j.owner=? AND j.ref=? AND (j.state='review' OR (? AND j.state IN ('applying','verify')))
    AND (? OR (j.nonce IS NULL AND d.merge_allowed=1))`).get(owner, ref,Number(explicit),Number(explicit));
  if (!job || config.directLaunch !== true || !Object.hasOwn(config.projects, job.project)) return null;
  const project = config.projects[job.project];
  const edit = JSON.parse(job.edit);
  if (project.trustedMerge !== true || Object.hasOwn(project, 'rmjProfile') ||
      !edit?.tests?.length || !edit.verdict || !edit.tree || (!explicit && edit.hash) || edit.reviewErrors?.length || edit.page || edit.screens ||
      !codexReview(job.agent,edit.reviewer) || !edit.branch || (/^main$/i.test(edit.branch) && !(edit.branch==='main' && config.reviewedMain===true && project.reviewedMain===true)) ||
      /^master$/i.test(edit.branch) ||
      project.trustedBranch !== edit.branch) return null;
  if (job.state !== 'review') {
    guard(job.project);
    if (!explicit || !config.fullAccess || !config.reviewedProjects.has(job.project) || edit.root!==project.root) return null;
    let head;
    try {
      const git=gitFor(project.root);
      if (git('symbolic-ref','HEAD').toString().trim()!=='refs/heads/'+edit.branch ||
          git('status','--porcelain','--untracked-files=all','--ignore-submodules=none').length) return null;
      head=git('rev-parse','HEAD').toString().trim();
      const [sha,parent,tree,...extra]=git('show','-s','--format=%H %P %T',head).toString().trim().split(' ');
      if (extra.length || sha!==head || parent!==job.revision || tree!==edit.tree) return null;
    } catch { return null; }
    guard(job.project);
    db.exec('BEGIN IMMEDIATE');
    try {
      const changed=db.prepare("UPDATE jobs SET state='merged',edit=?,updated=? WHERE id=? AND owner=? AND state=? AND edit=? AND EXISTS(SELECT 1 FROM direct_jobs WHERE id=jobs.id AND local_only=0)")
        .run(JSON.stringify({...edit,commit:head}),Date.now(),job.id,owner,job.state,job.edit).changes;
      if (changed) db.prepare('UPDATE direct_jobs SET merge_allowed=1 WHERE id=? AND local_only=0').run(job.id);
      db.exec('COMMIT');
      return changed ? ref+' · Подтверждён существующий локальный коммит · '+head : null;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  const age = Date.now() - job.updated;
  if (age < 0 || (!explicit && age >= Math.min(600000, uptime() * 1000))) return null;
  let patch;
  try { patch = proposal(project, job, edit); }
  catch { return ref + ' · Автослияние заблокировано. Проверь исходную версию, файлы и разрешения.'; }
  if (Object.keys(patch.changes).some(f => /\.(html|css|tsx|jsx)$/i.test(f))) return null;

  if (explicit) {
    guard(job.project);
    if (!config.fullAccess || !config.reviewedProjects.has(job.project) || (edit.hash && edit.hash!==patch.hash)) return null;
    const tree=await developInWorktree(project.root,job.id,patch.base,(_,candidate)=>
      candidate(patch.changes,dir=>runChecks(dir,edit.tests,undefined,undefined,project.testProfile)));
    if (tree!==edit.tree) return null;
  }
  guard(job.project);
  const now = Date.now();
  if (!db.prepare(`UPDATE jobs SET state='applying',nonce=NULL,updated=? WHERE id=? AND owner=? AND state='review'
        AND nonce IS ? AND edit=? AND updated=? AND (? OR updated>?) AND updated<=?
        AND EXISTS(SELECT 1 FROM direct_jobs WHERE id=jobs.id AND local_only=0 AND (? OR merge_allowed=1))`)
    .run(now, job.id, owner, job.nonce, job.edit, job.updated, Number(explicit),now - 600000, now,Number(explicit)).changes) return null;
  const result=writeReviewed(db, project, job, edit, patch);
  if (explicit && edit.commit) db.prepare('UPDATE direct_jobs SET merge_allowed=1 WHERE id=? AND local_only=0').run(job.id);
  return result;
}
