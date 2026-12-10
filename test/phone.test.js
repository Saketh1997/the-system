// The phone bridge: a phone tool's action goes to the app as "pending", the app's answer comes back as the result.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "phone-test-"));
const { toolbox } = await import("../src/toolbox.js");
const { PhoneTurn, loadPhoneTools, offerable, CLAUDE_HIDDEN } = await import("../src/phone.js");
loadPhoneTools(toolbox);

test("phone tools are only offered to a phone turn that lists them", () => {
  const alarm = toolbox.get("set_alarm");
  assert.equal(offerable(alarm, {}), false);
  const turn = new PhoneTurn({ tools: ["set_alarm"] });
  assert.equal(offerable(alarm, { phone: turn }), true);
  assert.equal(offerable(toolbox.get("call_contact"), { phone: turn }), false);
  assert.equal(offerable(toolbox.get("call_contact"), { phone: new PhoneTurn({}) }), true);
  assert.ok(CLAUDE_HIDDEN.has("read_messages"));
});

test("a phone action round trip: pending to the app, the app's answer back to the model", async () => {
  const turn = new PhoneTurn({ tools: ["set_timer"] });
  const ctx = { logs: [], writes: 0, phone: turn };
  const result = toolbox.call("set_timer", { seconds: "600", label: "rest" }, ctx);
  const ev = await turn.next();
  assert.deepEqual(ev.pending.tool, "set_timer");
  assert.deepEqual(ev.pending.args, { seconds: 600, label: "rest" });
  assert.equal(PhoneTurn.get(ev.pending.id), turn);
  turn.answer({ ok: true, text: "Timer set for 10 minutes." });
  const r = await result;
  assert.equal(r.ok, true);
  assert.equal(r.text, "Timer set for 10 minutes.");
  assert.equal(ctx.writes, 1);
});

test("a refused phone action comes back as a failure", async () => {
  const turn = new PhoneTurn({});
  const result = toolbox.call("call_contact", { who: "Mom" }, { logs: [], phone: turn });
  await turn.next();
  turn.answer({ ok: false, text: "Contacts permission is off." });
  const r = await result;
  assert.equal(r.ok, false);
  assert.match(r.text, /Contacts permission/);
});

test("without the phone app a phone tool fails clearly", async () => {
  const r = await toolbox.call("set_alarm", { time: "06:30" }, { logs: [] });
  assert.equal(r.ok, false);
  assert.match(r.text, /phone app/);
});

test("plain phone commands run directly; detailed ones go to the model", async () => {
  const { quickCommand } = await import("../src/phone.js");
  assert.deepEqual(quickCommand("Optimus close the app").args, { action: "home" });
  assert.deepEqual(quickCommand("pause youtube").args, { action: "pause", app: "youtube" });
  assert.equal(quickCommand("next song").args.action, "next");
  assert.deepEqual(quickCommand("play Coldplay on Symfonium").args, { query: "coldplay", app: "symfonium" });
  assert.deepEqual(quickCommand("Optimus, play deadlift form tips on YouTube").args, { query: "deadlift form tips" });
  assert.equal(quickCommand("play Atomic Habits on Audiobookshelf").args.app, "audiobookshelf");
  assert.deepEqual(quickCommand("play music").args, { action: "play", app: "symfonium" });
  assert.deepEqual(quickCommand("resume").args, { action: "play" });
  assert.equal(quickCommand("go to home screen").args.action, "home");
  assert.equal(quickCommand("what is playing"), null);
});

test("asking for a task fetches it up front; finishing one does not", async () => {
  const { preCallsFor } = await import("../src/optimus.js");
  assert.deepEqual(preCallsFor("get task ja card 00"), [{ name: "get_task", args: { query: "ja card 00" } }]);
  assert.deepEqual(preCallsFor("show me the laundry task")[0].args, { query: "laundry" });
  assert.deepEqual(preCallsFor("I finished the laundry task"), []);
  assert.deepEqual(preCallsFor("teach me Japanese"), []);
});

test("play on <app> resumes that app instead of searching for the words", async () => {
  const { quickCommand } = await import("../src/phone.js");
  assert.deepEqual(quickCommand("play on symphonium").args, { action: "play", app: "symfonium" });
  assert.equal(quickCommand("play on Symfonium").tool, "media_control");
  assert.deepEqual(quickCommand("resume music on spotify").args, { action: "play", app: "spotify" });
  assert.deepEqual(quickCommand("play in audiobooks").args, { action: "play", app: "audiobookshelf" });
  // A real search still searches.
  assert.deepEqual(quickCommand("play Coldplay on Symfonium").args, { query: "coldplay", app: "symfonium" });
});
