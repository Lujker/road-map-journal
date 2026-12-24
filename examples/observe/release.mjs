import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { gitFor } from './checkout.mjs';
import { globalAccess } from './host-access.mjs';

const state = join(homedir(),'.local/state/rmj-atlas');
export function updateStatus() {
  try { const {slot,...info}=JSON.parse(readFileSync(join(state,'release.json'),'utf8')); return info; }
  catch { return {status:'not configured'}; }
}
export function requestRollback(db,owner,revision) {
  const s=updateStatus();
  if (!globalAccess(db,owner) || !revision || s.current!==revision || !s.previous || s.status!=='healthy') throw Error();
  writeFileSync(join(state,'rollback.json'),JSON.stringify({owner,revision}),{flag:'wx',mode:0o600});
  return {status:'rollback_requested',revision};
}

// Every commit between the destination and HEAD must have its own reviewed job.
export function reviewedRange(db,owner,name,project,base,head) {
  if (!project?.trustedMerge || !project.trustedBranch || ![base,head].every(x=>/^[0-9a-f]{40,64}$/.test(x))) return false;
  const git=gitFor(project.root);
  if (git('symbolic-ref','HEAD').toString().trim()!=='refs/heads/'+project.trustedBranch ||
      git('rev-parse','HEAD').toString().trim()!==head) return false;
  const records=db.prepare(`SELECT j.revision,j.agent,j.edit FROM jobs j JOIN direct_jobs d USING(id)
    WHERE j.project=? AND j.owner=? AND j.state='merged' AND d.merge_allowed=1
    AND json_extract(j.edit,'$.commit')=?`);
  let parent=base;
  for (const line of git('log','--reverse','--format=%H %P %T',base+'..'+head).toString().trim().split('\n')) {
    const [sha,prev,tree,...extra]=line.split(' ');
    if (extra.length || prev!==parent) return false;
    const job=records.get(name,owner,sha);
    if (!job || job.revision!==prev) return false;
    const e=JSON.parse(job.edit);
    if (e.root!==project.root || e.branch!==project.trustedBranch || e.tree!==tree || !e.tests?.length ||
        !e.verdict || e.reviewErrors?.length || !['terra','glm'].includes(job.agent) ||
        !['terra','glm'].includes(e.reviewer) || e.reviewer===job.agent) return false;
    parent=sha;
  }
  return parent===head;
}

const run=promisify(execFile);
// Use a clean bare repository with read access to the source objects, without project Git configuration.
export async function pushCommit(root,remote,head,branch,options,check) {
  const temp=mkdtempSync(join(tmpdir(),'atlas-push-'));
  try {
    const objects=gitFor(root)('rev-parse','--path-format=absolute','--git-path','objects').toString().trim();
    await run('/usr/bin/git',['init','-q','--bare','--template=',temp],options);
    check();
    await run('/usr/bin/git',['push','--porcelain',remote,head+':'+branch],
      {...options,cwd:temp,env:{...options.env,GIT_ALTERNATE_OBJECT_DIRECTORIES:objects}});
  } finally { rmSync(temp,{recursive:true,force:true}); }
}
export async function publish(db,config,owner,{project,ref},guard) {
  const p=config.projects[project];
  const check=()=>{
    guard();
    if (!globalAccess(db,owner,config.assignmentKey) || !p?.trustedMerge || !/^[a-f0-9]{10}$/.test(ref)) throw Error();
  };
  check();
  const job=db.prepare("SELECT edit FROM jobs WHERE owner=? AND project=? AND ref=? AND state='merged'").get(owner,project,ref);
  if (!job) return {published:false,reason:'merged_job_required'};
  const head=JSON.parse(job.edit).commit, branch='refs/heads/'+p.trustedBranch;
  const git=gitFor(p.root);
  let remote;
  try { remote=git('remote','get-url','--push','--all','origin').toString().trim(); }
  catch { return {published:false,reason:'origin_unavailable'}; }
  const match=/^(?:git@github\.com:|https:\/\/github\.com\/)([\w-]+)\/([\w.-]+)$/.exec(remote);
  if (!match || match[1]!==config.pushOwner || !config.pushOwner) return {published:false,reason:'origin_not_authorized'};
  // Run outside the repository so local URL rewrites and remote helpers cannot redirect the push.
  const options={cwd:'/',timeout:30000,env:{HOME:homedir(),PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',GIT_SSH_COMMAND:'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes'}};
  const tip=async()=> (await run('/usr/bin/git',['ls-remote','--heads',remote,branch],options)).stdout.split('\t')[0];
  let base;
  try { base=await tip(); } catch { return {published:false,reason:'origin_unavailable'}; }
  check();
  if (base===head) return {published:true,commit:head,alreadyPublished:true};
  if (!base || !reviewedRange(db,owner,project,p,base,head)) return {published:false,reason:'unreviewed_history_or_diverged'};
  check();
  try {
    await pushCommit(p.root,remote,head,branch,options,check);
  } catch { return {published:false,reason:'push_failed_check_remote'}; }
  try { return {published:await tip()===head,commit:head}; }
  catch { return {published:false,reason:'verify_remote',commit:head}; }
}
