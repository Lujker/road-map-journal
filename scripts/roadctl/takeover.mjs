import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { hostName, readRuns } from './run-store.mjs';

const fileOf = (board) => path.join(board.dir, 'takeover.json');
const read = (board) => {
  try {
    const raw = fs.readFileSync(fileOf(board), 'utf8');
    const value = JSON.parse(raw);
    if (value?.version !== 1 || !['requested', 'cancelled', 'accepted', 'returned'].includes(value.state) || typeof value.to !== 'string' || typeof value.by !== 'string') throw new Error('invalid request');
    return { value, raw, hash: crypto.createHash('sha256').update(raw).digest('hex') };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error('takeover request cannot be read');
  }
};
export const takeoverPending = (board) => {
  try {
    const request = read(board);
    if (['requested', 'accepted'].includes(request?.value.state)) return true;
    if (!['returned', 'cancelled'].includes(request?.value.state)) return false;
    const root = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: board.dir, encoding: 'utf8' });
    if (root.status !== 0) return true;
    const rel = path.relative(root.stdout.trim(), fileOf(board)).split(path.sep).join('/');
    const remote = spawnSync('git', ['show', `@{u}:${rel}`], { cwd: board.dir, encoding: 'utf8' });
    return remote.status !== 0 || remote.stdout !== request.raw;
  } catch { return true; }
};
const digestFile = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const proofPath = (env, api, run) => {
  if (!/^[A-Za-z0-9._-]+$/.test(run ?? '')) throw new Error('invalid run id');
  return path.join(path.dirname(api.tickLedgerPath(env)), `takeover-stop-${run}.json`);
};
function publishStop(board, previous, proof, api) {
  const request = previous?.value, cp = request?.checkpoints?.[proof.card] ?? request?.checkpoint;
  const card = cp && board.cards.find((c) => c.header.id === cp.card), claim = card && api.delegationInfo(card).claim;
  if (request?.state !== 'requested' || !cp || proof.run !== cp.run || proof.nonce !== request.nonce || proof.claim_at !== cp.claim_at || proof.workdir !== cp.workdir || !claim || claim.agent !== cp.agent || claim.at !== cp.claim_at || claim.workdir !== cp.workdir || digestFile(cp.file) !== proof.digest) return 'assignment or result changed; no proof published';
  const existing = request.stop_proofs?.[cp.card] ?? (request.checkpoint?.card === cp.card ? request.stop_proof : null);
  if (existing?.run === proof.run && existing?.digest === proof.digest && existing?.nonce === proof.nonce) return 'published';
  const prepared = api.ownerUpdateContext(board, fileOf(board));
  fs.writeFileSync(fileOf(board), JSON.stringify({ ...request, ...(request.checkpoint?.card === cp.card ? { stop_proof: proof } : {}), stop_proofs: { ...request.stop_proofs, [cp.card]: proof } }) + '\n');
  return api.publishOwnerUpdate(prepared, 'confirm takeover stop', cp.card);
}
export function recordTakeoverStop(board, run, env, api) {
  const snapshot = read(board), local = snapshot?.value, cp = Object.values(local?.checkpoints ?? {}).find((c) => c.run === run) ?? local?.checkpoint;
  if (local?.state !== 'requested' || cp?.run !== run || cp.host !== hostName(env)) return;
  const proof = { card: cp.card, run, nonce: local.nonce, request_hash: snapshot.hash, claim_at: cp.claim_at, workdir: cp.workdir, digest: digestFile(cp.file) };
  fs.writeFileSync(proofPath(env, api, run), JSON.stringify(proof), { flag: 'wx', mode: 0o600 });
  return api.withRepoLock(board, () => {
    const pulled = api.pullBoard(board);
    if (!['pulled', 'up-to-date'].includes(pulled.status) || pulled.ahead > 0) throw new Error('stop proof saved locally; reconcile after reconnect');
    const current = api.loadBoard(board.dir);
    const published = publishStop(current, read(current), proof, api);
    if (published !== 'published') throw new Error(`stop proof ${published}`);
  });
}
const name = (s) => typeof s === 'string' && /^[A-Za-z0-9@._-]{1,100}$/.test(s);

