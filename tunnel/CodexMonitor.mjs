import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';

const active = ['running', 'cancelling', 'awaiting_approval'];
const states = [...active, 'completed', 'failed', 'cancelled', 'timed_out', 'expired', 'interrupted'];
const profiles = ['ivan', 'sonya'];
const projects = ['fableshot', 'codex-bridge'];
const dbPath = join(process.env.CODEX_BRIDGE_STATE || join(homedir(), '.codex-bridge'), 'tasks.sqlite');
const port = 8765;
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
const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Codex Monitor</title><link rel="stylesheet" href="/style.css"><script src="/app.js" defer></script></head><body><main><header><div><div class="eyebrow">BRIDGE / LOCAL MONITOR</div><h1>Codex Monitor</h1><p>Ваня и Соня · задачи Bridge</p></div><div id="connection" role="status">Подключение…</div></header><div id="cards" class="grid"></div><footer><span id="updated">Ожидаем данные</span><button id="refresh">Обновить</button></footer><p class="note">Статусы из локальной базы Bridge. Сохранённое состояние «работает» не гарантирует, что процесс жив. Только чтение, без модельных запросов. Обновление каждые 5 секунд.</p></main></body></html>`;
const css = `:root{color-scheme:dark;font:16px/1.5 system-ui,sans-serif;background:#10131a;color:#ecedf2}*{box-sizing:border-box}body{margin:0}main{max-width:920px;margin:0 auto;padding:36px 20px}header,footer,.top{display:flex;align-items:center;justify-content:space-between;gap:12px}h1{font-size:clamp(28px,5vw,40px);margin:8px 0 0;letter-spacing:-.04em}p{color:#a7afc0;margin:4px 0}.eyebrow{font-size:11px;letter-spacing:.18em;color:#a7afc0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,290px),1fr));gap:16px;margin:28px 0}.card{background:#1b202b;border:1px solid #343b49;border-radius:20px;padding:20px}h2{font-size:23px;margin:0}.task{border-top:1px solid #343b49;padding:16px 0 0;margin-top:16px}.label{font-size:12px;color:#a7afc0}.stat{font-size:24px;font-weight:650;font-variant-numeric:tabular-nums}.pair{display:flex;justify-content:space-between;margin-top:12px;gap:12px}.good{color:#65dfac}.warn{color:#f5c46b}.bad{color:#f48d95}.neutral{color:#a7afc0}.pill{border:1px solid currentColor;border-radius:20px;padding:4px 9px;font-size:12px;font-weight:600;white-space:nowrap}button{background:#272e3c;color:inherit;border:1px solid #444d61;border-radius:8px;padding:8px 14px;cursor:pointer}footer,.note{font-size:12px;color:#a7afc0}.note{margin-top:18px}#connection{font-size:13px;text-align:right}.project{font-weight:600;margin:8px 0}.small{font-size:12px;color:#a7afc0}`;
const js = `const cards=document.getElementById('cards'),connection=document.getElementById('connection'),updated=document.getElementById('updated');
const names={ivan:'Ваня',sonya:'Соня'},projects={fableshot:'FableShot', 'codex-bridge':'Codex Bridge'};
const labels={running:'Работает',cancelling:'Останавливается',awaiting_approval:'В очереди / ожидает',completed:'Завершено',failed:'Ошибка',cancelled:'Отменено',timed_out:'Таймаут',expired:'Истекло',interrupted:'Прервано'};
let busy=false,last=null;function el(tag,txt,cls){const n=document.createElement(tag);if(txt!==undefined)n.textContent=txt;if(cls)n.className=cls;return n}function duration(ms){const s=Math.max(0,Math.floor(ms/1000));return [Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(x=>String(x).padStart(2,'0')).join(':')}
function render(data){cards.replaceChildren();for(const id of ['ivan','sonya']){const card=el('section',undefined,'card'),top=el('div',undefined,'top');const tasks=data.tasks.filter(t=>t.profile===id),live=tasks.filter(t=>['running','cancelling','awaiting_approval'].includes(t.state)),shown=live.length?live:tasks.slice(0,1);top.append(el('h2',names[id]),el('span',live.length?'Активных: '+live.length:'Свободен','pill '+(live.length?'good':'neutral')));card.append(top);if(!shown.length)card.append(el('p','Нет задач в базе'));for(const t of shown){const block=el('div',undefined,'task'),stale=live.includes(t)&&data.observedAt-t.updated>120000;block.append(el('span',labels[t.state]||t.state,'pill '+(t.state==='completed'||t.state==='running'&&!stale?'good':stale||live.includes(t)?'warn':'bad')),el('div',projects[t.project]+' · '+t.kind,'project'),el('div','Задача '+t.id,'small'));const pair=el('div',undefined,'pair');for(const [label,value] of [['Время',duration((live.includes(t)?data.observedAt:t.updated)-(t.started||t.created))],['Checkpoint',t.checkpoint===null?'—':'r'+t.checkpoint]]){const col=el('div');col.append(el('div',label,'label'),el('div',value,'stat'));pair.append(col)}block.append(pair,el('div','Последняя запись: '+new Date(t.updated).toLocaleTimeString('ru-RU'),'small'));if(stale)block.append(el('p','Давно нет обновлений: процесс не подтверждён','warn'));card.append(block)}cards.append(card)}}
async function refresh(){if(busy)return;busy=true;try{const r=await fetch('/api/status',{cache:'no-store',signal:AbortSignal.timeout(4000)});if(!r.ok)throw Error();last=await r.json();render(last);connection.textContent='● База доступна';connection.className='good';updated.textContent='Обновлено: '+new Date(last.observedAt).toLocaleTimeString('ru-RU')}catch{connection.textContent='● Нет свежих данных';connection.className='bad';updated.textContent=last?'Устаревшие данные: '+new Date(last.observedAt).toLocaleTimeString('ru-RU'):'База недоступна'}finally{busy=false}}document.getElementById('refresh').addEventListener('click',refresh);refresh();setInterval(refresh,5000);`;
function server(read, expectedPort=port) {
 return createServer((req,res)=>{
  const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",'Referrer-Policy':'no-referrer'};
  const send=(status,type,body)=>{res.writeHead(status,{...headers,'Content-Type':type});res.end(body)};
  if(!['127.0.0.1:'+expectedPort,'localhost:'+expectedPort].includes(req.headers.host)||req.method!=='GET'||(req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']==='cross-site'))return send(403,'text/plain','Forbidden');
  if(req.url==='/')return send(200,'text/html; charset=utf-8',html);
  if(req.url==='/app.js')return send(200,'text/javascript; charset=utf-8',js);
  if(req.url==='/style.css')return send(200,'text/css; charset=utf-8',css);
  if(req.url==='/api/status'){try{return send(200,'application/json; charset=utf-8',JSON.stringify(read()))}catch{return send(503,'application/json','{"error":"Database unavailable"}')}}
  return send(404,'text/plain','Not found');
 });
}
function readLocal(){const db=new DatabaseSync(dbPath,{readOnly:true,timeout:0});try{db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=0');return snapshot(db)}finally{db.close()}}
async function test(){const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE tasks(id TEXT,state TEXT,created INTEGER,updated INTEGER,approved INTEGER,spec TEXT);CREATE TABLE task_checkpoints(task_id TEXT,revision INTEGER,created INTEGER,terminal INTEGER)');const add=db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?)');for(const [i,state,profile,project] of [[1,'completed','ivan','fableshot'],[2,'running','ivan','fableshot'],[3,'completed','sonya','codex-bridge'],[4,'running','unknown','fableshot'],[5,'running','sonya','private']])add.run('00000000-0000-4000-8000-00000000000'+i,state,i,i,i,JSON.stringify({profileId:profile,projectId:project,kind:'edit',prompt:'private example'}));db.exec("INSERT INTO task_checkpoints VALUES('00000000-0000-4000-8000-000000000002',7,2,0)");const data=snapshot(db);assert.equal(data.tasks.length,2);assert.equal(data.tasks.find(t=>t.profile==='ivan').checkpoint,7);assert.equal(data.tasks.find(t=>t.profile==='sonya').state,'completed');assert(!JSON.stringify(data).includes('private example'));let fail=false;const s=server(()=>{if(fail)throw Error();return data},18765);await new Promise((ok,no)=>s.listen(18765,'127.0.0.1',ok).once('error',no));try{const base='http://127.0.0.1:18765';assert.equal((await fetch(base)).status,200);assert.equal((await fetch(base+'/app.js')).status,200);assert.equal((await fetch(base+'/style.css')).status,200);assert.deepEqual(await(await fetch(base+'/api/status')).json(),data);assert.equal((await fetch(base+'/api/status',{method:'POST'})).status,403);assert.equal((await fetch(base+'/api/status',{headers:{'Sec-Fetch-Site':'cross-site'}})).status,403);assert.equal((await fetch(base+'/unknown')).status,404);fail=true;assert.equal((await fetch(base+'/api/status')).status,503);console.log('PASS: database projection, profile/status selection, checkpoint, privacy, HTML/CSS/JS/API, forbidden writes, cross-site, 404, unavailable database')}finally{await new Promise(ok=>s.close(ok));db.close()}}
if(process.argv.includes('--self-test'))await test();else{const s=server(readLocal);s.on('error',e=>{console.error('Monitor could not start: '+e.code);process.exitCode=1});s.listen(port,'127.0.0.1',()=>console.log('Codex Monitor: http://127.0.0.1:'+port+'  (Ctrl+C to stop)'));}
