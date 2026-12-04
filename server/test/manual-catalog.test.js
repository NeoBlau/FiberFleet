import { beforeEach, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../app.js';
import { createSession } from '../auth.js';
let db,server,base,token,tractor,trailer;
async function api(method,path,body,extra={}){const r=await fetch(base+path,{method,headers:{'content-type':'application/json',authorization:`Bearer ${token}`,...extra},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()};}
const workCount=()=>db.prepare('SELECT COUNT(*) AS n FROM work_types').get().n;
async function repair(custom,other={}){const r=await api('POST','/orders',{tractor_id:tractor,trailer_id:trailer,defects:{custom},...other});assert.equal(r.status,201,JSON.stringify(r.data));return r.data;}
async function legacy(name='Ремонт автономки'){
 const o=await repair([]);const id=db.prepare("INSERT INTO tasks(order_id,vehicle_type,vehicle_id,description,reason,source,seq,priority,hours,price,salary,status) VALUES (?,'tractor',?,?,'Вписано вручную','manual',2,3,3,8100,2592,'planned')").run(o.id,tractor,name).lastInsertRowid;
 return db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
}
beforeEach(async()=>{
 process.env.FF_ADMIN_PASSWORD='LocalManualCatalog2026';process.env.FF_DEMO_USERS='0';const app=createApp({dbFile:':memory:'});db=app.locals.db;
 tractor=db.prepare('SELECT id FROM tractors LIMIT 1').get().id;trailer=db.prepare('SELECT id FROM trailers LIMIT 1').get().id;
 await new Promise(r=>server=app.listen(0,r));base=`http://127.0.0.1:${server.address().port}/api`;
 token=(await api('POST','/auth/login',{login:'admin',password:process.env.FF_ADMIN_PASSWORD})).data.token;
});
afterEach(async()=>{await new Promise(r=>server.close(r));db.close();});

test('preview is read-only; saving registers custom and maintenance work atomically with correct prices and permits',async()=>{
 const input={tractor_id:tractor,defects:{items:{eng_to:{state:'ok',custom:[{name:'Фильтр автономки',hours:.5}]}},custom:[{name:'Ремонт автономки',hours:3,priority:3,vehicle_type:'tractor'}]}};
 const n=workCount();const preview=await api('POST','/orders/preview',input);assert.equal(preview.status,200);assert.equal(workCount(),n);
 const r=await api('POST','/orders',input);assert.equal(r.status,201,JSON.stringify(r.data));assert.equal(workCount(),n+2);
 const works=(await api('GET','/work-types')).data;
 for(const t of r.data.tasks){const w=works.find(w=>w.id===t.work_type_id);assert.ok(w);assert.equal(w.category,'Дополнительные работы');assert.equal(w.applies_to,'tractor');assert.equal(w.access_all,1);for(const field of ['hours','price','salary'])assert.equal(w[field],t[field]);assert.ok(t.employee_id);}
 assert.equal(r.data.tasks.find(t=>t.description==='Ремонт автономки').hours,3);
});
test('same name and vehicle are reused across repairs; existing norms, prices and employee permissions are not overwritten',async()=>{
 const first=await repair([{name:'Ремонт автономки',hours:3}]);const before=db.prepare('SELECT * FROM work_types WHERE id=?').get(first.tasks[0].work_type_id);
 const second=await repair([{name:'  РЕМОНТ   автономки ',hours:1}]);assert.equal(second.tasks[0].work_type_id,before.id);assert.equal(second.tasks[0].hours,1);
 assert.deepEqual(db.prepare('SELECT * FROM work_types WHERE id=?').get(before.id),before);
});
test('exact catalog matches retain restricted permits; similar names are distinct entries',async()=>{
 const w=db.prepare("SELECT * FROM work_types WHERE access_all=0 AND applies_to IN ('tractor','any') AND external=0 LIMIT 1").get();
 const o=await repair([{name:w.name,hours:2}]);assert.equal(o.tasks[0].work_type_id,w.id);
 const permitted=db.prepare('SELECT employee_id FROM work_type_access WHERE work_type_id=?').all(w.id).map(r=>r.employee_id);if(o.tasks[0].employee_id)assert.ok(permitted.includes(o.tasks[0].employee_id));
 assert.equal(db.prepare('SELECT access_all FROM work_types WHERE id=?').get(w.id).access_all,0);
 const similar=await repair([{name:w.name+' — уточнение',hours:2}]);assert.notEqual(similar.tasks[0].work_type_id,w.id);
});
test('vehicle-specific records stay distinct, universal records can be reused',async()=>{
 const a=await repair([{name:'Контрольный ремонт',hours:1,vehicle_type:'tractor'}]);const b=await repair([{name:'Контрольный ремонт',hours:1,vehicle_type:'trailer'}]);assert.notEqual(a.tasks[0].work_type_id,b.tasks[0].work_type_id);
 const r=await api('POST','/work-types',{name:'Общая проверка',category:'Контроль',hours:1,applies_to:'any'});
 const c=await repair([{name:'Общая проверка',hours:1,vehicle_type:'tractor'},{name:'Общая проверка',hours:1,vehicle_type:'trailer'}]);assert.ok(c.tasks.every(t=>t.work_type_id===r.data.id));
});
test('ambiguous and inactive matches roll back all newly created records and the repair',async()=>{
 for(const options of [{duplicate:true},{inactive:true}]){
  const name=options.duplicate?'Две записи':'Отключённая запись';const r=await api('POST','/work-types',{name,category:'Контроль',hours:1,applies_to:'tractor'});
  if(options.duplicate)await api('POST','/work-types',{name,category:'Другая категория',hours:1,applies_to:'tractor'});else db.prepare('UPDATE work_types SET active=0 WHERE id=?').run(r.data.id);
  const n=workCount(),orders=db.prepare('SELECT COUNT(*) AS n FROM repair_orders').get().n;
  const failed=await api('POST','/orders',{tractor_id:tractor,defects:{custom:[{name:'Новая до ошибки',hours:1},{name,hours:1}]}});
  assert.equal(failed.status,400);assert.equal(workCount(),n);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM repair_orders').get().n,orders);
 }
});
test('legacy planned task is published and linked without changing entered values, assignee, schedule or other tasks; repeated click is idempotent',async()=>{
 const t=await legacy();const e=db.prepare('SELECT id FROM employees WHERE active=1 AND general_access=1 AND is_external=0 LIMIT 1').get();
 db.prepare('UPDATE tasks SET employee_id=?,assigned_manual=1 WHERE id=?').run(e.id,t.id);const before=db.prepare('SELECT * FROM tasks WHERE id=?').get(t.id);const schedules=db.prepare('SELECT * FROM schedule').all();const n=workCount();
 const r=await api('POST',`/tasks/${t.id}/catalog`,{version:t.updated_at});assert.equal(r.status,200,JSON.stringify(r.data));assert.equal(workCount(),n+1);
 const saved=db.prepare('SELECT * FROM tasks WHERE id=?').get(t.id);assert.ok(saved.work_type_id);
 for(const key of Object.keys(before).filter(k=>!['work_type_id','updated_at'].includes(k)))assert.deepEqual(saved[key],before[key],key);
 const w=db.prepare('SELECT * FROM work_types WHERE id=?').get(saved.work_type_id);assert.equal(w.name,'Ремонт автономки');assert.equal(w.hours,3);assert.equal(w.price,8100);assert.equal(w.salary,2592);assert.deepEqual(db.prepare('SELECT * FROM schedule').all(),schedules);
 assert.equal((await api('POST',`/tasks/${t.id}/catalog`,{version:t.updated_at})).status,200);assert.equal(workCount(),n+1);
});
test('legacy task publication checks version, status and work sessions before any catalog writes',async()=>{
 const t=await legacy();const n=workCount();assert.equal((await api('POST',`/tasks/${t.id}/catalog`,{version:'stale'})).status,409);assert.equal(workCount(),n);
 for(const status of ['in_progress','paused','done','cancelled']){db.prepare('UPDATE tasks SET status=? WHERE id=?').run(status,t.id);assert.equal((await api('POST',`/tasks/${t.id}/catalog`,{version:t.updated_at})).status,400);assert.equal(workCount(),n);}
 db.prepare("UPDATE tasks SET status='planned',elapsed_minutes=10 WHERE id=?").run(t.id);assert.equal((await api('POST',`/tasks/${t.id}/catalog`,{version:t.updated_at})).status,400);assert.equal(workCount(),n);
});
test('reusing a restricted catalog record cannot bypass employee eligibility and is atomic',async()=>{
 const w=db.prepare("SELECT * FROM work_types WHERE access_all=0 AND external=0 AND applies_to IN ('tractor','any') LIMIT 1").get();const t=await legacy(w.name);
 const e=db.prepare('SELECT id FROM employees WHERE active=1 AND id NOT IN (SELECT employee_id FROM work_type_access WHERE work_type_id=?) LIMIT 1').get(w.id);assert.ok(e);db.prepare('UPDATE tasks SET employee_id=?,assigned_manual=1 WHERE id=?').run(e.id,t.id);
 const before=db.prepare('SELECT * FROM tasks WHERE id=?').get(t.id),n=workCount();const r=await api('POST',`/tasks/${t.id}/catalog`,{version:t.updated_at});assert.equal(r.status,400);assert.match(r.data.error,/нет допуска/);assert.equal(workCount(),n);assert.deepEqual(db.prepare('SELECT * FROM tasks WHERE id=?').get(t.id),before);
});
test('closed repair and earlier actual work sessions cannot be relinked by publication',async()=>{
 const t=await legacy(),n=workCount();db.prepare("UPDATE repair_orders SET status='done' WHERE id=?").run(t.order_id);
 assert.equal((await api('POST',`/tasks/${t.id}/catalog`,{version:t.updated_at})).status,400);assert.equal(workCount(),n);
 db.prepare("UPDATE repair_orders SET status='planned' WHERE id=?").run(t.order_id);
 db.prepare('INSERT INTO task_work_sessions(task_id,started_at,ended_at,minutes) VALUES (?,?,?,5)').run(t.id,'2026-12-04T08:00:00Z','2026-12-04T08:05:00Z');
 assert.equal((await api('POST',`/tasks/${t.id}/catalog`,{version:t.updated_at})).status,400);assert.equal(workCount(),n);
 assert.equal(db.prepare('SELECT work_type_id FROM tasks WHERE id=?').get(t.id).work_type_id,null);
});
test('operator can publish legacy work; master and mechanic cannot; offline retry creates only one catalog entry',async()=>{
 const t=await legacy();const n=workCount();const adminToken=token;
 for(const role of ['master','mechanic','operator']){
  const id=db.prepare('INSERT INTO users(login,name,pass_hash,role) VALUES (?,?,?,?)').run('local-'+role,role,'unused',role).lastInsertRowid;token=createSession(db,id);
  const r=await api('POST',`/tasks/${t.id}/catalog`,{version:t.updated_at},{'x-op-id':'catalog-'+role});assert.equal(r.status,role==='operator'?200:403,JSON.stringify(r.data));
  if(role==='operator')assert.equal((await api('POST',`/tasks/${t.id}/catalog`,{version:t.updated_at},{'x-op-id':'catalog-'+role})).status,200);
 }
 assert.equal(workCount(),n+1);token=adminToken;
});
