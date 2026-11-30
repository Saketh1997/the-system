// node --test test/  (Node 22.13+). Uses a throwaway DATA_DIR.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "system-test-"));
process.env.DATA_DIR = dir;
process.env.SKILLS_FILE = path.resolve("config/skills.json");
const store = await import("../src/db.js");
const xp = await import("../src/xp.js");

const day = (o = {}) => ({ foods: [], sets: [], body: {}, totals: { kcal: 0, protein: 0 }, ...o });

test("curve matches Chip's levels", () => {
  assert.deepEqual(xp.curve(0, 50), { level: 0, into: 0, span: 100 });
  assert.equal(xp.curve(100, 50).level, 1);
  assert.equal(xp.curve(299, 50).level, 1);
  assert.equal(xp.curve(300, 50).level, 2);
  assert.equal(xp.curve(50, 25).level, 1);
});

test("campaign mapping is whole word", () => {
  assert.deepEqual(xp.campaignFor("📐 ml-from-scratch"), { skill: "ml", attr: "int" });
  assert.deepEqual(xp.campaignFor("🐦 Fo"), { skill: "engineering", attr: "int" });
  assert.deepEqual(xp.campaignFor("💼 Job Hunt"), { skill: "career", attr: "wis" });
  assert.deepEqual(xp.campaignFor("🎒 Inventory"), { skill: "questing", attr: "wis" }); // "fo" must not match "info"-like words
  assert.deepEqual(xp.campaignFor("Platform folks"), { skill: "questing", attr: "wis" });
});

test("quest tag: label sets attribute and toughness, else campaign + boss/test/size", () => {
  assert.deepEqual(xp.questTag(["xp:2", "INT:2", "boss"], "wis", 20), { attr: "int", tough: 2, labelled: true });
  assert.deepEqual(xp.questTag(["str:9"], "int", 10), { attr: "str", tough: 3, labelled: true });
  assert.deepEqual(xp.questTag(["boss"], "int", 30), { attr: "int", tough: 3, labelled: false });
  assert.deepEqual(xp.questTag(["test"], "int", 10), { attr: "int", tough: 2, labelled: false });
  assert.deepEqual(xp.questTag(["xp:4"], "wis", 40), { attr: "wis", tough: 2, labelled: false });
  assert.deepEqual(xp.questTag([], "wis", 10), { attr: "wis", tough: 1, labelled: false });
});

test("day points: stimulus / stimulus_per_point, tapering as an attribute grows", () => {
  const g = { stimulus_per_point: 500, potential_half: 20 };
  assert.deepEqual(xp.dayPoints({ str: 500, end: 100 }, {}, g), { str: 1, end: 0.2 });
  assert.deepEqual(xp.dayPoints({ str: 500 }, { str: 20 }, g), { str: 0.5 });
  assert.deepEqual(xp.dayPoints({}, {}, g), {});
});

test("novelty halves every half-life of repeats, with a floor", () => {
  assert.equal(xp.noveltyFactor(0, 30), 1);
  assert.equal(xp.noveltyFactor(30, 30), 0.5);
  assert.equal(xp.noveltyFactor(60, 30), 0.25);
  assert.equal(xp.noveltyFactor(500, 30), 0.15);
});

test("habituation is off: a second identical month of gym pays the same as the first", () => {
  // 2025 dates: outside the 90 day window of every other test row
  const start = new Date("2025-03-01T12:00:00Z");
  const iso = (i) => new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10);
  for (let i = 0; i < 60; i++) store.addSets(iso(i), { exercise: "Leg press machine X", reps: 10, weight: 200, count: 9 });
  const ev = xp.events(3650).filter((e) => e.kind === "lift" && e.day >= iso(0) && e.day <= iso(59));
  const month = (a, b) => ev.filter((e) => e.day >= iso(a) && e.day <= iso(b)).reduce((n, e) => n + e.xp, 0);
  const m1 = month(0, 29), m2 = month(30, 59);
  assert.ok(m1 > 0);
  assert.equal(m2, m1);
  const last = ev.find((e) => e.day === iso(59));
  assert.ok(last.nov === 1 && last.xp === 18);
});

