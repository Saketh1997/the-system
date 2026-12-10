import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import * as store from "./db.js";
import * as xp from "./xp.js";
import { ask, today, shiftDate } from "./optimus.js";
import { getSpeech } from "./voice.js";
import { PhoneTurn, loadPhoneTools } from "./phone.js";
import * as fleet from "./fleet.js";
import * as routinesMod from "./routines.js";
import { loadSessionTools } from "./sessions.js";
import { priorityQuests } from "./quests.js";
import { toolbox, mcpRoute, warmModels } from "./toolbox.js";
import { QWEN_MODEL } from "./qwen.js";
import { loadPaperDesk } from "./paperdesk.js";

// Plan constants for the apps (quick foods, splits, targets). Same folder as skills.json.
const UI_FILE = process.env.UI_FILE || path.join(path.dirname(process.env.SKILLS_FILE || path.resolve("config/skills.json")), "ui.json");
let UI = {};
try { UI = JSON.parse(fs.readFileSync(UI_FILE, "utf8")); } catch (e) { console.error(`ui config: ${e.message}`); }

const PORT = Number(process.env.PORT || 8080);
// The app token lives on the data volume, so recreating the k8s secret or redeploying never changes it
// (the phone keeps working). APP_TOKEN only seeds the file the first time. Rotate: k8s/deploy.sh rotate-app-token.
const TOKEN_FILE = path.join(process.env.DATA_DIR || path.resolve("data"), "app_token");
function loadToken() {
  const env = (process.env.APP_TOKEN || "").trim();
  let saved = "";
  try { saved = fs.readFileSync(TOKEN_FILE, "utf8").trim(); } catch {}
  if (saved) {
    if (env && env !== saved) console.log(`APP_TOKEN in the environment differs from ${TOKEN_FILE}; keeping the saved one.`);
    return saved;
  }
  if (env) {
    fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
    fs.writeFileSync(TOKEN_FILE, env + "\n", { mode: 0o600 });
    console.log(`Saved APP_TOKEN to ${TOKEN_FILE}.`);
  }
  return env;
}
const TOKEN = loadToken();
// Chip (quest-agent) posts quest awards with its own token, which works only on /api/xp/ingest.
const INGEST_TOKEN = (process.env.INGEST_TOKEN || "").trim();
const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "200kb" }));

// Liveness and readiness for Kubernetes. No auth.
app.get("/healthz", (_req, res) => res.json({ ok: store.ping() }));

