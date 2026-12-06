// The fleet: every device of Saketh's that runs an Optimus client (phone, tablet, computer, watch, later ESP32 /
// Raspberry Pi boards) keeps one WebSocket open to /api/fleet. Over it the server can ask any device to do one of
// the things it said it can do, at any time, so "play X on the tablet" works from the phone and back.
//
// Protocol (JSON text frames; docs/fleet.md):
//   device -> server  {type:"hello", id, name, kind, tools:[...], aliases?:[...], app?}   first frame, required
//                     {type:"result", id, ok, text}                                       answer to a run
//   server -> device  {type:"welcome", id, name}
//                     {type:"run", id, tool, args}                                        do this, answer with result
// Auth on the upgrade request ("Authorization: Bearer <token>"): the app token (phones and tablets running The System),
// or a device token from pairing (computers, boards): fleet-only, bound to one device id, revocable on its own.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { db, getMeta, setMeta } from "./db.js";

const RUN_TIMEOUT_MS = Number(process.env.FLEET_TIMEOUT_MS || 30_000);
// Devices ping every 80 s (keeps Cloudflare's 100 s idle timeout from closing the link; fewer radio wake-ups
// than pinging from here). The hub drops a link that sent nothing for QUIET_MS.
const SWEEP_MS = 15_000;
const NUDGE_MS = Number(process.env.FLEET_NUDGE_MS || 45_000);
const QUIET_MS = Number(process.env.FLEET_QUIET_MS || 200_000);
const PAIR_MS = 10 * 60_000;
export const KINDS = ["phone", "tablet", "computer", "watch", "speaker", "board"];
// Words people use for a kind of device: "on the tab", "on my PC".
const KIND_WORDS = {
  phone: ["phone", "mobile", "cell"],
  tablet: ["tablet", "tab", "ipad"],
  computer: ["computer", "pc", "laptop", "desktop", "mac"],
  watch: ["watch", "smartwatch", "wrist"],
  speaker: ["speaker", "echo", "alexa"],
  board: ["board", "esp32", "esp", "pi", "raspberry pi", "arduino"],
};
export const ALL_WORDS = /^(all|everything|every ?where|every device|all (of )?(my |the )?devices|everyone)$/i;

db.exec(`CREATE TABLE IF NOT EXISTS fleet_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  src TEXT, dst TEXT, tool TEXT NOT NULL, args TEXT, ok INTEGER NOT NULL, text TEXT
)`);

const live = new Map(); // id -> { ws, info, pending: Map<runId, resolve> }

// ---- updates. The app's newest APK sits in dist/ (android-app/build.sh writes it, deploy.sh copies it); the agents'
// newest scripts are agent/windows/optimus-agent.ps1 and agent/linux/optimus-agent.mjs. Devices update themselves.
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DIST_DIR = process.env.DIST_DIR || path.join(ROOT, "dist");
const AGENT_DIR = process.env.AGENT_DIR || path.join(ROOT, "agent");
const AGENTS = {
  "windows-agent": { file: "windows/optimus-agent.ps1", version: /^\$Version = '([\d.]+)'/m },
  "linux-agent": { file: "linux/optimus-agent.mjs", version: /^const VERSION = "([\d.]+)"/m },
};

/** The newest app build: { versionCode, versionName, sha256, size } from dist/app.json, or null. */
export function appLatest() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DIST_DIR, "app.json"), "utf8"));
    return fs.existsSync(path.join(DIST_DIR, "the-system.apk")) && Number(j.versionCode) > 0 ? j : null;
  } catch { return null; }
}

