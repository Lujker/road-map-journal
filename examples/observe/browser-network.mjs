// Chromium is offline. Only this broker can reach the public network. No proxy,
// browser cookies, ambient credentials, implicit redirects or retry of a POST.
import { isIP } from 'node:net';
import https, { Agent } from 'node:https';
import { Resolver } from 'node:dns/promises';

const credentials=/(?:password|passwd|secret|bearer|session[_-]?id|api[_-]?key|token|signature|^otp$|^cv[cv]$|^cc[-_]|^auth$|^code$|^sid$|^key$)/i;
export const secretPattern=/-----BEGIN .*PRIVATE KEY|\b(?:sk-|ghp_|github_pat_|Bearer\s+)[a-z0-9._-]{12,}|(?:password|passwd|api[_-]?key|token|secret)["']?\s*[:=]\s*\S+/i;
export const secret=value=>secretPattern.test(value);
const privateParameter=([key,value])=>credentials.test(key) || typeof value==='string' && secret(value);
export function publicUrl(value) {
  const url=URL.parse(value);
  if (!url || url.protocol!=='https:' || url.port || url.username || url.password || url.href.length>3000 ||
      !/^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z][a-z0-9-]{1,62}$/.test(url.hostname) ||
      /\.(?:local|lan|home|internal|localdomain|localhost|arpa|onion)$/.test(url.hostname) ||
      secret(url.href) || [...url.searchParams].some(privateParameter)) return;
  return url;
}

// Only A records, even on dual-stack hosts. Never hand a name back to connect().
export function publicIP(ip) {
  if (isIP(ip)!==4) return false;
  const [a,b,c]=ip.split('.').map(Number);
  return !(!a || a===10 || a===127 || a>=224 || (a===100 && b>=64 && b<=127) ||
    (a===169 && b===254) || (a===172 && b>=16 && b<=31) ||
    (a===192 && (b===168 || (!b && (c===0 || c===2)) || (b===88 && c===99))) ||
    (a===198 && (b===18 || b===19 || (b===51 && c===100))) || (a===203 && !b && c===113));
}

// Pin the public DNS answers for the duration of a single action. Slow DNS must
// not keep an expired session or a stopped owner request alive.
function addresses(signal) {
  const resolver=new Resolver({timeout:2000,tries:2}), pending=new Map();
  signal.addEventListener('abort',()=>resolver.cancel(),{once:true});
  return name=>{
    signal.throwIfAborted();
    if (!pending.has(name)) pending.set(name,resolver.resolve4(name));
    return pending.get(name);
  };
}
async function fetchPublic({url,method,body,type,signal,charge,rpc,session,resolve,agent=false}) {
  const ips=[...new Set(await resolve(url.hostname))].slice(0,2);
  signal.throwIfAborted();
  if (!ips.length || !ips.every(publicIP)) throw Error('address');
  const headers={'User-Agent':'AtlasBrowser/1.0 (+https://github.com/Lujker/road-map-journal)',
    'Accept-Encoding':'identity','Accept-Language':'en,ru;q=0.8',Accept:'*/*'};
  if (rpc) {
    if (url.href!==parallel || (session && !/^[\x21-\x7e]{1,2048}$/.test(session))) throw Error();
    headers.Accept='application/json, text/event-stream';
    headers['MCP-Protocol-Version']='2025-11-25';
    if (session) headers['Mcp-Session-Id']=session;
  }
  if (body) Object.assign(headers,{'Content-Type':type,'Content-Length':body.length});
  const stalled=Error('handshake_timeout');
  const attempt=ip=>new Promise((resolve,reject)=>{
    const req=https.request(url,{method,signal,headers,agent,family:4,servername:url.hostname,
      rejectUnauthorized:true,lookup:(_host,_options,done)=>done(null,ip,4)},res=>{
      const h=res.headers, status=res.statusCode, parts=[];
      let bytes=0;
      res.on('error',reject);
      if (!ips.includes(res.socket.remoteAddress) || /attachment/i.test(h['content-disposition']) ||
          (h['content-encoding'] && h['content-encoding']!=='identity')) return res.destroy(Error('response'));
      res.on('data',chunk=>{
        bytes+=chunk.length;
        if (bytes>4*1024*1024 || !charge(chunk.length)) return res.destroy(Error('limit'));
        parts.push(chunk);
      });
      res.on('end',()=>{
        const safe={'cache-control':'no-store'};
        for (const key of ['content-type','content-security-policy','x-frame-options','x-content-type-options','access-control-allow-origin','location'])
          if (typeof h[key]==='string') safe[key]=h[key];
        resolve({status,headers:safe,body:Buffer.concat(parts),...(rpc?{session:h['mcp-session-id']}:{})});
      });
    });
    req.on('error',reject);
    // Before sending any HTTP bytes, allow one other vetted address if
    // a fresh connection stalls. Never retry a certificate error, a write,
    // a request on a reused socket or any request already sent.
    if (method!=='GET' || ips.length<2 || ip!==ips[0]) return req.end(body);
    req.once('socket',socket=>{
      if (req.destroyed) return;
      if (socket.authorized) return req.end();
      const timer=setTimeout(()=>req.destroy(stalled),2400);
      req.once('close',()=>clearTimeout(timer));
      socket.once('secureConnect',()=>{
        clearTimeout(timer);
        if (!req.destroyed && socket.authorized) req.end();
      });
    });
  });
  try { return await attempt(ips[0]); }
  catch (error) {
    if (error!==stalled || signal.aborted) throw error;
    return attempt(ips[1]);
  }
}

