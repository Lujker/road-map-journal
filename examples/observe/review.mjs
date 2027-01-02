import { createHash, randomBytes } from 'node:crypto';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { context } from './analysis-context.mjs';
import { uptime } from 'node:os';
import { readBase, readSource, readSourceBase, renderDiff, applyChanges } from './checkout.mjs';
import { cleanText, parseEdits } from './edits.mjs';
import { codexReview, reviewerFor } from './select-agent.mjs';
import { validTest } from './checks.mjs';
import { forgetLocal, mergeWorktree } from './worktree.mjs';

export const editInputLimit=40000;
export function validateEditInputs(originals, tests) {
  for (const group of [originals, tests]) {
    const input = Object.values(group ?? {}).join('\n');
    if (input.length > editInputLimit || !cleanText(input)) throw Error();
  }
}

export function editBase(project, files, create, expected, tests = expected?.tests, sources = expected?.context ?? []) {
  const paths = [...files, ...create];
  if (project?.allowEdits !== true || Object.hasOwn(project, 'rmjProfile') || (expected && project.root !== expected.root) ||
      !paths.length || paths.length > 4) throw Error();
  const base = readBase(project.root, files, create, expected);
  if (tests !== undefined) {
    if (project.allowDevelop !== true || !Array.isArray(tests) || !tests.length || tests.length > 4 ||
        !tests.every(validTest) || new Set(tests).size !== tests.length) throw Error('Invalid tests');
    if (!Array.isArray(sources) || sources.length > 8 || new Set(sources).size !== sources.length ||
        sources.some(f => paths.includes(f) || tests.includes(f))) throw Error('Invalid read scope');
    for (let i = 0; i < sources.length; i += 4)
      readBase(project.root, sources.slice(i, i + 4), [], base);
    base.context = sources;
    const readonly = tests.filter(f => !paths.includes(f));
    base.tests = readBase(project.root, readonly, [], base).originals;
  }
  validateEditInputs(base.originals, base.tests);
  return base;
}

// Keep the synchronous Git snapshot checks off the Gateway event loop.
// Only the read phase moves to a thread. Authorization and writes stay with the caller.
if (parentPort && workerData?.atlasRead) {
  const {atlasRead,args}=workerData;
  if (atlasRead==='edit') parentPort.postMessage(editBase(...args));
  if (atlasRead==='source') parentPort.postMessage(readSource(...args));
  if (atlasRead==='inspection') {
    const [root,files,expected]=args;
    const {revision,branch}=readSourceBase(root,files,expected);
    parentPort.postMessage({revision,branch});
  }
  if (atlasRead==='analysis') {
    const [root,files,expected,task,limit]=args;
    const {text,...meta}=context(root,files,expected,task);
    // Preflight normally returns metadata only. For a pinned review, omit
    // incomplete inputs and never enlarge the verifier's context budget.
    if (expected && limit>0 && !meta.truncated.length && cleanText(text) && text.length<=limit) meta.text=text;
    parentPort.postMessage(meta);
  }
}

export function readSnapshot(atlasRead,args,url=import.meta.url) {
  return new Promise((resolve,reject) => {
    const worker = new Worker(new URL(url), {workerData:{atlasRead,args}, execArgv:[]});
    const missing = () => reject(Error('Missing Git snapshot'));
    worker.once('exit',missing);
    worker.once('message',value=>{ worker.off('exit',missing); resolve(value); });
    worker.once('error',error=>{
      worker.off('exit',missing);
      // Node serializes Error.message across threads, but can omit custom fields.
      if (/^ATLAS_(?:CONTEXT_[A-Z]+|SOURCE_PAGE)$/.test(error.message)) error.code=error.message;
      reject(error);
    });
  });
}

export const readEditBase = (...args) => readSnapshot('edit',args);
export const readAnalysis = (root,files,expected,task,limit=0) => Array.isArray(files) && !files.length
  ? context(root,files,expected,task)
  : readSnapshot('analysis',[root,files,expected,task,limit]);

// Rebuild the proposed files from the exact committed inputs. No caller-supplied patch or path reaches Git.
export function proposal(project, job, edit) {
  const base = editBase(project, JSON.parse(job.files), edit.create, { ...edit, revision: job.revision });
  const { changes } = parseEdits(edit.answer, base.originals);
  const diff = renderDiff(base.originals, changes);
  if (!diff || !Object.keys(changes).length) throw Error();
  if (!reviewerFor(job.agent) || (edit.tests && (!edit.tree || !edit.verdict || edit.reviewer !== reviewerFor(job.agent)))) throw Error();
  const hash = createHash('sha256').update(JSON.stringify([job.id, project.root, base, changes, diff,
    edit.tests, edit.tree, edit.reviewer, edit.verdict, edit.page, edit.screens, ...(edit.localCommit?[edit.localCommit]:[])])).digest('hex');
  return { base, changes, diff, hash };
}

