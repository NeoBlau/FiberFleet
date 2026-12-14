import { beforeEach, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../app.js';
import { createSession } from '../auth.js';
const AXLE='Осмотр оси (суппорта, колодки,диски,амортизатора)';
const FULL='Полная переборка суппорта (внутренний механизм+направляющие, со снятием суппортов)';
const IN_PLACE='Замена РМК (смазка, переборка внутреннего механизма без снятия суппорта)';
const key=name=>'Тормозная система::'+name;
let db,server,base,token,tractor,trailer;
async function api(method,path,body){const r=await fetch(base+path,{method,headers:{'content-type':'application/json',authorization:`Bearer ${token}`},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()};}
async function plan(items,other={}){const r=await api('POST','/orders/preview',{tractor_id:tractor,trailer_id:trailer,defects:{items},...other});assert.equal(r.status,200,JSON.stringify(r.data));return r.data;}
const names=p=>p.tasks.map(t=>t.description);
beforeEach(async()=>{
 process.env.FF_ADMIN_PASSWORD='LocalAxleCaliper2026';process.env.FF_DEMO_USERS='0';const app=createApp({dbFile:':memory:'});db=app.locals.db;
 tractor=db.prepare('SELECT id FROM tractors LIMIT 1').get().id;trailer=db.prepare('SELECT id FROM trailers LIMIT 1').get().id;
 await new Promise(r=>server=app.listen(0,r));base=`http://127.0.0.1:${server.address().port}/api`;token=(await api('POST','/auth/login',{login:'admin',password:process.env.FF_ADMIN_PASSWORD})).data.token;
});
afterEach(async()=>{await new Promise(r=>server.close(r));db.close();});

test('explicit axle inspection works without maintenance rule in both preview and saved order; stored catalog amounts and permits apply',async()=>{
 db.prepare("DELETE FROM maintenance_rules WHERE key='axle_inspection'").run();const work=db.prepare('SELECT * FROM work_types WHERE name=?').get(AXLE);
 db.prepare('UPDATE work_types SET hours=1.5,price=4321,salary=987 WHERE id=?').run(work.id);
 const allowed=db.prepare('SELECT employee_id FROM work_type_access WHERE work_type_id=?').all(work.id).map(r=>r.employee_id);
 const items={eng_axle_inspection:{state:'defect'}};const p=await plan(items,{tractor_mileage:1200000});assert.deepEqual(names(p),[AXLE]);assert.equal(p.warnings.length,0);
 const r=await api('POST','/orders',{tractor_id:tractor,tractor_mileage:1200000,defects:{items}});assert.equal(r.status,201,JSON.stringify(r.data));assert.equal(r.data.tasks.length,1);
 const t=r.data.tasks[0];assert.equal(t.work_type_id,work.id);assert.equal(t.hours,1.5);assert.equal(t.price,4321);assert.equal(t.salary,987);assert.ok(allowed.includes(t.employee_id));
 assert.equal(db.prepare("SELECT COUNT(*) AS n FROM maintenance_rules WHERE key='axle_inspection'").get().n,0,'no rule is silently created');
});
test('rule without a work link uses the default axle catalog work; configured different work takes priority',async()=>{
 db.prepare("UPDATE maintenance_rules SET work_type_id=NULL WHERE key='axle_inspection'").run();assert.ok(names(await plan({eng_axle_inspection:{state:'defect'}})).includes(AXLE));
 const r=await api('POST','/work-types',{name:'Особый осмотр осей',category:'Контроль',hours:2,applies_to:'tractor',access_all:1});
 db.prepare("UPDATE maintenance_rules SET work_type_id=? WHERE key='axle_inspection'").run(r.data.id);
 const p=await plan({eng_axle_inspection:{state:'defect'}});assert.deepEqual(names(p),['Особый осмотр осей']);
});
test('inactive configured/default axle work is reported; no wrong record or new catalog entry is substituted',async()=>{
 const n=db.prepare('SELECT COUNT(*) AS n FROM work_types').get().n;const w=db.prepare('SELECT * FROM work_types WHERE name=?').get(AXLE);db.prepare('UPDATE work_types SET active=0 WHERE id=?').run(w.id);
 const configured=await plan({eng_axle_inspection:{state:'defect'}});assert.equal(configured.tasks.length,0);assert.ok(configured.warnings.some(w=>w.includes('отключена')));
 db.prepare("DELETE FROM maintenance_rules WHERE key='axle_inspection'").run();const fallback=await plan({eng_axle_inspection:{state:'defect'}});assert.equal(fallback.tasks.length,0);assert.ok(fallback.warnings.some(w=>w.includes('активная')));assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_types').get().n,n);
});
test('explicit not-required suppresses mileage inspection; independently overdue inspection is still planned',async()=>{
 assert.ok(names(await plan({}, {tractor_mileage:150000})).includes(AXLE));
 assert.ok(!names(await plan({eng_axle_inspection:{state:'ok'}},{tractor_mileage:150000})).includes(AXLE));
});
test('unlinked mileage rule does not silently add an axle charge to a caliper repair; explicit button still adds it',async()=>{
 db.prepare("UPDATE maintenance_rules SET work_type_id=NULL WHERE key='axle_inspection'").run();
 const caliper={positions:['tractor:1:L']};const p=await plan({br_calipers:caliper},{tractor_mileage:1200000});assert.deepEqual(names(p),[FULL]);assert.ok(p.warnings.some(w=>w.includes('Выполнить')));
 const explicit=await plan({br_calipers:caliper,eng_axle_inspection:{state:'defect'}},{tractor_mileage:1200000});assert.equal(names(explicit).filter(n=>n===AXLE).length,1);assert.equal(names(explicit).filter(n=>n===FULL).length,1);
});
test('marking caliper repairs defaults to full repair without automatic removal/installation or linked axle charge',async()=>{
 db.prepare("DELETE FROM maintenance_rules WHERE key='axle_inspection'").run();const p=await plan({br_calipers:{positions:['tractor:1:L']}});
 assert.deepEqual(names(p),[FULL]);assert.equal(p.tasks[0].location,'Тягач, ось 1, лев.');assert.ok(p.inspection.some(z=>z.item==='br_calipers'));assert.ok(p.recommendations.some(r=>r.item==='br_pads'));
});
test('full repair and repair in place create one priced work per position, including trailers when allowed by the catalog',async()=>{
 for(const [operation,name] of [['repair',FULL],['repair_in_place',IN_PLACE]]){
  db.prepare("UPDATE work_types SET applies_to='any' WHERE name=?").run(name);
  const positions=['tractor:1:L','tractor:2:R','trailer:2:L'];const p=await plan({eng_axle_inspection:{state:'ok'},br_calipers:{positions,operation}});
  assert.equal(p.tasks.length,3);assert.ok(p.tasks.every(t=>t.description===name));const w=db.prepare('SELECT * FROM work_types WHERE name=?').get(name);
  for(const t of p.tasks){assert.equal(t.work_type_id,w.id);assert.equal(t.price,w.price);assert.equal(t.hours,w.hours);assert.equal(t.salary,w.salary);}
  assert.equal(new Set(p.tasks.map(t=>t.location)).size,3);
 }
});
test('repair cannot bypass the vehicle scope of the catalog entry',async()=>{
 db.prepare("UPDATE work_types SET applies_to='tractor' WHERE name=?").run(FULL);
 const r=await api('POST','/orders/preview',{trailer_id:trailer,defects:{items:{br_calipers:{positions:['trailer:1:L'],operation:'repair'}}}});
 assert.equal(r.status,400);assert.match(r.data.error,/не подходит для прицепа/);
});
test('removal/installation is an explicit choice and respects front/rear and trailer positions',async()=>{
 const p=await plan({eng_axle_inspection:{state:'ok'},br_calipers:{positions:['tractor:1:L','tractor:2:R','trailer:1:L'],operation:'remove_install'}});
 assert.equal(p.tasks.length,3);assert.equal(p.tasks.find(t=>t.location==='Тягач, ось 1, лев.').description,'С/у суппорта перед');assert.equal(p.tasks.filter(t=>t.description==='С/у суппорта зад').length,2);assert.ok(!names(p).includes(AXLE));
});
test('legacy single repair checkbox is recognized without duplicate charge; mutually exclusive legacy choices require selection',async()=>{
 for(const name of [FULL,IN_PLACE])assert.deepEqual(names(await plan({br_calipers:{positions:['tractor:1:L'],options:[key(name)]}})),[name]);
 const r=await api('POST','/orders/preview',{tractor_id:tractor,defects:{items:{br_calipers:{positions:['tractor:1:L'],options:[key(FULL),key(IN_PLACE)]}}}});assert.equal(r.status,400);assert.match(r.data.error,/один вид/);
 const p=await plan({br_calipers:{positions:['tractor:1:L'],options:[key(FULL),key(IN_PLACE)],operation:'repair_in_place'}});assert.deepEqual(names(p),[IN_PLACE]);
});
test('separately requested axle inspection is retained exactly once alongside caliper repair',async()=>{
 db.prepare("DELETE FROM maintenance_rules WHERE key='axle_inspection'").run();const p=await plan({eng_axle_inspection:{state:'defect'},br_calipers:{positions:['tractor:1:L'],operation:'repair'}});assert.equal(p.tasks.length,2);assert.equal(names(p).filter(n=>n===AXLE).length,1);assert.equal(names(p).filter(n=>n===FULL).length,1);
});
test('invalid operation and conflicting legacy choices reject saves without changing tasks, orders, registry or history',async()=>{
 const before=db.prepare('SELECT * FROM work_types').all();for(const answer of [{operation:'unknown'},{options:[key(FULL),key(IN_PLACE)]}]){
  const r=await api('POST','/orders',{tractor_id:tractor,defects:{items:{br_calipers:{positions:['tractor:1:L'],...answer}}}});assert.equal(r.status,400);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM repair_orders').get().n,0);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,0);assert.deepEqual(db.prepare('SELECT * FROM work_types').all(),before);
 }
});
test('client receives mutually exclusive work choices and the manual axle fallback hint',async()=>{
 const c=(await api('GET','/checklist')).data;const items=c.sections.flatMap(s=>s.items),caliper=items.find(i=>i.id==='br_calipers'),axle=items.find(i=>i.id==='eng_axle_inspection');
 assert.equal(axle.manualWork,true);assert.equal(caliper.defaultOperation,'repair');assert.deepEqual(caliper.operations.map(o=>o.value),['repair','repair_in_place','remove_install']);assert.equal(caliper.options.length,0);
});