// Public, key-free search. A single explicit query, never page context or chat
// history. The caller cannot select an MCP method, provider URL or headers.
const parallel='https://mcp.parallel.ai/mcp';
async function webResults(query,send) {
  let session;
  const protocol='2025-11-25';
  async function rpc(id,method,params) {
    const body=Buffer.from(JSON.stringify({jsonrpc:'2.0',id,method,params}));
    const r=await send({url:new URL(parallel),method:'POST',type:'application/json',body,rpc:true,session});
    if (r.status===429) throw Error('rate_limited');
    if (r.status<200 || r.status>=300) throw Error();
    if (!id) return;
    if (id===1) session=r.session;
    const raw=r.body.toString().trim();
    // Streamable HTTP returns JSON or a bounded event stream.
    for (const data of raw.startsWith('{')?[raw]:raw.split(/\r?\n/).filter(s=>s.startsWith('data:')).map(s=>s.slice(5))) {
      const message=JSON.parse(data);
      if (message.id===id && message.jsonrpc==='2.0' && message.result) return message.result;
    }
    throw Error();
  }
  const init=await rpc(1,'initialize',{protocolVersion:protocol,clientInfo:{name:'Atlas',version:'1.0'},capabilities:{}});
  if (init.protocolVersion!==protocol || !init.capabilities?.tools) throw Error();
  await rpc(undefined,'notifications/initialized',{});
  const result=await rpc(2,'tools/call',{name:'web_search',arguments:{objective:query,search_queries:[query]}});
  if (result.isError) throw Error();
  return result.structuredContent.results;
}

export async function searchPublic({query,engine='web'},signal,transport=fetchPublic) {
  let remaining=2*1024*1024;
  const resolve=addresses(signal);
  const send=options=>transport({...options,signal,resolve,charge:n=>(remaining-=n)>=0});
  const provider={web:'Parallel',wiki:'Wikipedia',github:'GitHub'}[engine];
  try {
    let rows;
    if (engine==='web') rows=await webResults(query,send);
    else {
      const term=encodeURIComponent(query);
      const url=engine==='wiki'
        ? 'https://'+(/[а-яё]/i.test(query)?'ru':'en')+'.wikipedia.org/w/api.php?action=opensearch&format=json&limit=8&search='+term
        : 'https://api.github.com/search/repositories?per_page=8&q='+term;
      const response=await send({url:new URL(url),method:'GET'});
      if (response.status===429) throw Error('rate_limited');
      if (response.status!==200) throw Error();
      const data=JSON.parse(response.body);
      rows=engine==='wiki' ? data[1].map((title,i)=>({title,url:data[3][i]}))
        : data.items.map(item=>({title:item.full_name,url:item.html_url}));
    }
    const sources=[];
    for (const {title,url:raw} of rows.slice(0,12)) {
      const url=publicUrl(raw)?.href;
      if (url && typeof title==='string' && !secret(title) && !sources.some(r=>r.url===url))
        sources.push({title:title.replace(/\s+/g,' ').slice(0,180),url});
      if (sources.length===8) break;
    }
    return {ok:true,engine,provider,sources};
  } catch (e) {
    return {ok:false,engine,provider,reason:e.message==='rate_limited'?'rate_limited':'search_unavailable',retry:false};
  }
}