/** "1.10" > "1.9": compares dotted version numbers. */
export function newer(a, b) {
  const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

/** For an agent that says app "windows-agent 1.0": its newer script { version, file (base64), sha256 }, or null. */
export function agentUpdate(app) {
  const [kind, version] = String(app || "").split(" ");
  const a = AGENTS[kind];
  if (!a || !version) return null;
  try {
    const bytes = fs.readFileSync(path.join(AGENT_DIR, a.file));
    const latest = (bytes.toString("utf8").match(a.version) || [])[1];
    if (!latest || !newer(latest, version)) return null;
    return { version: latest, file: bytes.toString("base64"), sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
  } catch { return null; }
}
let known = null; // id -> { id, name, kind, aliases, tools, seen }

function loadKnown() {
  if (known) return known;
  known = new Map();
  try { for (const d of JSON.parse(getMeta("fleet_devices") || "[]")) known.set(d.id, d); } catch {}
  return known;
}
function saveKnown() { setMeta("fleet_devices", JSON.stringify([...loadKnown().values()])); }

const clean = (s) => String(s || "").toLowerCase().replace(/['’]s\b/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

/** Every known device: { id, name, kind, aliases, tools, online, seen, paired, blocked }. */
export function devices() {
  const paired = new Set(tokens().map((t) => t.id));
  const blk = blocked();
  return [...loadKnown().values()].map((d) => ({ ...d, online: live.has(d.id), paired: paired.has(d.id), blocked: blk.has(d.id) }));
}

// ------------------------------------------------------------------ kill switch
// Fleet off: every link is dropped and refused, every run fails, until it is turned on again.
// Blocked: one device is dropped and refused (with any token) until unblocked.
export const isOff = () => getMeta("fleet_off") === "1";
function blocked() { try { return new Set(JSON.parse(getMeta("fleet_blocked") || "[]")); } catch { return new Set(); } }

export function setOff(off) {
  setMeta("fleet_off", off ? "1" : "0");
  if (off) for (const c of [...live.values()]) c.ws.close(4004, "fleet switched off");
  console.log(`[fleet] switched ${off ? "OFF" : "on"}`);
  return { off: !!off };
}

export function block(id, on = true) {
  const b = blocked();
  if (on) b.add(id); else b.delete(id);
  setMeta("fleet_blocked", JSON.stringify([...b]));
  if (on) live.get(id)?.ws.close(4005, "blocked");
  return { id, blocked: !!on };
}

export const nameOf = (id) => (id && loadKnown().get(id)?.name) || null;

/** Words that can name a device, longest first (for parsing "… on the tab"). */
export function deviceWords() {
  const w = new Set();
  for (const d of devices()) {
    w.add(clean(d.name));
    for (const a of d.aliases || []) w.add(clean(a));
    for (const k of KIND_WORDS[d.kind] || []) w.add(k);
  }
  w.delete("");
  if (w.size) for (const a of ["all devices", "all my devices", "every device", "everything", "all"]) w.add(a);
  return [...w].sort((a, b) => b.length - a.length);
}

/**
 * The device a name means, or throws a sentence the model can say. Exact name or alias first, then the kind
 * ("tab" -> the only tablet). Prefers online devices when a kind has several.
 */
export function resolve(name) {
  const n = clean(name).replace(/^(the|my) /, "");
  if (!n) throw new Error("Say which device.");
  const all = devices();
  const exact = all.filter((d) => d.id === name || clean(d.name) === n || (d.aliases || []).some((a) => clean(a) === n));
  let hits = exact;
  if (!hits.length) {
    const kind = Object.keys(KIND_WORDS).find((k) => KIND_WORDS[k].includes(n) || k === n);
    hits = kind ? all.filter((d) => d.kind === kind) : all.filter((d) => clean(d.name).split(" ").includes(n));
  }
  if (hits.length > 1) { const on = hits.filter((d) => d.online); if (on.length) hits = on; }
  if (!hits.length) throw new Error(`No device called "${name}". Devices: ${describe()}.`);
  if (hits.length > 1) throw new Error(`"${name}" could be ${hits.map((d) => d.name).join(" or ")}. Say which one.`);
  return hits[0];
}

/** "Pixel (phone, online), Galaxy Tab (tablet, offline)". */
export function describe(all = devices()) {
  return all.length ? all.map((d) => `${d.name} (${d.kind}, ${d.online ? "online" : "offline"})`).join(", ") : "none yet";
}

/** Whether some online device can run this tool. */
export const canRun = (tool) => devices().some((d) => d.online && (d.tools || []).includes(tool));

// ------------------------------------------------------------------ log
/** Records one action (what ran where, asked from where). Keeps the last 1000. */
export function log({ src, dst, tool, args, ok, text }) {
  try {
    db.prepare("INSERT INTO fleet_log (src, dst, tool, args, ok, text) VALUES (?, ?, ?, ?, ?, ?)")
      .run(src || null, dst || null, tool, args ? JSON.stringify(args).slice(0, 500) : null, ok ? 1 : 0, String(text ?? "").slice(0, 300));
    if (Math.random() < 0.02) db.exec("DELETE FROM fleet_log WHERE id <= (SELECT MAX(id) - 1000 FROM fleet_log)");
  } catch (e) { console.error(`[fleet] log: ${e.message}`); }
}

export function recentLog(limit = 50) {
  return db.prepare("SELECT id, at, src, dst, tool, args, ok, text FROM fleet_log ORDER BY id DESC LIMIT ?").all(Math.min(Number(limit) || 50, 500))
    .map((r) => ({ ...r, ok: !!r.ok, args: r.args ? JSON.parse(r.args) : null }));
}

// ------------------------------------------------------------------ running tools on devices
/** Asks a device to run a tool: { ok, text }. Never throws for a known device. from: who asked (for the log). */
export function run(device, tool, args = {}, from = null) {
  const d = typeof device === "string" ? resolve(device) : device;
  const done = (r) => { log({ src: from, dst: d.name, tool, args, ok: r.ok, text: r.text }); return r; };
  if (isOff()) return Promise.resolve(done({ ok: false, text: "The fleet is switched off." }));
  const conn = live.get(d.id);
  if (!conn) return Promise.resolve(done({ ok: false, text: `${d.name} is offline.` }));
  if (Array.isArray(d.tools) && !d.tools.includes(tool)) {
    const what = tool.replace(/_/g, " ");
    const text = d.kind === "phone" || d.kind === "tablet"
      ? `The ${d.name.toLowerCase()} has an old version of The System app, without ${what}. Install the new app on the ${d.name.toLowerCase()} and it will work.`
      : `${d.name} can't do ${what}.`;
    return Promise.resolve(done({ ok: false, text }));
  }
  const id = crypto.randomUUID();
  return new Promise((res) => {
    const timer = setTimeout(() => { conn.pending.delete(id); res(done({ ok: false, text: `${d.name} did not answer in time.` })); }, RUN_TIMEOUT_MS);
    conn.pending.set(id, (r) => { clearTimeout(timer); conn.pending.delete(id); res(done({ ok: r?.ok !== false, text: String(r?.text ?? "") })); });
    try { conn.ws.send(JSON.stringify({ type: "run", id, tool, args })); } catch (e) { conn.pending.delete(id); clearTimeout(timer); res(done({ ok: false, text: `${d.name}: ${e.message}` })); }
  });
}

/** Runs a tool on every online device that has it (except the ids in skip): [{ device, ok, text }]. */
export async function runAll(tool, args = {}, { skip = [], from = null } = {}) {
  const targets = devices().filter((d) => d.online && (d.tools || []).includes(tool) && !skip.includes(d.id));
  return Promise.all(targets.map(async (d) => ({ device: d.name, ...(await run(d, tool, args, from)) })));
}

/** A device's state (battery, charging, network, volume, what's playing): the device_state action, parsed. */
export async function state(device, from = null) {
  const d = typeof device === "string" ? resolve(device) : device;
  if (!live.has(d.id)) return { device: d.name, kind: d.kind, online: false };
  if (!(d.tools || []).includes("device_state")) return { device: d.name, kind: d.kind, online: true };
  const r = await run(d, "device_state", {}, from);
  let s = {};
  try { s = r.ok ? JSON.parse(r.text) : { error: r.text }; } catch { s = { error: "unreadable state" }; }
  return { device: d.name, kind: d.kind, online: true, ...s };
}

/** States of all devices (offline ones say so). */
export const states = (from = null) => Promise.all(devices().map((d) => state(d, from)));

/** "Tab: battery 64%, charging, Wi-Fi, volume 40%, playing Yellow by Coldplay (Symfonium)". */
export function describeState(s) {
  if (!s.online) return `${s.device}: offline`;
  if (s.error) return `${s.device}: ${s.error}`;
  const p = [];
  if (s.battery != null) p.push(`battery ${s.battery}%${s.charging ? ", charging" : ""}`);
  if (s.network) p.push(s.network);
  if (s.volume != null) p.push(s.muted ? "muted" : `volume ${s.volume}%`);
  if (s.playing?.title) p.push(`${s.playing.state === "playing" ? "playing" : "paused on"} ${s.playing.title}${s.playing.artist ? ` by ${s.playing.artist}` : ""}${s.playing.app ? ` (${s.playing.app})` : ""}`);
  else if (s.playing === null || s.playing === false) p.push("nothing playing");
  if (s.dnd) p.push("do not disturb on");
  return `${s.device}: ${p.join(", ") || "online"}`;
}

// ------------------------------------------------------------------ device tokens and pairing
const sha = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");
function tokens() { try { return JSON.parse(getMeta("fleet_tokens") || "[]"); } catch { return []; } }
function saveTokens(t) { setMeta("fleet_tokens", JSON.stringify(t)); }

let pairing = null; // { code, expires, tries }

/** A 6-digit code, valid 10 minutes, that a new device trades for its own token (POST /api/fleet/pair). */
export function pairCode() {
  pairing = { code: String(crypto.randomInt(0, 1_000_000)).padStart(6, "0"), expires: Date.now() + PAIR_MS, tries: 0 };
  return { code: pairing.code, expires: new Date(pairing.expires).toISOString() };
}

/** Trades a pairing code for a device token: { id, token }. Five wrong codes end the pairing. */
export function pair({ code, id, name, kind } = {}) {
  if (!pairing || Date.now() > pairing.expires) { pairing = null; throw new Error("No pairing code is open. Make one in The System: Settings > Fleet > Add a device."); }
  const a = Buffer.from(String(code || "")), b = Buffer.from(pairing.code);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    if (++pairing.tries >= 5) pairing = null;
    throw new Error("Wrong pairing code.");
  }
  pairing = null;
  const devId = /^[\w-]{4,64}$/.test(String(id || "")) ? String(id) : `${KINDS.includes(kind) ? kind : "device"}-${crypto.randomBytes(4).toString("hex")}`;
  const token = crypto.randomBytes(32).toString("hex");
  saveTokens([...tokens().filter((t) => t.id !== devId), { id: devId, hash: sha(token), created: new Date().toISOString() }]);
  if (!loadKnown().has(devId)) {
    loadKnown().set(devId, { id: devId, name: String(name || kind || "device").slice(0, 40), kind: KINDS.includes(kind) ? kind : "computer", aliases: [], tools: [], seen: null });
    saveKnown();
  }
  return { id: devId, token };
}

/** The device id a device token belongs to, or null. */
export function tokenDevice(token) {
  if (!token) return null;
  const h = sha(token);
  return tokens().find((t) => t.hash.length === h.length && crypto.timingSafeEqual(Buffer.from(t.hash), Buffer.from(h)))?.id || null;
}

// ------------------------------------------------------------------ connections
function hello(msg, bound) {
  const id = String(msg.id || "").slice(0, 64);
  if (!/^[\w-]{4,64}$/.test(id)) throw new Error("hello needs an id (4 to 64 letters, digits, - or _)");
  if (bound && bound !== id) throw new Error("this token belongs to another device");
  if (blocked().has(id)) throw new Error("this device is blocked");
  const kind = KINDS.includes(msg.kind) ? msg.kind : "board";
  const old = loadKnown().get(id);
  const info = {
    id, kind,
    name: String(msg.name || old?.name || kind).slice(0, 40).trim() || kind,
    aliases: Array.isArray(msg.aliases) ? msg.aliases.map((a) => String(a).slice(0, 40)).slice(0, 8) : [],
    tools: Array.isArray(msg.tools) ? msg.tools.map(String).slice(0, 100) : [],
    app: msg.app ? String(msg.app).slice(0, 40) : undefined,
    seen: new Date().toISOString(),
  };
  loadKnown().set(id, info);
  saveKnown();
  return info;
}

/** Forgets a device and revokes its token (it can join again only with the app token or a new pairing). */
export function forget(id) {
  live.get(id)?.ws.close(4000, "forgotten");
  saveTokens(tokens().filter((t) => t.id !== id));
  const had = loadKnown().delete(id);
  saveKnown();
  return had;
}

/** Renames a device (it keeps the new name when it reconnects unless it sends its own). */
export function rename(id, name) {
  const d = loadKnown().get(id);
  if (!d) throw new Error("No such device.");
  d.name = String(name || "").trim().slice(0, 40) || d.name;
  saveKnown();
  const conn = live.get(id);
  if (conn) conn.info = d;
  return d;
}

/**
 * Hooks the fleet WebSocket onto the HTTP server at /api/fleet. appToken(req) says whether the request carries the
 * app token; otherwise a paired device's own token is accepted, bound to its id.
 */
export function attach(server, appToken) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    if (new URL(req.url, "http://x").pathname !== "/api/fleet") return void socket.destroy();
    if (isOff()) { socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n"); return void socket.destroy(); }
    let bound = null;
    if (!appToken(req)) {
      bound = tokenDevice(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
      if (!bound) { socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); return void socket.destroy(); }
    }
    wss.handleUpgrade(req, socket, head, (ws) => connected(ws, bound));
  });
  // A device asleep (a tablet without a wake lock) cannot send its own 80 s ping, and Cloudflare closes a link quiet for
  // 100 s. So a link quiet for NUDGE_MS gets a ping from here: the packet wakes the device's Wi-Fi, its WebSocket answers
  // with a pong, and the link stays up. Devices that ping on their own (awake) never reach NUDGE_MS, so they get none.
  const beat = setInterval(() => {
    const now = Date.now();
    for (const ws of wss.clients) {
      const quiet = now - (ws.heard || 0);
      if (quiet > QUIET_MS) ws.terminate();
      else if (quiet > NUDGE_MS) try { ws.ping(); } catch {}
    }
  }, SWEEP_MS);
  beat.unref?.();
  return wss;
}

function connected(ws, bound) {
  let me = null;
  ws.heard = Date.now();
  ws.on("ping", () => { ws.heard = Date.now(); });
  ws.on("pong", () => { ws.heard = Date.now(); });
  const helloTimer = setTimeout(() => { if (!me) ws.close(4001, "no hello"); }, 15_000);
  ws.on("message", (data) => {
    ws.heard = Date.now();
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (msg.type === "hello") {
      try {
        const info = hello(msg, bound);
        const old = live.get(info.id);
        if (old && old.ws !== ws) old.ws.close(4002, "replaced by a new connection");
        me = info;
        clearTimeout(helloTimer);
        live.set(info.id, { ws, info, pending: old?.pending || new Map() });
        // latest: the newest app build, so a phone or tablet on an older one updates itself right away.
        ws.send(JSON.stringify({ type: "welcome", id: info.id, name: info.name, latest: appLatest()?.versionCode || 0 }));
        console.log(`[fleet] ${info.name} (${info.kind}) online, ${info.tools.length} tools${info.app ? `, ${info.app}` : ""}`);
        const up = agentUpdate(info.app);
        if (up) { ws.send(JSON.stringify({ type: "update", ...up })); console.log(`[fleet] ${info.name}: sent agent ${up.version}`); }
      } catch (e) { ws.close(4003, e.message.slice(0, 100)); }
      return;
    }
    if (!me) return;
    if (msg.type === "result") live.get(me.id)?.pending.get(String(msg.id))?.(msg);
  });
  ws.on("close", () => {
    clearTimeout(helloTimer);
    if (!me) return;
    const conn = live.get(me.id);
    if (conn?.ws !== ws) return; // a newer connection took over
    live.delete(me.id);
    for (const f of conn.pending.values()) f({ ok: false, text: `${me.name} went offline.` });
    const k = loadKnown().get(me.id);
    if (k) { k.seen = new Date().toISOString(); saveKnown(); }
    console.log(`[fleet] ${me.name} offline`);
  });
  ws.on("error", () => {});
}

/** Tests only. */
export function _reset() { for (const c of live.values()) c.ws.terminate?.(); live.clear(); known = new Map(); pairing = null; saveTokens([]); setMeta("fleet_off", "0"); setMeta("fleet_blocked", "[]"); }
