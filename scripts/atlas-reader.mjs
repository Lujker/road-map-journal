// Shared, scoped Hub reader. Only the pinned local bridge can read a chat.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { allows, validateBehavior } from '../examples/observe/rmj.mjs';
import { readerConfig } from './atlas-onboarding.mjs';
import { parseHours, withinHours } from './roadctl.mjs';

const directory = join(homedir(), '.config/road-map-journal/atlas');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
export const position = n => Number.isInteger(n) && n >= 0 && n < 2 ** 31;

export async function readingAllowed(routine = false) {
  const config = json(join(directory, 'local.json'));
  const { workHours } = validateBehavior(config.behavior, parseHours);
  const now = Date.now();
  const clock = { parseHours, withinHours };
  return (!routine || await allows(config, 'routine', now, clock)) &&
    await allows(config, 'notice', now, clock) &&
    withinHours(workHours, now, { overnight: true });
}

function callReader(tool, args) {
  const saved = json(join(directory, 'hub-reader.json'));
  const client = readerConfig(new URL(saved.env.SOCIAL_MCP_URL).port || '80');
  if (!isDeepStrictEqual(saved, client))
    throw Error('Invalid reader');
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'call',
    arguments: { id: 'tool:' + tool, arguments: args } } });
  const result = JSON.parse(execFileSync(client.command, client.args, {
    env: { ...client.env, HOME: homedir(), SOCIAL_BRIDGE_DRAIN_MS: '10000' },
    input: input + '\n', timeout: 12000, stdio: ['pipe', 'pipe', 'ignore'],
  })).result;
  const page = JSON.parse(result.content[0].text);
  if (result.isError || page.version !== 1 || typeof page.source !== 'string' || !/^[a-f0-9]{64}$/.test(page.source) ||
      !Array.isArray(page.events) || page.events.length > 50) throw Error('Invalid reader response');
  return page;
}

export const maxId = value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) < 2n ** 63n;

export function readMaxWindow(target, id) {
  if (!/^max(?:_[a-zA-Z0-9_]+)?$/.test(target) || !maxId(id)) throw Error('Invalid MAX request');
  const page = callReader(target + '-reply_window', { message_id: id });
  if (page.original_outgoing_id !== id || page.complete !== false ||
      !Number.isSafeInteger(page.sent_ms) || page.sent_ms <= 0 || page.events.length >= 50)
    throw Error('Invalid MAX window');
  const seen = new Set([id]);
  for (const event of page.events) {
    if (!maxId(event.id) || seen.has(event.id) || typeof event.out !== 'boolean' ||
        !Number.isSafeInteger(event.time_ms) || event.time_ms < page.sent_ms ||
        (event.reply_to !== null && !maxId(event.reply_to)) ||
        (!event.out && event.reply_to === id && (typeof event.text !== 'string' || !event.text.trim())))
      throw Error('Invalid MAX event');
    seen.add(event.id);
  }
  return page;
}

export function readPage(target, cursor) {
  if (!/^telegram(?:_[a-zA-Z0-9_]+)?$/.test(target)) throw Error('Invalid reader');
  const page = callReader(target + '-chat_events', { after_id: cursor, limit: 50 });
  const { events, last_outgoing_id: outgoing, next_after_id: next } = page;
  if (page.after_id !== (cursor ?? null) || !position(next) || next < (cursor ?? 0) ||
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