// Follow only this step's explicit dependencies. Rebuild reviewed proposals
// from pinned inputs, never from a model-supplied path, diff or checkout.
export function planChecks(db,job,project,edit) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_steps'").get()) return;
  const step=db.prepare('SELECT s.* FROM local_steps s JOIN local_work w ON w.id=s.work WHERE w.job=?').get(job.id);
  if (!step) return;
  const dependencies=JSON.parse(step.prerequisites);
  if (!Array.isArray(dependencies)) throw Error();
  if (!dependencies.length) return;
  const select=db.prepare(`SELECT s.position,s.prerequisites,w.args,w.scope,w.phase,d.scope AS digest,l.generation,
      j.id,j.agent,j.task,j.files,j.revision,j.state,CASE WHEN j.id<>? THEN length(trim(j.result))>0 END AS answered,
      CASE WHEN j.id<>? THEN j.edit END AS edit
    FROM local_steps s JOIN local_plans p ON p.id=s.plan JOIN local_work w ON w.id=s.work AND w.owner=p.owner
    JOIN jobs j ON j.id=w.job AND j.owner=p.owner AND j.project=p.project AND j.revision=p.revision
    JOIN direct_jobs d ON d.id=j.id AND d.local_only=1 AND d.merge_allowed=0
    JOIN local_leases l ON l.owner=p.owner AND l.state='active' AND l.expires>?
    WHERE p.id=? AND p.owner=? AND p.project=? AND p.revision=? AND p.initiative=0 AND s.position=?
      AND w.delivery IS NULL AND NOT EXISTS(SELECT 1 FROM atlas_stop)`);
  const load=n=>select.get(job.id,job.id,Date.now(),step.plan,job.owner,job.project,job.revision,n);
  const rows=new Map(), prior=[];
  const visit=(n,max)=>{
    if (!Number.isInteger(n) || n<1 || n>=max) throw Error();
    if (rows.has(n)) return;
    const row=load(n), own=n===step.position;
    if (!row || (own ? row.id!==job.id || row.phase!=='bound' || row.state!=='running' :
        row.phase!=='done' || row.scope!==rows.get(step.position).scope)) throw Error();
    const spec=JSON.parse(row.args), after=JSON.parse(row.prerequisites);
    if (!Array.isArray(after) || after.length>=n || spec.project!==job.project || spec.snapshot!==job.revision ||
        row.task!==spec.task || row.files!==JSON.stringify(spec.files) || spec.agent!=='auto' ||
        JSON.stringify(JSON.parse(row.scope)[1])!==JSON.stringify(project) ||
        createHash('sha256').update(row.scope).digest('hex')!==row.digest) throw Error();
    rows.set(n,row);
    for (const pos of after) visit(pos,n);
    if (!own && spec.mode==='analysis' && row.state==='completed' && row.answered && !row.edit) return;
    const patch=own ? edit : JSON.parse(row.edit);
    if (spec.mode!=='develop' || !codexReview(row.agent,patch.reviewer) || patch.branch!==project.trustedBranch ||
        !['tests','create','context'].every(key=>JSON.stringify(spec[key])===JSON.stringify(patch[key])) ||
        !Array.isArray(patch.tests) || patch.page || (!own && (row.state!=='review' || patch.reviewErrors?.length))) throw Error();
    if (own) return;
    const {base,changes}=proposal(project,row,patch);
    const counts=patch.checkCounts;
    if (counts!==undefined && (!Array.isArray(counts) || counts.length!==patch.tests.length ||
        counts.some(v=>!Number.isSafeInteger(v) || v<1))) throw Error();
    prior.push({position:n,base,changes,tree:patch.tree,tests:patch.tests,counts});
  };
  visit(step.position,13);
  prior.sort((a,b)=>a.position-b.position);
  const steps=[...prior.map(p=>p.position),step.position];
  const tests=new Map();
  for (const part of prior) part.tests.forEach((test,i)=>
    tests.set(test,Math.max(tests.get(test)??1,part.counts?.[i]??1)));
  for (const test of edit.tests) if (!tests.has(test)) tests.set(test,1);
  // The runner updates the current candidate and progress while working.
  // Compare only immutable inputs and finished predecessors across awaits.
  const current=()=>{
    try {
      readBase(project.root,[],[],{revision:job.revision,branch:project.trustedBranch});
      for (const [pos,row] of rows) if (JSON.stringify(load(pos))!==JSON.stringify(row)) return false;
      return true;
    } catch { return false; }
  };
  return {prior,steps,tests,current};
}

// Commands are built from the persisted job or the freshly issued preview.
// Never interpret commands embedded in a model summary, a path or a diff.
export function reviewActions(ref,action,nonce) {
  if (!/^[a-f0-9]{10}$/.test(ref)) return;
  const first=!action ? ['Изменения','diff '+ref,'primary']
    : action==='more' ? ['Дальше','more '+nonce,'primary']
    : ['Применить',action+' '+nonce,'success'];
  return [first,['Отклонить','discard '+ref,'danger']];
}

