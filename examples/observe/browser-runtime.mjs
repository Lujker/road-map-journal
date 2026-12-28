import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, unlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

// The static preview and agent browser share one launcher. Chromium has no host network,
// user home, debugging port, persistent profile or process environment. Keep its sandbox on.
export async function launchChromium(chromium, chrome, mounts=[]) {
  const args = ['--die-with-parent','--unshare-all','--new-session','--clearenv','--setenv','HOME','/tmp',
    '--setenv','LANG','C.UTF-8','--proc','/proc','--dev','/dev','--tmpfs','/tmp',
    '--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64'];
  for (const dir of ['/usr/lib','/usr/lib64','/usr/share/fonts','/usr/share/fontconfig','/etc/fonts'])
    args.push('--ro-bind',dir,dir);
  for (const [source,target] of mounts) args.push('--ro-bind',source,target);
  args.push('--ro-bind',chrome,'/chrome','--chdir',mounts.length?'/work':'/tmp',
    '--','/chrome/chrome-headless-shell','--headless','--disable-gpu','--disable-background-networking',
    '--disable-dev-shm-usage','--remote-debugging-pipe','--hide-scrollbars','--no-first-run');
  return chromium.launch({executablePath:'/usr/bin/bwrap',args,env:{},timeout:10000,ignoreDefaultArgs:true});
}

const playwright='1.64.1', chrome='156.0.8078.4';
const base=()=>join(homedir(),'.local/share/atlas/browser',playwright+'-'+chrome);
const shell=dir=>join(dir,'chrome-headless-shell-linux64');
const supported=()=>process.platform==='linux' && process.arch==='x64' && process.getuid()!==0 && existsSync('/usr/bin/bwrap');
export function browserInstalled() {
  return supported() && existsSync(join(base(),'package/index.js')) && existsSync(join(shell(base()),'chrome-headless-shell'));
}

export function startBrowser(dir=base()) {
  const {chromium}=createRequire(import.meta.url)(join(dir,'package/index.js'));
  return launchChromium(chromium,shell(dir));
}

// No profile, connectivity check, npm lifecycle scripts or global browser cache.
export async function browserDoctor(dir=base()) {
  if (!supported()) return {ready:false,reason:'linux_x64_bubblewrap_required'};
  if (dir===base() && !browserInstalled()) return {ready:false,reason:'install_required'};
  let browser;
  try {
    browser=await startBrowser(dir);
    const page=await browser.newPage();
    await page.setContent('<button onclick="this.textContent=6*7">Test</button>');
    await page.getByRole('button').click({timeout:3000});
    if (await page.getByRole('button').innerText({timeout:3000})!=='42' || browser.version()!==chrome) throw Error();
    return {ready:true,playwright,chromium:chrome,profile:'temporary',network:'isolated'};
  } catch {
    return {ready:false,reason:'launch_failed'};
  } finally { await browser?.close().catch(()=>{}); }
}

const run=promisify(execFile);
export async function installBrowser() {
  if (browserInstalled() || !supported()) return browserDoctor();
  const slot=base(), parent=dirname(slot);
  await mkdir(parent,{recursive:true,mode:0o700});
  const cwd=await mkdtemp(join(parent,'.staging-'));
  const opts={cwd,env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'},timeout:240000};
  async function unpack(url,expected,extractor,args) {
    const file=join(cwd,'download');
    await run('/usr/bin/curl',['-q','--fail','--silent','--show-error','--proto','=https','--location',
      '--max-redirs','4','--connect-timeout','15','--max-time','210','--max-filesize','195000000','-o',file,url],opts);
    const hash=createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest('hex')!==expected) throw Error('checksum_mismatch');
    await run(extractor,[...args,file],opts);
    await unlink(file);
  }
  try {
    await unpack('https://registry.npmjs.org/playwright-core/-/playwright-core-'+playwright+'.tgz',
      '3af03703c967c95037454f2283f709d53ce804a4776d4219d319f5bbcc2a0185','/usr/bin/tar',['-xzf']);
    await unpack('https://cdn.playwright.dev/builds/cft/'+chrome+'/linux64/chrome-headless-shell-linux64.zip',
      'c3e50596aef52c58f8fda3c6b3411c33d34c88b177b3ed1c2243359fd3b8ba20','/usr/bin/unzip',['-q']);
    const result=await browserDoctor(cwd);
    if (!result.ready) return result;
    await rename(cwd,slot);
    return result;
  } finally { await rm(cwd,{recursive:true,force:true}); }
}
