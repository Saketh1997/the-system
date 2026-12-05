// The fleet: every device of Saketh's that runs an Optimus client (phone, tablet, computer, watch, later ESP32 /
// Raspberry Pi boards) keeps one WebSocket open to /api/fleet. Over it the server can ask any device to do one of
// the things it said it can do, at any time, so "play X on the tablet" works from the phone and back.
//
// Protocol (JSON text frames; docs/fleet.md):
//   device -> server  {type:"hello", id, name, kind, tools:[...], aliases?:[...], app?}   first frame, required
//                     {type:"result", id, ok, text}                                       answer to a run
//   server -> device  {type:"welcome", id, name}
//                     {type:"run", id, tool, args}                                        do this, answer with result
// Auth: the app token, as "Authorization: Bearer <token>" on the upgrade request.
import crypto from "node:crypto";
import { WebSocketServer } from "ws";
import { getMeta, setMeta } from "./db.js";

const RUN_TIMEOUT_MS = Number(process.env.FLEET_TIMEOUT_MS || 30_000);
// Devices ping every 80 s (keeps Cloudflare's 100 s idle timeout from closing the link; fewer radio wake-ups
// than pinging from here). The hub drops a link that sent nothing for QUIET_MS.
const SWEEP_MS = 60_000;
const QUIET_MS = Number(process.env.FLEET_QUIET_MS || 200_000);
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

const live = new Map(); // id -> { ws, info, pending: Map<runId, resolve> }
let known = null; // id -> { id, name, kind, aliases, tools, seen }

function loadKnown() {
  if (known) return known;
  known = new Map();
  try { for (const d of JSON.parse(getMeta("fleet_devices") || "[]")) known.set(d.id, d); } catch {}
  return known;
}
function saveKnown() { setMeta("fleet_devices", JSON.stringify([...loadKnown().values()])); }

const clean = (s) => String(s || "").toLowerCase().replace(/['’]s\b/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

/** Every known device: { id, name, kind, aliases, tools, online, seen }. */
export function devices() {
  return [...loadKnown().values()].map((d) => ({ ...d, online: live.has(d.id) }));
}

/** Words that can name a device, longest first (for parsing "… on the tab"). */
export function deviceWords() {
  const w = new Set();
  for (const d of devices()) {
    w.add(clean(d.name));
    for (const a of d.aliases || []) w.add(clean(a));
    for (const k of KIND_WORDS[d.kind] || []) w.add(k);
  }
  w.delete("");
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

/** Asks a device to run a tool: { ok, text }. Never throws. */
export function run(device, tool, args = {}) {
  const d = typeof device === "string" ? resolve(device) : device;
  const conn = live.get(d.id);
  if (!conn) return Promise.resolve({ ok: false, text: `${d.name} is offline.` });
  if (Array.isArray(d.tools) && !d.tools.includes(tool)) return Promise.resolve({ ok: false, text: `${d.name} can't do ${tool.replace(/_/g, " ")}.` });
  const id = crypto.randomUUID();
  return new Promise((res) => {
    const timer = setTimeout(() => { conn.pending.delete(id); res({ ok: false, text: `${d.name} did not answer in time.` }); }, RUN_TIMEOUT_MS);
    conn.pending.set(id, (r) => { clearTimeout(timer); res({ ok: r?.ok !== false, text: String(r?.text ?? "") }); });
    try { conn.ws.send(JSON.stringify({ type: "run", id, tool, args })); } catch (e) { conn.pending.delete(id); clearTimeout(timer); res({ ok: false, text: `${d.name}: ${e.message}` }); }
  });
}

function hello(msg) {
  const id = String(msg.id || "").slice(0, 64);
  if (!/^[\w-]{4,64}$/.test(id)) throw new Error("hello needs an id (4 to 64 letters, digits, - or _)");
  const kind = KINDS.includes(msg.kind) ? msg.kind : "board";
  const info = {
    id, kind,
    name: String(msg.name || kind).slice(0, 40).trim() || kind,
    aliases: Array.isArray(msg.aliases) ? msg.aliases.map((a) => String(a).slice(0, 40)).slice(0, 8) : [],
    tools: Array.isArray(msg.tools) ? msg.tools.map(String).slice(0, 100) : [],
    app: msg.app ? String(msg.app).slice(0, 40) : undefined,
    seen: new Date().toISOString(),
  };
  loadKnown().set(id, info);
  saveKnown();
  return info;
}

/** Forgets a device (it can join again by connecting). */
export function forget(id) {
  live.get(id)?.ws.close(4000, "forgotten");
  const had = loadKnown().delete(id);
  saveKnown();
  return had;
}

/** Hooks the fleet WebSocket onto the HTTP server at /api/fleet. check(req) says whether the token is right. */
export function attach(server, check) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    if (new URL(req.url, "http://x").pathname !== "/api/fleet") return void socket.destroy();
    if (!check(req)) { socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); return void socket.destroy(); }
    wss.handleUpgrade(req, socket, head, (ws) => connected(ws));
  });
  const beat = setInterval(() => {
    const now = Date.now();
    for (const ws of wss.clients) if (now - (ws.heard || 0) > QUIET_MS) ws.terminate();
  }, SWEEP_MS);
  beat.unref?.();
  return wss;
}

function connected(ws) {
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
        const info = hello(msg);
        const old = live.get(info.id);
        if (old && old.ws !== ws) old.ws.close(4002, "replaced by a new connection");
        me = info;
        clearTimeout(helloTimer);
        live.set(info.id, { ws, info, pending: old?.pending || new Map() });
        ws.send(JSON.stringify({ type: "welcome", id: info.id, name: info.name }));
        console.log(`[fleet] ${info.name} (${info.kind}) online, ${info.tools.length} tools`);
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
export function _reset() { for (const c of live.values()) c.ws.terminate?.(); live.clear(); known = new Map(); }