const resources=new Set(['document','stylesheet','image','font','script','fetch','xhr']);
// Only the local launcher can designate one exact POST endpoint. That permission
// is consumed before dispatch and never returns, even if the outcome is unknown.
export function network({post,transport=fetchPublic}={}) {
  let active, consumed=false;
  if (post && (!publicUrl(post) || post!==new URL(post).href || new URL(post).hash || new URL(post).search))
    throw Error('invalid_post_target');
  async function route(route) {
    const step=active;
    const abort=()=>route.abort('blockedbyclient').catch(()=>{});
    if (!step || step.signal.aborted) return abort();
    const req=route.request(), url=publicUrl(req.url()), method=req.method();
    let postSent=false;
    try {
      if (!url || !resources.has(req.resourceType()) || ++step.count>100 || step.pending>=18 ||
          step.bytes>=16*1024*1024) throw Error();
      // Chromium can start the first navigation of a popup before Playwright has its frame.
      let frame;
      try { frame=req.frame(); } catch { if (!req.isNavigationRequest() || method!=='GET') throw Error(); }
      const top=req.isNavigationRequest() && !frame?.parentFrame();
      if (post && url.origin!==new URL(post).origin) throw Error();
      const origin=publicUrl(frame?.page().url())?.origin;
      if (!top && url.origin!==origin) throw Error();
      const input={url,method,agent:method==='GET'?step.agent:false,resolve:step.resolve,signal:AbortSignal.any([step.signal,AbortSignal.timeout(9000)]),
        charge:n=>(step.bytes+=n)<=16*1024*1024};
      if (method!=='GET') {
        if (method!=='POST' || !step.send || consumed || !post || url.href!==post ||
            origin!==url.origin || req.redirectedFrom() || frame!==step.authorized) throw Error();
        const type=req.headers()['content-type']?.split(';')[0].trim();
        const body=req.postDataBuffer();
        if (!['application/x-www-form-urlencoded','application/json'].includes(type) ||
            !body || body.length>8192 || secret(body.toString())) throw Error();
        if (type==='application/json') {
          JSON.parse(body.toString(),(key,value)=>{
            if (privateParameter([key,value])) throw Error();
            return value;
          });
        } else if ([...new URLSearchParams(body.toString())].some(privateParameter)) throw Error();
        Object.assign(input,{type,body});
        consumed=postSent=true;
        step.delivery='unknown';
      }
      ++step.pending;
      let response;
      try { response=await transport(input); }
      finally { --step.pending; }
      step.signal.throwIfAborted();
      if (postSent) step.delivery=response.status;
      if (response.status>=300 && response.status<400) {
        const to=publicUrl(URL.parse(response.headers.location,url)?.href);
        if (!top || !response.headers.location || !to || (post && to.origin!==url.origin) ||
            (method!=='GET' && response.status!==303) || step.redirects.size>=5 ||
            step.redirects.has(url.href) || to.href===url.href) throw Error();
        // Chromium follows a literal 3xx outside Playwright's route hook. An
        // empty refresh document makes every hop a new brokered navigation.
        step.redirects.add(url.href);
        response={status:200,headers:{'content-type':'text/html','cache-control':'no-store',
          refresh:'0; url='+to.href},body:'<!doctype html>'};
      }
      await route.fulfill(response);
    } catch {
      if (method!=='GET') step.blockedWrite=true;
      ++step.blocked;
      return abort();
    }
  }
  return {route,
    start(signal,send) {
      if (send && (!post || consumed)) return;
      // Share a connection only across same-origin reads of the current
      // page step. The socket layer can try a second checked address before
      // connecting, without issuing an extra HTTP request.
      const agent=new Agent({keepAlive:true,maxSockets:4,maxFreeSockets:1,maxCachedSessions:0});
      signal.addEventListener('abort',()=>agent.destroy(),{once:true});
      return active={signal,send,agent,resolve:addresses(signal),blocked:0,bytes:0,count:0,pending:0,redirects:new Set()};
    },
    end() { active=undefined; }
  };
}
