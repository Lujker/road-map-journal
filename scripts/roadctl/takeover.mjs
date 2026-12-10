import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const fileOf = (board) => path.join(board.dir, 'takeover.json');
const read = (board) => {
  try {
    const raw = fs.readFileSync(fileOf(board), 'utf8');
    const value = JSON.parse(raw);
    if (value?.version !== 1 || !['requested', 'cancelled'].includes(value.state) || typeof value.to !== 'string' || typeof value.by !== 'string') throw new Error('invalid request');
    return { value, raw, hash: crypto.createHash('sha256').update(raw).digest('hex') };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error('takeover request cannot be read');
  }
};
export const takeoverPending = (board) => {
  try { return read(board)?.value.state === 'requested'; } catch { return true; }
};
const name = (s) => typeof s === 'string' && /^[A-Za-z0-9@._-]{1,100}$/.test(s);

export default {
  name: 'takeover',
  hooks: { 'start-admit': ({ board }) => takeoverPending(board) ? { admit: false, reason: 'project takeover requested' } : {} },
  commands: {
    takeover: {
      group: 'Record', effect: 'write', hidden: true,
      summary: 'request or cancel a project takeover',
      purpose: 'A request blocks new development but does not confirm that an active writer has stopped. Use the current hash to cancel or change its recipient.',
      usage: ['roadctl takeover show --board DIR', 'roadctl takeover request --to AGENT --by NAME --board DIR', 'roadctl takeover change --to AGENT --by NAME --hash HASH --board DIR', 'roadctl takeover cancel --by NAME --hash HASH --board DIR'],
      flags: [['--to AGENT', 'receiving session'], ['--by NAME', 'requester'], ['--hash HASH', 'hash from takeover show']],
      examples: ['roadctl takeover show --board ./board'],
      changes: 'Writes takeover.json in the board; publishes that file when possible.',
      exits: '0 success; 1 pending locally or refused; 2 invalid input',
      run({ args, flags, api, out }) {
        const op = args[1];
        if (args.length !== 2 || !['show', 'request', 'change', 'cancel'].includes(op) || (op !== 'show' && !name(flags.by)) || (['request', 'change'].includes(op) && !name(flags.to)) || (['change', 'cancel'].includes(op) && !/^[a-f0-9]{64}$/.test(flags.hash ?? ''))) throw new Error('usage: roadctl takeover show | request --to AGENT --by NAME | change --to AGENT --by NAME --hash HASH | cancel --by NAME --hash HASH');
        const dir = api.findBoard(process.cwd(), typeof flags.board === 'string' ? flags.board : undefined);
        if (!dir) throw new Error('no board found');
        const board = api.loadBoard(dir);
        return api.withRepoLock(board, () => {
          const pulled = api.pullBoard(board);
          if (!['pulled', 'up-to-date', 'offline', 'no-git', 'no-remote'].includes(pulled.status)) throw new Error(pulled.message);
          const current = api.loadBoard(dir), file = fileOf(current), previous = read(current);
          if (op === 'show') { out(JSON.stringify(previous ? { ...previous.value, hash: previous.hash, sync: pulled.status } : { state: 'none', sync: pulled.status })); return 0; }
          if (['change', 'cancel'].includes(op) && !['pulled', 'up-to-date'].includes(pulled.status)) { out('cannot verify the latest request; no change'); return 1; }
          if (op === 'request' && previous?.value.state === 'requested') { out(previous.value.to === flags.to && previous.value.by === flags.by ? 'takeover already requested; no change' : 'another takeover is pending; no change'); return previous.value.to === flags.to && previous.value.by === flags.by && ['pulled', 'up-to-date'].includes(pulled.status) ? 0 : 1; }
          if (['change', 'cancel'].includes(op) && (previous?.value.state !== 'requested' || previous.hash !== flags.hash || previous.value.by !== flags.by)) { out('request changed or requester differs; no change'); return 1; }
          const prepared = api.ownerUpdateContext(current, file);
          const value = { version: 1, state: op === 'cancel' ? 'cancelled' : 'requested', to: op === 'cancel' ? previous.value.to : flags.to, by: flags.by, at: new Date(api.nowMs()).toISOString(), nonce: crypto.randomBytes(16).toString('hex') };
          fs.writeFileSync(file, JSON.stringify(value) + '\n');
          const published = api.publishOwnerUpdate(prepared, `${op} takeover`, flags.to ?? flags.by);
          if (op === 'cancel' && published !== 'published' && previous) fs.writeFileSync(file, previous.raw);
          out(`takeover ${op}: ${published}; active writers have not yet stopped`);
          return published === 'published' ? 0 : 1;
        });
      },
    },
  },
};
