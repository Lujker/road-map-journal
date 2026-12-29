// DeepSeek public USD per million, checked 2026-12-14.
// https://api-docs.deepseek.com/quick_start/pricing/
// Estimate a range instead of guessing the billing clock or Chinese holidays.
const rates = { 'deepseek-flash':[0.30,0.006,1.20], 'deepseek-v4-pro':[1.32,0.044,3.96] };
const count = x => Number.isSafeInteger(x) && x >= 0 && x < 1e9;

export function measurement(model, usage) {
  const unknown = { input:null, output:null, low:null, high:null };
  if (!count(usage?.inputTokens) || !count(usage.outputTokens)) return unknown;
  const output = usage.outputTokens;
  if (!Object.hasOwn(rates, model)) return { ...unknown, input:usage.inputTokens, output };
  const cached = usage.cacheReadTokens ?? 0;
  if (!count(cached) || usage.cacheWriteTokens) return unknown;
  // DSH Messages reports uncached input and cache reads separately.
  const input = usage.inputTokens + cached;
  const [miss, hit, out] = rates[model];
  const high = (usage.inputTokens * miss + cached * hit + output * out) / 1e6;
  return {input,output,low:high/2,high};
}

export function usageSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS calls(
    id INTEGER PRIMARY KEY, owner TEXT, job TEXT, started INTEGER, duration INTEGER, role TEXT, harness TEXT,
    model TEXT, mode TEXT, result TEXT, input INTEGER, output INTEGER, low REAL, high REAL);
    CREATE INDEX IF NOT EXISTS calls_owner ON calls(owner, started);
    CREATE TABLE IF NOT EXISTS runs(job TEXT, started INTEGER, finished INTEGER, outcome TEXT);
    CREATE TRIGGER IF NOT EXISTS run_start AFTER UPDATE OF state ON jobs WHEN new.state='starting' AND old.state='draft' BEGIN
      INSERT INTO runs(job,started) VALUES(new.id,new.updated);
    END;
    CREATE TRIGGER IF NOT EXISTS queued_run_start AFTER UPDATE OF state ON jobs WHEN new.state='starting' AND old.state='queued' BEGIN
      INSERT INTO runs(job,started) VALUES(new.id,new.updated);
    END;
    CREATE TRIGGER IF NOT EXISTS run_end AFTER UPDATE OF state ON jobs
      WHEN old.state IN ('starting','running') AND new.state NOT IN ('starting','running') BEGIN
      UPDATE runs SET finished=new.updated,outcome=new.state WHERE job=new.id AND finished IS NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS run_remove AFTER DELETE ON jobs BEGIN
      DELETE FROM runs WHERE job=old.id;
    END;`);
}

export function meter(db, job, models, invoke) {
  const mode = job.edit ? (JSON.parse(job.edit).tests ? 'develop' : 'edit') : 'analysis';
  db.prepare('DELETE FROM calls WHERE started < ?').run(Date.now() - 30*86400000);
  return async (agent, ...args) => {
    const role = agent !== job.agent ? 'review' : mode === 'analysis' ? 'analysis' : 'implementation';
    const harness = ['terra','astra'].includes(agent) ? 'codex' : agent === 'glm' ? 'glm-agent' : 'dsh';
    const start = Date.now();
    const id = db.prepare(`INSERT INTO calls(owner,job,started,role,harness,model,mode,result)
      VALUES(?,?,?,?,?,?,?,'unknown')`).run(job.owner,job.id,start,role,harness,models[agent],mode).lastInsertRowid;
    let answer;
    try {
      answer = await invoke(agent, ...args);
      return answer;
    } finally {
      const m = measurement(models[agent], answer?.usage);
      db.prepare('UPDATE calls SET result=?,duration=?,input=?,output=?,low=?,high=? WHERE id=?')
        .run(answer?.state ?? 'failed',Math.max(0,Date.now()-start),m.input,m.output,m.low,m.high,id);
    }
  };
}

const chain = `WITH RECURSIVE chain(id,parent) AS (
    SELECT id,parent FROM jobs WHERE id=? AND owner=?
    UNION SELECT j.id,j.parent FROM jobs j JOIN chain ON j.id=chain.parent WHERE j.owner=?)`;

export function usageReport(db, owner, jobId = null) {
  return db.prepare(`${chain}
    SELECT c.role,c.harness,c.model,c.mode,count(*) calls,
    sum(c.result='completed') responses, count(DISTINCT c.job) jobs,
    count(DISTINCT CASE WHEN j.state IN ('applied','merged') THEN c.job END) integrated,
    count(DISTINCT CASE WHEN j.state IN ('review','merged','applied','completed') THEN c.job END) delivered,
    CASE WHEN count(c.duration)=count(*) THEN sum(c.duration) END ms, sum(c.input) inputTokens, sum(c.output) outputTokens,
    count(*)-count(c.input) missingUsage, sum(c.low) usdMin, sum(c.high) usdMax,
    sum(c.harness='dsh' AND c.high IS NULL) missingPrice
    FROM calls c LEFT JOIN jobs j ON c.job=j.id AND c.owner=j.owner
    WHERE c.owner=? AND c.started>=? AND (? IS NULL OR c.job IN (SELECT id FROM chain))
    GROUP BY c.role,c.harness,c.model,c.mode ORDER BY max(c.started) DESC`)
    .all(jobId,owner,owner,owner,Date.now()-7*86400000,jobId);
}

export function formatReport(rows) {
  return rows.map(r => {
    const cost = r.harness !== 'dsh' ? 'подписка' : r.missingPrice ? 'стоимость неизвестна'
      : 'оценка USD ' + r.usdMin.toFixed(6) + '–' + r.usdMax.toFixed(6);
    return [r.role, r.harness, r.model, r.mode, 'ответы '+r.responses+'/'+r.calls,
      'задач '+r.jobs+', с результатом '+r.delivered+', применено '+r.integrated, r.ms === null ? 'время неизвестно' : (r.ms/1000).toFixed(1)+' с',
      r.missingUsage ? 'неполные данные о токенах' : r.inputTokens+' вход / '+r.outputTokens+' выход', cost].join(' · ');
  }).join('\n') || 'Нет вызовов за 7 дней.';
}

// Include earlier developers and repeated checks when inspecting one result.
export function elapsed(db,owner,id) {
  const r = db.prepare(`${chain}
    SELECT count(*) n, count(finished) finished, sum(finished-started) ms
    FROM runs JOIN chain ON runs.job=chain.id WHERE started>=?`).get(id,owner,owner,Date.now()-7*86400000);
  if (!r.n) return '';
  return 'Запусков с передачами и перепроверками за 7 дней · '+r.n+' · '+
    (r.n===r.finished ? (r.ms/1000).toFixed(1)+' с до результата, включая тесты и паузы' : 'время неполное')+'\n';
}

// Count only measured, directly attributed calls. Pricing is an estimate
// for the priced subset. A subscription or missing meter is never $0.
export function recordedUsage(db,owner,jobs,now) {
  const totals={calls:0,covered:0,priced:0,tokens:null,usdMin:null,usdMax:null};
  if (!jobs.size) return totals;
  const rows=db.prepare(`SELECT job,input,output,low,high FROM calls WHERE owner=? AND started<=?
    AND job IN (SELECT value FROM json_each(?))`).iterate(owner,now,JSON.stringify([...jobs.keys()]));
  const covered=new Set();
  let tokens=0;
  for (const {job,input,output,low,high} of rows) {
    totals.calls++;
    covered.add(jobs.get(job));
    if (tokens!==null && count(input) && count(output)) tokens+=input+output;
    else tokens=null;
    if (Number.isFinite(low) && low>=0 && Number.isFinite(high) && high>=low) {
      totals.priced++;
      totals.usdMin=(totals.usdMin??0)+low;
      totals.usdMax=(totals.usdMax??0)+high;
    }
  }
  totals.covered=covered.size;
  if (totals.calls) totals.tokens=tokens;
  return totals;
}
