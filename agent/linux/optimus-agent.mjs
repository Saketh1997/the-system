#!/usr/bin/env node
// Optimus agent for Linux (desktops, laptops, Raspberry Pi): makes this computer part of Saketh's fleet
// (the-system, docs/fleet.md). One WebSocket to <server>/api/fleet with this machine's own fleet-only token.
// Actions, each only if its program is installed: media (playerctl), volume (wpctl or pactl), open a web page
// (xdg-open), lock (loginctl), say text (spd-say or espeak-ng), ring (paplay / aplay), state. No shell commands.
//
//   npm install                                  (once: the ws package)
//   node optimus-agent.mjs pair 123456 https://... "Desk PC"   code from the app: Settings > Fleet > fleet page > Add
//   node optimus-agent.mjs                       run (systemd user unit: optimus-agent.service)
//   node optimus-agent.mjs test                  print this machine's state
// Config: ~/.config/optimus-agent/config.json (server, id, token, name).
import { WebSocket } from "ws";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const VERSION = "1.1";
const DIR = path.join(os.homedir(), ".config", "optimus-agent");
const CFG = path.join(DIR, "config.json");
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

/** Runs a program (no shell); resolves { ok, out }. */
const run = (cmd, args, timeout = 8000) => new Promise((res) => {
  execFile(cmd, args, { timeout }, (err, stdout, stderr) => res({ ok: !err, out: String(stdout || stderr || err?.message || "").trim() }));
});
const has = async (cmd) => (await run("sh", ["-c", `command -v ${cmd}`])).ok;

// ---------------------------------------------------------------- actions
async function media(action) {
  if (!(await has("playerctl"))) return { ok: false, text: "playerctl is not installed." };
  const verb = { play: "play", pause: "pause", stop: "stop", next: "next", previous: "previous" }[action];
  if (!verb) return { ok: false, text: `Unknown action ${action}.` };
  const r = await run("playerctl", [verb]);
  return r.ok ? { ok: true, text: `Sent ${action}.` } : { ok: false, text: r.out || "No player is running." };
}

async function getVolume() {
  if (await has("wpctl")) {
    const r = await run("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"]);
    const m = r.out.match(/([\d.]+)/);
    if (m) return { volume: Math.round(Number(m[1]) * 100), muted: /MUTED/.test(r.out) };
  }
  if (await has("pactl")) {
    const v = (await run("pactl", ["get-sink-volume", "@DEFAULT_SINK@"])).out.match(/(\d+)%/);
    const mu = (await run("pactl", ["get-sink-mute", "@DEFAULT_SINK@"])).out;
    if (v) return { volume: Number(v[1]), muted: /yes/.test(mu) };
  }
  return {};
}

async function volume(level) {
  const l = String(level).trim().toLowerCase().replace(/%| percent/g, "").trim();
  const cur = (await getVolume()).volume ?? 50;
  let pct = null, mute = null;
  if (/^(up|louder)$/.test(l)) { pct = Math.min(100, cur + 10); mute = false; }
  else if (/^(down|quieter)$/.test(l)) pct = Math.max(0, cur - 10);
  else if (l === "mute") mute = true;
  else if (l === "unmute") mute = false;
  else if (/^(max|full)$/.test(l)) { pct = 100; mute = false; }
  else if (/^\d{1,3}$/.test(l)) { pct = Math.min(100, Number(l)); mute = false; }
  else return { ok: false, text: `Volume level "${level}" not understood.` };
  if (await has("wpctl")) {
    if (pct !== null) await run("wpctl", ["set-volume", "@DEFAULT_AUDIO_SINK@", `${pct}%`]);
    if (mute !== null) await run("wpctl", ["set-mute", "@DEFAULT_AUDIO_SINK@", mute ? "1" : "0"]);
  } else if (await has("pactl")) {
    if (pct !== null) await run("pactl", ["set-sink-volume", "@DEFAULT_SINK@", `${pct}%`]);
    if (mute !== null) await run("pactl", ["set-sink-mute", "@DEFAULT_SINK@", mute ? "1" : "0"]);
  } else return { ok: false, text: "No volume control (wpctl or pactl) here." };
  return { ok: true, text: mute ? "Muted." : `Volume ${pct ?? cur}%.` };
}

