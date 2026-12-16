#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const text = (value, max) => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= max && !/[\r\n\x00-\x1f\x7f]/.test(value);
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const digest = value => createHash('sha256').update(value).digest('hex');

function location(board) {
  const dir = resolve(board);
  if (realpathSync(dir) !== dir || !lstatSync(join(dir, 'config.json')).isFile()) throw Error('Invalid board');
  if (JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).board_version !== 1 || !lstatSync(join(dir, 'cards')).isDirectory())
    throw Error('Expected an RMJ board');
  const notes = join(dir, 'notes');
  if (lstatSync(notes, { throwIfNoEntry: false }) && realpathSync(notes) !== notes) throw Error('Invalid notes directory');
  return join(notes, 'project-decisions.json');
}
function read(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return '[]\n';
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Invalid decisions file');
  return readFileSync(file, 'utf8');
}
function validateRows(rows) {
  if (!Array.isArray(rows)) throw Error('Invalid decisions file');
  const latest = new Map();
  for (const row of rows) latest.set(row?.id, validate(row, latest));
  return latest;
}
function validate(request, latest) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw Error('Invalid input');
  const { action, id, decision, source, date: when } = request;
  const keys = action === 'revoke' ? ['action', 'id', 'source', 'date'] : ['action', 'id', 'decision', 'source', 'date'];
  if (!['add', 'replace', 'revoke'].includes(action) || Object.keys(request).length !== keys.length || keys.some(k => !Object.hasOwn(request, k)) ||
      typeof id !== 'string' || !idPattern.test(id) || !text(source, 300) || !date(when) || (action !== 'revoke' && !text(decision, 500))) throw Error('Invalid request');
  const last = latest.get(id);
  if ((action === 'add' && last) || (action !== 'add' && (!last || last.action === 'revoke'))) throw Error('Invalid decision state');
  return action === 'revoke' ? { id, action, source, date: when } : { id, action, decision, source, date: when };
}
function plan(raw, request) {
  const rows = JSON.parse(raw);
  const latest = validateRows(rows);
  rows.push(validate(request, latest));
  return rows;
}
export function execute(board, command, request, expected) {
  const file = location(board);
  if (command === 'list' || command === 'history') {
    const raw = read(file);
    const rows = JSON.parse(raw);
    const latest = validateRows(rows);
    if (command === 'history') {
      if (!idPattern.test(request ?? '')) throw Error('Invalid id');
      return rows.filter(row => row.id === request);
    }
    return [...latest.values()].filter(row => row.action !== 'revoke');
  }
  if (command === 'preview') {
    const raw = read(file);
    const rows = plan(raw, request);
    return { base: digest(file + '\n' + raw + JSON.stringify(request)), change: rows.at(-1), previous: rows.slice(0, -1).filter(row => row.id === request.id).at(-1) ?? null };
  }
  if (command !== 'apply' || !/^[a-f0-9]{64}$/.test(expected ?? '')) throw Error('Invalid command');
  if (digest(file + '\n' + read(file) + JSON.stringify(request)) !== expected) throw Error('Stale preview');
  mkdirSync(join(resolve(board), 'notes'), { recursive: true, mode: 0o700 });
  const lock = file + '.lock';
  mkdirSync(lock);
  let temp;
  try {
    const raw = read(file);
    if (digest(file + '\n' + raw + JSON.stringify(request)) !== expected) throw Error('Stale preview');
    const rows = plan(raw, request);
    temp = file + '.' + randomUUID() + '.tmp';
    writeFileSync(temp, JSON.stringify(rows, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
    return rows.at(-1);
  } finally {
    if (temp) rmSync(temp, { force: true });
    rmSync(lock, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, board, arg] = process.argv.slice(2);
    if (!command || !board || process.argv.length > 5) throw Error('Usage: project-decisions.mjs list|history|preview|apply BOARD [ID|BASE]; preview/apply read JSON request from stdin');
    const request = command === 'preview' || command === 'apply' ? JSON.parse(readFileSync(0, 'utf8')) : arg;
    console.log(JSON.stringify(execute(board, command, request, command === 'apply' ? arg : undefined), null, 2));
  } catch (error) { console.error(error instanceof SyntaxError ? 'Invalid JSON input' : error.message); process.exitCode = 1; }
}