test("daily rules", () => {
  // Wednesday 2026-11-25, judged on Thursday
  const a = xp.dayAwards("2026-11-25", day({
    sets: Array.from({ length: 9 }, () => ({ exercise: "Bench press", reps: 8, weight: 140 })),
    body: { steps: 8200, sleep_h: 7.5, weight: 198, run_mi: 2, run_min: 20 },
    foods: [{}, {}, {}], totals: { kcal: 2300, protein: 152 },
  }), { today: "2026-11-26", lastTop: { "bench press": { reps: 8, weight: 135 } } });
  const by = Object.fromEntries(a.map((x) => [x.ref.split(":").slice(1).join(":"), x]));
  assert.equal(by.lift.xp, 18);
  assert.equal(by["pr:bench press"].xp, 5);
  assert.equal(by.steps.xp, 24);
  assert.equal(by.steps_goal.xp, 10);
  assert.equal(by.protein.xp, 20);
  assert.equal(by.kcal.xp, 25);
  assert.equal(by.sleep.xp, 15);
  assert.equal(by.weigh.xp, 5);
  assert.equal(by.run.xp, 20);
  assert.match(by.run.title, /10:00\/mi/);
});

test("calories are not judged on the current day, fast day uses its own targets", () => {
  const today = xp.dayAwards("2026-11-26", day({ foods: [{}, {}], totals: { kcal: 2300, protein: 10 } }), { today: "2026-11-26" });
  assert.ok(!today.some((x) => x.ref.endsWith(":kcal")));
  const tue = xp.dayAwards("2026-11-24", day({ foods: [{}, {}], totals: { kcal: 2300, protein: 100 } }), { today: "2026-11-26" });
  assert.ok(!tue.some((x) => x.ref.endsWith(":kcal")), "2300 is over a fast day");
  assert.ok(tue.some((x) => x.ref.endsWith(":protein")), "100 g is the fast day protein target");
});

test("log writes re-score the day, deletes take XP back", () => {
  const d = "2026-11-20";
  store.setBody(d, { steps: 10000 });
  const ids = store.addSets(d, { exercise: "Squat", reps: 5, weight: 225, count: 3 });
  let ev = xp.events(3650).filter((e) => e.day === d);
  assert.equal(ev.find((e) => e.title.startsWith("Lifted")).xp, 6);
  for (const id of ids) store.deleteSet(id);
  ev = xp.events(3650).filter((e) => e.day === d);
  assert.ok(!ev.some((e) => e.title.startsWith("Lifted")));
  assert.ok(ev.some((e) => e.title.includes("steps")));
});

test("quest ingest is idempotent", () => {
  const r1 = xp.ingestQuest({ ref: "42:0", title: "Exit test P0", project: "📐 ml-from-scratch", xp: 30, labels: ["xp:3", "test"] });
  const r2 = xp.ingestQuest({ ref: "42:0", title: "Exit test P0", project: "📐 ml-from-scratch", xp: 30, labels: ["xp:3", "test"] });
  assert.equal(r1.added, true);
  assert.deepEqual([r1.attr, r1.tough], ["int", 2]);
  assert.equal(r2.added, false);
  const plain = xp.ingestQuest({ ref: "43:0", title: "Apply to X", project: "💼 Job Hunt", xp: 10 });
  assert.deepEqual([plain.attr, plain.tough], ["wis", 1]);
});

test("attribute points arrive the same day, in proportion to the training", () => {
  const before = xp.snapshot();
  const lvl0 = xp.status(0).level;
  const pts0 = Object.fromEntries(xp.attributes().map((a) => [a.key, a.points]));
  // 12 one-off hard INT quests: 480 XP, stimulus 960 -> at most 1.92 INT at 500 per point, paid today
  for (let i = 0; i < 12; i++) xp.ingestQuest({ ref: `int-${i}:0`, title: `Derivation ${i}`, project: "📐 ml-from-scratch", xp: 40, labels: ["int:2"] });
  const s = xp.status(5);
  assert.ok(s.level > lvl0);
  const gain = s.attributes.find((a) => a.key === "int").points - pts0.int;
  assert.ok(gain > 0.5 && gain <= 1.92 + 1e-9, `INT gain ${gain}`);
  const d = xp.ding(before);
  assert.ok(d.levelUps.some((u) => u.what === "Level"));
  assert.ok(d.attrUps.some((a) => a.short === "INT" && a.gain > 0));
  assert.ok(s.todayGains.some((g) => g.short === "INT"));
});

