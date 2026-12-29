import { constants as C, closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { open, opendir, realpath, statfs } from 'node:fs/promises';
import { sensitive } from './checkout.mjs';

export const fileActions=['storageStatus','fileList','fileRead','fileCreate','fileCopy'];
const verifiable=name=>typeof name==='string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]{0,100}\.(?:txt|md|csv|json|zip)$/iu.test(name) &&
  !/^(?:con|nul|prn|aux|com\d|lpt\d)[ .]|credentials|secrets?|password|tokens?|private[-_]key/i.test(name);

const valid=name=>verifiable(name) && /\.(?:txt|md)$/iu.test(name);

// Pin the directory descriptor. Never traverse user-provided subdirectories or follow links.
async function within(roots,target,list,fn) {
  const [key,name,...rest]=target.split('/');
  if (!['windows','linux'].includes(key) || rest.length || (list?name!==undefined:!valid(name))) throw Error();
  const root=roots?.[key];
  if (!root || root==='/' || await realpath(root)!==root) throw Error();
  const dir=await open(root,C.O_RDONLY|C.O_DIRECTORY|C.O_NOFOLLOW);
  const base='/proc/self/fd/'+dir.fd;
  try {
    if (await realpath(base)!==root) throw Error();
    return await fn(list?base:base+'/'+name);
  } finally { await dir.close(); }
}

function checkText(text) {
  if (typeof text!=='string' || Buffer.byteLength(text)>16384 || text.includes('\0') || sensitive.test(text)) throw Error();
  return text;
}

export async function exchange(action,{target,destination,content},roots,signal) {
  signal?.throwIfAborted();
  if (action==='storageStatus') return within(roots,target,true,async path=>{
    const disk=await statfs(path);
    return {folder:target,freeMiB:Math.floor(disk.bavail*disk.bsize/1048576),totalMiB:Math.floor(disk.blocks*disk.bsize/1048576)};
  });
  if (action==='fileList') return within(roots,target,true,async path=>{
    const names=[];
    let scanned=0;
    for await (const entry of await opendir(path)) {
      if (++scanned>256 || names.length>=60) return {names,truncated:true};
      if (entry.isFile() && valid(entry.name)) names.push(entry.name);
    }
    return {names,truncated:false};
  });
  if (action==='fileRead' || action==='fileCopy') {
    content=await within(roots,target,false,async path=>{
      const file=await open(path,C.O_RDONLY|C.O_NOFOLLOW|C.O_NONBLOCK);
      try {
        const stat=await file.stat();
        if (!stat.isFile() || stat.nlink!==1 || stat.size>16384) throw Error();
        const data=Buffer.alloc(16385);
        const {bytesRead}=await file.read(data);
        if (bytesRead!==stat.size) throw Error();
        return checkText(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data.subarray(0,bytesRead)));
      } finally {await file.close();}
    });
    if (action==='fileRead') return {untrustedText:content};
    target=destination;
  } else if (action!=='fileCreate') throw Error();
  checkText(content);
  return within(roots,target,false,async path=>{
    signal?.throwIfAborted();
    const file=await open(path,C.O_CREAT|C.O_EXCL|C.O_WRONLY|C.O_NOFOLLOW,0o600);
    try { await file.writeFile(content); } finally { await file.close(); }
    return {created:target,bytes:Buffer.byteLength(content)};
  });
}

// Verification has no path traversal or general read interface. Only observe
// a named file inside the directory of an already authorized operation.
export function fileSnapshot(root, name) {
  if (!root || root==='/' || typeof name!=='string' || !verifiable(name)) return;
  let dir,fd;
  try {
    dir=openSync(root,C.O_RDONLY|C.O_DIRECTORY|C.O_NOFOLLOW);
    const base='/proc/self/fd/'+dir;
    if (realpathSync(base)!==root) return;
    try { fd=openSync(base+'/'+name,C.O_RDONLY|C.O_NOFOLLOW|C.O_NONBLOCK); }
    catch (e) { return e.code==='ENOENT'?null:undefined; }
    const before=fstatSync(fd,{bigint:true});
    if (!before.isFile() || before.nlink!==1n || before.size>1048576n) return;
    const data=Buffer.alloc(Number(before.size)+1);
    const size=readSync(fd,data,0,data.length,0);
    const after=fstatSync(fd,{bigint:true});
    if (BigInt(size)!==before.size || before.ctimeNs!==after.ctimeNs || after.nlink!==1n) return;
    const bytes=data.subarray(0,size);
    const hash=createHash('sha256').update(bytes).digest('hex');
    if (/\.zip$/iu.test(name)) return {hash,bytes};
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    if (!sensitive.test(text) && !text.includes('\0')) return {hash,text};
  } catch { /* Missing access, truncated or unsafe is never a proof. */ }
  finally { if (fd!==undefined) closeSync(fd); if (dir!==undefined) closeSync(dir); }
}

export function readableResult(name,file) {
  if (file.bytes) return readableArchive(file.bytes);
  if (!file.text?.trim()) return false;
  if (/\.json$/iu.test(name)) {
    try { JSON.parse(file.text); } catch { return false; }
  }
  return true;
}

// Read the directory and verify CRCs without extracting paths or executing
// anything from the archive. Bound the total uncompressed work independently.
function readableArchive(bytes) {
  try {
    execFileSync('/usr/bin/python3',['-I','-S','-c',[
      'import io,sys,zipfile',
      'with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:',
      ' files=z.infolist()',
      ' if len(files)>256 or not any(not f.is_dir() for f in files): sys.exit(1)',
      ' if sum(f.file_size for f in files)>8388608: sys.exit(1)',
      ' if any(f.flag_bits&1 or f.compress_type not in (0,8) for f in files): sys.exit(1)',
      ' if z.testzip() is not None: sys.exit(1)'
    ].join('\n')],{input:bytes,env:{},stdio:['pipe','ignore','ignore'],timeout:1500,killSignal:'SIGKILL'});
    return true;
  } catch { return false; }
}
