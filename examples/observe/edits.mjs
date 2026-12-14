import { validPath, sensitive } from './checkout.mjs';

const MAX_CHARS = 12000;
const MAX_EDITS = 32;
const MAX_SUMMARY = 400;

// Printable text only: no binary or control bytes beyond tab, newline and carriage return, no invisible
// direction marks an answer could smuggle instructions in, no unpaired surrogates.
export const cleanText = value => typeof value === 'string' && !/[\0-\b\v\f\x0e-\x1f\x7f-\x9f\u2028\u2029]/.test(value) &&
  !/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value) &&
  !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value);
const plain = o => o !== null && typeof o === 'object' && !Array.isArray(o) &&
  (Object.getPrototypeOf(o) === Object.prototype || Object.getPrototypeOf(o) === null);
const shaped = (o, keys) => Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));
const sources = originals => {
  if (!plain(originals)) throw Error('Invalid originals');
  for (const [file, value] of Object.entries(originals))
    if (!validPath(file) || (value !== null && (!cleanText(value) || sensitive.test(value)))) throw Error('Invalid originals');
  return originals;
};

export function editPrompt(originals) {
  const files = JSON.stringify(sources(originals));
  return [
    'You propose file edits. Answer with strict JSON and nothing else:',
    '{"summary":"<what you change and why, at most 400 characters>","edits":[{"file":"<path from Files>","before":"<exact substring to replace, empty string for a new file>","after":"<replacement text, the whole file for a new file>"}]}',
    'Rules: name only files listed below; before must occur in the current content exactly once and differ from after;',
    'for a new (null) or empty file before is "" and after is the full content; edits to one file must not overlap;',
    'after is never empty; at most 32 edits and the whole answer within 12000 characters; an empty edits array is fine.',
    'Files (null marks a new file): ' + files,
  ].join('\n');
}

export function parseEdits(text, originals) {
  if (typeof text !== 'string' || text.length > MAX_CHARS) throw Error('Invalid answer');
  sources(originals);
  const trimmed = text.trim();
  let body = trimmed;
  if (trimmed.startsWith('```')) {
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
    if (!fenced) throw Error('Invalid answer');
    body = fenced[1];
  }
  let answer;
  try { answer = JSON.parse(body); } catch { throw Error('Invalid answer'); }
  if (!plain(answer) || !shaped(answer, ['edits', 'summary'])) throw Error('Invalid answer');
  const { summary, edits } = answer;
  if (!cleanText(summary) || !summary.trim() || summary.length > MAX_SUMMARY || sensitive.test(summary)) throw Error('Invalid summary');
  if (!Array.isArray(edits) || edits.length > MAX_EDITS) throw Error('Invalid edits');
  const plan = new Map();
  for (const edit of edits) {
    if (!plain(edit) || !shaped(edit, ['after', 'before', 'file'])) throw Error('Invalid edits');
    const { file, before, after } = edit;
    if (!validPath(file) || !Object.hasOwn(originals, file) || !cleanText(before) || !cleanText(after) || !after ||
        sensitive.test(after)) throw Error('Invalid edit');
    if (!originals[file]) {
      if (before !== '' || plan.has(file)) throw Error('Invalid edit');
      plan.set(file, [{ at: 0, stop: 0, after }]);
      continue;
    }
    if (!before || before === after) throw Error('Invalid edit');
    const original = originals[file];
    const at = original.indexOf(before);
    if (at < 0 || original.includes(before, at + 1)) throw Error('Invalid edit');
    const list = plan.get(file) ?? [];
    if (list.some(({ at: start, stop }) => at < stop && start < at + before.length)) throw Error('Invalid edit');
    list.push({ at, stop: at + before.length, after });
    plan.set(file, list);
  }
  const changes = {};
  for (const [file, list] of plan) {
    const original = originals[file] ?? '';
    list.sort((a, b) => a.at - b.at);
    let content = '', end = 0;
    for (const { at, stop, after } of list) {
      content += original.slice(end, at) + after;
      end = stop;
    }
    changes[file] = content + original.slice(end);
    if (changes[file] === original || sensitive.test(changes[file])) throw Error('Invalid result');
  }
  return { summary, changes };
}
