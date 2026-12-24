import { runChecks } from './checks.mjs';
import { developInWorktree } from './worktree.mjs';
import { uptime } from 'node:os';
import { proposal, writeReviewed } from './review.mjs';

export async function trustedMerge(db, config, owner, ref, guard, explicit=false) {
  const job = db.prepare(`SELECT j.* FROM jobs j JOIN direct_jobs d ON j.id=d.id
    WHERE j.owner=? AND j.ref=? AND j.state='review' AND (? OR (j.nonce IS NULL AND d.merge_allowed=1))`).get(owner, ref,Number(explicit));
  if (!job || config.directLaunch !== true || !Object.hasOwn(config.projects, job.project)) return null;
  const project = config.projects[job.project];
  const edit = JSON.parse(job.edit);
  if (project.trustedMerge !== true || Object.hasOwn(project, 'rmjProfile') ||
      !edit?.tests?.length || !edit.verdict || !edit.tree || (!explicit && edit.hash) || edit.reviewErrors?.length || edit.page || edit.screens ||
      !['terra','glm'].includes(job.agent) || !['terra','glm'].includes(edit.reviewer) ||
      edit.reviewer === job.agent || !edit.branch || (/^main$/i.test(edit.branch) && !(edit.branch==='main' && config.reviewedMain===true && project.reviewedMain===true)) ||
      /^master$/i.test(edit.branch) ||
      project.trustedBranch !== edit.branch) return null;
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
        AND EXISTS(SELECT 1 FROM direct_jobs WHERE id=jobs.id AND (? OR merge_allowed=1))`)
    .run(now, job.id, owner, job.nonce, job.edit, job.updated, Number(explicit),now - 600000, now,Number(explicit)).changes) return null;
  const result=writeReviewed(db, project, job, edit, patch);
  if (explicit && edit.commit) db.prepare('UPDATE direct_jobs SET merge_allowed=1 WHERE id=?').run(job.id);
  return result;
}
