import express from 'express';
import { can, requirePerm } from '../auth.js';
import { nowIso } from '../db.js';
import { publicTemplate, PRIORITIES } from '../domain/checklist.js';
import { eligibleEmployees, factorFor, loadEmployees, speedStats } from '../domain/scheduler.js';
import { recordMileage } from '../domain/maintenance.js';
import { calendarFor } from '../settings.js';
import { audit, createOrder, loadOrder, previewPlan, refreshOrderState, replan } from '../services/orders.js';
import { bad, HttpError, notFound, num } from '../util.js';

import { setRepairPause, stopTaskClock } from '../services/repair-pause.js';
import { catalogForManualWork } from '../domain/manual-catalog.js';

const ACTIVE = ['planned', 'plan_error', 'approved', 'in_progress'];

// Проверки при выходном контроле (порядок — как в бланке)
export const EXIT_CHECKS = [
  { id: 'heater', label: 'Печка (отопитель салона)' },
  { id: 'autonomous', label: 'Автономка (автономный отопитель)' },
  { id: 'ac', label: 'Кондиционер' },
];

export default function orderRoutes(db) {
  const r = express.Router();

  r.get('/checklist', (_req, res) => res.json({ ...publicTemplate(), exitChecks: EXIT_CHECKS }));

  r.get('/orders', (req, res) => {
    const where = [];
    const p = {};
    const st = req.query.status || 'active';
    if (st === 'active') where.push(`o.status IN (${ACTIVE.map((s) => `'${s}'`).join(',')})`);
    else if (st === 'paused') where.push('o.paused_at IS NOT NULL');
    else if (st !== 'all') { where.push('o.status = @status'); p.status = st; }
    if (req.query.q) {
      where.push(`(o.number LIKE @q OR tr.plate LIKE @q OR tl.plate LIKE @q)`);
      p.q = `%${String(req.query.q).toUpperCase().replace(/\s+/g, '')}%`;
    }
    if (req.query.from) { where.push('o.inspected_at >= @from'); p.from = req.query.from; }
    if (req.query.to) { where.push('o.inspected_at < @to'); p.to = req.query.to; }
    if (req.query.vehicle_type && req.query.vehicle_id) {
      where.push(req.query.vehicle_type === 'tractor' ? 'o.tractor_id = @vid' : 'o.trailer_id = @vid');
      p.vid = Number(req.query.vehicle_id);
    }
    const rows = db.prepare(`SELECT o.id, o.number, o.status, o.dispatch_urgent, o.paused_at, o.pause_reason, o.inspected_at, o.release_deadline, o.closed_at, o.plan_errors,
        o.tractor_id, o.trailer_id, tr.plate AS tractor_plate, tr.brand AS tractor_brand, tr.model AS tractor_model,
        tl.plate AS trailer_plate, tl.model AS trailer_model,
        (SELECT COUNT(*) FROM tasks t WHERE t.order_id = o.id AND t.status <> 'cancelled') AS tasks_total,
        (SELECT COUNT(*) FROM tasks t WHERE t.order_id = o.id AND t.status = 'done') AS tasks_done,
        (SELECT MIN(priority) FROM tasks t WHERE t.order_id = o.id AND t.status NOT IN ('done','cancelled')) AS top_priority,
        (SELECT MAX(s.end_at) FROM schedule s JOIN tasks t ON t.id = s.task_id WHERE t.order_id = o.id AND t.status <> 'cancelled') AS planned_end,
        (SELECT COALESCE(SUM(price),0) FROM tasks t WHERE t.order_id = o.id AND t.status <> 'cancelled') AS total_price
      FROM repair_orders o LEFT JOIN tractors tr ON tr.id = o.tractor_id LEFT JOIN trailers tl ON tl.id = o.trailer_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY o.inspected_at DESC LIMIT 500`).all(p);
    for (const o of rows) o.error_count = JSON.parse(o.plan_errors || '[]').length, delete o.plan_errors;
    res.json(rows);
  });

  r.post('/orders/urgent', requirePerm('plan.write'), (req, res) => {
    const { ids, urgent } = req.body || {};
    if (!Array.isArray(ids) || !ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0) || typeof urgent !== 'boolean') throw bad('Выберите ремонты и срочность');
    db.transaction(() => {
      for (const id of new Set(ids)) {
        const order = db.prepare('SELECT status FROM repair_orders WHERE id = ?').get(id);
        if (!order || !ACTIVE.includes(order.status)) throw bad('Срочность доступна только для открытых ремонтов');
        db.prepare('UPDATE repair_orders SET dispatch_urgent = ?, updated_at = ? WHERE id = ?').run(urgent ? 1 : 0, nowIso(), id);
        audit(db, req.user, 'order', id, 'urgent', urgent ? 'Срочный ремонт' : 'Обычная очередь');
      }
      replan(db);
    })();
    res.json({ ok: true });
  });

  r.post('/orders/pause', requirePerm('plan.write'), (req, res) => {
    const { ids, paused, reason } = req.body || {};
    if (typeof paused !== 'boolean') throw bad('Укажите действие: пауза или возобновление');
    const changed = db.transaction(() => {
      const changed = setRepairPause(db, ids, paused, reason);
      for (const id of changed) audit(db, req.user, 'order', id, paused ? 'pause' : 'resume', String(reason || ''));
      replan(db);
      return changed;
    })();
    res.json({ ok: true, ids: changed, paused });
  });

  r.post('/orders/preview', requirePerm('orders.write'), (req, res) => {
    res.json(previewPlan(db, req.body || {}));
  });

  r.post('/orders', requirePerm('orders.write'), (req, res) => {
    const b = req.body || {};
    if (!b.tractor_id && !b.trailer_id) throw bad('Выберите тягач и/или прицеп');
    if (b.release_deadline && b.release_deadline < nowIso()) throw bad('Дата выпуска с ремонта уже прошла');
    // кто провёл дефектовку (сотрудник) — хранится вместе с ведомостью
    if (b.inspector_id) {
      const emp = db.prepare('SELECT id, name FROM employees WHERE id = ?').get(b.inspector_id);
      if (!emp) throw bad('Сотрудник, проводивший дефектовку, не найден');
      b.defects = { ...(b.defects || {}), inspector: { id: emp.id, name: emp.name } };
    }
    const id = createOrder(db, {
      ...b,
      tractor_mileage: num(b.tractor_mileage), trailer_mileage: num(b.trailer_mileage), reefer_hours: num(b.reefer_hours),
    }, req.user);
    res.status(201).json(loadOrder(db, id));
  });

  r.get('/orders/:id', (req, res) => res.json(loadOrder(db, req.params.id)));

  r.put('/orders/:id', requirePerm('orders.write'), (req, res) => {
    const o = db.prepare('SELECT * FROM repair_orders WHERE id = ?').get(req.params.id);
    if (!o) throw notFound('Ремонт');
    const b = req.body || {};
    const tx = db.transaction(() => {
      if (b.notes !== undefined) db.prepare('UPDATE repair_orders SET notes = ? WHERE id = ?').run(b.notes || null, o.id);
      if (b.release_deadline !== undefined && b.release_deadline !== o.release_deadline) {
        db.prepare('UPDATE repair_orders SET release_deadline = ? WHERE id = ?').run(b.release_deadline || null, o.id);
        // пересчитать автоматические сроки
        const cal = calendarFor(db);
        for (const t of db.prepare(`SELECT id, priority FROM tasks WHERE order_id = ? AND deadline_manual = 0 AND status NOT IN ('done','cancelled')`).all(o.id)) {
          const dl = b.release_deadline || cal.addWorkDays(o.inspected_at, PRIORITIES[t.priority]?.days ?? 5);
          db.prepare('UPDATE tasks SET deadline = ? WHERE id = ?').run(dl, t.id);
        }
      }
      for (const [k, type] of [['tractor_mileage', 'tractor'], ['trailer_mileage', 'trailer']]) {
        if (b[k] === undefined) continue;
        const m = num(b[k]);
        db.prepare(`UPDATE repair_orders SET ${k} = ? WHERE id = ?`).run(m, o.id);
        db.prepare(`UPDATE tasks SET mileage = ? WHERE order_id = ? AND vehicle_type = ? AND status <> 'done'`).run(m, o.id, type);
        const vid = type === 'tractor' ? o.tractor_id : o.trailer_id;
        if (m && vid) recordMileage(db, { type, id: vid, mileage: m, source: 'repair', refId: o.id, userId: req.user.id });
      }
    });
    tx();
    audit(db, req.user, 'order', o.id, 'update', JSON.stringify(b));
    replan(db, o.id);
    res.json(loadOrder(db, o.id));
  });

  r.post('/orders/:id/replan', requirePerm('plan.write'), (req, res) => {
    loadOrder(db, req.params.id);
    replan(db, Number(req.params.id));
    res.json(loadOrder(db, req.params.id));
  });

  r.post('/orders/:id/approve', requirePerm('plan.write'), (req, res) => {
    const id = Number(req.params.id);
    replan(db, id);
    const o = loadOrder(db, id);
    if (o.plan_errors.length) {
      throw new HttpError(409, 'План нельзя утвердить: есть ошибки планирования', o.plan_errors);
    }
    if (['planned', 'plan_error'].includes(o.status)) {
      db.prepare("UPDATE repair_orders SET status = 'approved', updated_at = ? WHERE id = ?").run(nowIso(), id);
    }
    audit(db, req.user, 'order', id, 'approve');
    res.json(loadOrder(db, id));
  });

  r.post('/orders/:id/cancel', requirePerm('orders.write'), (req, res) => {
    const id = Number(req.params.id);
    loadOrder(db, id);
    db.transaction(() => {
      db.prepare(`DELETE FROM schedule WHERE task_id IN (SELECT id FROM tasks WHERE order_id = ? AND status <> 'done')`).run(id);
      for (const t of db.prepare("SELECT * FROM tasks WHERE order_id = ? AND status = 'in_progress'").all(id)) stopTaskClock(db, t, nowIso());
      db.prepare(`UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE order_id = ? AND status NOT IN ('done')`).run(nowIso(), id);
      db.prepare(`UPDATE repair_orders SET status = 'cancelled', paused_at = NULL, pause_reason = NULL, closed_at = ?, updated_at = ? WHERE id = ?`).run(nowIso(), nowIso(), id);
    })();
    audit(db, req.user, 'order', id, 'cancel');
    replan(db);
    res.json(loadOrder(db, id));
  });

  r.delete('/orders/:id', requirePerm('orders.delete'), (req, res) => {
    const id = Number(req.params.id);
    db.prepare('DELETE FROM repair_orders WHERE id = ?').run(id);
    audit(db, req.user, 'order', id, 'delete');
    replan(db);
    res.json({ ok: true });
  });

  // ---- Выходной контроль ----
  r.put('/orders/:id/exit-control', requirePerm('orders.write'), (req, res) => {
    const o = loadOrder(db, req.params.id);
    if (o.status === 'cancelled') throw bad('Ремонт отменён');
    const b = req.body || {};
    const open = o.tasks.filter((t) => !['done', 'cancelled'].includes(t.status));
    if (open.length) {
      throw bad(`Выходной контроль возможен после завершения всех работ. Не выполнено: ${open.map((t) => `«${t.description}»`).join(', ')}`);
    }
    const checks = {};
    for (const c of EXIT_CHECKS) {
      const v = b.checks?.[c.id];
      if (!['ok', 'defect', 'na'].includes(v)) throw bad(`Отметьте проверку «${c.label}»`);
      checks[c.id] = v;
    }
    const failed = EXIT_CHECKS.filter((c) => checks[c.id] === 'defect');
    if (failed.length && !String(b.comment || '').trim()) throw bad(`Опишите неисправность: ${failed.map((c) => c.label).join(', ')}`);
    const inspector = b.inspector_id ? db.prepare('SELECT id, name FROM employees WHERE id = ?').get(b.inspector_id) : null;
    if (!inspector) throw bad('Укажите, кто проводил выходной контроль');
    const data = {
      checks, comment: String(b.comment || '').trim() || null,
      inspector_id: inspector.id, inspector_name: inspector.name,
      result: failed.length ? 'defect' : 'ok',
      at: nowIso(), user_id: req.user.id, user_name: req.user.name,
      works: o.tasks.filter((t) => t.status === 'done').map((t) => ({
        id: t.id, description: t.description, location: t.location, employee: t.employee_name, finished_at: t.finished_at, actual_hours: t.actual_hours,
      })),
    };
    db.prepare('UPDATE repair_orders SET exit_control = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(data), nowIso(), o.id);
    audit(db, req.user, 'order', o.id, 'exit_control', `${data.result}; принял ${inspector.name}`);
    res.json(loadOrder(db, o.id));
  });

  // ---- Работы (задачи) ----

  r.post('/orders/:id/tasks', requirePerm('plan.write'), (req, res) => {
    const o = db.prepare('SELECT * FROM repair_orders WHERE id = ?').get(req.params.id);
    if (!o) throw notFound('Ремонт');
    if (['done', 'cancelled'].includes(o.status)) throw bad('Ремонт закрыт — добавление работ невозможно');
    const b = req.body || {};
    const wt = db.prepare('SELECT * FROM work_types WHERE id = ?').get(b.work_type_id);
    if (!wt) throw bad('Выберите работу из справочника');
    const vt = b.vehicle_type === 'trailer' ? 'trailer' : 'tractor';
    const vid = vt === 'tractor' ? o.tractor_id : o.trailer_id;
    if (!vid) throw bad(vt === 'tractor' ? 'В ремонте нет тягача' : 'В ремонте нет прицепа');
    const priority = Math.min(4, Math.max(1, Number(b.priority) || 2));
    const cal = calendarFor(db);
    const deadline = b.deadline || o.release_deadline || cal.addWorkDays(nowIso(), PRIORITIES[priority].days);
    const id = db.prepare(`INSERT INTO tasks(order_id, vehicle_type, vehicle_id, work_type_id, description, location, reason, source, seq,
        priority, priority_manual, deadline, deadline_manual, hours, price, salary, mileage, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, 1, ?, ?, ?, ?, ?, ?, 'planned')`).run(
      o.id, vt, vid, wt.id, wt.name, b.location || null, b.comment ? `Добавлено вручную: ${b.comment}` : 'Добавлено вручную',
      /^(диагност|осмотр|тест)/i.test(wt.name) ? 1 : 2, priority, deadline, b.deadline ? 1 : 0,
      num(b.hours) ?? wt.hours, wt.price, wt.salary, vt === 'tractor' ? o.tractor_mileage : o.trailer_mileage,
    ).lastInsertRowid;
    if (o.status === 'approved') db.prepare("UPDATE repair_orders SET status = 'planned' WHERE id = ?").run(o.id);
    audit(db, req.user, 'task', id, 'create', wt.name);
    replan(db, o.id);
    res.status(201).json(loadOrder(db, o.id));
  });

  r.post('/tasks/:id/catalog', requirePerm('plan.write'), (req, res) => {
    const t = db.prepare('SELECT * FROM tasks WHERE id=?').get(req.params.id);
    if (!t) throw notFound('Работа');
    if (t.work_type_id) return res.json(loadOrder(db, t.order_id));
    if (req.body?.version !== t.updated_at) throw new HttpError(409, 'Работа уже изменена. Обновите карточку перед добавлением в справочник');
    if (t.status !== 'planned' || t.started_at || t.finished_at || t.actual_hours || t.elapsed_minutes > 0
        || db.prepare('SELECT 1 FROM task_work_sessions WHERE task_id=? LIMIT 1').get(t.id)) {
      throw bad('Добавить в справочник и связать можно только ещё не начатую плановую работу');
    }
    if (!ACTIVE.includes(db.prepare('SELECT status FROM repair_orders WHERE id=?').get(t.order_id)?.status)) throw bad('Ремонт закрыт');
    db.transaction(() => {
      const { work, created } = catalogForManualWork(db, t);
      if (t.employee_id) {
        const { emps, access } = loadEmployees(db);
        if (!eligibleEmployees(work, emps, access).some(e => e.id === t.employee_id)) {
          throw bad('У назначенного сотрудника нет допуска к работе справочника. Сначала выберите допущенного исполнителя или другую запись справочника');
        }
      }
      db.prepare('UPDATE tasks SET work_type_id=?,updated_at=? WHERE id=?').run(work.id, nowIso(), t.id);
      if (created) audit(db, req.user, 'work_type', work.id, 'create', `Из ремонта: ${work.name}`);
      audit(db, req.user, 'task', t.id, 'catalog', `Связана со справочником: ${work.code} ${work.name}`);
    })();
    res.json(loadOrder(db, t.order_id));
  });

  r.put('/tasks/:id', (req, res) => {
    const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
    if (!t) throw notFound('Работа');
    const b = req.body || {};
    const planFields = ['priority', 'deadline', 'hours', 'description', 'location', 'comment', 'price', 'salary', 'seq', 'work_type_id', 'use_catalog_values'];
    const reassign = b.employee_id !== undefined || b.start_at !== undefined || b.unlock !== undefined;
    if (planFields.some((f) => b[f] !== undefined) && !can(req.user, 'plan.write')) throw new HttpError(403, 'Недостаточно прав для корректировки плана');
    if (reassign && !can(req.user, 'tasks.reassign')) throw new HttpError(403, 'Переназначать задачи может администратор или оператор');
    if (['done', 'cancelled'].includes(t.status) && planFields.some((f) => ['priority', 'deadline', 'hours'].includes(f) && b[f] !== undefined)) {
      throw bad('Работа уже закрыта');
    }

    let linkedWork = null;
    if (b.work_type_id !== undefined) {
      if (b.version !== undefined && b.version !== t.updated_at) throw new HttpError(409,'Работа уже изменена. Обновите карточку перед выбором справочника');
      if (t.status !== 'planned' || t.started_at || t.finished_at || t.actual_hours || t.elapsed_minutes > 0
          || db.prepare('SELECT 1 FROM task_work_sessions WHERE task_id=? LIMIT 1').get(t.id)) {
        throw bad('Связать со справочником можно только ещё не начатую плановую работу');
      }
      if (!['number','string'].includes(typeof b.work_type_id) || !Number.isSafeInteger(Number(b.work_type_id)) || Number(b.work_type_id) <= 0) throw bad('Выберите работу из справочника');
      linkedWork = db.prepare('SELECT * FROM work_types WHERE id=? AND active=1').get(Number(b.work_type_id));
      if (!linkedWork) throw bad('Работа справочника не найдена или отключена');
      if (linkedWork.applies_to !== 'any' && linkedWork.applies_to !== t.vehicle_type) throw bad('Выбранная работа справочника не подходит для этого транспортного средства');
      if (!ACTIVE.includes(db.prepare('SELECT status FROM repair_orders WHERE id=?').get(t.order_id)?.status)) throw bad('Ремонт закрыт');
      const target = b.employee_id !== undefined ? Number(b.employee_id) || null : t.assigned_manual ? t.employee_id : null;
      if (target) {
        const {emps,access}=loadEmployees(db);
        if (!eligibleEmployees(linkedWork,emps,access).some(e=>e.id===target)) {
          throw bad('У выбранного исполнителя нет допуска к работе справочника. Выберите допущенного сотрудника или автоматическое назначение');
        }
      }
    } else if (b.use_catalog_values) throw bad('Сначала выберите работу справочника');

    if(t.status==='in_progress' && b.employee_id!==undefined && Number(b.employee_id)!==t.employee_id) throw bad('Сначала приостановите работу, затем переназначьте сотрудника');
    const tx = db.transaction(() => {
      const set = {};
      if (linkedWork) {
        set.work_type_id = linkedWork.id;
        if (!t.work_type_id && t.reason === 'Вписано вручную') set.reason = 'Внесено вручную, связано со справочником';
      }
      if (b.priority !== undefined) {
        const p = Number(b.priority);
        if (!(p >= 1 && p <= 4)) throw bad('Приоритет: от 1 до 4');
        set.priority = p; set.priority_manual = 1;
      }
      if (b.deadline !== undefined) { set.deadline = b.deadline || null; set.deadline_manual = 1; }
      if (b.hours !== undefined) { const h = num(b.hours); if (!(h > 0)) throw bad('Норма времени должна быть больше 0'); set.hours = h; }
      for (const f of ['description', 'location', 'comment']) if (b[f] !== undefined) set[f] = b[f] || null;
      for (const f of ['price', 'salary']) if (b[f] !== undefined) set[f] = num(b[f]);
      if (b.seq !== undefined) set.seq = Math.max(0, Math.min(3, Number(b.seq) || 0));
      if (set.description === null) throw bad('Описание работы не может быть пустым');

      if (b.employee_id !== undefined) {
        if (b.employee_id) {
          const e = db.prepare('SELECT id FROM employees WHERE id = ? AND active = 1').get(b.employee_id);
          if (!e) throw bad('Сотрудник не найден');
          const {emps,access}=loadEmployees(db);
          const wt=linkedWork || (t.work_type_id?db.prepare('SELECT * FROM work_types WHERE id=?').get(t.work_type_id):null);
          if(!eligibleEmployees(wt,emps,access).some(emp=>emp.id===e.id)) throw bad(wt ? `У сотрудника нет допуска к работе «${wt.name}» (${wt.code})` : 'Работа вписана вручную без связи со справочником. Её отдельные допуски не применяются: выберите работу справочника или исполнителя с общим допуском');
          set.employee_id = e.id; set.assigned_manual = 1;
        } else {
          set.assigned_manual = 0;
          db.prepare('UPDATE schedule SET locked = 0 WHERE task_id = ?').run(t.id);
        }
      }
      if (linkedWork && b.use_catalog_values) Object.assign(set,{hours:linkedWork.hours,price:linkedWork.price,salary:linkedWork.salary});
      if (Object.keys(set).length) {
        db.prepare(`UPDATE tasks SET ${Object.keys(set).map((k) => `${k} = @${k}`).join(', ')}, updated_at = @ts WHERE id = @id`)
          .run({ ...set, ts: nowIso(), id: t.id });
      }
      // ручная установка времени начала — фиксирует задачу в расписании
      if (b.start_at) {
        const cur = db.prepare('SELECT * FROM tasks WHERE id = ?').get(t.id);
        if (!cur.employee_id) throw bad('Сначала выберите исполнителя');
        const cal = calendarFor(db);
        const { emps } = loadEmployees(db);
        const emp = emps.find((e) => e.id === cur.employee_id);
        const wt = cur.work_type_id ? db.prepare('SELECT category FROM work_types WHERE id = ?').get(cur.work_type_id) : null;
        const dur = Math.max(5, Math.ceil(((cur.hours || 1) * 60 * factorFor(emp || {}, wt?.category, speedStats(db))) / 5) * 5);
        const s = cal.toWork(b.start_at);
        const start = cal.fromWork(s), end = cal.fromWork(s + dur, true);
        const overlap = db.prepare(`SELECT t.description FROM schedule s JOIN tasks t ON t.id = s.task_id
          WHERE s.employee_id = ? AND s.task_id <> ? AND t.status IN ('planned','in_progress','paused')
          AND s.start_at < ? AND s.end_at > ? AND (s.locked = 1 OR t.status <> 'planned')`).get(cur.employee_id, t.id, end, start);
        if (overlap) throw bad(`Сотрудник в это время занят: «${overlap.description}»`);
        db.prepare(`INSERT INTO schedule(task_id, employee_id, vehicle_type, vehicle_id, start_at, end_at, locked)
          VALUES (?, ?, ?, ?, ?, ?, 1) ON CONFLICT(task_id) DO UPDATE SET employee_id = excluded.employee_id,
          start_at = excluded.start_at, end_at = excluded.end_at, locked = 1`)
          .run(t.id, cur.employee_id, cur.vehicle_type, cur.vehicle_id, start, end);
      } else if (b.unlock) {
        db.prepare('UPDATE schedule SET locked = 0 WHERE task_id = ?').run(t.id);
      }
    });
    tx();
    audit(db, req.user, 'task', t.id, 'update', JSON.stringify(b));
    if (t.order_id) {
      const o = db.prepare('SELECT status FROM repair_orders WHERE id = ?').get(t.order_id);
      if (o?.status === 'approved' && !reassign) db.prepare("UPDATE repair_orders SET status = 'planned' WHERE id = ?").run(t.order_id);
    }
    // ручное назначение влияет на загрузку — пересчитываем всех
    replan(db, reassign ? null : t.order_id);
    res.json(t.order_id ? loadOrder(db, t.order_id) : { ok: true });
  });

  r.post('/tasks/:id/status', requirePerm('tasks.status'), (req, res) => {
    const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
    if (!t) throw notFound('Работа');
    if (db.prepare('SELECT paused_at FROM repair_orders WHERE id = ?').get(t.order_id)?.paused_at) throw bad('Сначала возобновите ремонт автомобиля');
    const { status, comment } = req.body || {};
    const allowed = { planned: ['in_progress', 'cancelled', 'done'], in_progress: ['paused', 'done', 'cancelled', 'planned'], paused: ['in_progress', 'done', 'cancelled'], done: ['in_progress'], cancelled: ['planned'] };
    if (!allowed[t.status]?.includes(status)) throw bad(`Нельзя перевести работу из «${t.status}» в «${status}»`);
    if(status==='in_progress') {
      const {emps,access}=loadEmployees(db);
      const wt=t.work_type_id?db.prepare('SELECT * FROM work_types WHERE id=?').get(t.work_type_id):null;
      if(!eligibleEmployees(wt,emps,access).some(e=>e.id===t.employee_id)) throw bad(wt ? 'Нельзя начать или продолжить работу: назначьте сотрудника с действующим допуском' : 'Работа вписана вручную без связи со справочником. Свяжите её с нужной записью справочника или назначьте исполнителя с общим допуском');
    }
    const ts = req.body.at || nowIso();
    if (!Number.isFinite(new Date(ts).getTime())) throw bad('Некорректное время изменения статуса');
    const cal = calendarFor(db);
    db.transaction(() => {
      const elapsed = t.status === 'in_progress' ? stopTaskClock(db, t, ts) : (t.elapsed_minutes || 0);
      const upd = { status, ts: nowIso(), id: t.id, comment: comment ?? t.comment };
      let extra = '';
      if (status === 'in_progress') { extra += ', active_since = @active_since'; upd.active_since = ts; }
      if (status === 'in_progress' && !t.started_at) { extra += ', started_at = @started_at'; upd.started_at = ts; }
      if (status === 'done') {
        const planned = db.prepare('SELECT start_at FROM schedule WHERE task_id = ?').get(t.id)?.start_at;
        // отмечено раньше планового начала — началом считаем плановое, но не позже окончания
        const started = t.started_at || (planned && planned < ts ? planned : ts);
        let actual = num(req.body.actual_hours);
        if (actual == null) actual = Math.max(0.1, Math.round((elapsed > 0 || t.status === 'paused' ? elapsed / 60 : (cal.toWork(ts) - cal.toWork(started)) / 60) * 100) / 100);
        if (!t.employee_id && !req.body.employee_id) throw bad('Укажите исполнителя работы');
        extra += ', finished_at = @finished_at, actual_hours = @actual_hours, started_at = COALESCE(started_at, @started_at)';
        Object.assign(upd, { finished_at: ts, actual_hours: actual, started_at: started });
        if (req.body.employee_id) { extra += ', employee_id = @employee_id'; upd.employee_id = Number(req.body.employee_id); }
        const m = num(req.body.mileage);
        if (m != null) { extra += ', mileage = @mileage'; upd.mileage = m; }
        // факт в расписании
        db.prepare('UPDATE schedule SET start_at = ?, end_at = ?, locked = 1 WHERE task_id = ?').run(started, ts, t.id);
        if (m != null) recordMileage(db, { type: t.vehicle_type, id: t.vehicle_id, mileage: m, at: ts, source: 'repair', refId: t.order_id, userId: req.user.id });
      }
      if (status === 'in_progress' && t.status === 'done') { extra += ', finished_at = NULL, actual_hours = NULL'; }
      if (status === 'paused') db.prepare('DELETE FROM schedule WHERE task_id = ?').run(t.id);
      if (status === 'cancelled') db.prepare('DELETE FROM schedule WHERE task_id = ?').run(t.id);
      if (status === 'in_progress') {
        // работа началась: зафиксировать начало в расписании
        const s = db.prepare('SELECT * FROM schedule WHERE task_id = ?').get(t.id);
        if (s) {
          const len = Math.max(5, cal.toWork(s.end_at) - cal.toWork(s.start_at));
          const st = ts;
          db.prepare('UPDATE schedule SET start_at = ?, end_at = ?, locked = 1 WHERE task_id = ?')
            .run(st, cal.fromWork(cal.toWork(st) + len, true), t.id);
        } else if (t.employee_id) {
          const st = ts;
          db.prepare(`INSERT INTO schedule(task_id, employee_id, vehicle_type, vehicle_id, start_at, end_at, locked) VALUES (?, ?, ?, ?, ?, ?, 1)`)
            .run(t.id, t.employee_id, t.vehicle_type, t.vehicle_id, st, cal.fromWork(cal.toWork(st) + Math.max(5, Math.ceil((t.hours || 1) * 60 - elapsed)), true));
        }
      }
      if (status === 'planned') db.prepare('UPDATE schedule SET locked = 0 WHERE task_id = ?').run(t.id);
      db.prepare(`UPDATE tasks SET status = @status, comment = @comment, updated_at = @ts${extra} WHERE id = @id`).run(upd);
    })();
    audit(db, req.user, 'task', t.id, 'status', `${t.status} → ${status}`);
    replan(db);
    if (t.order_id) refreshOrderState(db, t.order_id);
    res.json(t.order_id ? loadOrder(db, t.order_id) : { ok: true });
  });

  r.delete('/tasks/:id', requirePerm('plan.write'), (req, res) => {
    const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
    if (!t) throw notFound('Работа');
    if (t.status === 'done') throw bad('Выполненную работу удалить нельзя');
    if (t.status === 'in_progress') throw bad('Работа выполняется — сначала остановите её или отмените');
    db.prepare('DELETE FROM tasks WHERE id = ?').run(t.id);
    audit(db, req.user, 'task', t.id, 'delete', t.description);
    replan(db, t.order_id);
    res.json(t.order_id ? loadOrder(db, t.order_id) : { ok: true });
  });

  // ---- Установленные запчасти ----

  r.post('/orders/:id/parts', requirePerm('parts.write'), (req, res) => {
    const o = db.prepare('SELECT * FROM repair_orders WHERE id = ?').get(req.params.id);
    if (!o) throw notFound('Ремонт');
    const b = req.body || {};
    let task = null;
    if (b.task_id) {
      task = db.prepare('SELECT * FROM tasks WHERE id = ? AND order_id = ?').get(b.task_id, o.id);
      if (!task) throw bad('Работа не найдена в этом ремонте');
    }
    let part = b.part_id ? db.prepare('SELECT * FROM parts WHERE id = ?').get(b.part_id) : null;
    const name = (part?.name || b.name || '').trim();
    if (!name) throw bad('Укажите запчасть');
    const qty = num(b.qty) ?? 1;
    if (!(qty > 0)) throw bad('Количество должно быть больше 0');
    if (!part && b.save_to_catalog) {
      const pid = db.prepare(`INSERT INTO parts(code, article, name, unit, price, source) VALUES (?, ?, ?, ?, ?, 'manual')`)
        .run(b.code || null, b.article || null, name, b.unit || 'шт', num(b.price)).lastInsertRowid;
      part = db.prepare('SELECT * FROM parts WHERE id = ?').get(pid);
    }
    const vt = task?.vehicle_type || (b.vehicle_type === 'trailer' ? 'trailer' : (o.tractor_id ? 'tractor' : 'trailer'));
    const vid = task?.vehicle_id || (vt === 'tractor' ? o.tractor_id : o.trailer_id);
    if (!vid) throw bad('Не определено ТС для установки');
    db.prepare(`INSERT INTO installed_parts(task_id, order_id, vehicle_type, vehicle_id, part_id, code, article, name, unit, qty, price, source, mileage, installed_at, user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      task?.id ?? null, o.id, vt, vid, part?.id ?? null, part?.code ?? b.code ?? null, part?.article ?? b.article ?? null,
      name, part?.unit || b.unit || 'шт', qty, num(b.price) ?? part?.price ?? null, part?.source || 'manual',
      vt === 'tractor' ? o.tractor_mileage : o.trailer_mileage, b.installed_at || nowIso(), req.user.id,
    );
    audit(db, req.user, 'installed_part', o.id, 'create', name);
    res.status(201).json(loadOrder(db, o.id));
  });

  r.delete('/installed-parts/:id', requirePerm('parts.write'), (req, res) => {
    const p = db.prepare('SELECT * FROM installed_parts WHERE id = ?').get(req.params.id);
    if (!p) throw notFound('Запчасть');
    if (p.exported_at) throw bad('Запчасть уже выгружена в 1С — удаление запрещено');
    db.prepare('DELETE FROM installed_parts WHERE id = ?').run(p.id);
    res.json(p.order_id ? loadOrder(db, p.order_id) : { ok: true });
  });

  return r;
}
