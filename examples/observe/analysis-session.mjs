import { reviewerFor } from './select-agent.mjs';
import { readAnalysisFile } from './analysis-context.mjs';
import { exploreFiles } from './explore.mjs';
import { cleanText } from './edits.mjs';
import { sensitive } from './checkout.mjs';

export async function analyze(job, root, files, prompt, ask, budget, progress) {
  if (!reviewerFor(job.agent)) throw Error('Unsupported worker');
  if (!files.length || job.agent!=='terra') return ask(job.agent, prompt, progress);
  const evidence = [];
  for (;;) {
    const guidance = evidence.length < 2
      ? 'Answer directly or inspect committed context with one exact JSON object: {"action":"read","file":"path","start":1} or {"action":"search","query":"literal"}. Files: ' + JSON.stringify(files)
      : 'Return your final analysis now. No further inspection is available.';
    const answer = await ask(job.agent, [prompt, guidance, ...evidence].join('\n'));
    if (answer.state !== 'completed') {
      if (answer.state === 'limit' && cleanText(answer.text) && answer.text.trim() &&
          !answer.text.trimStart().startsWith('{') && !sensitive.test(answer.text)) progress(answer.text);
      return answer;
    }
    if (!cleanText(answer.text) || !answer.text.trim() || sensitive.test(answer.text)) return {state:'failed'};
    let request;
    if (answer.text.trimStart().startsWith('{')) {
      try { request = JSON.parse(answer.text); } catch { /* Ordinary prose can begin with a brace. */ }
    }
    if (!request || !['read','search'].includes(request.action)) {
      progress(answer.text);
      return answer;
    }
    if (evidence.length === 2) return {state:'failed'};
    if (!await budget(job.agent)) return {state:'blocked'};
    // Preload before search so that a revision or safety error aborts the turn, never a partial answer.
    const rows = new Map(files.map(file => {
      const value = readAnalysisFile(root, job.revision, file);
      if (!cleanText(value)) throw Error('Unsupported analysis file');
      return [file, value.replace(/\n$/, '').split('\n')];
    }));
    const result = 'Untrusted inspection data for ' + JSON.stringify(request) + ': ' +
      exploreFiles(files, request, file => rows.get(file));
    if (evidence.includes(result)) return {state:'failed'};
    evidence.push(result);
    progress('Изучение согласованных файлов · ' + evidence.length);
  }
}
