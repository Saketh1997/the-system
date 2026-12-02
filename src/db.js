// SQLite storage. Uses Node's built-in node:sqlite, so there is no native build step.
// Keep the database file on a LOCAL disk (k3s local-path PVC), not on NFS:
// SQLite file locking over NFS can corrupt the database.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const DATA_DIR = process.env.DATA_DIR || path.resolve("data");
fs.mkdirSync(DATA_DIR, { recursive: true });
export const db = new DatabaseSync(path.join(DATA_DIR, process.env.DB_FILE || "system.db"));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS foods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  name TEXT NOT NULL,
  kcal REAL NOT NULL DEFAULT 0,
  protein REAL NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'app',
  created TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS foods_date ON foods(date);
CREATE TABLE IF NOT EXISTS sets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  exercise TEXT NOT NULL,
  reps INTEGER NOT NULL,
  weight REAL NOT NULL DEFAULT 0,
  split INTEGER,
  source TEXT NOT NULL DEFAULT 'app',
  created TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS sets_date ON sets(date);
CREATE INDEX IF NOT EXISTS sets_ex ON sets(exercise COLLATE NOCASE, date);
CREATE TABLE IF NOT EXISTS body (
  date TEXT PRIMARY KEY,
  weight REAL,
  waist REAL,
  steps INTEGER,
  cardio_min INTEGER,
  sleep_h REAL,
  note TEXT,
  run_mi REAL,
  run_min REAL
);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  logs TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

export function getMeta(k) {
  return db.prepare("SELECT v FROM meta WHERE k=?").get(k)?.v ?? null;
}
export function setMeta(k, v) {
  db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, String(v));
}

// Write hooks: the XP engine re-scores a day whenever its log changes.
const hooks = [];
export function onWrite(fn) { hooks.push(fn); }
function changed(date) {
  for (const fn of hooks) {
    try { fn(date); } catch (e) { console.error(`[hook ${date}] ${e.message}`); }
  }
}

// One-time import of the old Cut Log database (k8s/deploy.sh migrate-cutlog copies it to DATA_DIR/cutlog-import.db).
// Keeps ids, so Optimus messages and entry ids stay the same. Refuses if this database already has log rows.
function importCutlog() {
  const src = path.join(DATA_DIR, "cutlog-import.db");
  if (!fs.existsSync(src)) return;
  const have = db.prepare("SELECT (SELECT COUNT(*) FROM foods) + (SELECT COUNT(*) FROM sets) + (SELECT COUNT(*) FROM body) AS n").get().n;
  if (have > 0) { console.error(`[import] ${src} found, but this database already has ${have} log rows. Not importing.`); return; }
  db.exec(`ATTACH DATABASE '${src.replace(/'/g, "''")}' AS old`);
  try {
    db.exec("BEGIN");
    db.exec("INSERT INTO main.foods (id,date,name,kcal,protein,source,created) SELECT id,date,name,kcal,protein,source,created FROM old.foods");
    db.exec("INSERT INTO main.sets (id,date,exercise,reps,weight,split,source,created) SELECT id,date,exercise,reps,weight,split,source,created FROM old.sets");
    db.exec("INSERT INTO main.body (date,weight,waist,steps,cardio_min,sleep_h,note) SELECT date,weight,waist,steps,cardio_min,sleep_h,note FROM old.body");
    db.exec("INSERT INTO main.messages (id,role,content,logs,created) SELECT id,role,content,logs,created FROM old.messages");
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    db.exec("DETACH DATABASE old");
    throw e;
  }
  db.exec("DETACH DATABASE old");
  const n = db.prepare("SELECT (SELECT COUNT(*) FROM foods) AS f, (SELECT COUNT(*) FROM sets) AS s, (SELECT COUNT(*) FROM body) AS b, (SELECT COUNT(*) FROM messages) AS m").get();
  fs.renameSync(src, src + ".done");
  setMeta("imported_cutlog", new Date().toISOString());
  console.log(`[import] Cut Log data imported: ${n.f} foods, ${n.s} sets, ${n.b} body days, ${n.m} messages`);
}
// Columns added after the Cut Log days.
for (const [col, type] of [["run_mi", "REAL"], ["run_min", "REAL"]]) {
  const has = db.prepare("SELECT 1 FROM pragma_table_info('body') WHERE name=?").get(col);
  if (!has) db.exec(`ALTER TABLE body ADD COLUMN ${col} ${type}`);
}
importCutlog();

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function assertDate(d) {
  if (!DATE_RE.test(String(d))) throw new Error(`Bad date "${d}". Use YYYY-MM-DD.`);
  return d;
}
const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));

export function getDay(date) {
  assertDate(date);
  const foods = db.prepare("SELECT id,name,kcal,protein,source,created FROM foods WHERE date=? ORDER BY id").all(date);
  const sets = db.prepare("SELECT id,exercise,reps,weight,split,source,created FROM sets WHERE date=? ORDER BY id").all(date);
  const body = db.prepare("SELECT weight,waist,steps,cardio_min,sleep_h,note,run_mi,run_min FROM body WHERE date=?").get(date) || {};
  const kcal = foods.reduce((a, f) => a + f.kcal, 0);
  const protein = foods.reduce((a, f) => a + f.protein, 0);
  return { date, foods, sets, body, totals: { kcal: Math.round(kcal), protein: Math.round(protein) } };
}

export function addFood(date, { name, kcal, protein }, source = "app") {
  assertDate(date);
  if (!name) throw new Error("Food needs a name.");
  const r = db.prepare("INSERT INTO foods(date,name,kcal,protein,source) VALUES(?,?,?,?,?)")
    .run(date, String(name).slice(0, 120), num(kcal) || 0, num(protein) || 0, source);
  changed(date);
  return Number(r.lastInsertRowid);
}

