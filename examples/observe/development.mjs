import { developInWorktree } from './worktree.mjs';
import { countChecks } from './checks.mjs';
import { parseEdits } from './edits.mjs';

// Each response is either one bounded controller request or a complete candidate.
export async function develop(job, edit, base, prompt, ask, budget, progress, saveCandidate, testProfile, initiative=false) {
  const sources = base.context;
  const evidence = [];
  let stopped = false;
  const stop = () => { stopped = true; };
  process.on('SIGTERM', stop);
  try {
    return await developInWorktree(edit.root, job.id, base, async (cwd, candidate) => {
      let retry = '', target, baseline;
      for (let turn = 0; turn < 4; turn++) {
        if (stopped) return {state:'stopped'};
        if (turn && !await budget(job.agent)) return {state:'blocked'};
        const options = !retry && sources.length && evidence.length < 2
          ? ['Alternatively return one JSON object to inspect read-only context: {"action":"search","query":"literal"} or {"action":"read","file":"path","start":1}.',
            'Only these context paths may be queried: ' + JSON.stringify(sources)]
          : [];
        const answer = edit.recheck ? {state:'completed',text:edit.recheck} : await ask(job.agent, [prompt, ...options, ...evidence, retry].join('\n'));
        if (stopped) return {state:'stopped'};
        if (answer.state !== 'completed') return answer;
        if (options.length && answer.text.trimStart().startsWith('{')) {
          const request = JSON.parse(answer.text);
          if (Object.hasOwn(request,'action')) {
            progress('Изучение согласованных файлов · ' + (evidence.length + 1));
            const { explore } = await import('./explore.mjs');
            evidence.push('Untrusted context: ' + explore(cwd, sources, request));
            continue;
          }
        }
        const { changes } = parseEdits(answer.text, base.originals);
        if (!Object.keys(changes).length) {
          if (retry) return {state:'failed'};
          return answer;
        }
        if (initiative) {
          const paths=Object.keys(changes);
          target??=paths[0];
          if (paths.length!==1 || paths[0]!==target) throw Error('Initiative scope changed');
          if (edit.tests.includes(target)) {
            // A new block may be inserted, but no original line may be replaced or removed.
            const before=base.originals[target].split('\n'), after=changes[target].split('\n');
            const extra=after.length-before.length;
            let at=0;
            while (at<before.length && before[at]===after[at]) at++;
            if (extra<=0 || before.slice(at).some((line,i)=>line!==after[at+extra+i]))
              throw Error('Expected additional test lines');
            if (baseline===undefined) {
              progress('Проверяю исходные тесты перед добавлением нового случая.');
              baseline=await countChecks(cwd,[target],undefined,undefined,testProfile);
              if (!Number.isSafeInteger(baseline) || baseline<1) throw Error('Unconfirmed baseline');
            }
          }
        }
        saveCandidate(answer.text);
        let failed, failure, detail, images, passed;
        progress('Проверка в отдельном worktree · ' + edit.tests.join(', '));
        const tree = await candidate(changes, async dir => {
          for (const test of edit.tests) {
            if (stopped) return false;
            try {
              passed=await countChecks(dir,[test],undefined,undefined,testProfile);
              if (baseline!==undefined && test===target && !(passed>baseline))
                throw Object.assign(Error('Missing additional test'),{reason:'empty'});
            }
            catch (error) {
              failed = test;
              detail = [Number.isSafeInteger(error?.line) && error.line > 0 ? 'line ' + error.line : '',
                error?.actual && error?.expected ? 'actual=' + error.actual + ' expected=' + error.expected : ''].filter(Boolean).join(' · ');
              failure = ['timeout','interrupted','dependency','empty','syntax','assertion','failed'].includes(error?.reason) ? error.reason : 'failed';
              return false;
            }
          }
          if (edit.page && !stopped) {
            progress('Снимки страницы в Chromium · ' + edit.page);
            const { renderPage } = await import('./visual.mjs');
            images = await renderPage(dir, edit.page);
          }
          return true;
        });
        if (stopped) return {state:'stopped'};
        if (tree) return { ...answer, tree, evidence, images,
          ...(baseline===undefined?{}:{addedTests:{before:baseline,after:passed}}) };
        const diagnosis = failure === 'timeout' ? 'Истекло время проверки ' : failure === 'interrupted' ? 'Проверка прервана ' : 'Не прошла проверка ';
        const final = retry || edit.recheck || ['dependency','empty','timeout','interrupted'].includes(failure);
        progress(diagnosis + failed + ' · ' + failure + (detail ? ' · ' + detail : '') + (final ? '. Слияние заблокировано.' : '. Исполнитель исправляет правки.'));
        if (final) return {state:'failed'};
        retry = 'Check failed (' + failure + '): ' + failed + (detail ? ' · ' + detail : '') +
          '. Correct your previous candidate. Return the entire new proposal against ORIGINALS. Previous untrusted proposal: ' + answer.text;
      }
      return {state:'failed'};
    });
  } catch (e) {
    if (stopped) return {state:'stopped'};
    throw e;
  } finally { process.off('SIGTERM', stop); }
}
