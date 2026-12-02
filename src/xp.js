// XP ledger, skills and levels.
// One table, xp_events, holds every award. Three sources write to it:
//   day       the daily rules below, recomputed whenever that day's log changes (edits move the XP both ways)
//   activity  minutes he logs for a skill (app form or Optimus), 15 min = 10 XP like quests
//   quest     Vikunja quests, forwarded by Chip (Chip owns the quest rules; this app owns levels and skills)
// Attributes (STR DEX INT WIS END) are separate from XP: score = base from tests + level-up points.
// Realism rules:
//   Habituation: repeating the same kind of thing (a gym day, steps, a daily quest) loses novelty, so it pays less XP:
//     XP x max(floor, 0.5 ^ (n / half_life)), n = times done in the last 90 days. A break restores it. One-off quests and
//     beating last session (tracked per exercise, i.e. real progression) keep paying.
//   Attribute points are paid only at level ups, from what earned that level: stimulus = XP (after habituation) x
//     toughness, split by each skill's attribute mix, converted at stimulus_per_point, and tapering as an attribute's
//     earned points grow. Tasks never pay points directly.
// Rule checks never call Claude.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { db, getDay, lastSession, getMeta, setMeta, onWrite, assertDate } from "./db.js";

const TZ = process.env.TZ || "America/New_York";
const CONFIG_FILE = process.env.SKILLS_FILE || path.resolve("config/skills.json");
export const CFG = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
const SKILLS = new Map(CFG.skills.map((s) => [s.key, s]));

db.exec(`
CREATE TABLE IF NOT EXISTS xp_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  ref TEXT NOT NULL,
  day TEXT NOT NULL,
  at TEXT NOT NULL,
  skill TEXT NOT NULL,
  xp INTEGER NOT NULL,
  title TEXT NOT NULL,
  UNIQUE(source, ref)
);
CREATE INDEX IF NOT EXISTS xp_day ON xp_events(day);
CREATE INDEX IF NOT EXISTS xp_at ON xp_events(at);
CREATE TABLE IF NOT EXISTS attr_points (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  ref TEXT NOT NULL,
  day TEXT NOT NULL,
  at TEXT NOT NULL,
  attr TEXT NOT NULL,
  points INTEGER NOT NULL,
  title TEXT NOT NULL,
  UNIQUE(source, ref, attr)
);
CREATE TABLE IF NOT EXISTS test_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  test TEXT NOT NULL,
  date TEXT NOT NULL,
  value REAL NOT NULL,
  note TEXT,
  created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS test_results_t ON test_results(test, date);
`);
const ATTRS = new Map(CFG.attributes.map((a) => [a.key, a]));
// Columns added for level-up attribute points: which attribute an event trains, and how tough it was
// (0.5 routine, 1 normal, 2 hard, 3 very hard).
// attr is set only when a Vikunja label names the attribute; otherwise the skill's mix applies.
// base_xp = XP before habituation, nov = novelty factor, kind = what counts as "the same thing" for habituation.
for (const [col, type] of [["attr", "TEXT"], ["tough", "REAL NOT NULL DEFAULT 1"], ["base_xp", "INTEGER"], ["nov", "REAL NOT NULL DEFAULT 1"], ["kind", "TEXT"]]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('xp_events') WHERE name = ?").get(col)) db.exec(`ALTER TABLE xp_events ADD COLUMN ${col} ${type}`);
}
const attrOfSkill = (k) => SKILLS.get(k)?.attr || "wis";
const mixOf = (skill, attr) => (attr ? { [attr]: 1 } : SKILLS.get(skill)?.mix || { [attrOfSkill(skill)]: 1 });
// Habituation is off since 2026-11-30 (empty half_life in skills.json: every kind pays in full). The code stays so
// a half-life can be put back for one kind. FRESH replaces it with a bonus: first time in `days` days = +xp.
const HAB = { window_days: 90, floor: 0.15, half_life: {}, ...(CFG.habituation || {}) };
const FRESH = { xp: 0, days: 30, ...(CFG.fresh_bonus || {}) };

