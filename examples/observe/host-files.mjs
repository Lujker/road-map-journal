import { constants as C } from 'node:fs';
import { open, opendir, realpath, statfs } from 'node:fs/promises';
import { sensitive } from './checkout.mjs';

export const fileActions=['storageStatus','fileList','fileRead','fileCreate','fileCopy'];
const valid=name=>typeof name==='string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]{0,100}\.(?:txt|md)$/iu.test(name) &&
  !/^(?:con|nul|prn|aux|com\d|lpt\d)[ .]|credentials|secrets?|password|tokens?|private[-_]key/i.test(name);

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