async function openUrl(url) {
  if (!/^https?:\/\//.test(String(url))) return { ok: false, text: "Only web addresses (http or https) can be opened." };
  if (!(await has("xdg-open"))) return { ok: false, text: "No desktop to open it on." };
  spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  return { ok: true, text: `Opened ${url}.` };
}

async function screen(action) {
  if (action !== "lock") return { ok: false, text: `The computer can only lock (not ${action}).` };
  const r = await run("loginctl", ["lock-session"]);
  return r.ok ? { ok: true, text: "Locked." } : { ok: false, text: r.out };
}

async function speak(text) {
  if (!text) return { ok: false, text: "Nothing to say." };
  for (const cmd of ["spd-say", "espeak-ng", "espeak"]) if (await has(cmd)) { spawn(cmd, [text], { detached: true, stdio: "ignore" }).unref(); return { ok: true, text: "Said it." }; }
  return { ok: false, text: "No speech program (spd-say or espeak-ng) here." };
}

let ringer = null;
async function ring(stop) {
  if (ringer) { clearInterval(ringer.t); clearTimeout(ringer.end); ringer = null; }
  if (stop) return { ok: true, text: "Stopped ringing." };
  const sound = ["/usr/share/sounds/freedesktop/stereo/alarm-clock-elapsed.oga", "/usr/share/sounds/freedesktop/stereo/phone-incoming-call.oga", "/usr/share/sounds/alsa/Front_Center.wav"].find((f) => fs.existsSync(f));
  const player = (await has("paplay")) ? "paplay" : (await has("aplay")) ? "aplay" : null;
  if (!sound || !player) return { ok: false, text: "No sound to ring with here." };
  await volume("max");
  const play = () => spawn(player, [sound], { stdio: "ignore" });
  play();
  ringer = { t: setInterval(play, 2500), end: setTimeout(() => ring(true), 45_000) };
  return { ok: true, text: "Ringing." };
}

async function state() {
  const s = { ringing: !!ringer };
  try {
    const bat = fs.readdirSync("/sys/class/power_supply").find((d) => d.startsWith("BAT"));
    if (bat) {
      s.battery = Number(fs.readFileSync(`/sys/class/power_supply/${bat}/capacity`, "utf8"));
      s.charging = !/Discharging/.test(fs.readFileSync(`/sys/class/power_supply/${bat}/status`, "utf8"));
    } else { s.charging = true; s.power = "mains"; }
  } catch { s.power = "mains"; }
  const nets = Object.entries(os.networkInterfaces()).filter(([n, a]) => !/^(lo|docker|veth|br-|virbr|tailscale|cni|flannel|wg)/.test(n) && a.some((x) => !x.internal && x.family === "IPv4"));
  s.network = nets.some(([n]) => /^wl/.test(n)) ? "Wi-Fi" : nets.length ? "Ethernet" : "offline";
  Object.assign(s, await getVolume());
  s.playing = null;
  if (await has("playerctl")) {
    const st = (await run("playerctl", ["status"])).out;
    if (/Playing|Paused/.test(st)) {
      const md = (await run("playerctl", ["metadata", "--format", "{{playerName}}\t{{title}}\t{{artist}}\t{{position}}"])).out.split("\t");
      s.playing = { app: md[0], title: md[1], artist: md[2], state: st === "Playing" ? "playing" : "paused", position: Math.round(Number(md[3] || 0) / 1000) };
    }
  }
  return s;
}

const TOOLS = { media_control: (a) => media(a.action), set_volume: (a) => volume(a.level), open_url: (a) => openUrl(a.url), screen_action: (a) => screen(a.action), ring: (a) => ring(!!a.stop), speak: (a) => speak(a.text), device_state: async () => ({ ok: true, text: JSON.stringify(await state()) }) };

// ---------------------------------------------------------------- commands
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "test") { console.log(JSON.stringify(await state(), null, 2)); process.exit(0); }
if (cmd === "pair") {
  const [code, server, name = os.hostname()] = rest;
  if (!code || !server) { console.error("usage: node optimus-agent.mjs pair <code> <server address> [name]"); process.exit(2); }
  const id = `pc-${crypto.randomBytes(5).toString("hex")}`;
  const r = await fetch(`${server.replace(/\/$/, "")}/api/fleet/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, id, name, kind: "computer" }) });
  const j = await r.json();
  if (!r.ok) { console.error(`Pairing failed: ${j.error || r.status}`); process.exit(1); }
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(CFG, JSON.stringify({ server: server.replace(/\/$/, ""), id: j.id, token: j.token, name }, null, 2), { mode: 0o600 });
  console.log(`Paired as ${name} (${j.id}). Start it: systemctl --user enable --now optimus-agent`);
  process.exit(0);
}

// ---------------------------------------------------------------- the link
const cfg = JSON.parse(fs.readFileSync(CFG, "utf8"));
let backoff = 5_000;
function connect() {
  const ws = new WebSocket(`${cfg.server.replace(/^http/, "ws")}/api/fleet`, { headers: { authorization: `Bearer ${cfg.token}` } });
  let ping;
  ws.on("open", () => {
    ws.send(JSON.stringify({ type: "hello", id: cfg.id, name: cfg.name, kind: "computer", tools: Object.keys(TOOLS), aliases: [os.hostname()], app: `linux-agent ${VERSION}` }));
    ping = setInterval(() => { try { ws.ping(); } catch {} }, 80_000); // under Cloudflare's 100 s idle timeout
  });
  ws.on("message", async (data) => {
    let m; try { m = JSON.parse(String(data)); } catch { return; }
    if (m.type === "welcome") { backoff = 5_000; log(`connected as ${m.name}`); return; }
    if (m.type === "update") return selfUpdate(m);
    if (m.type !== "run") return;
    const f = TOOLS[m.tool];
    const r = f ? await f(m.args || {}).catch((e) => ({ ok: false, text: `Failed: ${e.message}` })) : { ok: false, text: `This computer can't do ${m.tool}.` };
    log(`${m.tool} -> ${r.ok} ${r.text}`);
    ws.send(JSON.stringify({ type: "result", id: m.id, ok: r.ok, text: r.text }));
  });
  const again = (why) => { clearInterval(ping); log(`link down (${why}); retry in ${backoff / 1000} s`); setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 300_000); };
  ws.on("close", (code, reason) => again(`${code} ${reason}`));
  ws.on("error", (e) => log(`link error: ${e.message}`)); // close follows
}
/** A newer agent from the hub: write it over this file and restart (systemd's Restart=always starts it again; run by
 *  hand, it starts a new copy). A git checkout is left alone: there, git is how the agent changes. */
function selfUpdate(m) {
  const me = new URL(import.meta.url).pathname;
  let dir = path.dirname(me);
  for (let i = 0; i < 4; i++, dir = path.dirname(dir)) if (fs.existsSync(path.join(dir, ".git"))) { log(`update ${m.version} skipped: running from a git checkout`); return; }
  const bytes = Buffer.from(String(m.file || ""), "base64");
  if (crypto.createHash("sha256").update(bytes).digest("hex") !== m.sha256) { log(`update ${m.version} ignored: checksum does not match`); return; }
  fs.writeFileSync(me, bytes);
  log(`updated to ${m.version}; restarting`);
  if (!process.env.INVOCATION_ID) spawn(process.execPath, [me, ...process.argv.slice(2)], { detached: true, stdio: "ignore" }).unref();
  process.exit(0);
}

connect();
