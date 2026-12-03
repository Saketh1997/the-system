// Guards against a small model's wrong tool calls: they must come from what Saketh actually said.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "guards-test-"));
process.env.SKILLS_FILE = path.resolve("config/skills.json");
const { toolbox } = await import("../src/toolbox.js");
await import("../src/tools.js");
const { loadPhoneTools, PhoneTurn } = await import("../src/phone.js");
loadPhoneTools(toolbox);
const store = await import("../src/db.js");
const D = "2026-12-02";

test("asking to get a task never completes it", async () => {
  const r = await toolbox.call("complete_task", { id: 387 }, { date: D, logs: [], userText: "get DJ card 00 from vehicular" });
  assert.equal(r.ok, false);
  assert.match(r.text, /refused/);
});

test("a food already in today's log is not logged again unless he says another", async () => {
  const ctx = { date: D, logs: [], userText: "had a whey shake" };
  assert.equal((await toolbox.call("log_food", { name: "2 scoop whey shake", kcal: 240, protein_g: 48 }, ctx)).ok, true);
  const again = await toolbox.call("log_food", { name: "44 2 scoop whey shake", kcal: 240, protein_g: 48 }, { date: D, logs: [], userText: "teach me Japanese" });
  assert.equal(again.ok, false);
  assert.match(again.text, /Already logged/);
  const more = await toolbox.call("log_food", { name: "whey shake", kcal: 240, protein_g: 48 }, { date: D, logs: [], userText: "had another shake" });
  assert.equal(more.ok, true);
  assert.equal(store.getDay(D).foods.length, 2);
});

test("zeros and unchanged body numbers are not logged", async () => {
  await toolbox.call("log_body", { weight_lb: 190.8 }, { date: D, logs: [] });
  const r = await toolbox.call("log_body", { weight_lb: 190.8, waist_in: 0 }, { date: D, logs: [] });
  assert.equal(r.ok, false);
  assert.equal(store.getDay(D).body.waist, null);
});

test("calls need a call word, but the yes turn may confirm", async () => {
  const turn = new PhoneTurn({});
  const no = await toolbox.call("call_contact", { who: "Mom" }, { logs: [], phone: turn, userText: "start the Japanese lesson" });
  assert.equal(no.ok, false);
  const yes = toolbox.call("call_contact", { who: "Mom", confirmed: true }, { logs: [], phone: turn, userText: "yes" });
  const ev = await turn.next();
  assert.equal(ev.pending.tool, "call_contact");
  turn.answer({ ok: true, text: "Calling Mom." });
  assert.equal((await yes).ok, true);
});