test("a repeating quest pays in full every time", () => {
  const a = xp.ingestQuest({ ref: "900:1000", title: "Daily review", project: "⚙️ The System", xp: 10 });
  for (let k = 1; k <= 20; k++) xp.ingestQuest({ ref: `900:${1000 + k}`, title: "Daily review", project: "⚙️ The System", xp: 10, at: new Date(Date.now() + k * 1000).toISOString() });
  const last = xp.ingestQuest({ ref: "900:2000", title: "Daily review", project: "⚙️ The System", xp: 10, at: new Date(Date.now() + 99000).toISOString() });
  assert.equal(a.novelty, 1);
  assert.ok(last.novelty === 1 && last.xp === 10, JSON.stringify(last));
  assert.equal(xp.ingestQuest({ ref: "901:0", title: "One-off", project: "⚙️ The System", xp: 10 }).novelty, 1);
});

test("tests set the attribute base", () => {
  const d = "2026-11-21";
  store.setBody(d, { weight: 200 });
  store.addSets(d, { exercise: "Bench press", reps: 5, weight: 185 }); // e1RM 215.8 -> 1.08 x BW
  const r = xp.recordTest({ test: "pushups", value: 30 });
  assert.equal(r.score, 6.5); // 30 push ups = trained
  assert.throws(() => xp.recordTest({ test: "bench_ratio", value: 1 }), /automatically/);
  const str = xp.attributes().find((a) => a.key === "str");
  const bench = str.tests.find((t) => t.key === "bench_ratio");
  assert.equal(bench.value, 1.08);
  assert.equal(bench.score, 6.7);
  assert.equal(str.base, 6.6); // squat sets were deleted above, so only bench + push ups have results
  const int = xp.attributes().find((a) => a.key === "int");
  assert.equal(int.base, 5); // untested = an average adult
  assert.ok(Math.abs(int.score - (5 + int.points)) < 0.051);
});

test("a warm-up run is not an END test; a 1 mi+ run is", () => {
  const longest = () => xp.attributes().find((a) => a.key === "end").tests.find((t) => t.key === "run_longest");
  store.setBody("2026-11-22", { run_mi: 0.17, run_min: 1 });
  assert.equal(longest().value, null);
  store.setBody("2026-11-23", { run_mi: 3, run_min: 30 });
  assert.equal(longest().value, 3);
  assert.equal(longest().score, 5); // 3 mi = an average adult
});

test("a level is announced once, even if XP dips under it and crosses again", () => {
  const lvl = xp.status(0).level;
  const before = xp.snapshot();
  const fake = { ...before, level: lvl - 1 }; // as if the total had dipped just under this level
  assert.ok(!xp.ding(fake).levelUps.some((u) => u.what === "Level"), "already announced");
  const before2 = xp.snapshot();
  for (let i = 0; i < 30; i++) xp.ingestQuest({ ref: `once-${i}:0`, title: `Push ${i}`, project: "📐 ml-from-scratch", xp: 40 });
  const up = xp.ding(before2).levelUps.filter((u) => u.what === "Level");
  assert.equal(up.length, xp.status(0).level > lvl ? 1 : 0);
  assert.ok(!xp.ding({ ...xp.snapshot(), level: xp.status(0).level - 1 }).levelUps.some((u) => u.what === "Level"));
});

test("activity", () => {
  const r = xp.logActivity({ skill: "reading", minutes: 45, note: "DDIA ch 5" });
  assert.equal(r.xp, 30);
  assert.throws(() => xp.logActivity({ skill: "nope", minutes: 10 }), /Unknown skill/);
  assert.throws(() => xp.logActivity({ skill: "reading", minutes: 500 }), /at most/);
  assert.equal(xp.deleteActivity(r.id), 1);
});

