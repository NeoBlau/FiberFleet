import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../app.js';
import { openDb } from '../db.js';

let server, base, token;
const api = async (method, url, body) => {
  const res = await fetch(base + url, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
};

before(async () => {
  const app = createApp({ dbFile: ':memory:' });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/api`;
  const r = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'admin', password: 'MaP4GB2zf6UT' }) });
  token = (await r.json()).token;
});
after(() => server.close());

const tractorByPlate = async (p) => (await api('GET', '/vehicles/tractor')).data.find((t) => t.plate === p);

test('несколько источников утечки воздуха объединяются в одну работу', async () => {
  const t = await tractorByPlate('Т970ОН58');
  const r = await api('POST', '/orders/preview', { tractor_id: t.id, trailer_id: t.trailer_id,
    defects: { items: { br_leak_tractor: { state: 'defect' }, br_leak_pedal: { state: 'defect' } } } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.tasks.filter((x) => x.description === 'Поиск и устранение утечки воздуха' && x.vehicle_type === 'tractor').length, 1);
});

test('дефект амортизатора не добавляет лишний осмотр оси', async () => {
  const t = await tractorByPlate('Т970ОН58');
  const r = await api('POST', '/orders/preview', { tractor_id: t.id, trailer_id: t.trailer_id,
    defects: { items: { sus_shocks: { positions: ['trailer:2:L'] } } } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.tasks.filter((x) => x.description === 'Осмотр оси (суппорта, колодки,диски,амортизатора)').length, 0);
});

test('замеры: колодка и диск ниже нормы → замена на этой позиции; показания сохраняются', async () => {
  const t = await tractorByPlate('Т970ОН58');
  const r = await api('POST', '/orders/preview', {
    tractor_id: t.id,
    defects: { items: { br_measure: { measure: { 'tractor:2:L': { pad: 3, disc: 35 }, 'tractor:2:R': { pad: 12, disc: 42 } } } } },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const pads = r.data.tasks.filter((x) => x.description === 'С/у колодок (диск) задние');
  assert.equal(pads.length, 1);
  assert.equal(pads[0].location, 'Тягач, ось 2, лев.');
  assert.ok(pads[0].reason.includes('по замеру'));
  assert.ok(r.data.tasks.some((x) => x.description === 'C/у тормозного диска(зад) Мерседес МАН' && x.location === 'Тягач, ось 2, лев.'));
  assert.ok(!r.data.tasks.some((x) => x.location === 'Тягач, ось 2, прав.' && /колодок|диска/.test(x.description)));
  const rd = r.data.readings.filter((x) => x.item === 'br_measure');
  assert.equal(rd.length, 2);
  assert.ok(rd.find((x) => x.label.includes('лев.')).bad);
  assert.ok(!rd.find((x) => x.label.includes('прав.')).bad);
});

test('давление измеряется только в 3-м контуре; старые значения контуров 1 и 2 игнорируются', async () => {
  const t = await tractorByPlate('К531НК95');
  const low = await api('POST', '/orders/preview', { tractor_id: t.id, defects: { items: { br_pressure: { values: ['6.2'] } } } });
  assert.ok(low.data.tasks.some((x) => x.description === 'Поиск и устранение утечки воздуха'));
  assert.ok(low.data.readings.find((x) => x.item === 'br_pressure').bad);
  const okp = await api('POST', '/orders/preview', { tractor_id: t.id, defects: { items: { br_pressure: { values: ['9.1', '2.0', '12.5'] } } } });
  assert.equal(okp.data.tasks.length, 0);
  assert.equal(okp.data.readings.find((x) => x.item === 'br_pressure').bad, false);
});

test('осмотр осей по пробегу 150 тысяч создаёт работу осмотра', async () => {
  const t = await tractorByPlate('Т970ОН58');
  const r = await api('POST', '/orders/preview', { tractor_id: t.id, tractor_mileage: 150000,
    defects: { items: {} } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.tasks.some((x) => x.description === 'Осмотр оси (суппорта, колодки,диски,амортизатора)'));
});

test('изменение стоимости нормо-часа пересчитывает зарплату всех работ каталога', async () => {
  const before = (await api('GET', '/work-types')).data;
  const settings = (await api('GET', '/settings')).data;
  const changedRate = Number(settings.salary_rate) + 0.01;
  const saved = await api('PUT', '/settings', { norm_hour_price: Number(settings.norm_hour_price) + 10, salary_rate: changedRate });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const after = (await api('GET', '/work-types')).data;
  assert.equal(after.length, before.length);
  for (const work of after) {
    const expected = Math.round(Math.round((Number(work.hours) || 0) * (Number(settings.norm_hour_price) + 10)) * changedRate);
    assert.equal(Number(work.salary), expected, work.name);
  }
  await api('PUT', '/settings', { norm_hour_price: Number(settings.norm_hour_price), salary_rate: Number(settings.salary_rate) });
});

test('ТО не требуется, но работы выбраны из справочника → попадают в план', async () => {
  const t = await tractorByPlate('В178МЕ164');
  const wts = (await api('GET', '/work-types')).data;
  const oil = wts.find((w) => w.name === 'Замена масла (1-2 фильтра)');
  const r = await api('POST', '/orders/preview', { tractor_id: t.id, defects: { items: { eng_to: { state: 'ok', works: [oil.id] } } } });
  assert.equal(r.data.tasks.length, 1);
  assert.equal(r.data.tasks[0].work_type_id, oil.id);
  assert.equal(r.data.tasks[0].source, 'maintenance');
});

test('выходной контроль: только после всех работ, обязательны проверки и исполнитель, замечание при неисправности', async () => {
  const t = await tractorByPlate('С070ВМ58');
  const o = (await api('POST', '/orders', { tractor_id: t.id, tractor_mileage: 700000, defects: { items: { el_lights: { state: 'defect' } } } })).data;
  const emp = (await api('GET', '/employees')).data.find((e) => e.name === 'Чешуин');
  const all = { heater: 'ok', autonomous: 'na', ac: 'ok' };
  let r = await api('PUT', `/orders/${o.id}/exit-control`, { checks: all, inspector_id: emp.id });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /после завершения всех работ/);
  for (const task of o.tasks) await api('POST', `/tasks/${task.id}/status`, { status: 'done', actual_hours: 0.5 });
  r = await api('PUT', `/orders/${o.id}/exit-control`, { checks: { heater: 'ok' }, inspector_id: emp.id });
  assert.equal(r.status, 400, 'не все проверки отмечены');
  r = await api('PUT', `/orders/${o.id}/exit-control`, { checks: { ...all, ac: 'defect' }, inspector_id: emp.id });
  assert.equal(r.status, 400, 'неисправность без замечания');
  r = await api('PUT', `/orders/${o.id}/exit-control`, { checks: { ...all, ac: 'defect' }, inspector_id: emp.id, comment: 'не холодит' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.exit_control.result, 'defect');
  assert.equal(r.data.exit_control.inspector_name, 'Чешуин');
  assert.ok(r.data.exit_control.works.length >= 1 && r.data.exit_control.works.every((w) => w.employee));
  const pdf = await fetch(`${base}/orders/${o.id}/pdf`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(pdf.status, 200);
});

test('обновление старой базы: поле выходного контроля добавляется без потери данных', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-')), 'old.db');
  const old = new Database(file);
  old.exec(`CREATE TABLE repair_orders (id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, tractor_id INTEGER, trailer_id INTEGER,
    tractor_mileage INTEGER, trailer_mileage INTEGER, reefer_hours INTEGER, inspected_at TEXT NOT NULL, release_deadline TEXT,
    status TEXT NOT NULL DEFAULT 'draft', defects TEXT NOT NULL DEFAULT '{}', inspection TEXT NOT NULL DEFAULT '[]',
    plan_errors TEXT NOT NULL DEFAULT '[]', notes TEXT, created_by INTEGER, created_at TEXT, updated_at TEXT, closed_at TEXT);
    INSERT INTO repair_orders(number, inspected_at) VALUES ('2026-0001', '2026-10-01');`);
  old.close();
  const db = openDb(file);
  const cols = db.prepare('PRAGMA table_info(repair_orders)').all().map((c) => c.name);
  assert.ok(cols.includes('exit_control'));
  assert.equal(db.prepare('SELECT number FROM repair_orders').get().number, '2026-0001');
  db.close();
});

test('работы, вписанные вручную (ТО и общий список), и кто провёл дефектовку', async () => {
  const t = await tractorByPlate('В301РХ164');
  const emp = (await api('GET', '/employees')).data.find((e) => e.name === 'Сластунов');
  const r = await api('POST', '/orders', {
    tractor_id: t.id, tractor_mileage: 1200000, inspector_id: emp.id,
    defects: {
      items: { eng_to: { state: 'ok', custom: [{ name: 'Замена фильтра салона', hours: 0.3 }] } },
      custom: [{ name: 'Ремонт замка двери', hours: 1.5, vehicle_type: 'tractor', priority: 3 }],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const names = r.data.tasks.map((x) => x.description);
  assert.ok(names.includes('Замена фильтра салона'));
  assert.ok(names.includes('Ремонт замка двери'));
  const door = r.data.tasks.find((x) => x.description === 'Ремонт замка двери');
  assert.ok(door.work_type_id, 'ручная работа сохранена в справочнике');
  const entry=(await api('GET','/work-types')).data.find(w=>w.id===door.work_type_id);
  assert.equal(entry.name, 'Ремонт замка двери');
  assert.equal(entry.category, 'Дополнительные работы');
  assert.equal(door.hours, 1.5);
  assert.equal(door.price, 3960); // 1,5 н/ч × 2640 ₽
  assert.ok(door.employee_id, 'распределена на сотрудника');
  assert.equal(r.data.defects.inspector.name, 'Сластунов');
  assert.equal(r.data.plan_errors.length, 0, JSON.stringify(r.data.plan_errors));
});

test('замена тормозного диска зависит от марки: DAF → «ДАФ», FAW/MAN → «Мерседес МАН»', async () => {
  const daf = await tractorByPlate('К360НО95');
  const faw = await tractorByPlate('Т970ОН58');
  const body = (t) => ({ tractor_id: t.id, defects: { items: { br_discs: { positions: ['tractor:1:L'] } } } });
  const a = (await api('POST', '/orders/preview', body(daf))).data.tasks.map((x) => x.description);
  const b = (await api('POST', '/orders/preview', body(faw))).data.tasks.map((x) => x.description);
  assert.ok(a.includes('C/у тормозного диска(перед) ДАФ'), a.join(', '));
  assert.ok(b.includes('C/у тормозного диска(перед) Мерседес МАН'), b.join(', '));
});

test('остаток колодок тягача в %: перед/зад, лев./прав.; менее 15 % → замена на этом колесе', async () => {
  const t = await tractorByPlate('В178МЕ164');
  const r = await api('POST', '/orders/preview', {
    tractor_id: t.id,
    defects: { items: { br_pads_pct: { pct: { 'tractor:1:L': '60', 'tractor:1:R': '55', 'tractor:2:L': '10', 'tractor:2:R': '25' } } } },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const pads = r.data.tasks.filter((x) => /С\/у колодок/.test(x.description));
  assert.equal(pads.length, 1, pads.map((x) => x.description + ' ' + x.location).join('; '));
  assert.equal(pads[0].description, 'С/у колодок (диск) задние');
  assert.equal(pads[0].location, 'Тягач, ось 2, лев.');
  const rd = r.data.readings.filter((x) => x.item === 'br_pads_pct');
  assert.equal(rd.length, 4);
  assert.ok(rd.find((x) => x.label.endsWith('зад лев.')).bad);
  assert.match(rd.find((x) => x.label.endsWith('зад прав.')).text, /25 % \(скоро замена\)/);
  assert.ok(!rd.find((x) => x.label.endsWith('перед лев.')).bad);
});

test('мойка салона — самостоятельная работа; наружная мойка и отметка отсутствия повреждений сохраняются', async () => {
  const t = await tractorByPlate('Т970ОН58');
  const preview = async (items) => api('POST', '/orders/preview', { tractor_id: t.id, defects: { items } });
  const cabin = await preview({ wash_cabin: { state: 'defect' } });
  assert.equal(cabin.status, 200);
  assert.equal(cabin.data.tasks.filter(x => x.description === 'Мойка салона автомобиля').length, 1);
  assert.ok(!cabin.data.tasks.some(x => x.description === 'Мойка тягач'));
  const both = await preview({ wash_cabin: { state: 'defect' }, wash_tanks: { state: 'defect' }, dmg_body: { state: 'ok', zones: [] }, dmg_plastic: { state: 'ok', zones: [] } });
  assert.equal(both.data.tasks.filter(x => x.description === 'Мойка салона автомобиля').length, 1);
  assert.equal(both.data.tasks.filter(x => x.description === 'Мойка тягач').length, 1);
  assert.deepEqual(both.data.damages, []);
  const noCabin = await preview({ wash_cabin: { state: 'ok' } });
  assert.ok(!noCabin.data.tasks.some(x => x.description === 'Мойка салона автомобиля'));
});

test('добавление мойки салона в существующую базу идемпотентно и сохраняет тарифы и записи', async () => {
  const { seedIfEmpty, ensureCabinWash } = await import('../seed.js');
  const db = openDb(':memory:');
  try {
    seedIfEmpty(db);
    const before = db.prepare('SELECT * FROM work_types ORDER BY id').all();
    const fleet = db.prepare('SELECT * FROM tractors ORDER BY id').all();
    ensureCabinWash(db);
    assert.deepEqual(db.prepare("SELECT * FROM work_types WHERE code != 'FF_CABIN_WASH' ORDER BY id").all(), before);
    db.prepare("UPDATE work_types SET hours = 2, price = 777 WHERE code = 'FF_CABIN_WASH'").run();
    ensureCabinWash(db);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM work_types').get().n, before.length + 1);
    assert.deepEqual(db.prepare("SELECT hours, price FROM work_types WHERE code = 'FF_CABIN_WASH'").get(), { hours: 2, price: 777 });
    assert.deepEqual(db.prepare('SELECT * FROM tractors ORDER BY id').all(), fleet);
  } finally { db.close(); }
});

test('шаблон клиента передаёт отдельные подписи кнопок мойки салона', async () => {
  const { publicTemplate } = await import('../domain/checklist.js');
  const item = publicTemplate().sections.find(s => s.id === 'cabin_wash').items[0];
  assert.equal(item.yesLabel, 'Добавить мойку');
  assert.equal(item.noLabel, 'Не требуется');
});
