import {beforeEach,afterEach,test} from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../app.js';
let db,server,base,token,work,slastunov;
async function api(method,path,body){const r=await fetch(base+path,{method,headers:{'content-type':'application/json',authorization:`Bearer ${token}`},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()};}
async function custom(){
 const tractor=db.prepare('SELECT id FROM tractors LIMIT 1').get();
 const r=await api('POST','/orders',{tractor_id:tractor.id,defects:{custom:[{name:'Осмотр осей тягача',hours:1,vehicle_type:'tractor',priority:4}]}});
 assert.equal(r.status,201,JSON.stringify(r.data));
 const t=r.data.tasks.find(t=>t.description==='Осмотр осей тягача');
 // Existing installations may contain manual tasks saved before automatic catalog registration.
 db.prepare('UPDATE tasks SET work_type_id=NULL,price=2640,salary=666 WHERE id=?').run(t.id);
 return {order:r.data,task:db.prepare('SELECT * FROM tasks WHERE id=?').get(t.id)};
}
beforeEach(async()=>{
 process.env.FF_ADMIN_PASSWORD='LocalCatalogLink2026';process.env.FF_DEMO_USERS='0';
 const app=createApp({dbFile:':memory:'});db=app.locals.db;
 slastunov=db.prepare("SELECT * FROM employees WHERE name='Сластунов'").get();
 db.prepare('UPDATE employees SET general_access=0 WHERE id=?').run(slastunov.id);
 work=db.prepare("SELECT * FROM work_types WHERE name='Осмотр оси (суппорта, колодки,диски,амортизатора)'").get();
 assert.ok(db.prepare('SELECT 1 FROM work_type_access WHERE work_type_id=? AND employee_id=?').get(work.id,slastunov.id));
 await new Promise(r=>server=app.listen(0,r));base=`http://127.0.0.1:${server.address().port}/api`;
 token=(await api('POST','/auth/login',{login:'admin',password:process.env.FF_ADMIN_PASSWORD})).data.token;
});
afterEach(async()=>{await new Promise(r=>server.close(r));db.close();});

test('manual task with same meaning does not inherit catalog permits; explicit link fixes Slastunov without broadening access',async()=>{
 const {order,task}=await custom();
 assert.equal(task.work_type_id,null);
 let r=await api('PUT',`/tasks/${task.id}`,{employee_id:slastunov.id});assert.equal(r.status,400);assert.match(r.data.error,/вручную.*справочник/);
 r=await api('PUT',`/tasks/${task.id}`,{work_type_id:work.id,employee_id:slastunov.id});assert.equal(r.status,200,JSON.stringify(r.data));
 const saved=r.data.tasks.find(t=>t.id===task.id);
 assert.equal(saved.work_type_id,work.id);assert.equal(saved.employee_id,slastunov.id);
 for(const k of ['id','order_id','vehicle_id','description','hours','price','salary','priority','seq'])assert.equal(saved[k],task[k],k);
 assert.equal(db.prepare('SELECT general_access FROM employees WHERE id=?').get(slastunov.id).general_access,0);
 assert.equal(r.data.tasks.length,order.tasks.length);
 assert.equal((await api('POST',`/tasks/${task.id}/status`,{status:'in_progress'})).status,200);
});

test('catalog norms and amounts are copied only when explicitly requested',async()=>{
 const {task}=await custom();const r=await api('PUT',`/tasks/${task.id}`,{work_type_id:work.id,use_catalog_values:true,employee_id:slastunov.id});
 assert.equal(r.status,200);const t=r.data.tasks.find(t=>t.id===task.id);
 for(const key of ['hours','price','salary'])assert.equal(t[key],work[key]);
});

test('link cannot bypass selected employee permit and is atomic',async()=>{
 const {task}=await custom();const denied=db.prepare("SELECT id FROM employees WHERE name='Чешуин'").get();
 const r=await api('PUT',`/tasks/${task.id}`,{work_type_id:work.id,use_catalog_values:true,employee_id:denied.id});
 assert.equal(r.status,400);assert.match(r.data.error,/нет допуска/);
 assert.deepEqual(db.prepare('SELECT * FROM tasks WHERE id=?').get(task.id),task);
});

test('a previous manual assignee must be valid for the new record or explicitly released to automatic assignment',async()=>{
 const {task}=await custom();const e=db.prepare("SELECT id FROM employees WHERE name='Чешуин'").get();
 assert.equal((await api('PUT',`/tasks/${task.id}`,{employee_id:e.id})).status,200);
 assert.equal((await api('PUT',`/tasks/${task.id}`,{work_type_id:work.id})).status,400);
 const r=await api('PUT',`/tasks/${task.id}`,{work_type_id:work.id,employee_id:null});assert.equal(r.status,200);
 const t=r.data.tasks.find(t=>t.id===task.id);assert.notEqual(t.employee_id,e.id);assert.equal(t.assigned_manual,0);
});

test('inactive or wrong-vehicle catalog records and empty identities are rejected',async()=>{
 const {task}=await custom();
 const other=await api('POST','/work-types',{name:'Только прицеп',category:'Проверка',hours:1,applies_to:'trailer',access_all:true});
 for(const id of [null,0,-1,'abc',true,[],{},other.data.id])assert.equal((await api('PUT',`/tasks/${task.id}`,{work_type_id:id})).status,400);
 db.prepare('UPDATE work_types SET active=0 WHERE id=?').run(work.id);
 assert.equal((await api('PUT',`/tasks/${task.id}`,{work_type_id:work.id})).status,400);
});

test('started or completed tasks retain their original identity and facts',async()=>{
 for(const status of ['in_progress','paused','done','cancelled']){
  const {task}=await custom();db.prepare('UPDATE tasks SET status=?,started_at=?,elapsed_minutes=12 WHERE id=?').run(status,new Date().toISOString(),task.id);
  const before=db.prepare('SELECT * FROM tasks WHERE id=?').get(task.id);
  assert.equal((await api('PUT',`/tasks/${task.id}`,{work_type_id:work.id})).status,400);
  assert.deepEqual(db.prepare('SELECT * FROM tasks WHERE id=?').get(task.id),before);
 }
});

test('catalog identity cannot be changed by a mechanic',async()=>{
 const {task}=await custom();
 const hash=db.prepare("SELECT pass_hash FROM users WHERE login='admin'").get().pass_hash;
 db.prepare("INSERT INTO users(login,name,pass_hash,role,employee_id) VALUES ('mechanic_test','Тест',?,'mechanic',?)").run(hash,slastunov.id);
 token=(await api('POST','/auth/login',{login:'mechanic_test',password:process.env.FF_ADMIN_PASSWORD})).data.token;
 assert.equal((await api('PUT',`/tasks/${task.id}`,{work_type_id:work.id})).status,403);
});


test('stale editor cannot replace a catalog link after another change',async()=>{
 const {task}=await custom();db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run('2099-01-01T00:00:00.000Z',task.id);
 const r=await api('PUT',`/tasks/${task.id}`,{work_type_id:work.id,version:task.updated_at});
 assert.equal(r.status,409);assert.equal(db.prepare('SELECT work_type_id FROM tasks WHERE id=?').get(task.id).work_type_id,null);
});
