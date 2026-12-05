// The fleet, part 2: all devices, state, moving media, kill switch, pairing tokens, routines, fleet quick commands.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fleet2-test-"));
process.env.FLEET_TIMEOUT_MS = "1500";
const { WebSocket } = await import("ws");
const fleet = await import("../src/fleet.js");
const { toolbox } = await import("../src/toolbox.js");
const { PhoneTurn, loadPhoneTools, quickCommand } = await import("../src/phone.js");
const routines = await import("../src/routines.js");
loadPhoneTools(toolbox);
routines.loadRoutineTools(toolbox);

const server = http.createServer();
fleet.attach(server, (req) => req.headers.authorization === "Bearer app");
await new Promise((r) => server.listen(0, r));
const url = `ws://127.0.0.1:${server.address().port}/api/fleet`;
test.after(() => { fleet._reset(); server.close(); });

/** A fake device. answer(tool, args) gives the result text (default: "did tool"). */
function device(hello, { token = "app", answer } = {}) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
    ws.runs = [];
    ws.on("message", (d) => {
      const m = JSON.parse(String(d));
      if (m.type === "welcome") res(ws);
      if (m.type === "run") {
        ws.runs.push(m);
        const text = answer ? answer(m.tool, m.args) : `did ${m.tool}`;
        ws.send(JSON.stringify({ type: "result", id: m.id, ok: true, text }));
      }
    });
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", ...hello })));
    ws.on("close", (code, reason) => { ws.closedWith = `${code} ${reason}`; rej(new Error(`closed ${code} ${reason}`)); });
    ws.on("error", rej);
    ws.on("unexpected-response", (_q, r) => rej(new Error(`HTTP ${r.statusCode}`)));
  });
}
const until = async (f) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 20)); };
const ctxFrom = (id, tools) => ({ logs: [], writes: 0, phone: new PhoneTurn({ tools, device: id }) });
const TOOLS = ["media_control", "speak", "ring", "set_volume", "device_state", "play_handoff", "open_url", "do_not_disturb", "set_timer"];

const phoneState = { battery: 12, charging: false, network: "Wi-Fi", volume: 60, muted: false, playing: { app: "Symfonium", pkg: "com.symfonium", title: "Yellow", artist: "Coldplay", state: "playing", position: 83_000 } };
let phone, tab;

test("devices: all, state, move media", async () => {
  phone = await device({ id: "phone-01", name: "Pixel", kind: "phone", tools: TOOLS }, { answer: (t) => (t === "device_state" ? JSON.stringify(phoneState) : `did ${t}`) });
  tab = await device({ id: "tab-01", name: "Tab", kind: "tablet", tools: TOOLS }, { answer: (t) => (t === "device_state" ? JSON.stringify({ battery: 80, charging: true, playing: null }) : `did ${t}`) });

  // "pause everything" from the tablet's own turn: the tablet runs it here, the phone over the fleet
  const ctx = ctxFrom("tab-01", TOOLS);
  const p = toolbox.call("media_control", { action: "pause", device: "all" }, ctx);
  const ev = await ctx.phone.next();
  assert.equal(ev.pending.tool, "media_control");
  ctx.phone.answer({ ok: true, text: "Paused." });
  const r = await p;
  assert.equal(r.ok, true);
  assert.match(r.text, /This device: Paused\.; Pixel: did media_control/);
  assert.equal(phone.runs.at(-1).args.action, "pause");

  // state
  const st = await toolbox.call("device_status", {}, { logs: [] });
  assert.match(st.text, /Pixel: battery 12%, Wi-Fi, volume 60%, playing Yellow by Coldplay \(Symfonium\)/);
  assert.match(st.text, /Tab: battery 80%, charging, nothing playing/);

  // move what plays on the phone to the tablet, at 1:23
  phone.runs.length = 0;
  const mv = await toolbox.call("move_media", { to: "tab" }, { logs: [], writes: 0 });
  assert.equal(mv.ok, true, mv.text);
  assert.equal(mv.text, "Moved Yellow by Coldplay from Pixel to Tab, at 1:23.");
  assert.ok(phone.runs.some((m) => m.tool === "media_control" && m.args.action === "pause"));
  const h = tab.runs.find((m) => m.tool === "play_handoff");
  assert.deepEqual(h.args, { app: "com.symfonium", query: "Yellow Coldplay", position_ms: 83_000 });

  // the log has who asked what where
  const log = fleet.recentLog(20);
  assert.ok(log.some((l) => l.src === "Tab" && l.dst === "Pixel" && l.tool === "media_control"));
});