test("status shape", () => {
  const s = xp.status(5);
  assert.equal(s.attributes.length, 5);
  assert.ok(s.skills.length >= 10);
  assert.ok(s.total > 0);
  assert.ok(typeof s.rank === "string");
});

test("mine:N and claude labels scale quest XP by your share", async () => {

  assert.equal(xp.shareOf([]), 1);
  assert.equal(xp.shareOf(["xp:3", "claude"]), 0.1);
  assert.equal(xp.shareOf(["mine:25"]), 0.25);
  assert.equal(xp.shareOf(["claude", "mine:40"]), 0.4);
  const full = xp.ingestQuest({ ref: "9001:0", title: "Did it myself", project: "Homelab", xp: 30, labels: [] });
  const assisted = xp.ingestQuest({ ref: "9002:0", title: "Claude built it", project: "Homelab", xp: 30, labels: ["claude"] });
  const zero = xp.ingestQuest({ ref: "9003:0", title: "Nothing from me", project: "Homelab", xp: 30, labels: ["mine:0"] });
  assert.equal(full.xp, 30);
  assert.equal(assisted.xp, 3);
  assert.equal(zero.xp, 0);
});

test("fresh start bonus: first time in 30 days pays +10, not again the next day", () => {
  const d1 = "2025-07-01", d2 = "2025-07-02", d3 = "2025-08-15";
  store.setBody(d1, { sleep_h: 8 });
  store.setBody(d2, { sleep_h: 8 });
  store.setBody(d3, { sleep_h: 8 });
  const fresh = (d) => xp.events(3650).filter((e) => e.day === d && e.title.startsWith("Fresh start"));
  assert.equal(fresh(d1).length, 1);
  assert.equal(fresh(d1)[0].xp, 10);
  assert.equal(fresh(d2).length, 0);
  assert.equal(fresh(d3).length, 1); // 44 days later
});

test("activity from Paper Desk: campaign picks the skill, ref makes it idempotent", () => {
  const a = xp.logActivity({ campaign: "📐 ml-from-scratch", minutes: 25, note: "Study: P00 Workbook", ref: "timer-abc" });
  const b = xp.logActivity({ campaign: "📐 ml-from-scratch", minutes: 25, note: "Study: P00 Workbook", ref: "timer-abc" });
  assert.equal(a.skill, "ml");
  assert.equal(a.xp, 17);
  assert.equal(b.duplicate, true);
  assert.equal(xp.logActivity({ campaign: "Languages", minutes: 15, ref: "timer-def" }).skill, "reading");
});

test("consistency: N of last 7 days and 1 streak freeze per week", () => {
  // Wed 2026-11-25 .. Mon 2026-11-30; missed Fri 11-27 (frozen), today has no XP yet
  const days = ["2026-11-29", "2026-11-28", "2026-11-26", "2026-11-25", "2026-11-24"];
  const c = xp.consistency(days, "2026-11-30");
  assert.equal(c.last7, 5);
  assert.equal(c.streak, 5);
  assert.equal(c.freezesUsed, 1);
  assert.equal(c.freezeLeft, true); // Mon 11-30 starts a new week
  // 2 misses in one week: the second ends the streak
  assert.equal(xp.consistency(["2026-11-28", "2026-11-26", "2026-11-24"], "2026-11-28").streak, 2);
  assert.equal(xp.consistency([], "2026-11-30").streak, 0);
});

test("calorie rule: windows per weekday, judged only after the day", () => {
  assert.deepEqual([xp.kcalRule("2026-11-25").lo, xp.kcalRule("2026-11-25").hi], [1900, 2400]); // Wednesday
  assert.deepEqual([xp.kcalRule("2026-11-24").lo, xp.kcalRule("2026-11-24").hi], [1165, 1665]); // Tuesday fast
  assert.equal(xp.kcalRule("2026-11-23").hi, 3200); // Monday free meal
  assert.equal(xp.kcalRule("2099-01-01").judged, false);
});