export default {
  name: 'takeover',
  hooks: { 'start-admit': ({ board }) => takeoverPending(board) ? { admit: false, reason: 'project takeover requested' } : {} },
  commands: {
    takeover: {
      group: 'Record', effect: 'write', hidden: true,
      summary: 'request or cancel a project takeover',
      purpose: 'A request blocks new development but does not confirm that an active writer has stopped. Use the current hash to cancel or change its recipient.',
      usage: ['roadctl takeover show --board DIR', 'roadctl takeover request --to AGENT --by NAME --board DIR', 'roadctl takeover change --to AGENT --by NAME --hash HASH --board DIR', 'roadctl takeover cancel --by NAME --hash HASH --board DIR', 'roadctl takeover checkpoint --card ID --as AGENT --hash HASH --file FILE --did TEXT --not-checked TEXT --note TEXT', 'roadctl takeover reconcile --as AGENT --hash HASH', 'roadctl takeover accept --as AGENT --hash HASH', 'roadctl takeover return (--card ID | --stage) --as AGENT --hash HASH'],
      flags: [['--to AGENT', 'receiving session'], ['--by NAME', 'requester'], ['--hash HASH', 'hash from takeover show'], ['--card ID', 'claimed card'], ['--stage', 'return the stage rather than one card'], ['--as AGENT', 'writer or receiving session'], ['--file FILE', 'result file in the claimed workdir'], ['--did TEXT', 'completed work'], ['--not-checked TEXT', 'checks and their state'], ['--note TEXT', 'unfinished operations']],
      examples: ['roadctl takeover show --board ./board'],
      changes: 'Writes takeover.json in the board; publishes that file when possible.',
      exits: '0 success; 1 pending locally or refused; 2 invalid input',
      run({ args, flags, api, out }) {
        const op = args[1];
        if (args.length !== 2 || !['show', 'request', 'change', 'cancel', 'checkpoint', 'accept', 'return', 'reconcile'].includes(op) || (['request', 'change', 'cancel'].includes(op) && !name(flags.by)) || (['checkpoint', 'accept', 'return', 'reconcile'].includes(op) && !name(flags.as)) || (['request', 'change'].includes(op) && !name(flags.to)) || (['change', 'cancel', 'checkpoint', 'accept', 'return', 'reconcile'].includes(op) && !/^[a-f0-9]{64}$/.test(flags.hash ?? '')) || (op === 'return' && !((typeof flags.card === 'string') !== (flags.stage === true)))) throw new Error('usage: roadctl takeover show | request | change | cancel | checkpoint | accept | return | reconcile');
        const dir = api.findBoard(process.cwd(), typeof flags.board === 'string' ? flags.board : undefined);
        if (!dir) throw new Error('no board found');
        const board = api.loadBoard(dir);
        if (op !== 'show' && (api.boardRequires(board.config) || (api.compareVersions(board.config.requires, '0.20.0') ?? -1) < 0)) throw new Error('takeover requires a board with requires 0.20.0 or newer; update every client first');
        return api.withRepoLock(board, () => {
          const pulled = api.pullBoard(board);
          if (!['pulled', 'up-to-date', 'offline', 'no-git', 'no-remote'].includes(pulled.status)) throw new Error(pulled.message);
          const current = api.loadBoard(dir), file = fileOf(current), previous = read(current);
          if (op === 'show') { out(JSON.stringify(previous ? { ...previous.value, hash: previous.hash, sync: pulled.status, ahead: pulled.ahead ?? null } : { state: 'none', sync: pulled.status, ahead: pulled.ahead ?? null })); return 0; }
          if (['change', 'cancel', 'checkpoint', 'accept', 'return', 'reconcile'].includes(op) && !['pulled', 'up-to-date'].includes(pulled.status)) { out('cannot verify the latest request; no change'); return 1; }
          if (op === 'request' && previous?.value.state === 'requested') {
            if (previous.value.to !== flags.to || previous.value.by !== flags.by) { out('another takeover is pending; no change'); return 1; }
            if (!['pulled', 'up-to-date'].includes(pulled.status)) { out('takeover remains local; reconnect to publish'); return 1; }
            const result = pulled.ahead > 0 ? api.publishPendingOwnerUpdate(api.ownerUpdateContext(current, file)) : 'published';
            out(`takeover request: ${result}`); return result === 'published' ? 0 : 1;
          }
          if (op === 'request' && previous?.value.state === 'accepted') { out('takeover is already accepted; return it before requesting another'); return 1; }
          const last = previous?.value.last;
          if (['change', 'cancel'].includes(op) && last?.op === op && last.hash === flags.hash && last.by === flags.by && (op !== 'change' || last.to === flags.to)) {
            const result = pulled.ahead > 0 ? api.publishPendingOwnerUpdate(api.ownerUpdateContext(current, file)) : 'published';
            out(`takeover ${op}: ${result}`); return result === 'published' ? 0 : 1;
          }
          if (['change', 'cancel'].includes(op) && (previous?.value.state !== 'requested' || previous.hash !== flags.hash || previous.value.by !== flags.by)) { out('request changed or requester differs; no change'); return 1; }
          if (op === 'accept' && previous?.value.state === 'accepted' && previous.value.last_accept?.hash === flags.hash && previous.value.last_accept.as === flags.as) {
            const result = pulled.ahead > 0 ? api.publishPendingOwnerUpdate(api.ownerUpdateContext(current, file)) : 'published';
            out(`takeover accept: ${result}`); return result === 'published' ? 0 : 1;
          }
          if (['checkpoint', 'accept'].includes(op) && (previous?.value.state !== 'requested' || previous.hash !== flags.hash)) { out('request changed; no change'); return 1; }
          if (op === 'reconcile') {
            const cp = flags.card ? previous?.value.checkpoints?.[flags.card] : previous?.value.checkpoint;
            if (previous?.value.state !== 'requested' || !cp || cp.agent !== flags.as || cp.host !== hostName(process.env)) { out('request or writer changed; no proof published'); return 1; }
            let proof;
            try { proof = JSON.parse(fs.readFileSync(proofPath(process.env, api, cp.run), 'utf8')); } catch { out('no local stop proof'); return 1; }
            const existing = previous.value.stop_proofs?.[cp.card];
            if (previous.hash !== flags.hash && !(proof.request_hash === flags.hash && existing?.run === proof.run && existing?.nonce === proof.nonce && existing?.digest === proof.digest)) { out('request changed; no proof published'); return 1; }
            if (pulled.ahead > 0 && (previous.value.stop_proofs?.[cp.card]?.run !== proof.run || previous.value.stop_proofs?.[cp.card]?.digest !== proof.digest)) { out('unrelated local commits prevent proof publication'); return 1; }
            let result = publishStop(current, previous, proof, api);
            if (result === 'published' && pulled.ahead > 0) result = api.publishPendingOwnerUpdate(api.ownerUpdateContext(current, file));
            out(`takeover reconcile: ${result}`); return result === 'published' ? 0 : 1;
          }
          if (op === 'return') {
            const lastReturn = previous?.value.last_return;
            if (lastReturn?.hash === flags.hash && lastReturn.as === flags.as && lastReturn.card === (flags.card ?? null) && Array.isArray(lastReturn.ids)) {
              const published = pulled.ahead > 0 ? api.retryTakeoverReturn(current, lastReturn.ids) : 'published';
              out(`takeover return: ${published}`); return published === 'published' ? 0 : 1;
            }
            if (previous?.value.state !== 'accepted' || previous.hash !== flags.hash || previous.value.to !== flags.as) { out('accepted assignment changed or recipient differs; no change'); return 1; }
            const checkpoints = previous.value.checkpoints ?? { [previous.value.checkpoint.card]: previous.value.checkpoint };
            const returned = previous.value.returned_cards ?? (previous.value.returned_card ? [previous.value.returned_card] : []);
            const ids = flags.card ? [flags.card] : Object.keys(checkpoints).filter((id) => !returned.includes(id));
            if (ids.some((id) => !checkpoints[id] || returned.includes(id))) { out('card is not pending return'); return 1; }
            const next = { ...previous.value, ...(flags.stage ? { state: 'returned' } : {}), returned_cards: [...returned, ...ids], last_return: { hash: flags.hash, as: flags.as, card: flags.card ?? null, ids } };
            if (ids.length) {
              const published = api.returnTakeoverCard(current, previous.value, next, flags.as, ids);
              out(`takeover return: ${published}`); return published === 'published' ? 0 : 1;
            }
            const prepared = api.ownerUpdateContext(current, file);
            fs.writeFileSync(file, JSON.stringify(next) + '\n');
            const published = api.publishOwnerUpdate(prepared, 'return takeover', flags.card ?? 'stage');
            out(`takeover return: ${published}`); return published === 'published' ? 0 : 1;
          }
          if (op === 'checkpoint') {
            const card = current.cards.find((c) => c.header.id === flags.card);
            const claim = card && api.delegationInfo(card).claim;
            const runs = [...readRuns(process.env).values()].filter((r) => r.kind === 'task' && r.project === path.basename(current.project) && r.id === flags.card && r.agent === flags.as && r.source === 'supervisor' && r.outcome === 'started');
            const details = [flags.did?.join('; '), flags['not-checked'], flags.note];
            if (!claim || claim.agent !== flags.as || claim.workdir !== process.cwd() || runs.length !== 1 || typeof flags.file !== 'string' || details.some((v) => typeof v !== 'string' || !v.trim() || v.length > 350 || /[\x00-\x1f\x7f]/.test(v))) { out('checkpoint requires the claimed workdir, active supervisor and result details'); return 1; }
            const work = fs.realpathSync(claim.workdir), target = fs.realpathSync(flags.file);
            if (!target.startsWith(work + path.sep) || !fs.statSync(target).isFile()) { out('result must be a file in the claimed workdir'); return 1; }
            const prepared = api.ownerUpdateContext(current, file);
            const checkpoint = { card: flags.card, agent: flags.as, claim_at: claim.at, workdir: claim.workdir, run: runs[0].run_id, host: hostName(process.env), file: target, did: flags.did.join('; '), checks: flags['not-checked'], in_flight: flags.note };
            const value = { ...previous.value, checkpoint: previous.value.checkpoint ?? checkpoint, checkpoints: { ...previous.value.checkpoints, [flags.card]: checkpoint } };
            fs.writeFileSync(file, JSON.stringify(value) + '\n');
            const published = api.publishOwnerUpdate(prepared, 'checkpoint takeover', flags.card);
            out(`takeover checkpoint: ${published}`); return published === 'published' ? 0 : 1;
          }
          if (op === 'accept') {
            const cp = previous.value.checkpoint, card = cp && current.cards.find((c) => c.header.id === cp.card), claim = card && api.delegationInfo(card).claim;
            const proof = previous.value.stop_proof;
            if (previous.value.to !== flags.as || !cp || !claim || claim.agent !== cp.agent || claim.at !== cp.claim_at || claim.workdir !== cp.workdir || proof?.run !== cp.run || proof.nonce !== previous.value.nonce) { out('writer has not confirmed stopping or assignment changed'); return 1; }
            const checkpoints = previous.value.checkpoints ?? { [cp.card]: cp };
            for (const [id, item] of Object.entries(checkpoints)) {
              if (id === cp.card) continue;
              const other = current.cards.find((c) => c.header.id === id), info = other && api.delegationInfo(other), itemProof = previous.value.stop_proofs?.[id];
              if (!item || info?.delegate?.state !== 'claimed' || !itemProof || info.claim?.agent !== item.agent || info.claim?.at !== item.claim_at || info.claim?.workdir !== item.workdir || itemProof.run !== item.run || itemProof.nonce !== previous.value.nonce) { out('another claimed writer has not confirmed stopping'); return 1; }
              try { if (digestFile(item.file) !== itemProof.digest) throw new Error(); } catch { out('another final result is unavailable or changed'); return 1; }
            }
            for (const other of current.cards) {
              const info = api.delegationInfo(other);
              if (info.delegate?.state !== 'claimed' || other.header.id === cp.card) continue;
              if (!checkpoints[other.header.id]) { out('another claimed writer has not confirmed stopping'); return 1; }
            }
            try { if (digestFile(cp.file) !== proof.digest) throw new Error(); } catch { out('the final result is unavailable or changed'); return 1; }
            const prepared = api.ownerUpdateContext(current, file);
            fs.writeFileSync(file, JSON.stringify({ ...previous.value, state: 'accepted', result_digest: proof.digest, last_accept: { hash: flags.hash, as: flags.as } }) + '\n');
            const published = api.publishOwnerUpdate(prepared, 'accept takeover', cp.card);
            out(`takeover accept: ${published}`); return published === 'published' ? 0 : 1;
          }
          const prepared = api.ownerUpdateContext(current, file);
          const value = { version: 1, state: op === 'cancel' ? 'cancelled' : 'requested', to: op === 'cancel' ? previous.value.to : flags.to, by: flags.by, at: new Date(api.nowMs()).toISOString(), nonce: crypto.randomBytes(16).toString('hex'), ...(['change', 'cancel'].includes(op) ? { last: { op, hash: flags.hash, by: flags.by, ...(op === 'change' ? { to: flags.to } : {}) } } : {}) };
          if (op === 'change' && previous.value.checkpoint) {
            const checkpoints = previous.value.checkpoints ?? { [previous.value.checkpoint.card]: previous.value.checkpoint };
            const proofs = previous.value.stop_proofs ?? { [previous.value.checkpoint.card]: previous.value.stop_proof };
            const confirmed = Object.entries(checkpoints).filter(([id, cp]) => {
              const info = current.cards.find((c) => c.header.id === id), claim = info && api.delegationInfo(info).claim, proof = proofs[id];
              if (!claim || claim.agent !== cp.agent || claim.at !== cp.claim_at || claim.workdir !== cp.workdir || proof?.run !== cp.run || proof.nonce !== previous.value.nonce || proof.claim_at !== cp.claim_at || proof.workdir !== cp.workdir) return false;
              try { return digestFile(cp.file) === proof.digest; } catch { return false; }
            });
            if (confirmed.length) {
              value.checkpoints = Object.fromEntries(confirmed);
              value.checkpoint = value.checkpoints[previous.value.checkpoint.card] ?? confirmed[0][1];
              value.stop_proofs = Object.fromEntries(confirmed.map(([id]) => [id, { ...proofs[id], nonce: value.nonce }]));
              value.stop_proof = value.stop_proofs[value.checkpoint.card];
            }
          }
          fs.writeFileSync(file, JSON.stringify(value) + '\n');
          const published = api.publishOwnerUpdate(prepared, `${op} takeover`, flags.to ?? flags.by);
          out(`takeover ${op}: ${published}; active writers have not yet stopped`);
          return published === 'published' ? 0 : 1;
        });
      },
    },
  },
};