test("fleet quick commands", () => {
  const w = fleet.deviceWords();
  assert.deepEqual(quickCommand("find my phone", w).args, { device: "phone" });
  assert.equal(quickCommand("find my keys", w), null);
  assert.deepEqual(quickCommand("Optimus, move the music to the tab", w).args, { to: "tab" });
  assert.deepEqual(quickCommand("play this on the tablet", w).args, { to: "tablet" });
  assert.deepEqual(quickCommand("play music on the tab", w).args, { action: "play", app: "symfonium", device: "tab" }); // starts, not moves
  assert.deepEqual(quickCommand("pause everything", w).args, { action: "pause", device: "all" });
  assert.deepEqual(quickCommand("announce dinner is ready", w).args, { text: "dinner is ready", device: "all" });
  assert.deepEqual(quickCommand("say dinner is ready on the tablet", w).args, { text: "dinner is ready", device: "tablet" });
  assert.equal(quickCommand("say something nice", w), null);
  assert.equal(quickCommand("device status", w).tool, "device_status");
  assert.deepEqual(quickCommand("stop ringing", w).args, { stop: true, device: "all" });
});

test("routines: phrase, steps on devices, conditions, and failures reported", async () => {
  assert.equal(routines.matchRoutine("Goodnight!").name, "goodnight");
  assert.equal(routines.matchRoutine("goodnight and set an alarm for 6"), null);
  phone.runs.length = 0; tab.runs.length = 0;
  const r = await toolbox.call("run_routine", { name: "goodnight" }, { logs: [], writes: 0 });
  assert.equal(r.ok, true);
  assert.ok(phone.runs.some((m) => m.tool === "do_not_disturb" && m.args.on === true));
  assert.ok(tab.runs.some((m) => m.tool === "media_control"));
  assert.match(r.text, /^Goodnight\..*Some steps failed: computer: No device called "computer"/); // no computer yet

  routines.saveRoutine({ name: "charge check", steps: [{ if: { device: "phone", field: "battery", op: "<", value: 15 }, then: [{ device: "tab", tool: "speak", args: { text: "charge your phone" } }], else: [{ device: "tab", tool: "speak", args: { text: "fine" } }] }] });
  tab.runs.length = 0;
  await toolbox.call("run_routine", { name: "charge check" }, { logs: [], writes: 0 });
  assert.equal(tab.runs.find((m) => m.tool === "speak").args.text, "charge your phone");

  // made by Optimus
  const s = await toolbox.call("save_routine", { name: "movie night", phrases: ["movie night"], steps: JSON.stringify([{ device: "all", tool: "set_volume", args: { level: "40" } }]) }, { logs: [] });
  assert.equal(s.ok, true, s.text);
  assert.equal(routines.matchRoutine("movie night").steps[0].tool, "set_volume");
  assert.throws(() => routines.saveRoutine({ name: "bad", steps: [{ nonsense: 1 }] }));
});

test("kill switch and block", async () => {
  fleet.setOff(true);
  await until(() => !fleet.devices().some((d) => d.online));
  assert.equal((await fleet.run("tab", "speak", {})).text, "The fleet is switched off.");
  await assert.rejects(device({ id: "tab-01", name: "Tab", kind: "tablet", tools: TOOLS }), /503/);
  fleet.setOff(false);
  tab = await device({ id: "tab-01", name: "Tab", kind: "tablet", tools: TOOLS });
  fleet.block("tab-01");
  await until(() => !fleet.devices().find((d) => d.id === "tab-01").online);
  await assert.rejects(device({ id: "tab-01", name: "Tab", kind: "tablet", tools: TOOLS }), /closed 4003 this device is blocked/);
  assert.equal(fleet.devices().find((d) => d.id === "tab-01").blocked, true);
  fleet.block("tab-01", false);
  tab = await device({ id: "tab-01", name: "Tab", kind: "tablet", tools: TOOLS });
});

test("pairing: a code gives a fleet-only token bound to one device; forgetting revokes it", async () => {
  assert.throws(() => fleet.pair({ code: "123456" }), /No pairing code/);
  const { code } = fleet.pairCode();
  assert.throws(() => fleet.pair({ code: code === "000000" ? "000001" : "000000", id: "pc-01" }), /Wrong pairing code/);
  const { id, token } = fleet.pair({ code, id: "pc-01", name: "Desk PC", kind: "computer" });
  assert.equal(id, "pc-01");
  assert.throws(() => fleet.pair({ code, id: "pc-02" }), /No pairing code/); // one use
  const pc = await device({ id: "pc-01", name: "Desk PC", kind: "computer", tools: ["media_control"] }, { token });
  assert.equal(fleet.devices().find((d) => d.id === "pc-01").paired, true);
  await assert.rejects(device({ id: "someone-else", name: "X", kind: "computer" }, { token }), /another device/);
  fleet.forget("pc-01");
  await until(() => pc.closedWith);
  await assert.rejects(device({ id: "pc-01", name: "Desk PC", kind: "computer" }, { token }), /401/);
});
