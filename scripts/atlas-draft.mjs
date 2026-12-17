// One local acknowledgement template. Only the scoped Hub reader is reachable.
import { parseArgs } from 'node:util';
import { readerName } from './atlas-onboarding.mjs';
import { position, readingAllowed, readPage } from './atlas-reader.mjs';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireLock, stateDir } from './roadctl/state.mjs';

const json = path => JSON.parse(readFileSync(path, 'utf8'));

// Re-read the same window before a human reviews a draft. Keep no conversation text.
const digest = page => createHash('sha256').update(JSON.stringify([page.source, page.events])).digest('hex');

async function run([action, target, ...rest], template, file, name) {
  const bind = action === 'bind';
  const verify = action === 'verify';
  const needsArgument = bind || verify;
  if (rest.length || needsArgument !== (target !== undefined) || (bind ? existsSync(file) : !existsSync(file)))
    throw Error('Check binding');
  const state = bind ? { target, template } : json(file);
  if (!state.template || state.template.length > 500 || (!bind && (!position(state.cursor) ||
      typeof state.paused !== 'boolean' || typeof state.source !== 'string'))) throw Error('Invalid state');
  if (action === 'status') return { paused: state.paused, cursor: state.cursor, lastDraftId: state.lastDraftId };
  let result;
  if (action === 'pause') {
    state.paused = true;
    result = 'paused';
  } else if (bind || action === 'resume') {
    if (!bind && !state.paused) throw Error('Already running');
    // Explicit start and resume ignore history, including messages received during the pause.
    const page = readPage(state.target, undefined, name);
    if (!bind && page.source !== state.source) throw Error('Binding changed');
    Object.assign(state, { source: page.source, cursor: page.next_after_id, paused: false });
    result = 'ready';
  } else if (action === 'check' || verify) {
    if (verify && (String(state.lastDraftId) !== target || !state.proof || !position(state.proof.after)))
      return { status: 'stale' };
    if (state.paused) return { status: 'paused' };
    if (!await readingAllowed()) return { status: 'deferred' };
    const page = readPage(state.target, verify ? state.proof.after : state.cursor, name);
    if (page.source !== state.source) throw Error('Binding changed');
    if (verify) {
      if (page.last_outgoing_id === null && page.next_after_id === state.lastDraftId &&
          digest(page) === state.proof.hash) return { status: 'current', replyTo: state.lastDraftId };
      result = 'stale';
      state.paused = true;
    } else {
      if (page.next_after_id === state.cursor) return { status: 'idle' };
      // A full page may hide a later human reply. Require review before resuming.
      state.paused = page.last_outgoing_id !== null || page.events.length === 50;
      result = state.paused ? 'review' : 'draft';
      state.cursor = page.next_after_id;
      if (!state.paused) {
        state.lastDraftId = state.cursor;
        state.proof = { after: page.after_id, hash: digest(page) };
      }
    }
  } else throw Error('Unknown action');
  if (state.paused || result === 'ready') delete state.proof;
  const tmp = file + '.' + process.pid;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx', flush: true });
  renameSync(tmp, file);
  return result === 'draft' ? { status: result, replyTo: state.cursor, draft: state.template } : { status: result };
}

try {
  const { values, positionals: args } = parseArgs({ options: { 'reader-name': { type: 'string' } }, allowPositionals: true });
  const name = values['reader-name'];
  const file = join(stateDir(), name === undefined ? 'atlas-draft.json' : 'atlas-draft-' + readerName(name) + '.json');
  if (args[0] === 'bind' && process.stdin.isTTY) throw Error('Provide template via stdin');
  const template = args[0] === 'bind' ? readFileSync(0, 'utf8').trim() : undefined;
  const lock = acquireLock(file + '.lock', { strict: true, staleMs: 60000, waitMs: 2000 });
  if (!lock.ok) throw Error('Busy');
  try { console.log(JSON.stringify(await run(args, template, file, name))); }
  finally { lock.release(); }
} catch {
  console.error('Check the draft binding, Atlas profile and scoped reader. Use bind TELEGRAM_CONNECTOR < template, check, verify ID, status, pause or resume.');
  process.exitCode = 1;
}
