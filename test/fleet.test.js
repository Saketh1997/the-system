// The fleet: devices connect over a WebSocket, Optimus runs device tools on any of them by name.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-test-"));
process.env.FLEET_TIMEOUT_MS = "1500";
const { WebSocket } = await import("ws");
const fleet = await import("../src/fleet.js");
const { toolbox } = await import("../src/toolbox.js");
const { PhoneTurn, loadPhoneTools, offerable, quickCommand, splitDevice } = await import("../src/phone.js");
loadPhoneTools(toolbox);

const server = http.createServer();
fleet.attach(server, (req) => req.headers.authorization === "Bearer good");
await new Promise((r) => server.listen(0, r));
const url = `ws://127.0.0.1:${server.address().port}/api/fleet`;
test.after(() => { fleet._reset(); server.close(); });

/** A fake device: answers every run with what it was asked. */
function device(hello, token = "good") {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
    ws.runs = [];
    ws.on("message", (d) => {
      const m = JSON.parse(String(d));
      if (m.type === "welcome") res(ws);
      if (m.type === "run") { ws.runs.push(m); if (!ws.silent) ws.send(JSON.stringify({ type: "result", id: m.id, ok: true, text: `did ${m.tool} ${JSON.stringify(m.args)}` })); }
    });
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", ...hello })));
    ws.on("error", rej);
    ws.on("unexpected-response", (_q, r) => rej(new Error(`HTTP ${r.statusCode}`)));
  });
}
const until = async (f) => { for (let i = 0; i < 50 && !f(); i++) await new Promise((r) => setTimeout(r, 20)); };

test("a wrong token is refused", async () => {
  await assert.rejects(device({ id: "bad-1", name: "X", kind: "phone" }, "nope"), /401/);
});

test("devices join, are named by name, alias or kind, and run tools", async () => {
  const tab = await device({ id: "tab-0001", name: "Galaxy Tab", kind: "tablet", tools: ["media_control", "play_media", "open_url"] });
  const pc = await device({ id: "pc-0001", name: "Machinegun", kind: "computer", aliases: ["desktop"], tools: ["media_control", "open_url"] });
  assert.equal(fleet.resolve("tab").id, "tab-0001");
  assert.equal(fleet.resolve("the tablet").id, "tab-0001");
  assert.equal(fleet.resolve("galaxy tab").id, "tab-0001");
  assert.equal(fleet.resolve("PC").id, "pc-0001");
  assert.equal(fleet.resolve("desktop").id, "pc-0001");
  assert.throws(() => fleet.resolve("toaster"), /No device called "toaster"/);
  const r = await fleet.run("tab", "media_control", { action: "pause" });
  assert.deepEqual(r, { ok: true, text: 'did media_control {"action":"pause"}' });
  assert.equal((await fleet.run("pc", "play_media", {})).ok, false); // not one of its tools
  assert.ok(fleet.canRun("play_media"));
  tab.close(); pc.close();
  await until(() => !fleet.devices().some((d) => d.online));
  assert.match(fleet.describe(), /Galaxy Tab \(tablet, offline\)/);
  assert.equal((await fleet.run("tab", "media_control", {})).text, "Galaxy Tab is offline.");
  assert.equal(fleet.canRun("play_media"), false);
});

test("a device that never answers times out; one that drops fails its pending run", async () => {
  const w = await device({ id: "watch-01", name: "Watch", kind: "watch", tools: ["media_control"] });
  w.silent = true;
  assert.match((await fleet.run("watch", "media_control", {})).text, /did not answer in time/);
  const p = fleet.run("watch", "media_control", {});
  await until(() => w.runs.length === 2);
  w.close();
  assert.match((await p).text, /went offline/);
});

test("phone tools route by device: here stays on the phone turn, another device goes over the fleet", async () => {
  const tab = await device({ id: "tab-0001", name: "Galaxy Tab", kind: "tablet", tools: ["media_control", "open_url"] });
  await device({ id: "phone-01", name: "Pixel", kind: "phone", tools: ["media_control"] });
  const turn = new PhoneTurn({ tools: ["media_control"], device: "phone-01" });
  const ctx = { logs: [], writes: 0, phone: turn };
  // on the tablet: over the fleet
  let r = await toolbox.call("media_control", { action: "pause", device: "tablet" }, ctx);
  assert.equal(r.ok, true);
  assert.match(r.text, /^Galaxy Tab: did media_control \{"action":"pause"\}/);
  assert.equal(tab.runs.at(-1).args.device, undefined); // the device argument is not passed on
  // "on the phone" while talking from the phone: stays on the turn (pending to the app)
  const local = toolbox.call("media_control", { action: "play", device: "phone" }, ctx);
  const ev = await turn.next();
  assert.equal(ev.pending.tool, "media_control");
  turn.answer({ ok: true, text: "Playing." });
  assert.equal((await local).text, "Playing.");
  // a turn with no phone (web chat): device tools are offered when a fleet device has them, and need a device
  assert.equal(offerable(toolbox.get("media_control"), {}), true);
  assert.equal(offerable(toolbox.get("call_contact"), {}), false);
  r = await toolbox.call("media_control", { action: "pause" }, { logs: [], writes: 0 });
  assert.equal(r.ok, false);
  assert.match(r.text, /Say which device/);
  assert.match((await toolbox.call("list_devices", {}, { logs: [] })).text, /Pixel \(phone, online\)/);
});

test("volume quick commands, here and on another device", () => {
  const words = ["tablet", "tab"];
  assert.deepEqual(quickCommand("volume up").args, { level: "up" });
  assert.deepEqual(quickCommand("Optimus, turn it down a bit").args, { level: "down" });
  assert.deepEqual(quickCommand("set the volume to 40 percent").args, { level: "40" });
  assert.deepEqual(quickCommand("volume 70%").args, { level: "70" });
  assert.deepEqual(quickCommand("mute").args, { level: "mute" });
  assert.deepEqual(quickCommand("max volume").args, { level: "max" });
  assert.deepEqual(quickCommand("volume up on the tab", words).args, { level: "up", device: "tab" });
  assert.deepEqual(quickCommand("mute the tablet", words).args, { level: "mute", device: "tablet" });
  assert.equal(quickCommand("what is the volume of a sphere"), null);
});

test("quick commands take '… on the tablet'", () => {
  const words = ["galaxy tab", "tablet", "tab", "computer", "pc"];
  assert.deepEqual(splitDevice("play Coldplay on Symfonium on the tab", words), { text: "play Coldplay on Symfonium", device: "tab" });
  assert.deepEqual(splitDevice("on my PC, pause", words), { text: "pause", device: "PC" });
  let q = quickCommand("play Coldplay on Symfonium on the tab", words);
  assert.deepEqual(q.args, { query: "coldplay", app: "symfonium", device: "tab" });
  assert.equal(q.say, "Playing coldplay on the tab.");
  q = quickCommand("pause the tablet", words);
  assert.deepEqual(q.args, { action: "pause", device: "tablet" });
  q = quickCommand("Optimus, next song on the computer.", words);
  assert.deepEqual(q.args, { action: "next", app: "symfonium", device: "computer" });
  q = quickCommand("play lofi beats on youtube on the pc", words);
  assert.deepEqual([q.tool, q.args], ["play_youtube", { query: "lofi beats", device: "pc" }]);
  // no device words: as before; a name that is not a device stays in the text
  assert.deepEqual(quickCommand("play Coldplay on Symfonium").args, { query: "coldplay", app: "symfonium" });
  assert.deepEqual(quickCommand("play the life of pi", words).args, { query: "the life of pi", app: "symfonium" });
});