export function deleteFood(id) {
  const row = db.prepare("SELECT date FROM foods WHERE id=?").get(Number(id));
  const n = db.prepare("DELETE FROM foods WHERE id=?").run(Number(id)).changes;
  if (row) changed(row.date);
  return n;
}

export function addSets(date, { exercise, reps, weight, split, count = 1 }, source = "app") {
  assertDate(date);
  if (!exercise) throw new Error("Set needs an exercise name.");
  if (!(Number(reps) > 0)) throw new Error("Set needs reps above 0.");
  const n = Math.min(Math.max(Number(count) || 1, 1), 10);
  const stmt = db.prepare("INSERT INTO sets(date,exercise,reps,weight,split,source) VALUES(?,?,?,?,?,?)");
  const ids = [];
  for (let i = 0; i < n; i++) {
    ids.push(Number(stmt.run(date, String(exercise).slice(0, 80), Math.round(Number(reps)), num(weight) || 0, num(split), source).lastInsertRowid));
  }
  changed(date);
  return ids;
}

export function deleteSet(id) {
  const row = db.prepare("SELECT date FROM sets WHERE id=?").get(Number(id));
  const n = db.prepare("DELETE FROM sets WHERE id=?").run(Number(id)).changes;
  if (row) changed(row.date);
  return n;
}

// Merge: only fields that are present change.
export function setBody(date, fields) {
  assertDate(date);
  const cur = db.prepare("SELECT * FROM body WHERE date=?").get(date) || {};
  const keys = ["weight", "waist", "steps", "cardio_min", "sleep_h", "note", "run_mi", "run_min"];
  const next = {};
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(fields, k)) next[k] = k === "note" ? (fields[k] || null) : num(fields[k]);
    else next[k] = cur[k] ?? null;
  }
  db.prepare(`INSERT INTO body(date,weight,waist,steps,cardio_min,sleep_h,note,run_mi,run_min) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(date) DO UPDATE SET weight=excluded.weight, waist=excluded.waist, steps=excluded.steps,
    cardio_min=excluded.cardio_min, sleep_h=excluded.sleep_h, note=excluded.note, run_mi=excluded.run_mi, run_min=excluded.run_min`)
    .run(date, next.weight, next.waist, next.steps, next.cardio_min, next.sleep_h, next.note, next.run_mi, next.run_min);
  changed(date);
  return next;
}

// One row per date that has any data, oldest first.
export function summary(from, to) {
  assertDate(from); assertDate(to);
  const rows = db.prepare(`
    WITH d AS (
      SELECT date FROM foods WHERE date BETWEEN ?1 AND ?2
      UNION SELECT date FROM sets WHERE date BETWEEN ?1 AND ?2
      UNION SELECT date FROM body WHERE date BETWEEN ?1 AND ?2
    )
    SELECT d.date,
      (SELECT ROUND(SUM(kcal)) FROM foods f WHERE f.date=d.date) AS kcal,
      (SELECT ROUND(SUM(protein)) FROM foods f WHERE f.date=d.date) AS protein,
      (SELECT COUNT(*) FROM sets s WHERE s.date=d.date) AS sets,
      (SELECT GROUP_CONCAT(DISTINCT split) FROM sets s WHERE s.date=d.date) AS splits,
      b.weight, b.waist, b.steps, b.cardio_min, b.sleep_h, b.run_mi, b.run_min
    FROM d LEFT JOIN body b ON b.date=d.date ORDER BY d.date`).all(from, to);
  return rows;
}

// Most recent earlier session for an exercise, for progressive overload.
export function lastSession(exercise, before) {
  assertDate(before);
  const row = db.prepare("SELECT date FROM sets WHERE exercise=? COLLATE NOCASE AND date<? ORDER BY date DESC LIMIT 1").get(exercise, before);
  if (!row) return null;
  const sets = db.prepare("SELECT reps,weight FROM sets WHERE exercise=? COLLATE NOCASE AND date=? ORDER BY id").all(exercise, row.date);
  return { date: row.date, sets };
}

export function exerciseNames() {
  return db.prepare("SELECT exercise, MAX(date) AS last FROM sets GROUP BY exercise COLLATE NOCASE ORDER BY last DESC LIMIT 60").all().map((r) => r.exercise);
}

export function lastSplit(before) {
  const r = db.prepare("SELECT split FROM sets WHERE split IS NOT NULL AND date<? ORDER BY date DESC, id DESC LIMIT 1").get(before);
  return r ? r.split : null;
}

export function addMessage(role, content, logs = null) {
  db.prepare("INSERT INTO messages(role,content,logs) VALUES(?,?,?)").run(role, content, logs ? JSON.stringify(logs) : null);
}

export function recentMessages(limit = 40) {
  return db.prepare("SELECT id,role,content,logs,created FROM messages ORDER BY id DESC LIMIT ?").all(limit)
    .reverse().map((m) => ({ ...m, logs: m.logs ? JSON.parse(m.logs) : [] }));
}

export function exportAll() {
  return {
    exported: new Date().toISOString(),
    foods: db.prepare("SELECT * FROM foods ORDER BY id").all(),
    sets: db.prepare("SELECT * FROM sets ORDER BY id").all(),
    body: db.prepare("SELECT * FROM body ORDER BY date").all(),
    messages: db.prepare("SELECT * FROM messages ORDER BY id").all(),
    xp_events: db.prepare("SELECT * FROM xp_events ORDER BY id").all(),
  };
}

export function ping() {
  return db.prepare("SELECT 1 AS ok").get().ok === 1;
}
