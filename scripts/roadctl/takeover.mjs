import fs from 'node:fs';
import path from 'node:path';

export const takeoverPending = (board) => {
  try { fs.statSync(path.join(board.dir, 'takeover.json')); return true; }
  catch (error) { return error.code !== 'ENOENT'; }
};

export default {
  name: 'takeover',
  hooks: { 'start-admit': ({ board }) => takeoverPending(board) ? { admit: false, reason: 'project takeover requested' } : {} },
  commands: {
    takeover: {
      group: 'Record', effect: 'write', hidden: true,
      summary: 'request a project takeover',
      purpose: 'Records a pending request on the board; a request is not an acknowledgement that active work has stopped.',
      usage: ['roadctl takeover request --to AGENT --by NAME --board DIR'],
      flags: [['--to AGENT', 'receiving session'], ['--by NAME', 'requester']],
      examples: ['roadctl takeover request --to owner --by owner --board ./board'],
      changes: 'Writes takeover.json in the board; publishes that file when possible.',
      exits: '0 requested; 1 pending locally or refused; 2 invalid input',
      run({ args, flags, api, out }) {
        if (args.length !== 2 || args[1] !== 'request' || !/^[A-Za-z0-9@._-]{1,100}$/.test(flags.to ?? '') || !/^[A-Za-z0-9@._-]{1,100}$/.test(flags.by ?? '')) throw new Error('usage: roadctl takeover request --to AGENT --by NAME --board DIR');
        const dir = api.findBoard(process.cwd(), typeof flags.board === 'string' ? flags.board : undefined);
        if (!dir) throw new Error('no board found');
        const board = api.loadBoard(dir);
        return api.withRepoLock(board, () => {
          const pulled = api.pullBoard(board);
          if (!['pulled', 'up-to-date', 'offline', 'no-git', 'no-remote'].includes(pulled.status)) throw new Error(pulled.message);
          const current = api.loadBoard(dir), file = path.join(dir, 'takeover.json');
          if (takeoverPending(current)) { out('takeover already pending; no change'); return 1; }
          const prepared = api.ownerUpdateContext(current, file);
          fs.writeFileSync(file, JSON.stringify({ version: 1, state: 'requested', to: flags.to, by: flags.by, at: new Date(api.nowMs()).toISOString() }) + '\n', { flag: 'wx' });
          const published = api.publishOwnerUpdate(prepared, 'request takeover', flags.to);
          out(`takeover requested: ${published}; active writers have not yet stopped`);
          return published === 'published' ? 0 : 1;
        });
      },
    },
  },
};