function safeEqual(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
app.use("/api", (req, res, next) => {
  const got = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  // INGEST_TOKEN: Chip's quest awards, its summary read, and Paper Desk's timer sessions (logged activity, by ref).
  const ingestOk = req.path === "/xp/ingest" || (req.method === "GET" && req.path === "/xp/summary") || (req.method === "POST" && req.path === "/xp/activity");
  if (INGEST_TOKEN && ingestOk && got && safeEqual(got, INGEST_TOKEN)) return next();
  // A new computer or board trades a pairing code (shown in the app) for its own fleet-only token.
  if (req.method === "POST" && req.path === "/fleet/pair") return next();
  if (!TOKEN) return next();
  if (got && safeEqual(got, TOKEN)) return next();
  res.status(401).json({ error: "Wrong or missing token." });
});

const wrap = (fn) => (req, res) => {
  try {
    const out = fn(req, res);
    if (out instanceof Promise) out.catch((e) => res.status(400).json({ error: e.message }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
};
// Runs a write and adds { ding: { awards, levelUps, attrUps } } to the reply, for the "[Ding!]" toasts.
const withDing = (fn) => wrap(async (req, res) => {
  const before = xp.snapshot();
  const out = await fn(req, res);
  if (res.headersSent) return;
  res.json({ ...(out || {}), ding: xp.ding(before) });
});

app.get("/api/meta", wrap((req, res) => {
  const date = req.query.date || today();
  res.json({ today: today(), lastSplit: store.lastSplit(shiftDate(date, 1)), exercises: store.exerciseNames(), auth: !!TOKEN });
}));

// A day plus its "calories in range" rule, so the Today tab can say "on track for +25, pays at midnight".
const dayOut = (date) => ({ ...store.getDay(date), kcalRule: xp.kcalRule(date) });
app.get("/api/day/:date", wrap((req, res) => res.json(dayOut(req.params.date))));

app.put("/api/day/:date/body", withDing((req) => {
  store.setBody(req.params.date, req.body || {});
  return dayOut(req.params.date);
}));

app.post("/api/day/:date/foods", withDing((req) => {
  store.addFood(req.params.date, req.body || {});
  return dayOut(req.params.date);
}));

app.delete("/api/foods/:id", withDing((req) => ({ deleted: store.deleteFood(req.params.id) })));

app.post("/api/day/:date/sets", withDing((req) => {
  store.addSets(req.params.date, req.body || {});
  return dayOut(req.params.date);
}));

app.delete("/api/sets/:id", withDing((req) => ({ deleted: store.deleteSet(req.params.id) })));

app.get("/api/summary", wrap((req, res) => {
  const to = req.query.to || today();
  const days = Math.min(Number(req.query.days) || 35, 365);
  res.json(store.summary(shiftDate(to, -(days - 1)), to));
}));

// Last session of several exercises at once (Lift tab: "Last: 3 × 10 @ 95 lb" on every exercise of the split).
// exercises = names joined with "|".
app.get("/api/last-sessions", wrap((req, res) => {
  const before = req.query.before || today();
  const names = String(req.query.exercises || "").split("|").map((x) => x.trim()).filter(Boolean).slice(0, 20);
  res.json(Object.fromEntries(names.map((n) => [n, store.lastSession(n, before)])));
}));

app.get("/api/last-session", wrap((req, res) => {
  res.json(store.lastSession(String(req.query.exercise || ""), req.query.before || today()));
}));

// ---------------------------------------------------------------- XP, skills, attributes
// Phone crash reports (CrashReport.kt): printed to the log and kept in /data/crashes.log.
app.post("/api/crash", wrap((req, res) => {
  const b = req.body || {};
  const line = `[crash] ${new Date().toISOString()} app ${String(b.app || "?").slice(0, 20)} on ${String(b.device || "?").slice(0, 80)}\n${String(b.text || "").slice(0, 16000)}\n`;
  console.error(line);
  try { fs.appendFileSync(path.join(process.env.DATA_DIR || "data", "crashes.log"), line + "\n"); } catch {}
  res.json({ ok: true });
}));

app.get("/api/status", wrap((_req, res) => res.json(xp.status(10)))); // Status tab log: latest 10
app.get("/api/config", wrap((_req, res) => res.json({ skills: xp.CFG.skills, attributes: xp.CFG.attributes, tests: xp.CFG.tests.map(({ anchors, ...t }) => t), activity: xp.CFG.activity, ui: UI })));
app.get("/api/quests", wrap(async (req, res) => {
  try { res.json(await priorityQuests(Math.min(Number(req.query.limit) || 8, 30))); }
  catch (e) { console.error(`[quests] ${e.message}`); res.json([]); }
}));
app.get("/api/xp/events", wrap((req, res) => res.json(xp.events(Math.min(Number(req.query.days) || 30, 365)))));
app.post("/api/xp/activity", withDing((req) => ({ activity: xp.logActivity(req.body || {}) })));
app.delete("/api/xp/activity/:id", withDing((req) => ({ deleted: xp.deleteActivity(req.params.id) })));
app.get("/api/tests", wrap((_req, res) => res.json(xp.testResults())));
app.post("/api/tests", withDing((req) => ({ result: xp.recordTest(req.body || {}) })));
app.delete("/api/tests/:id", withDing((req) => ({ deleted: xp.deleteTest(req.params.id) })));

// For Chip's briefs (ingest token works here too): level, skills with XP, attribute scores.
app.get("/api/xp/summary", wrap((_req, res) => {
  const s = xp.status(5);
  res.json({ level: s.level, rank: s.rank, total: s.total, into: s.into, span: s.span, today: s.today, streak: s.streak, last7: s.last7,
    skills: s.skills.filter((k) => k.xp > 0).map((k) => ({ name: k.name, level: k.level, xp: k.xp })),
    attributes: Object.fromEntries(s.attributes.map((a) => [a.short, { score: a.score, base: a.base, points: a.points, tested: a.tested }])) });
}));

// Chip -> here. Body: { ref, title, project, xp, at, labels }. Idempotent on ref.
app.post("/api/xp/ingest", wrap((req, res) => {
  const r = xp.ingestQuest(req.body || {});
  const s = xp.status(0);
  if (r.added) console.log(`[quest] +${req.body.xp} ${req.body.title} -> ${r.skill} ${JSON.stringify(r.points)}`);
  res.json({ ...r, status: { total: s.total, level: s.level, into: s.into, span: s.span, rank: s.rank, today: s.today, streak: s.streak, last7: s.last7 } });
}));

app.get("/api/messages", wrap((_req, res) => res.json(store.recentMessages(60))));

// /api/coach is the old name: the phone app installed before the rename still calls it.
app.post(["/api/optimus", "/api/coach"], withDing(async (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) return void res.status(400).json({ error: "Message is empty." });
  if (text.length > 4000) return void res.status(400).json({ error: "Message is over 4,000 characters." });
  const date = req.body?.date || today();
  const voice = req.body?.voice === true;
  const audio = req.body?.audio === true;
  const audioParts = audio && req.body?.audioParts === true; // app 3.15+: the reply as pieces, played back to back
  if (req.body?.phone && typeof req.body.phone === "object") {
    // A turn from the phone app: phone tools are offered, and their actions go back to the app (src/phone.js).
    const p = req.body.phone;
    const turn = new PhoneTurn({ tools: Array.isArray(p.tools) ? p.tools.map(String) : undefined, calendar: String(p.calendar || ""), device: String(p.device || "") });
    turn.before = xp.snapshot();
    ask(text, date, { voice, audio, audioParts, phone: turn }).then((r) => turn.emit({ done: r }), (e) => turn.emit({ error: e }));
    return void sendPhoneEvent(res, turn, await turn.next());
  }
  try {
    return await ask(text, date, { voice, audio, audioParts });
  } catch (e) {
    res.status(502).json({ error: e.message, logs: e.logs || [] });
  }
}));

function sendPhoneEvent(res, turn, ev) {
  if (ev.pending) return res.json({ pending: ev.pending });
  if (ev.error) return res.status(502).json({ error: ev.error.message, logs: ev.error.logs || [] });
  res.json({ ...ev.done, ding: xp.ding(turn.before) });
}

// The robot voice for one reply (src/voice.js): waits for the conversion, then sends Ogg/Opus. One fetch per clip.
app.get("/api/optimus/audio/:id", async (req, res) => {
  try {
    const buf = await getSpeech(req.params.id);
    if (!buf) return void res.status(404).json({ error: "No such clip (expired or already played)." });
    res.set({ "content-type": "audio/ogg", "cache-control": "no-store" }).send(buf);
  } catch (e) {
    res.status(502).json({ error: `Robot voice failed: ${e.message}` });
  }
});

// The app's answer to a pending phone action: { id, ok, text }. Answers with the next action or the reply.
app.post("/api/optimus/phone", wrap(async (req, res) => {
  const turn = PhoneTurn.get(String(req.body?.id || ""));
  if (!turn) return void res.status(404).json({ error: "That Optimus turn is over." });
  turn.answer({ ok: req.body?.ok !== false, text: req.body?.text });
  sendPhoneEvent(res, turn, await turn.next());
}));

// The fleet: his devices and whether they are online; run one device tool on one device (for testing and the web app).
app.get("/api/fleet", wrap((_req, res) => res.json(fleet.devices())));
// App updates: the app asks for the newest version, then downloads the APK (both need the app token).
app.get("/api/app/latest", wrap((_req, res) => {
  const l = fleet.appLatest();
  if (!l) return res.status(404).json({ error: "No app build on the server." });
  res.json(l);
}));
app.get("/api/app/apk", wrap((_req, res) => {
  if (!fleet.appLatest()) return res.status(404).json({ error: "No app build on the server." });
  res.type("application/vnd.android.package-archive").sendFile(path.join(fleet.DIST_DIR, "the-system.apk"));
}));
app.get("/api/fleet/status", wrap(async (_req, res) => res.json({ off: fleet.isOff(), devices: await fleet.states("app") })));
app.get("/api/fleet/log", wrap((req, res) => res.json(fleet.recentLog(req.query.limit))));
app.post("/api/fleet/off", wrap((req, res) => res.json(fleet.setOff(req.body?.off === true))));
app.post("/api/fleet/pair-code", wrap((_req, res) => res.json(fleet.pairCode())));
app.post("/api/fleet/pair", wrap((req, res) => res.json(fleet.pair(req.body || {}))));
app.post("/api/fleet/:id/block", wrap((req, res) => res.json(fleet.block(req.params.id, req.body?.blocked !== false))));
app.put("/api/fleet/:id", wrap((req, res) => res.json(fleet.rename(req.params.id, req.body?.name))));
app.delete("/api/fleet/:id", wrap((req, res) => res.json({ deleted: fleet.forget(req.params.id) })));

// Routines (src/routines.js): scenes over the fleet, by phrase, schedule or trigger.
app.get("/api/routines", wrap((_req, res) => res.json(routinesMod.routines())));
app.put("/api/routines/:name", wrap((req, res) => res.json(routinesMod.saveRoutine({ ...(req.body || {}), name: req.params.name }))));
app.delete("/api/routines/:name", wrap((req, res) => res.json({ deleted: routinesMod.deleteRoutine(req.params.name) })));
app.post("/api/routines/:name/run", wrap(async (req, res) => {
  const r = routinesMod.getRoutine(req.params.name);
  if (!r) return void res.status(404).json({ error: "No such routine." });
  res.json({ reply: await routinesMod.runRoutine(r, { logs: [], writes: 0, from: "app" }) });
}));
app.post("/api/fleet/:device/run", wrap(async (req, res) => {
  const d = fleet.resolve(req.params.device);
  res.json(await fleet.run(d, String(req.body?.tool || ""), req.body?.args || {}));
}));

// The toolbox over MCP (find_tool + call_tool), behind the app token like the rest of /api.
app.post("/api/mcp", mcpRoute(toolbox, () => ({ date: today(), logs: [], writes: 0 })));
app.all("/api/mcp", (_req, res) => res.status(405).set("Allow", "POST").json({ error: "POST only (stateless MCP)." }));

app.get("/api/export", wrap((_req, res) => {
  res.setHeader("Content-Disposition", `attachment; filename="the-system-${today()}.json"`);
  res.json({ ...store.exportAll(), test_results: store.db.prepare("SELECT * FROM test_results ORDER BY id").all(), attr_points: store.db.prepare("SELECT * FROM attr_points ORDER BY id").all() });
}));

app.use(express.static(path.join(here, "..", "public"), { maxAge: "1h", index: "index.html" }));

loadPhoneTools(toolbox);
routinesMod.loadRoutineTools(toolbox);
routinesMod.startRoutines();
loadSessionTools(toolbox);
loadPaperDesk(toolbox);
const warm = () => warmModels(QWEN_MODEL).catch((e) => console.error(`[ollama] warm up: ${e.message}`));
warm().then(() => toolbox.index()).then(() => console.log(`[toolbox] ${toolbox.list().length} tools indexed`), (e) => console.error(`[toolbox] index: ${e.message}`));
setInterval(warm, 5 * 60_000).unref();

const catchUp = () => { try { xp.catchUp(); } catch (e) { console.error(`[xp] catch up: ${e.message}`); } };
catchUp();
setInterval(catchUp, 3600_000);

const server = app.listen(PORT, () => console.log(`the-system listening on :${PORT} (today ${today()}, auth ${TOKEN ? "on" : "OFF"}, ingest ${INGEST_TOKEN ? "on" : "off"})`));
// Devices connect to /api/fleet with the app token (src/fleet.js).
fleet.attach(server, (req) => {
  if (!TOKEN) return true;
  const got = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  return !!got && safeEqual(got, TOKEN);
});
