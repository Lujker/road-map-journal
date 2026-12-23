import { uptime } from 'node:os';
import { proposal, writeReviewed } from './review.mjs';

export async function trustedMerge(db, config, owner, ref, guard) {
  const job = db.prepare(`SELECT j.* FROM jobs j JOIN direct_jobs d ON j.id=d.id
    WHERE j.owner=? AND j.ref=? AND j.state='review' AND j.nonce IS NULL AND d.merge_allowed=1`).get(owner, ref);
  if (!job || config.directLaunch !== true || !Object.hasOwn(config.projects, job.project)) return null;
  const project = config.projects[job.project];
  const edit = JSON.parse(job.edit);
  if (project.trustedMerge !== true || Object.hasOwn(project, 'rmjProfile') ||
      !edit?.tests?.length || !edit.verdict || !edit.tree || edit.hash || edit.page || edit.screens ||
      !['terra','glm'].includes(job.agent) || !['terra','glm'].includes(edit.reviewer) ||
      edit.reviewer === job.agent || !edit.branch || (/^main$/i.test(edit.branch) && !(edit.branch==='main' && config.reviewedMain===true && project.reviewedMain===true)) ||
      /^master$/i.test(edit.branch) ||
      project.trustedBranch !== edit.branch) return null;
  const age = Date.now() - job.updated;
  if (age < 0 || age >= Math.min(600000, uptime() * 1000)) return null;
  let patch;
  try { patch = proposal(project, job, edit); }
  catch { return ref + ' · Автослияние заблокировано. Проверь исходную версию, файлы и разрешения.'; }
  if (Object.keys(patch.changes).some(f => /\.(html|css|tsx|jsx)$/i.test(f))) return null;

  guard(job.project);
  const now = Date.now();
  if (!db.prepare(`UPDATE jobs SET state='applying',updated=? WHERE id=? AND owner=? AND state='review'
        AND nonce IS NULL AND edit=? AND updated=? AND updated>? AND updated<=?
        AND EXISTS(SELECT 1 FROM direct_jobs WHERE id=jobs.id AND merge_allowed=1)`)
    .run(now, job.id, owner, job.edit, job.updated, now - 600000, now).changes) return null;
  return writeReviewed(db, project, job, edit, patch);
}
