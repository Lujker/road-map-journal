import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { sensitive } from './checkout.mjs';
import { valid } from './rmj.mjs';

function read(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink!==1 || stat.isSymbolicLink() || stat.size > 1024 * 1024 || realpathSync(path) !== path) throw Error('Unavailable board file');
  const text = new TextDecoder('utf-8', {fatal:true}).decode(readFileSync(path));
  if (text.includes('\0') || sensitive.test(text)) throw Error('Unsafe board file');
  return text;
}

export function boardRead(config, args, guard) {
  guard();
  const { project, card, note, offset = 0 } = args;
  if (!valid(project) || !Object.hasOwn(config.projects,project) || !valid(config.projects[project].rmjProfile) ||
      typeof card !== 'string' || !/^[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*$/.test(card) ||
      !Number.isSafeInteger(offset) || offset < 0 || (note !== undefined && (typeof note!=='string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\.md$/.test(note)))) throw Error('Invalid board request');
  const board = join(config.workspace,'projects',project,'board');
  if (!isAbsolute(config.workspace) || realpathSync(board) !== board) throw Error('Invalid board');
  const cards = join(board,'cards'), notes = join(board,'notes');
  if (realpathSync(cards) !== cards) throw Error('Invalid cards');
  const candidates = readdirSync(cards).filter(name => name === card+'.md' || name.startsWith(card+'-') && name.endsWith('.md'));
  if (candidates.length !== 1) throw Error('Card unavailable');
  const contents = read(join(cards,candidates[0]));
  let result = contents;
  if (note !== undefined) {
    if (realpathSync(notes) !== notes) throw Error('Invalid notes');
    const escaped = note.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    if (!new RegExp('(?:\\.\\./notes/|notes/)'+escaped+'(?:[)#\\s]|$)').test(contents)) throw Error('Note not linked');
    result = read(join(notes,note));
  }
  guard();
  if (offset>result.length) throw Error('Offset outside document');
  let end = Math.min(result.length,offset+6000);
  if (end<result.length && /[\uD800-\uDBFF]/.test(result[end-1])) end--;
  return { project, card, note, offset, text:result.slice(offset,end), nextOffset:end < result.length ? end : null };
}
