// One local acknowledgement template. Only the scoped Hub reader is reachable.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { allows, validateBehavior } from '../examples/observe/rmj.mjs';
import { readerConfig } from './atlas-onboarding.mjs';
import { parseHours, withinHours } from './roadctl.mjs';
import { acquireLock, stateDir } from './roadctl/state.mjs';

const directory = join(homedir(), '.config/road-map-journal/atlas');
const file = join(stateDir(), 'atlas-draft.json');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const position = n => Number.isInteger(n) && n >= 0 && n < 2 ** 31;

// Re-read the same window before a human reviews a draft. Keep no conversation text.
const digest = page => createHash('sha256').update(JSON.stringify([page.source, page.events])).digest('hex');

function readPage(target, cursor) {
  const saved = json(join(directory, 'hub-reader.json'));
  const client = readerConfig(new URL(saved.env.SOCIAL_MCP_URL).port || '80');
  if (!isDeepStrictEqual(saved, client) || !/^telegram(?:_[a-zA-Z0-9_]+)?$/.test(target))
    throw Error('Invalid reader');
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'call',
    arguments: { id: 'tool:' + target + '-chat_events', arguments: { after_id: cursor, limit: 50 } } } });
  const result = JSON.parse(execFileSync(client.command, client.args, {
    env: { ...client.env, HOME: homedir(), SOCIAL_BRIDGE_DRAIN_MS: '10000' },
    input: input + '\n', timeout: 12000, stdio: ['pipe', 'pipe', 'ignore'],
  })).result;
  const page = JSON.parse(result.content[0].text);
  const { source, events, last_outgoing_id: outgoing, next_after_id: next } = page;
  if (result.isError || page.version !== 1 || !/^[a-f0-9]{64}$/.test(source) ||
      page.after_id !== (cursor ?? null) || !position(next) || next < (cursor ?? 0) ||
      !Array.isArray(events) || events.length > 50 ||
      (outgoing !== null && (!position(outgoing) || outgoing <= (cursor ?? 0) || outgoing > next)))
    throw Error('Invalid page');
  let last = cursor ?? 0;
  for (const event of events) {
    const id = Number(event.id);
    if (!position(id) || String(id) !== event.id || id <= last || id > next ||
        !Number.isInteger(event.time) || typeof event.text !== 'string') throw Error('Invalid event');
    last = id;
  }
  if (Math.max(last, outgoing ?? 0) !== next) throw Error('Invalid cursor');
  return page;
}

async function run([action, target, ...rest], template) {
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
    const page = readPage(state.target);
    if (!bind && page.source !== state.source) throw Error('Binding changed');
    Object.assign(state, { source: page.source, cursor: page.next_after_id, paused: false });
    result = 'ready';
  } else if (action === 'check' || verify) {
    if (verify && (String(state.lastDraftId) !== target || !state.proof || !position(state.proof.after)))
      return { status: 'stale' };
    if (state.paused) return { status: 'paused' };
    const config = json(join(directory, 'local.json'));
    const { workHours } = validateBehavior(config.behavior, parseHours);
    const now = Date.now();
    if (!await allows(config, 'notice', now, { parseHours, withinHours }) ||
        !withinHours(workHours, now, { overnight: true })) return { status: 'deferred' };
    const page = readPage(state.target, verify ? state.proof.after : state.cursor);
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
  const args = process.argv.slice(2);
  if (args[0] === 'bind' && process.stdin.isTTY) throw Error('Provide template via stdin');
  const template = args[0] === 'bind' ? readFileSync(0, 'utf8').trim() : undefined;
  const lock = acquireLock(file + '.lock', { strict: true, staleMs: 60000, waitMs: 2000 });
  if (!lock.ok) throw Error('Busy');
  try { console.log(JSON.stringify(await run(args, template))); }
  finally { lock.release(); }
} catch {
  console.error('Check the draft binding, Atlas profile and scoped reader. Use bind TELEGRAM_CONNECTOR < template, check, verify ID, status, pause or resume.');
  process.exitCode = 1;
}