// Novelty of doing `kind` again: count earlier ones in the window. Day rules count earlier days; other sources count
// earlier timestamps.
export function noveltyFactor(n, halfLife, floor = HAB.floor) {
  if (!halfLife) return 1;
  return Math.max(floor, Math.pow(0.5, n / halfLife));
}
function novelty(kind, day, { at = null, halfKey }) {
  const half = HAB.half_life[halfKey ?? kind.split(":")[0]];
  if (!half) return 1;
  const from = shiftDay(day, -HAB.window_days);
  const n = at
    ? db.prepare("SELECT COUNT(*) AS n FROM xp_events WHERE kind = ? AND day >= ? AND at < ?").get(kind, from, at).n
    : db.prepare("SELECT COUNT(*) AS n FROM xp_events WHERE kind = ? AND day >= ? AND day < ?").get(kind, from, day).n;
  return noveltyFactor(n, half);
}
function shiftDay(d, n) {
  const x = new Date(d + "T12:00:00Z");
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
const TESTS = new Map(CFG.tests.map((t) => [t.key, t]));

export function localDay(d = new Date()) {
  return new Date(d).toLocaleDateString("en-CA", { timeZone: TZ });
}
const fmt = (n) => Math.round(n).toLocaleString("en-US");

// ------------------------------------------------------------------ levels
// Level L needs k * L * (L + 1) XP in total. Overall and attributes use k = 50 (same curve as Chip:
// 100, 300, 600, 1000 ...). Skills use k = 25 so they move faster (50, 150, 300, 500 ...).
export function curve(total, k) {
  let level = 0;
  while (total >= k * (level + 1) * (level + 2)) level++;
  const floor = k * level * (level + 1);
  const next = k * (level + 1) * (level + 2);
  return { level, into: total - floor, span: next - floor };
}
export function rankFor(level) {
  let name = CFG.ranks[0][1];
  for (const [min, n] of CFG.ranks) if (level >= min) name = n;
  return name;
}

// ------------------------------------------------------------------ skill lookup
// Campaign title -> { skill, attr }.
export function campaignFor(projectTitle) {
  const norm = String(projectTitle || "").toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, " ").replace(/\s+/g, " ").trim();
  for (const [needle, skill, attr] of CFG.projects) {
    const esc = needle.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^\\p{L}\\p{N}])${esc}($|[^\\p{L}\\p{N}])`, "u").test(norm)) return { skill, attr: attr || "wis" };
  }
  return { skill: "questing", attr: "wis" };
}

// Which attribute a quest trains and how tough it was.
// Label "int:2" = trains INT at toughness 2 (1 normal, 2 hard, 3 very hard). Without one: the campaign's attribute,
// toughness 3 for a boss, 2 for a test or an xp:4 quest (40 XP or more), else 1.
export function questTag(labels = [], campaignAttr = "wis", xp = 0) {
  const low = labels.map((l) => String(l).trim().toLowerCase());
  for (const l of low) {
    const m = /^(str|dex|int|wis|end):(\d{1,2})$/.exec(l);
    if (m && ATTRS.has(m[1])) return { attr: m[1], tough: Math.min(Math.max(Number(m[2]), 1), 3), labelled: true };
  }
  const tough = low.includes("boss") ? 3 : low.includes("test") || xp >= 40 ? 2 : 1;
  return { attr: campaignAttr, tough, labelled: false };
}

// Your share of a quest's work, from labels: mine:N = you did N% (claude = mine:10, Claude executed it and you
// directed it). XP, and so the attribute stimulus, scale by it. No label = you did it all.
export function shareOf(labels = []) {
  let share = 1;
  for (const l of labels.map((x) => String(x).trim().toLowerCase())) {
    const m = /^mine:(\d{1,3})$/.exec(l);
    if (m) return Math.min(Math.max(Number(m[1]), 0), 100) / 100;
    if (l === "claude") share = 0.1;
  }
  return share;
}

// ------------------------------------------------------------------ daily rules (pure, tested)
export function paceText(minPerMi) {
  const m = Math.floor(minPerMi), sec = Math.round((minPerMi - m) * 60);
  return sec === 60 ? `${m + 1}:00` : `${m}:${String(sec).padStart(2, "0")}`;
}

function topSet(sets) {
  return sets.reduce((a, s) => (!a || s.weight > a.weight || (s.weight === a.weight && s.reps > a.reps) ? s : a), null);
}

// day = getDay() output. lastTop = { exercise (lower case): top set of the previous session }.
export function dayAwards(date, day, { today, lastTop = {}, t = CFG.targets } = {}) {
  const out = [];
  // tough: 0.5 routine habit, 1 normal training, 2 hard feat (beat last session, a run of 3 mi or more)
  // xp here is before habituation; syncDay applies novelty per kind (the rule, or pr:<exercise>).
  const add = (rule, skill, xp, title, tough = 1) => { if (xp > 0) out.push({ ref: `${date}:${rule}`, kind: rule, skill, xp: Math.round(xp), title, tough }); };
  const wd = new Date(date + "T12:00:00Z").getUTCDay();
  const fast = wd === t.fast_weekday;
  const free = wd === t.free_weekday;
  const body = day.body || {};

  const n = day.sets.length;
  if (n) add("lift", "strength", Math.min(n, 30) * 2, `Lifted ${n} set${n === 1 ? "" : "s"}`);
  const groups = new Map();
  for (const s of day.sets) {
    const k = s.exercise.toLowerCase();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  let prs = 0;
  for (const [k, sets] of groups) {
    const last = lastTop[k];
    const best = topSet(sets);
    if (!last || prs >= 5) continue;
    if (best.weight > last.weight || (best.weight === last.weight && best.reps > last.reps)) {
      prs++;
      add(`pr:${k}`, "strength", 5, `Beat last session: ${best.exercise} ${best.reps} × ${best.weight || "BW"}`, 2);
    }
  }

  if (body.steps > 0) {
    add("steps", "endurance", Math.min(Math.floor(body.steps / 1000), 15) * 3, `${fmt(body.steps)} steps`, 0.5);
    if (body.steps >= t.steps_goal) add("steps_goal", "endurance", 10, `Step goal hit (${fmt(t.steps_goal)})`, 0.5);
  }
  if (body.cardio_min > 0) add("cardio", "endurance", Math.min(body.cardio_min, 30), `${body.cardio_min} min cardio`);
  if (body.run_mi > 0) {
    const pace = body.run_min > 0 ? ` at ${paceText(body.run_min / body.run_mi)}/mi` : "";
    add("run", "running", Math.min(body.run_mi * 10, 60), `Ran ${body.run_mi} mi${pace}`, body.run_mi >= 3 ? 2 : 1);
  }

  const ptarget = fast ? t.fast_protein : t.protein;
  if (day.totals.protein >= ptarget) add("protein", "nutrition", 20, `Protein target hit (${day.totals.protein} g)`, 0.5);
  // Calories can only be judged once the day is over, and only on a day with real logging.
  if (date < today && day.foods.length >= 2) {
    const k = day.totals.kcal;
    const { lo, hi } = kcalRule(date, t);
    if (k >= lo && k <= hi) add("kcal", "nutrition", 25, `Calories in range (${fmt(k)} kcal)`, 0.5);
  }

  if (body.sleep_h >= t.sleep_goal) add("sleep", "recovery", 15, `Slept ${body.sleep_h} h`, 0.5);
  if (body.weight) add("weigh", "consistency", 5, "Weighed in", 0.5);
  if (body.waist) add("waist", "consistency", 5, "Measured waist", 0.5);
  return out;
}

// ------------------------------------------------------------------ ledger writes
const stmts = {
  dayRefs: db.prepare("SELECT ref FROM xp_events WHERE source = 'day' AND day = ?"),
  delRef: db.prepare("DELETE FROM xp_events WHERE source = ? AND ref = ?"),
  upsertDay: db.prepare(`INSERT INTO xp_events (source, ref, day, at, skill, xp, title, attr, tough, base_xp, nov, kind) VALUES ('day', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
    ON CONFLICT(source, ref) DO UPDATE SET xp = excluded.xp, title = excluded.title, skill = excluded.skill, attr = NULL,
      tough = excluded.tough, base_xp = excluded.base_xp, nov = excluded.nov, kind = excluded.kind`),
  insert: db.prepare("INSERT OR IGNORE INTO xp_events (source, ref, day, at, skill, xp, title, attr, tough, base_xp, nov, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
};

export function syncDay(date) {
  assertDate(date);
  const day = getDay(date);
  const lastTop = {};
  for (const ex of new Set(day.sets.map((s) => s.exercise.toLowerCase()))) {
    const ls = lastSession(ex, date);
    if (ls?.sets.length) lastTop[ex] = topSet(ls.sets);
  }
  const awards = dayAwards(date, day, { today: localDay(), lastTop });
  // Fresh start bonus: the first time in FRESH.days you do a kind of thing pays FRESH.xp on top (never a penalty).
  for (const a of [...awards]) {
    if (!FRESH.xp || a.kind.startsWith("pr:")) continue;
    const seen = db.prepare("SELECT 1 FROM xp_events WHERE kind = ? AND day >= ? AND day < ? LIMIT 1").get(a.kind, shiftDay(date, -FRESH.days), date);
    if (!seen) awards.push({ ref: `${date}:fresh:${a.kind}`, kind: `fresh:${a.kind}`, skill: a.skill, xp: FRESH.xp, title: `Fresh start: ${a.title}`, tough: 1 });
  }
  const keep = new Set(awards.map((a) => a.ref));
  const now = new Date().toISOString();
  db.exec("BEGIN");
  try {
    for (const r of stmts.dayRefs.all(date)) if (!keep.has(r.ref)) stmts.delRef.run("day", r.ref);
    for (const a of awards) {
      const nov = novelty(a.kind, date, {});
      stmts.upsertDay.run(a.ref, date, now, a.skill, Math.max(1, Math.round(a.xp * nov)), a.title, a.tough, a.xp, nov, a.kind);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
// Re-score the day the moment the log changes (app form, Optimus tool, delete).
onWrite((date) => syncDay(date));

// ref: optional id from the sender (Paper Desk's timer) so a retry never pays twice.
// campaign: instead of skill, a campaign or library name ("ml-from-scratch"); unknown names count as Reading.
export function logActivity({ skill, minutes, note, date, ref, campaign }) {
  if (!skill && campaign) { const c = campaignFor(campaign); skill = c.skill === "questing" ? "reading" : c.skill; }
  const s = SKILLS.get(skill);
  if (!s) throw new Error(`Unknown skill "${skill}". Skills: ${[...SKILLS.keys()].join(", ")}.`);
  const key = ref ? `ext:${String(ref).slice(0, 80)}` : crypto.randomUUID();
  const dup = ref && db.prepare("SELECT id, skill, xp, title, day FROM xp_events WHERE source = 'activity' AND ref = ?").get(key);
  if (dup) return { ...dup, duplicate: true, bonus: 0 };
  const max = CFG.activity.max_minutes;
  const min = Math.round(Number(minutes));
  if (!(min > 0)) throw new Error("Minutes must be above 0.");
  if (min > max) throw new Error(`One entry is at most ${max} minutes. Split longer sessions.`);
  const day = date ? assertDate(date) : localDay();
  const base = Math.round((min / 15) * CFG.activity.xp_per_15_min);
  const at = new Date().toISOString(), kind = `activity:${skill}`;
  const nov = novelty(kind, day, { at, halfKey: "activity" });
  const xp = Math.max(1, Math.round(base * nov));
  const title = `${String(note || s.name).slice(0, 80)} (${min} min)`;
  const fresh = FRESH.xp > 0 && !db.prepare("SELECT 1 FROM xp_events WHERE kind = ? AND day >= ? AND day <= ? LIMIT 1").get(kind, shiftDay(day, -FRESH.days), day);
  const r = stmts.insert.run("activity", key, day, at, skill, xp, title, null, 1, base, nov, kind);
  if (fresh) stmts.insert.run("activity", `fresh:${key}`, day, at, skill, FRESH.xp, `Fresh start: ${s.name}`, null, 1, FRESH.xp, 1, `fresh:${kind}`);
  return { id: Number(r.lastInsertRowid), skill, xp, base, bonus: fresh ? FRESH.xp : 0, novelty: Math.round(nov * 100) / 100, title, day };
}

export function deleteActivity(id) {
  const row = db.prepare("SELECT ref FROM xp_events WHERE id = ? AND source = 'activity'").get(Number(id));
  if (!row) return 0;
  db.prepare("DELETE FROM xp_events WHERE source = 'activity' AND ref = ?").run(`fresh:${row.ref}`);
  return db.prepare("DELETE FROM xp_events WHERE id = ? AND source = 'activity'").run(Number(id)).changes;
}

// Calories in range: what the Today tab needs to say "on track for +25, pays at midnight". Judged only after the day
// ends (never paid early and taken back), with 2 or more foods logged.
export function kcalRule(date, t = CFG.targets) {
  const wd = new Date(date + "T12:00:00Z").getUTCDay();
  const fast = wd === t.fast_weekday, free = wd === t.free_weekday;
  return {
    lo: fast ? t.fast_kcal - 400 : t.kcal_lo - 300,
    hi: fast ? t.fast_kcal + 100 : free ? t.kcal_hi + t.free_extra_kcal : t.kcal_hi,
    minFoods: 2, xp: 25, judged: date < localDay(),
  };
}

// Chip forwards each paid quest. ref = "<task id>:<done key>", so a retry never pays twice.
// labels: the task's Vikunja labels; they set which attribute the quest trains and how tough it was (see questTag).
export function ingestQuest({ ref, title, project, xp, at, skill, labels = [] }) {
  if (!ref) throw new Error("ref is required.");
  const pts = Math.round(Number(xp));
  if (!(pts >= 0) || pts > 1000) throw new Error("xp must be 0 to 1000.");
  const when = at ? new Date(at) : new Date();
  if (Number.isNaN(when.getTime())) throw new Error("Bad at timestamp.");
  const camp = campaignFor(project);
  const sk = SKILLS.has(skill) ? skill : camp.skill;
  const isTest = labels.some((l) => String(l).toLowerCase() === "test");
  const t = `${isTest ? "Test passed: " : ""}${String(title || "Quest").slice(0, 120)}${project ? ` · ${String(project).slice(0, 60)}` : ""}`;
  const tag = questTag(labels, camp.attr, pts);
  // A repeating Vikunja task (done key not 0) habituates like any routine; a one-off quest is always new.
  const [taskId, doneKey = "0"] = String(ref).split(":");
  const repeating = doneKey !== "0";
  const day = localDay(when), iso = when.toISOString();
  const kind = repeating ? `quest:${taskId}` : `quest:${ref}`;
  const nov = repeating ? novelty(kind, day, { at: iso, halfKey: "quest_repeat" }) : 1;
  const share = shareOf(labels);
  const eff = pts > 0 && share > 0 ? Math.max(1, Math.round(pts * nov * share)) : 0;
  const label = share < 1 ? `${t} · your share ${Math.round(share * 100)}%` : t;
  const r = stmts.insert.run("quest", String(ref), day, iso, sk, eff, label, tag.labelled ? tag.attr : null, tag.tough, pts, nov, kind);
  const row = r.changes ? null : db.prepare("SELECT xp FROM xp_events WHERE source = 'quest' AND ref = ?").get(String(ref));
  return { added: r.changes > 0, skill: sk, attr: tag.attr, tough: tag.tough, xp: r.changes ? eff : row?.xp ?? eff, novelty: Math.round(nov * 100) / 100, share };
}

// ------------------------------------------------------------------ daily attribute points
// Since 2026-11-30 points are paid every day, not at level-ups: each day's training stimulus (XP x toughness, split
// by the skill's mix or a Vikunja attribute label) converts at gain.stimulus_per_point, tapering as an attribute's
// earned points grow. Computed from the XP ledger, so an edited log moves the points both ways.
const shortOf = (a) => ATTRS.get(a)?.short || a.toUpperCase();

// Pure: points for one day's stimulus per attribute. earned = points each attribute already has.
export function dayPoints(w = {}, earned = {}, g = CFG.gain) {
  const points = {};
  for (const [attr, s] of Object.entries(w)) {
    const p = (s / g.stimulus_per_point) / (1 + (earned[attr] || 0) / g.potential_half);
    if (p > 0) points[attr] = p;
  }
  return points;
}

/** { total: {attr: points}, days: [{day, points: {attr: p}}] } oldest first. */
export function trained() {
  const rows = db.prepare("SELECT day, xp, attr, tough, skill FROM xp_events WHERE xp > 0 ORDER BY day, at, id").all();
  const total = {}, days = [];
  let cur = null, w = {};
  const close = () => {
    if (cur === null) return;
    const pts = dayPoints(w, total);
    for (const [a, p] of Object.entries(pts)) total[a] = (total[a] || 0) + p;
    days.push({ day: cur, points: pts });
  };
  for (const r of rows) {
    if (r.day !== cur) { close(); cur = r.day; w = {}; }
    const stim = r.xp * (r.tough ?? 1);
    for (const [a, f] of Object.entries(mixOf(r.skill, r.attr))) w[a] = (w[a] || 0) + stim * f;
  }
  close();
  return { total, days };
}

const gainList = (pts) => Object.entries(pts).filter(([, p]) => p >= 0.005).sort((x, y) => y[1] - x[1])
  .map(([attr, p]) => ({ attr, short: shortOf(attr), points: Math.round(p * 1000) / 1000 }));

// ------------------------------------------------------------------ tests (attribute base)
export function interp(anchors, v) {
  const pts = [...anchors].sort((a, b) => a[0] - b[0]);
  if (v <= pts[0][0]) return pts[0][1];
  if (v >= pts[pts.length - 1][0]) return pts[pts.length - 1][1];
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    if (v <= x1) return y0 + ((v - x0) / (x1 - x0)) * (y1 - y0);
  }
  return pts[pts.length - 1][1];
}

export function recordTest({ test, value, date, note }) {
  const t = TESTS.get(test);
  if (!t) throw new Error(`Unknown test "${test}". Tests: ${[...TESTS.keys()].join(", ")}.`);
  if (t.auto) throw new Error(`${t.name} is read from the log automatically. Log the sets or runs instead.`);
  const v = Number(value);
  if (!(v > 0)) throw new Error("Result must be above 0.");
  const d = date ? assertDate(date) : localDay();
  const r = db.prepare("INSERT INTO test_results (test, date, value, note, created) VALUES (?, ?, ?, ?, ?)")
    .run(test, d, v, note ? String(note).slice(0, 200) : null, new Date().toISOString());
  return { id: Number(r.lastInsertRowid), test, value: v, score: round1(interp(t.anchors, v)) };
}

export function deleteTest(id) {
  return db.prepare("DELETE FROM test_results WHERE id = ?").run(Number(id)).changes;
}

const e1rm = (w, reps) => w * (1 + reps / 30);
const round1 = (x) => Math.round(x * 10) / 10;
// Current result of every test: latest manual entry, or computed from the log for auto tests.
export function testResults(today = localDay()) {
  const since60 = localDay(new Date(today + "T12:00:00Z").getTime() - 60 * 86400000);
  const bw = db.prepare("SELECT weight FROM body WHERE weight IS NOT NULL ORDER BY date DESC LIMIT 1").get()?.weight || null;
  const out = [];
  for (const t of CFG.tests) {
    let value = null, date = null, detail = null;
    if (t.auto === "e1rm") {
      if (bw) {
        const rows = db.prepare("SELECT date, exercise, reps, weight FROM sets WHERE date >= ? AND weight > 0 AND reps <= 12").all(since60);
        const inc = new RegExp(t.match, "i"), exc = t.exclude ? new RegExp(t.exclude, "i") : null;
        for (const r of rows) {
          if (!inc.test(r.exercise) || (exc && exc.test(r.exercise))) continue;
          const est = e1rm(r.weight, r.reps);
          if (value === null || est / bw > value) { value = est / bw; date = r.date; detail = `${r.exercise} ${r.reps} × ${r.weight} lb ≈ ${Math.round(est)} lb 1RM at ${bw} lb`; }
        }
      }
    } else if (t.auto === "run_longest") {
      // Runs shorter than min_mi are warm-ups, not tests.
      const r = db.prepare("SELECT date, run_mi FROM body WHERE date >= ? AND run_mi >= ? ORDER BY run_mi DESC, date DESC LIMIT 1").get(since60, t.min_mi || 0.01);
      if (r) { value = r.run_mi; date = r.date; }
    } else if (t.auto === "run_pace") {
      const r = db.prepare("SELECT date, run_mi, run_min, run_min / run_mi AS pace FROM body WHERE date >= ? AND run_mi >= 1 AND run_min > 0 ORDER BY pace ASC LIMIT 1").get(since60);
      if (r) { value = r.pace; date = r.date; detail = `${r.run_mi} mi in ${r.run_min} min (${paceText(r.pace)}/mi)`; }
    } else if (t.auto === "steps_avg") {
      const rows = db.prepare("SELECT steps FROM body WHERE steps > 0 AND date <= ? ORDER BY date DESC LIMIT 14").all(today);
      if (rows.length >= 3) { value = rows.reduce((a, r) => a + r.steps, 0) / rows.length; date = today; detail = `${rows.length} logged days`; }
    } else {
      const r = db.prepare("SELECT id, date, value, note FROM test_results WHERE test = ? ORDER BY date DESC, id DESC LIMIT 1").get(t.key);
      if (r) { value = r.value; date = r.date; detail = r.note; }
    }
    out.push({
      key: t.key, attr: t.attr, name: t.name, unit: t.unit, auto: !!t.auto, date, detail,
      value: value === null ? null : Math.round(value * 100) / 100,
      score: value === null ? null : round1(interp(t.anchors, value)),
    });
  }
  return out;
}

/** tr: trained() when the caller already has it. score and points are kept to 0.001 (the apps show them x10). */
export function attributes(tr = trained()) {
  const tests = testResults();
  return CFG.attributes.map((a) => {
    const mine = tests.filter((t) => t.attr === a.key);
    const scored = mine.filter((t) => t.score !== null);
    const base = scored.length ? round1(scored.reduce((n, t) => n + t.score, 0) / scored.length) : CFG.default_base;
    const points = Math.round((tr.total[a.key] || 0) * 1000) / 1000;
    return { key: a.key, name: a.name, short: a.short, base, tested: scored.length > 0, points, score: Math.round((base + points) * 1000) / 1000, tests: mine };
  });
}

/** Days with XP: how many of the last 7 (today included), and the streak with 1 freeze per week (Mon to Sun).
 *  Today without XP yet never breaks the streak. A freeze covers 1 missed day in its week. */
export function consistency(dayList, today = localDay()) {
  const active = new Set(dayList);
  let last7 = 0;
  for (let i = 0; i < 7; i++) if (active.has(shiftDay(today, -i))) last7++;
  const weekOf = (d) => { const wd = (new Date(d + "T12:00:00Z").getUTCDay() + 6) % 7; return shiftDay(d, -wd); };
  const earliest = dayList.length ? dayList.reduce((m, d) => (d < m ? d : m)) : today;
  const used = new Set();
  let streak = 0, freezes = 0, d = active.has(today) ? today : shiftDay(today, -1);
  const start = d;
  while (d >= earliest) {
    if (active.has(d)) streak++;
    else if ((streak > 0 || d === start) && !used.has(weekOf(d)) && active.has(shiftDay(d, -1))) { used.add(weekOf(d)); freezes++; }
    else break;
    d = shiftDay(d, -1);
  }
  return { last7, streak, freezesUsed: freezes, freezeLeft: !used.has(weekOf(today)) };
}

// ------------------------------------------------------------------ reads
export function status(recent = 20) {
  const total = db.prepare("SELECT COALESCE(SUM(xp), 0) AS s FROM xp_events").get().s;
  const bySkill = Object.fromEntries(db.prepare("SELECT skill, SUM(xp) AS s FROM xp_events GROUP BY skill").all().map((r) => [r.skill, r.s]));
  const today = localDay();
  const todayXp = db.prepare("SELECT COALESCE(SUM(xp), 0) AS s FROM xp_events WHERE day = ?").get(today).s;
  const days = db.prepare("SELECT day FROM xp_events GROUP BY day HAVING SUM(xp) > 0 ORDER BY day DESC").all().map((r) => r.day);
  const cons = consistency(days, today);
  const skills = CFG.skills.map((s) => ({ key: s.key, name: s.name, attr: s.attr, from: s.from, xp: bySkill[s.key] || 0, ...curve(bySkill[s.key] || 0, 25) }));
  const ov = curve(total, 50);
  const out = { total, ...ov, rank: rankFor(ov.level), today: todayXp, streak: cons.streak, last7: cons.last7,
    freezesUsed: cons.freezesUsed, freezeLeft: cons.freezeLeft, skills };
  if (!recent) return { ...out, attributes: [], recent: [], recentGains: [] };
  const tr = trained();
  const use = db.prepare(`SELECT skill, COUNT(*) AS n, MAX(at) AS last FROM xp_events WHERE source = 'activity' AND kind LIKE 'activity:%'
    AND day >= ? GROUP BY skill ORDER BY n DESC, last DESC`).all(shiftDay(today, -90));
  const lastAct = use.reduce((m, r) => (!m || r.last > m.last ? r : m), null);
  return {
    ...out,
    attributes: attributes(tr),
    todayGains: gainList(tr.days.find((x) => x.day === today)?.points || {}),
    recentGains: tr.days.slice(-14).reverse().map((x) => ({ day: x.day, gains: gainList(x.points) })).filter((x) => x.gains.length).slice(0, 3),
    activityTop: use.map((r) => r.skill), lastActivity: lastAct?.skill || null,
    recent: db.prepare("SELECT id, source, day, at, skill, xp, base_xp, nov, title FROM xp_events WHERE xp > 0 ORDER BY at DESC, id DESC LIMIT ?").all(recent),
  };
}

export function events(days = 30) {
  return db.prepare("SELECT id, source, day, at, skill, xp, base_xp, nov, kind, title FROM xp_events WHERE day >= ? ORDER BY at DESC, id DESC")
    .all(localDay(Date.now() - days * 86400000));
}

// "Ding" diff for the UI: new awards and level ups caused by one request.
export function snapshot() {
  const s = status(0);
  return {
    maxId: db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM xp_events").get().m, level: s.level,
    skills: Object.fromEntries(s.skills.map((k) => [k.key, k.level])),
    attrs: Object.fromEntries(Object.entries(trained().total)),
  };
}
// Highest level and skill levels already announced. First use: the given snapshot (else the current levels) counts
// as announced. The server seeds it at start (catchUp), so after a deploy nothing old is announced again.
function announced(seed = null) {
  try { const v = JSON.parse(getMeta("announced") || "null"); if (v) return { level: v.level || 0, skills: v.skills || {} }; } catch {}
  const s = seed || (() => { const st = status(0); return { level: st.level, skills: Object.fromEntries(st.skills.map((k) => [k.key, k.level])) }; })();
  const v = { level: s.level, skills: { ...s.skills } };
  setMeta("announced", JSON.stringify(v));
  return v;
}

export function ding(before) {
  const s = status(0);
  const awards = db.prepare("SELECT skill, xp, title FROM xp_events WHERE id > ? AND xp > 0 ORDER BY id").all(before.maxId)
    .map((a) => ({ ...a, skillName: SKILLS.get(a.skill)?.name || a.skill }));
  // Each level (and each skill level) is announced once ever. XP gets re-scored (habituation, calories judged after
  // the day ends, deletes), so a total near a threshold can dip under it and cross again; that is not a new level.
  const told = announced(before);
  const levelUps = [];
  if (s.level > before.level && s.level > told.level) { levelUps.push({ what: "Level", level: s.level, rank: rankFor(s.level) }); told.level = s.level; }
  for (const k of s.skills) {
    if (k.level > (before.skills[k.key] ?? 0) && k.level > (told.skills[k.key] ?? 0)) { levelUps.push({ what: k.name, level: k.level }); told.skills[k.key] = k.level; }
  }
  if (levelUps.length) setMeta("announced", JSON.stringify(told));
  // Attribute points gained by this request (daily points, so most logs move something a little).
  const now = trained().total;
  const attrUps = before.attrs ? CFG.attributes.map((a) => ({ short: a.short, gain: (now[a.key] || 0) - (before.attrs[a.key] || 0) }))
    .filter((a) => Math.abs(a.gain) >= 0.005).map((a) => ({ ...a, gain: Math.round(a.gain * 1000) / 1000 })) : [];
  return { awards, levelUps, attrUps };
}

// ------------------------------------------------------------------ catch up
// First start: score every day already in the log (cutlog history). Then re-score the last 3 days every hour,
// so "calories in range" lands for yesterday after midnight.
export function catchUp() {
  announced();
  if (!getMeta("xp_v2_levelup")) {
    // Switch from per-task attribute points to level-up points: drop the old quest points, tag old rows,
    // re-score every logged day (sets toughness), then pay the levels already reached.
    db.exec("DELETE FROM attr_points WHERE source = 'quest'");
    for (const k of SKILLS.keys()) db.prepare("UPDATE xp_events SET attr = ? WHERE attr IS NULL AND skill = ?").run(attrOfSkill(k), k);
    db.exec("UPDATE xp_events SET attr = 'wis' WHERE attr IS NULL");
    db.exec("DELETE FROM meta WHERE k = 'xp_backfilled'");
    setMeta("xp_v2_levelup", new Date().toISOString());
  }
  if (!getMeta("xp_v3_realism")) {
    // Switch to habituation + stimulus-based fractional points: re-score every day in date order (novelty depends on
    // earlier days), keep quests/activities as they are (novelty 1), and pay levels again under the new rule.
    db.exec("UPDATE xp_events SET attr = NULL, base_xp = COALESCE(base_xp, xp)");
    db.exec("UPDATE xp_events SET kind = 'quest:' || ref WHERE source = 'quest' AND kind IS NULL");
    db.exec("UPDATE xp_events SET kind = 'activity:' || skill WHERE source = 'activity' AND kind IS NULL");
    db.exec("DELETE FROM xp_events WHERE source = 'day'");
    db.exec("DELETE FROM attr_points WHERE source = 'levelup'");
    db.exec("DELETE FROM meta WHERE k IN ('xp_backfilled', 'levels_paid')");
    setMeta("xp_v3_realism", new Date().toISOString());
  }
  if (!getMeta("xp_v4_full_pay")) {
    // Habituation off (2026-11-30): quests and activities pay their full amount (your share still applies), and every
    // logged day is re-scored with the fresh start bonus. Attribute points are now daily and computed from the ledger.
    db.exec("UPDATE xp_events SET xp = base_xp WHERE source = 'activity' AND base_xp IS NOT NULL AND nov < 0.999");
    db.exec("UPDATE xp_events SET xp = MAX(1, CAST(ROUND(xp / nov) AS INTEGER)) WHERE source = 'quest' AND xp > 0 AND nov > 0 AND nov < 0.999");
    db.exec("UPDATE xp_events SET nov = 1 WHERE source IN ('quest', 'activity')");
    db.exec("DELETE FROM xp_events WHERE source = 'day'");
    db.exec("DELETE FROM meta WHERE k = 'xp_backfilled'");
    setMeta("xp_v4_full_pay", new Date().toISOString());
  }
  // Cut Log data imported after the first scoring (deploy, then migrate-cutlog): score the history again.
  const imported = getMeta("imported_cutlog"), scored = getMeta("xp_backfilled");
  if (imported && scored && imported > scored) {
    db.exec("DELETE FROM xp_events WHERE source = 'day'");
    db.exec("DELETE FROM meta WHERE k = 'xp_backfilled'");
  }
  if (!getMeta("xp_backfilled")) {
    const dates = db.prepare("SELECT date FROM foods UNION SELECT date FROM sets UNION SELECT date FROM body ORDER BY date").all().map((r) => r.date);
    for (const d of dates) syncDay(d);
    setMeta("xp_backfilled", new Date().toISOString());
    if (dates.length) console.log(`[xp] scored ${dates.length} logged days from history`);
  }
  for (let i = 0; i < 3; i++) syncDay(localDay(Date.now() - i * 86400000));
}