export function reviewCommand(db, project, job, action, guard, controls) {
  const { ref, id } = job;
  if (job.state !== 'review' || !job.edit) throw Error();
  const edit = JSON.parse(job.edit);
  const write = edit.tests ? 'merge' : 'apply';
  if (action === 'discard') {
    guard();
    if (!db.prepare("UPDATE jobs SET state='discarded',nonce=NULL,updated=? WHERE id=? AND owner=? AND state='review' AND edit=?").run(Date.now(), id,job.owner,job.edit).changes) throw Error();
    return ref + ' · Предложение отклонено.' + forgetLocal(project.root,id,edit);
  }
  if (action !== 'diff') {
    const age = Date.now() - job.updated;
    if (!job.nonce || age < 0 || age >= Math.min(600000, uptime() * 1000) || !edit.hash ||
        action !== (edit.next === null ? write : 'more')) throw Error();
  }
  let patch;
  try {
    patch = proposal(project, job, edit);
    if (action !== 'diff' && patch.hash !== edit.hash) throw Error();
  } catch {
    db.prepare("UPDATE jobs SET nonce=NULL WHERE id=? AND state='review' AND nonce IS ?").run(id, job.nonce);
    return ref + ' · Не удалось подтвердить исходную версию и правки. Запись заблокирована. Проверь ветку, файлы и разрешения.' +
      (edit.tests && !edit.localCommit && edit.reviewer===reviewerFor(job.agent) ? '\nЕсли изменилась только версия ветки, повтори проверки через /atlas refresh ' + ref : '');
  }
  guard();
  if (action === write) {
    // Consume first. After a crash the owner must inspect the checkout, never replay the write.
    if (!db.prepare("UPDATE jobs SET state='applying',nonce=NULL,updated=? WHERE id=? AND state='review' AND nonce=? AND edit=?")
      .run(Date.now(), id, job.nonce, job.edit).changes) throw Error();
    return writeReviewed(db, project, job, edit, patch);
  }
  const offset = action === 'diff' ? 0 : edit.next;
  const { diff, hash } = patch;
  let end = Math.min(offset + 2300, diff.length);
  if (end < diff.length) {
    const newline = diff.lastIndexOf('\n', end - 1);
    if (newline >= offset) end = newline + 1;
    else if (/[\uD800-\uDBFF]/.test(diff[end - 1])) end--;
  }
  const next = end < diff.length ? end : null;
  const nonce = randomBytes(8).toString('hex');
  if (!db.prepare("UPDATE jobs SET edit=?,nonce=?,updated=? WHERE id=? AND state='review' AND nonce IS ? AND edit=?")
    .run(JSON.stringify({ ...edit, hash, next }), nonce, Date.now(), id, job.nonce, job.edit).changes) throw Error();
  controls?.(reviewActions(ref, next!==null ? 'more' : write, nonce));
  const excerpt = diff.slice(offset, end);
  const fence = '`'.repeat(Math.max(3, ...[...excerpt.matchAll(/`+/g)].map(m => m[0].length + 1)));
  return [ref + ' · ' + job.project + ' · ' + edit.branch + ' · ' + job.revision.slice(0, 10),
    ...(edit.tests && !offset ? ['Проверки прошли · ' + edit.tests.join(', '), 'Ревью ' + edit.reviewer + ' · ' + JSON.stringify(edit.verdict)] : []),
    ...(edit.screens ? ['Проверь вид страницы до слияния · /atlas screen ' + ref] :
      Object.keys(patch.changes).some(f => /\.(?:html|css|tsx|jsx)$/i.test(f)) ? ['Внешний вид не проверен. До записи проверь интерфейс отдельно.'] : []),
    fence + 'diff', excerpt, fence, '/atlas discard ' + ref,
    next !== null ? 'Продолжение\n/atlas more ' + nonce : edit.tests
      ? 'Добавить один локальный коммит в ' + edit.branch + ' в течение 10 минут, без push\n/atlas merge ' + nonce
      : 'Записать эти изменения в течение 10 минут\n/atlas apply ' + nonce].join('\n');
}

// Both approval paths must atomically consume the review before attempting a write.
export function writeReviewed(db, project, { id, ref }, edit, patch) {
  try {
    if (edit.tests) edit.commit = mergeWorktree(project.root, id, patch.base, patch.changes, edit.tree, edit.localCommit);
    else applyChanges(project.root, patch.base, patch.changes);
  } catch {
    db.prepare("UPDATE jobs SET state='verify',updated=? WHERE id=?").run(Date.now(), id);
    return ref + ' · Применение не подтверждено. Проверь файлы в Git. Автоматического повтора не будет.';
  }
  if (edit.tests) {
    db.prepare("UPDATE jobs SET state='merged',edit=?,updated=? WHERE id=?").run(JSON.stringify(edit), Date.now(), id);
    return ref + ' · Локальный коммит в ' + edit.branch + ' · ' + edit.commit + '. Без push.' + forgetLocal(project.root,id,edit);
  }
  db.prepare("UPDATE jobs SET state='applied',updated=? WHERE id=?").run(Date.now(), id);
  return [ref + ' · Правки записаны в рабочую папку. Коммита нет.', ...Object.keys(patch.changes)].join('\n');
}
