import { bad } from '../util.js';

// Only exact names (ignoring case and whitespace) are reused. Similar work names
// can have different permits and must still be linked explicitly by the operator.
const normalize = value => String(value || '').normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru');

export function catalogForManualWork(db, task) {
  const name = String(task.description || '').trim().replace(/\s+/gu, ' ');
  if (!name || !Number.isFinite(task.hours) || task.hours <= 0) throw bad('Укажите название работы и норму времени больше нуля');
  const matches = db.prepare("SELECT * FROM work_types WHERE applies_to IN (?, 'any')").all(task.vehicle_type)
    .filter(work => normalize(work.name) === normalize(name));
  const active = matches.filter(work => work.active);
  if (active.length > 1) throw bad(`В справочнике несколько работ «${name}». Выберите нужную запись из справочника`);
  if (active.length === 1) return { work: active[0], created: false };
  if (matches.length) throw bad(`Работа «${name}» отключена в справочнике. Включите её или выберите другую работу из списка`);

  const max = db.prepare("SELECT COALESCE(MAX(CAST(SUBSTR(code, 2) AS INTEGER)), 0) AS n FROM work_types WHERE code LIKE 'W%'").get().n;
  const id = db.prepare(`INSERT INTO work_types(code,category,name,applies_to,hours,price,salary,access_all,note)
    VALUES (?, 'Дополнительные работы', ?, ?, ?, ?, ?, 1, ?)`).run(
    `W${String(max + 1).padStart(3, '0')}`, name, task.vehicle_type, task.hours,
    task.price ?? null, task.salary ?? null, 'Добавлено из работы, внесённой вручную в ремонт',
  ).lastInsertRowid;
  return { work: db.prepare('SELECT * FROM work_types WHERE id=?').get(id), created: true };
}
