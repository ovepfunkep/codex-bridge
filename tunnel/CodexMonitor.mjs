import { createServer, get } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { execFile } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { runInNewContext } from 'node:vm';

const active = ['running', 'cancelling', 'awaiting_approval'];
const states = [...active, 'completed', 'failed', 'cancelled', 'timed_out', 'expired', 'interrupted'];
const profiles = ['ivan', 'sonya'];
const projects = ['fableshot', 'codex-bridge'];
const dbPath = join(process.env.CODEX_BRIDGE_STATE || join(homedir(), '.codex-bridge'), 'tasks.sqlite');
const checkDbPath = join(process.env.CODEX_BRIDGE_STATE || join(homedir(), '.codex-bridge'), 'engineering.sqlite');
const checkSql = `WITH safe AS (
 SELECT id,project,workspace,state,requested,started,finished,cancelled,
 CASE WHEN json_valid(spec) THEN json_extract(spec,'$.checkId') END AS check_id,
 CASE WHEN json_valid(spec) THEN json_extract(spec,'$.revision') END AS revision,
 CASE WHEN json_valid(spec) THEN CASE
  WHEN json_type(spec,'$.selection.failedFromCheckRunId')='text' THEN 'retry'
  WHEN json_type(spec,'$.selection.file')='text' OR json_type(spec,'$.selection.name')='text' THEN 'selected'
  ELSE 'full' END ELSE 'unknown' END AS selection
 FROM check_runs WHERE project IN ('fableshot','codex-bridge')
 AND state IN ('queued','queued_v2','running','completed','failed','cancelled','timed_out','unavailable')
), ranked AS (
 SELECT *,row_number() OVER (PARTITION BY project,check_id,selection,CASE WHEN workspace IS NULL THEN 0 ELSE 1 END
 ORDER BY requested DESC,id DESC) AS rank FROM safe
), chosen AS (
 SELECT * FROM ranked WHERE state IN ('queued','queued_v2','running') OR rank=1
 ORDER BY CASE WHEN state IN ('queued','queued_v2','running') THEN 0 ELSE 1 END,requested DESC LIMIT 300
)
SELECT chosen.*,c.result,c.stdout FROM chosen JOIN check_runs c ON c.id=chosen.id
ORDER BY CASE WHEN chosen.state IN ('queued','queued_v2','running') THEN 0 ELSE 1 END,chosen.requested DESC`;
function checkProgress(output) {
 const clean=String(output??'').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'');
 const report=[...clean.matchAll(/(?:^|\n)BRIDGE_TEST_PROGRESS \{"total":(\d{1,7}),"completed":(\d{1,7}),"pass":(\d{1,7}),"fail":(\d{1,7}),"skipped":(\d{1,7})\}/g)].at(-1);
 if(report){
  const [total,completed,pass,fail,skipped]=report.slice(1).map(Number);
  if(completed<=total&&completed===pass+fail+skipped)return {total,completed,pass,fail,skipped};
 }
 const counter=[...clean.matchAll(/(?:^|\n)\s*\[(\d+)\/(\d+)\]/g)].at(-1);
 return counter&&Number(counter[1])<=Number(counter[2])?{started:Number(counter[1]),total:Number(counter[2])}:null;
}
function checkCounts(value){
 if(!value||!Number.isSafeInteger(value.tests)||value.tests<0)return null;
 const n=k=>Number.isSafeInteger(value[k])&&value[k]>=0?value[k]:0;
 const pass=n('pass'),fail=n('fail')+n('errors'),skipped=n('skipped')||n('skip');
 if(pass+fail+skipped>value.tests)return null;
 return {total:value.tests,completed:pass+fail+skipped,pass,fail,skipped};
}
function checksSnapshot(db){
 const rows=db.prepare(checkSql).all();
 const checks=rows.filter(t=>projects.includes(t.project)&&typeof t.check_id==='string'&&/^[a-z][a-z0-9-]{0,47}$/.test(t.check_id)).map(t=>{
  let result={};try{result=JSON.parse(t.result??'{}')??{}}catch{}
  const state=t.state==='queued_v2'?'queued':t.state;
  const stage=typeof result.stage==='string'&&/^[a-z_]{1,48}$/.test(result.stage)?result.stage:null;
  const progress=(!['queued','running'].includes(state)&&checkCounts(result.testCounts))||checkProgress(t.stdout);
  const shortId=value=>typeof value==='string'&&/^[0-9a-f-]{36}$/i.test(value)?value.slice(0,8):null;
  return {id:shortId(t.id),project:t.project,check:t.check_id,state,stage,requested:t.requested,started:t.started,finished:t.finished,
   workspace:shortId(t.workspace),revision:Number.isSafeInteger(t.revision)?t.revision:null,selection:t.selection,
   cancelling:Boolean(t.cancelled)&&state==='running',progress};
 });
 return {observedAt:Date.now(),checks};
}
function readLocalChecks(){
 const db=new DatabaseSync(checkDbPath,{readOnly:true,timeout:0});
 try{db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=0');return checksSnapshot(db)}finally{db.close()}
}

const port = 8765;
const quotaInterval = 60_000;
const quotaWindows = [['fiveHour', 300], ['weekly', 10_080]];
const sql = `WITH safe AS (
 SELECT t.id, t.state, t.created, t.updated, t.approved,
 CASE WHEN json_valid(t.spec) THEN coalesce(json_extract(t.spec,'$.profileId'),'sonya') END AS profile,
 CASE WHEN json_valid(t.spec) THEN json_extract(t.spec,'$.projectId') END AS project,
 CASE WHEN json_valid(t.spec) THEN json_extract(t.spec,'$.kind') END AS kind,
 c.revision AS checkpoint, c.created AS saved, c.terminal AS terminal
 FROM tasks t LEFT JOIN task_checkpoints c ON c.task_id=t.id
), ranked AS (
 SELECT *, row_number() OVER (PARTITION BY profile ORDER BY created DESC,id DESC) AS rank
 FROM safe WHERE profile IN ('ivan','sonya') AND project IN ('fableshot','codex-bridge')
)
SELECT id,state,created,updated,approved,profile,project,kind,checkpoint,saved,terminal
FROM ranked WHERE rank=1 OR state IN ('running','cancelling','awaiting_approval') ORDER BY created DESC LIMIT 100`;
function snapshot(db) {
 const tasks = db.prepare(sql).all().filter(t=>states.includes(t.state)&&profiles.includes(t.profile)&&projects.includes(t.project)).map(t=>({
  id:/^[0-9a-f-]{36}$/i.test(t.id)?t.id.slice(0,8):'unknown', state:t.state, profile:t.profile, project:t.project,
  kind:['ask','edit','review'].includes(t.kind)?t.kind:'unknown', created:t.created, updated:t.updated, started:t.approved,
  checkpoint:t.checkpoint, saved:t.saved, terminal:t.terminal===1
 }));
 return { observedAt:Date.now(), tasks };
}
function timestamp(value) {
 const time = typeof value === 'string' ? Date.parse(value) : NaN;
 return Number.isFinite(time) ? time : null;
}
function projectQuota(result, profile) {
 if (result?.profileId !== profile || result.identityVerified !== true || result.status !== 'reported' ||
     result.source !== 'codex_app_server_account_rate_limits' || result.bridgeCache !== false) return null;
 const observedAt = timestamp(result.observedAt);
 if (observedAt === null) return null;
 const buckets = Array.isArray(result.buckets) ? result.buckets : [];
 // The older single-limit response can omit the ID. Never substitute a named model-specific bucket.
 const bucket = buckets.find(item => item?.limitId === 'codex') ??
  (buckets.length === 1 && buckets[0]?.limitId == null ? buckets[0] : null);
 const windows = [bucket?.primary, bucket?.secondary];
 const quota = { observedAt };
 for (const [key, duration] of quotaWindows) {
  const window = windows.find(item => item?.durationMinutes === duration && Number.isFinite(item.usedPercent));
  quota[key] = window ? {
   remaining: Math.max(0, Math.min(100, 100 - window.usedPercent)),
   resetsAt: timestamp(window.resetsAt),
  } : null;
 }
 return quota;
}

function quotaReader(readLimits, clock = () => performance.now()) {
 const entries = new Map(profiles.map(profile => [profile, {
  nextAttempt: -Infinity, pending: null, latest: null, freshUntil: -Infinity,
 }]));
 return async profile => {
  const entry = entries.get(profile);
  if (!entry.pending && clock() >= entry.nextAttempt) {
   entry.nextAttempt = clock() + quotaInterval;
   entry.pending = Promise.resolve().then(() => readLimits(profile)).then(result => projectQuota(result, profile))
    .catch(() => null).then(quota => {
     if (quota) entry.latest = quota;
     entry.freshUntil = quota ? clock() + quotaInterval : -Infinity;
    }).finally(() => { entry.pending = null; });
  }
  await entry.pending;
  return entry.latest ? { ...entry.latest, stale: clock() >= entry.freshUntil } : {
   observedAt: null, fiveHour: null, weekly: null, stale: false,
  };
 };
}

function localAccountLimits(execute = execFile, env = process.env) {
 const node = env.CODEX_MONITOR_BRIDGE_NODE;
 const bundle = env.CODEX_MONITOR_BRIDGE_BUNDLE;
 return async profile => {
  if (!profiles.includes(profile) || !node || !bundle || !isAbsolute(node) || !isAbsolute(bundle)) return null;
  // A bounded one-shot local command. No extra MCP server or model task is started.
  return new Promise(resolve => {
   execute(node, [bundle, 'monitor-quota', profile], { windowsHide: true, shell: false,
    timeout: 40_000, maxBuffer: 128 * 1024, encoding: 'utf8' }, (error, stdout) => {
    if (error) return resolve(null);
    try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
   });
  });
 };
}

const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Codex Monitor</title><link rel="stylesheet" href="/style.css"><script src="/app.js" defer></script></head><body><main><header><div><div class="eyebrow">BRIDGE / LOCAL MONITOR</div><h1>Codex Monitor</h1><p>Ваня и Соня · задачи Bridge</p></div><div id="connection" role="status">Подключение…</div></header><div id="cards" class="grid"></div><div class="top checks-heading"><h2>Проверки и сборки</h2><span id="checks-status" class="small">Подключение…</span></div><div id="checks" class="checks-grid"></div><footer><span id="updated">Ожидаем данные</span><button id="refresh">Обновить</button></footer><p class="note">Статусы задач и проверок Bridge — каждые 5 секунд, лимиты — раз в минуту. Показаны активные и последние прогоны по типу и охвату; внешние запуски не видны. Только чтение, без модельных запросов. Сохранённый статус задачи не гарантирует, что процесс жив.</p></main></body></html>`;
const css = `:root{color-scheme:dark;font:16px/1.5 system-ui,sans-serif;background:#10131a;color:#ecedf2}*{box-sizing:border-box}body{margin:0}main{max-width:920px;margin:0 auto;padding:36px 20px}header,footer,.top{display:flex;align-items:center;justify-content:space-between;gap:12px}h1{font-size:clamp(28px,5vw,40px);margin:8px 0 0;letter-spacing:-.04em}p{color:#a7afc0;margin:4px 0}.eyebrow{font-size:11px;letter-spacing:.18em;color:#a7afc0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,290px),1fr));gap:16px;margin:28px 0}.card{background:#1b202b;border:1px solid #343b49;border-radius:20px;padding:20px}h2{font-size:23px;margin:0}.task{border-top:1px solid #343b49;padding:16px 0 0;margin-top:16px}.label{font-size:12px;color:#a7afc0}.stat{font-size:24px;font-weight:650;font-variant-numeric:tabular-nums}.pair{display:flex;justify-content:space-between;margin-top:12px;gap:12px}.good{color:#65dfac}.warn{color:#f5c46b}.bad{color:#f48d95}.neutral{color:#a7afc0}.pill{border:1px solid currentColor;border-radius:20px;padding:4px 9px;font-size:12px;font-weight:600;white-space:nowrap}button{background:#272e3c;color:inherit;border:1px solid #444d61;border-radius:8px;padding:8px 14px;cursor:pointer}footer,.note{font-size:12px;color:#a7afc0}.note{margin-top:18px}#connection{font-size:13px;text-align:right}.project{font-weight:600;margin:8px 0}.small{font-size:12px;color:#a7afc0}`;
const quotaCss = `.checks-heading{margin-top:24px}.checks-grid{display:grid;gap:12px;margin:12px 0 24px}.checks-card h3{margin:0;font-size:17px}.check-row{border-top:1px solid #343b49;margin-top:12px;padding-top:12px}.check-row .top{flex-wrap:wrap}.check-row progress{display:block;width:100%;height:8px;margin:7px 0;accent-color:currentColor}.check-row .small{margin-top:4px;overflow-wrap:anywhere}.quota{margin-top:16px}.quota-row{margin-top:10px}.quota-line{display:flex;justify-content:space-between;gap:12px}.quota progress{display:block;width:100%;height:8px;margin:4px 0;appearance:none;border:0;border-radius:8px;overflow:hidden;background:#343b49;accent-color:currentColor}.quota progress::-webkit-progress-bar{background:#343b49}.quota progress::-webkit-progress-value{background:currentColor}.quota progress::-moz-progress-bar{background:currentColor}.quota-status{margin-top:10px}`;
const js = `const cards=document.getElementById('cards'),connection=document.getElementById('connection'),updated=document.getElementById('updated');
const names={ivan:'Ваня',sonya:'Соня'},projects={fableshot:'FableShot', 'codex-bridge':'Codex Bridge'};
const labels={running:'Работает',cancelling:'Останавливается',awaiting_approval:'В очереди / ожидает',completed:'Завершено',failed:'Ошибка',cancelled:'Отменено',timed_out:'Таймаут',expired:'Истекло',interrupted:'Прервано'};
let busy=false,last=null;
const quotaInterval=${quotaInterval};
const quotaTime=new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Novosibirsk',dateStyle:'short',timeStyle:'short'});
const percent=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2});
const quotas=new Map(Object.keys(names).map(id=>[id,{data:null,busy:false,nextAttempt:-Infinity,timer:null}]));
function el(tag,txt,cls){const n=document.createElement(tag);if(txt!==undefined)n.textContent=txt;if(cls)n.className=cls;return n}function duration(ms){const s=Math.max(0,Math.floor(ms/1000));return [Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(x=>String(x).padStart(2,'0')).join(':')}
function quotaBlock(id){
 const section=el('div',undefined,'quota');
 const data=quotas.get(id).data;
 section.append(el('h3','Лимиты Codex','label'));
 for(const [key,label] of [['fiveHour','5 часов'],['weekly','Неделя']]){
  const window=data?.[key],row=el('div',undefined,'quota-row'),line=el('div',undefined,'quota-line');
  line.append(el('span',label));
  if(window){
   const color=window.remaining<=15?'bad':window.remaining<=40?'warn':'good';
   line.append(el('strong',percent.format(window.remaining)+' %',color));
   const bar=el('progress',undefined,color);
   bar.max=100;
   bar.value=window.remaining;
   bar.setAttribute('aria-label',names[id]+' · '+label+' · осталось');
   row.append(line,bar,el('div',window.resetsAt===null?'Время сброса недоступно':'Сброс: '+quotaTime.format(window.resetsAt)+' (НСК)','small'));
  }else{
   line.append(el('span','Недоступно','neutral'));
   row.append(line);
  }
  section.append(row);
 }
 if(data?.observedAt!=null){
  const stale=data.stale||Date.now()-data.observedAt>=quotaInterval;
  section.append(el('div',(stale?'Устарело · ':'')+'Получено: '+quotaTime.format(data.observedAt)+' (НСК)',
   'small quota-status'+(stale?' warn':'')));
 }
 return section;
}
function render(data){cards.replaceChildren();for(const id of ['ivan','sonya']){const card=el('section',undefined,'card'),top=el('div',undefined,'top');const tasks=data?.tasks.filter(t=>t.profile===id)??[],live=tasks.filter(t=>['running','cancelling','awaiting_approval'].includes(t.state)),shown=live.length?live:tasks.slice(0,1);top.append(el('h2',names[id]),el('span',!data?'Статус задач недоступен':live.length?'Активных: '+live.length:'Свободен','pill '+(live.length?'good':'neutral')));card.append(top,quotaBlock(id));if(data&&!shown.length)card.append(el('p','Нет задач в базе'));for(const t of shown){const block=el('div',undefined,'task'),stale=live.includes(t)&&data.observedAt-t.updated>120000;block.append(el('span',labels[t.state]||t.state,'pill '+(t.state==='completed'||t.state==='running'&&!stale?'good':stale||live.includes(t)?'warn':'bad')),el('div',projects[t.project]+' · '+t.kind,'project'),el('div','Задача '+t.id,'small'));const pair=el('div',undefined,'pair');for(const [label,value] of [['Время',duration((live.includes(t)?data.observedAt:t.updated)-(t.started||t.created))],['Checkpoint',t.checkpoint===null?'—':'r'+t.checkpoint]]){const col=el('div');col.append(el('div',label,'label'),el('div',value,'stat'));pair.append(col)}block.append(pair,el('div','Последняя запись: '+new Date(t.updated).toLocaleTimeString('ru-RU'),'small'));if(stale)block.append(el('p','Давно нет обновлений: процесс не подтверждён','warn'));card.append(block)}cards.append(card)}}
const checksRoot=document.getElementById('checks'),checksStatus=document.getElementById('checks-status');
const checkLabels={'typecheck':'TypeScript','unit-tests':'Модульные тесты','web-build':'Web-сборка','browser-tests':'Браузерная регрессия','capacitor-debug-apk':'Android APK (debug)','android-debug-build':'Android APK (debug)','cam05-windows-x64':'CAM-05 · Windows','cam05-android-arm64':'CAM-05 · ARM64','bridge-build':'Сборка Bridge','bridge-tests':'Регрессия Bridge','bridge-tests-core':'Основные тесты Bridge','visual-preview':'Визуальная проверка'};
const checkStages={waiting_for_executor:'Ожидает исполнителя',validating:'Валидация',waiting_for_docker:'Ожидает Docker',capturing:'Фиксация исходников',copying_snapshot:'Копирование',provisioning_dependencies:'Зависимости',starting_executor:'Запуск',executing:'Выполнение',verifying_source:'Проверка исходников',collecting:'Сбор результатов',cleaning_up:'Очистка'};
let checksBusy=false,checksLast=null;
function renderChecks(data){
 checksRoot.replaceChildren();
 if(!data){checksRoot.append(el('p','Нет данных о проверках','small'));return}
 if(!data.checks.length){checksRoot.append(el('p','Проверок пока нет','small'));return}
 for(const project of Object.keys(projects)){
  const rows=data.checks.filter(t=>t.project===project);
  if(!rows.length)continue;
  const group=el('section',undefined,'card checks-card'),top=el('div',undefined,'top');
  const live=rows.filter(t=>['queued','running'].includes(t.state));
  top.append(el('h3',projects[project]),el('span',live.length?'Активных: '+live.length:'Нет активных','pill '+(live.length?'warn':'neutral')));group.append(top);
  for(const t of rows){
   const row=el('div',undefined,'check-row'),line=el('div',undefined,'top');
   const color=t.state==='completed'?'good':t.state==='running'||t.state==='queued'?'warn':t.state==='failed'||t.state==='timed_out'?'bad':'neutral';
   line.append(el('strong',checkLabels[t.check]||t.check),el('span',t.cancelling?'Останавливается':t.state==='queued'?'В очереди':t.state==='unavailable'?'Недоступно':labels[t.state]||t.state,'pill '+color));
   const scope=t.workspace?'Рабочая копия '+t.workspace+(t.revision===null?'':' · r'+t.revision):'Основной проект';
   const selection=t.selection==='retry'?'Повтор сбоев':t.selection==='selected'?'Выборочные тесты':t.selection==='full'?'Без фильтра':'Неизвестный охват';
   row.append(line,el('div',scope+' · '+selection,'small'));
   const p=t.progress;
   if(p&&p.total>0){
    const value=p.completed??p.started;
    const bar=el('progress',undefined,color);bar.max=p.total;bar.value=value;bar.setAttribute('aria-label',(p.completed===undefined?'Запущено ':'Завершено ')+value+' из '+p.total);
    row.append(bar,el('div',(p.completed===undefined?'Запущено ':'Завершено ')+value+'/'+p.total+(p.pass===undefined?'':' · '+p.pass+' успешно · '+p.fail+' ошибок · '+p.skipped+' пропущено'),'small'));
   }
   const end=t.finished??data.observedAt,elapsed=duration(end-(t.started??t.requested));
   row.append(el('div',elapsed+' · '+new Date(t.requested).toLocaleString('ru-RU')+' · '+(t.id??'—')+(t.state==='running'&&t.stage?' · '+(checkStages[t.stage]||t.stage):''),'small'));
   group.append(row);
  }
  checksRoot.append(group);
 }
}
async function refreshChecks(){
 if(checksBusy)return;checksBusy=true;
 try{
  const response=await fetch('/api/checks',{cache:'no-store',signal:AbortSignal.timeout(4000)});
  if(!response.ok)throw Error();
  checksLast=await response.json();checksStatus.textContent='● Обновлено '+new Date(checksLast.observedAt).toLocaleTimeString('ru-RU');checksStatus.className='small good';
 }catch{checksStatus.textContent=checksLast?'● Устаревшие данные '+new Date(checksLast.observedAt).toLocaleTimeString('ru-RU'):'● База проверок недоступна';checksStatus.className='small bad'}
 finally{checksBusy=false;renderChecks(checksLast)}
}

async function refresh(){if(busy)return;busy=true;try{const r=await fetch('/api/status',{cache:'no-store',signal:AbortSignal.timeout(4000)});if(!r.ok)throw Error();last=await r.json();connection.textContent='● База доступна';connection.className='good';updated.textContent='Обновлено: '+new Date(last.observedAt).toLocaleTimeString('ru-RU')}catch{connection.textContent='● Нет свежих данных';connection.className='bad';updated.textContent=last?'Устаревшие данные: '+new Date(last.observedAt).toLocaleTimeString('ru-RU'):'База недоступна'}finally{busy=false;render(last)}}
async function refreshQuota(id){
 const quota=quotas.get(id);
 const remaining=quota.nextAttempt-performance.now();
 if(quota.busy)return;
 clearTimeout(quota.timer);
 if(remaining>0){
  quota.timer=setTimeout(()=>refreshQuota(id),Math.ceil(remaining));
  return;
 }
 quota.busy=true;
 try{
  const response=await fetch('/api/quotas/'+id,{cache:'no-store',signal:AbortSignal.timeout(45_000)});
  if(!response.ok)throw Error();
  const data=await response.json();
  if(data.observedAt!==null||!quota.data)quota.data=data;
  else quota.data.stale=true;
 }catch{
  if(quota.data)quota.data.stale=true;
 }finally{
  quota.busy=false;
  quota.nextAttempt=performance.now()+quotaInterval;
  quota.timer=setTimeout(()=>refreshQuota(id),quotaInterval);
  render(last);
 }
}
function refreshQuotas(){for(const id of quotas.keys())void refreshQuota(id)}
document.getElementById('refresh').addEventListener('click',()=>{refresh();refreshQuotas();refreshChecks()});
render(last);refresh();refreshQuotas();refreshChecks();setInterval(()=>{refresh();refreshChecks()},5000);`;
function server(read, readQuota, expectedPort=port, readChecks=readLocalChecks) {
 return createServer((req,res)=>{
  const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",'Referrer-Policy':'no-referrer'};
  const send=(status,type,body)=>{res.writeHead(status,{...headers,'Content-Type':type});res.end(body)};
  if(!['127.0.0.1:'+expectedPort,'localhost:'+expectedPort].includes(req.headers.host)||req.method!=='GET'||(req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']==='cross-site'))return send(403,'text/plain','Forbidden');
  if(req.url==='/health'){
   headers['X-Codex-Monitor']='codex-bridge-monitor-v1';
   return send(204,'text/plain','');
  }
  if(req.url==='/')return send(200,'text/html; charset=utf-8',html);
  if(req.url==='/app.js')return send(200,'text/javascript; charset=utf-8',js);
  if(req.url==='/style.css')return send(200,'text/css; charset=utf-8',css+quotaCss);
  if(req.url==='/api/status'){try{return send(200,'application/json; charset=utf-8',JSON.stringify(read()))}catch{return send(503,'application/json','{"error":"Database unavailable"}')}}
  if(req.url==='/api/checks'){try{return send(200,'application/json; charset=utf-8',JSON.stringify(readChecks()))}catch{return send(503,'application/json','{"error":"Check database unavailable"}')}}
  const profile=profiles.find(id=>req.url==='/api/quotas/'+id);
  if(profile){
   return void readQuota(profile).then(data=>send(200,'application/json; charset=utf-8',JSON.stringify(data)))
    .catch(()=>send(503,'application/json','{"error":"Quota unavailable"}'));
  }
  return send(404,'text/plain','Not found');
 });
}
function readLocal(){const db=new DatabaseSync(dbPath,{readOnly:true,timeout:0});try{db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=0');return snapshot(db)}finally{db.close()}}
async function test() {
 const db = new DatabaseSync(':memory:');
 db.exec('CREATE TABLE tasks(id TEXT,state TEXT,created INTEGER,updated INTEGER,approved INTEGER,spec TEXT);CREATE TABLE task_checkpoints(task_id TEXT,revision INTEGER,created INTEGER,terminal INTEGER)');
 const add = db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?)');
 for (const [i,state,profile,project] of [[1,'completed','ivan','fableshot'],[2,'running','ivan','fableshot'],[3,'completed','sonya','codex-bridge'],[4,'running','unknown','fableshot'],[5,'running','sonya','private']]) {
  add.run('00000000-0000-4000-8000-00000000000'+i,state,i,i,i,JSON.stringify({profileId:profile,projectId:project,kind:'edit',prompt:'private example'}));
 }
 db.exec("INSERT INTO task_checkpoints VALUES('00000000-0000-4000-8000-000000000002',7,2,0)");
 const data = snapshot(db);
 db.close();
 assert.equal(data.tasks.length,2);
 assert.equal(data.tasks.find(t=>t.profile==='ivan').checkpoint,7);
 assert.equal(data.tasks.find(t=>t.profile==='sonya').state,'completed');
 assert(!JSON.stringify(data).includes('private example'));

 const cdb=new DatabaseSync(':memory:');
 cdb.exec('CREATE TABLE check_runs(id TEXT,project TEXT,workspace TEXT,state TEXT,requested INTEGER,started INTEGER,finished INTEGER,cancelled INTEGER,spec TEXT,result TEXT,stdout TEXT)');
 const insert=cdb.prepare('INSERT INTO check_runs VALUES(?,?,?,?,?,?,?,?,?,?,?)');
 const cadd=(id,project,state,selection,result,stdout)=>insert.run('00000000-0000-4000-8000-0000000000'+String(id).padStart(2,'0'),project,null,state,id,id,id,0,JSON.stringify({checkId:'browser-tests',selection,prompt:'private input'}),JSON.stringify(result),stdout);
 cadd(1,'fableshot','failed',{}, {testCounts:{tests:202,pass:190,fail:2,errors:9,skipped:1}},'private stdout');
 cadd(2,'fableshot','completed',{failedFromCheckRunId:'test'}, {testCounts:{tests:11,pass:11,fail:0,skipped:0}},'');
 cadd(3,'fableshot','running',{file:'private file'}, {stage:'executing'},'BRIDGE_TEST_PROGRESS {"total":20,"completed":5,"pass":4,"fail":1,"skipped":0}');
 cadd(4,'private','running',{}, {},'private');
 cadd(5,'codex-bridge','queued_v2',{}, {},'');
 const checkData=checksSnapshot(cdb);cdb.close();
 assert.equal(checkData.checks.length,4);
 assert.equal(checkData.checks.find(t=>t.state==='failed').progress.fail,11);
 assert.equal(checkData.checks.find(t=>t.selection==='retry').progress.pass,11);
 assert.equal(checkData.checks.find(t=>t.state==='running').progress.completed,5);
 assert.equal(checkData.checks.find(t=>t.project==='codex-bridge').state,'queued');
 assert(!JSON.stringify(checkData).includes('private'));
 assert.equal(checkProgress('[4/10] sample').started,4);
 assert.equal(checkProgress('BRIDGE_TEST_PROGRESS {"total":2,"completed":5,"pass":5,"fail":0,"skipped":0}'),null);

 const observedAt = '2026-12-14T01:00:00.000Z';
 const reset = '2026-12-14T12:15:00.000Z';
 const sample = {
  profileId: 'ivan', status: 'reported', identityVerified: true, bridgeCache: false, observedAt,
  source: 'codex_app_server_account_rate_limits', accountFingerprint: 'mock fingerprint',
  email: 'mock email', token: 'mock token', raw: 'mock raw response',
  buckets: [
   { limitId: 'other', primary: { usedPercent: 0, durationMinutes: 300, resetsAt: reset } },
   { limitId: 'codex', primary: { usedPercent: 130, durationMinutes: 10_080 },
    secondary: { usedPercent: 60, durationMinutes: 300, resetsAt: reset } },
  ],
 };
 let invocation;
 const provider = localAccountLimits((file,args,options,callback) => {
  invocation={file,args,options}; callback(null,JSON.stringify(sample));
 }, { CODEX_MONITOR_BRIDGE_NODE: process.execPath, CODEX_MONITOR_BRIDGE_BUNDLE: join(homedir(),'bridge-fixture.mjs') });
 assert.deepEqual(await provider('ivan'),sample);
 assert.deepEqual(invocation.args,[join(homedir(),'bridge-fixture.mjs'),'monitor-quota','ivan']);
 assert.equal(invocation.options.shell,false);
 assert.equal(invocation.options.timeout,40000);
 assert.equal(await provider('invalid'),null);
 const expected = { observedAt: Date.parse(observedAt), fiveHour: { remaining: 40, resetsAt: Date.parse(reset) },
  weekly: { remaining: 0, resetsAt: null }, stale: false };
 const unavailable = { observedAt: null, fiveHour: null, weekly: null, stale: false };
 assert.equal(projectQuota({ ...sample, identityVerified: false }, 'ivan'), null);
 assert.equal(projectQuota(sample, 'sonya'), null);
 assert.equal(projectQuota({ ...sample, buckets: [sample.buckets[0]] }, 'ivan').fiveHour, null);
 const legacy = { primary: { usedPercent: -1, durationMinutes: 300, resetsAt: 'invalid' } };
 assert.deepEqual(projectQuota({ ...sample, buckets: [legacy] }, 'ivan'), {
  observedAt: expected.observedAt, fiveHour: { remaining: 100, resetsAt: null }, weekly: null,
 });

 let tick = 0;
 let releaseIvan;
 const firstIvan = new Promise(resolve => { releaseIvan = resolve; });
 const calls = { ivan: 0, sonya: 0 };
 const readQuota = quotaReader(profile => {
  calls[profile]++;
  if (profile === 'ivan' && calls.ivan === 1) return firstIvan;
  if (profile === 'sonya' && calls.sonya === 2) return { ...sample, profileId: 'sonya' };
  throw Error('mock private error');
 }, () => tick);

 let fail = false;
 const s = server(() => { if (fail) throw Error(); return data; }, readQuota, 18765, ()=>checkData);
 await new Promise((ok,no) => s.listen(18765,'127.0.0.1',ok).once('error',no));
 try {
  const base = 'http://127.0.0.1:18765';
  const route = profile => base+'/api/quotas/'+profile;
  const fetchQuota = async profile => {
   const response = await fetch(route(profile));
   assert.equal(response.status, 200);
   assert.equal(response.headers.get('cache-control'), 'no-store');
   return response.json();
  };
  assert.equal((await fetch(base)).status,200);
  assert.equal((await fetch(base+'/app.js')).status,200);
  assert.equal((await fetch(base+'/style.css')).status,200);
  assert.deepEqual(await(await fetch(base+'/api/status')).json(),data);
  assert.deepEqual(await(await fetch(base+'/api/checks')).json(),checkData);
  for (const url of [base+'/api/status',base+'/api/checks', route('ivan')]) {
   assert.equal((await fetch(url,{method:'POST'})).status,403);
   assert.equal((await fetch(url,{headers:{'Sec-Fetch-Site':'cross-site'}})).status,403);
   const hostStatus = await new Promise((resolve,reject) => {
    get(url, { headers: { Host: 'example.test' } }, response => {
     response.resume();
     resolve(response.statusCode);
    }).once('error', reject);
   });
   assert.equal(hostStatus,403);
  }
  assert.equal((await fetch(base+'/unknown')).status,404);
  assert.equal((await fetch(route('unknown'))).status,404);
  assert.deepEqual(calls, { ivan: 0, sonya: 0 });
  const pending = [readQuota('ivan'), readQuota('ivan')];
  fail = true;
  assert.equal((await fetch(base+'/api/status')).status,503);
  assert.deepEqual(await fetchQuota('sonya'), unavailable);
  assert.deepEqual(calls, { ivan: 1, sonya: 1 });
  releaseIvan(sample);
  assert.deepEqual(await Promise.all(pending), [expected, expected]);
  tick = quotaInterval-1;
  assert.deepEqual(await fetchQuota('ivan'), expected);
  assert.deepEqual(await fetchQuota('sonya'), unavailable);
  assert.deepEqual(calls, { ivan: 1, sonya: 1 });
  tick++;
  assert.deepEqual(await Promise.all([fetchQuota('ivan'), fetchQuota('sonya')]), [{ ...expected, stale: true }, expected]);
  assert.deepEqual(await fetchQuota('ivan'), { ...expected, stale: true });
  assert.deepEqual(calls, { ivan: 2, sonya: 2 });
 } finally {
  releaseIvan(sample);
  await new Promise(ok=>s.close(ok));
 }

 const createElement = tag => ({ tag, children: [], append(...children) { this.children.push(...children); },
  replaceChildren() { this.children = []; }, setAttribute() {}, addEventListener(event, callback) { this[event] = callback; } });
 const nodes = new Map(['cards','connection','updated','refresh','checks','checks-status'].map(id => [id,createElement('div')]));
 const requests = [];
 const browser = {
  document: { createElement, getElementById: id => nodes.get(id) },
  fetch: url => { requests.push(url); return new Promise(() => {}); }, AbortSignal, performance, clearTimeout,
  setInterval: (callback, ms) => assert.equal(ms, 5000), sample: expected,
 };
 const block = runInNewContext(js+"\nquotas.get('ivan').data={...sample,stale:true}; quotaBlock('ivan');", browser);
 const [fiveHour, weekly, status] = block.children.slice(1);
 assert.equal(fiveHour.children[1].value, 40);
 assert.equal(fiveHour.children[1].className, 'warn');
 assert.match(fiveHour.children[2].textContent, /19:15.*НСК/);
 assert.equal(weekly.children[1].value, 0);
 assert.equal(weekly.children[1].className, 'bad');
 assert.match(status.textContent, /Устарело.*08:00/);
 const partial = runInNewContext("quotas.get('ivan').data={...sample,fiveHour:{remaining:41,resetsAt:null},weekly:null}; quotaBlock('ivan');", browser);
 assert.equal(partial.children[1].children[1].className, 'good');
 assert.equal(partial.children[2].children[0].children[1].textContent, 'Недоступно');
 nodes.get('refresh').click();
 assert.deepEqual(requests, ['/api/status', '/api/quotas/ivan', '/api/quotas/sonya','/api/checks']);
 browser.sampleChecks=checkData;
 const rendered=runInNewContext('renderChecks(sampleChecks); checksRoot;', browser);
 assert.equal(rendered.children.length,2);
 console.log('PASS: task projection and API, verified quota projection and privacy, independent failures, deduplication, rate protection, stale fallback, and Novosibirsk quota rendering');
}
if(process.argv.includes('--self-test'))await test();else{const s=server(readLocal,quotaReader(localAccountLimits()));s.on('error',e=>{console.error('Monitor could not start: '+e.code);process.exitCode=1});s.listen(port,'127.0.0.1',()=>console.log('Codex Monitor: http://127.0.0.1:'+port+'  (Ctrl+C to stop)'));}
