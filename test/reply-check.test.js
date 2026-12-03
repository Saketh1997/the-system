// The retry check: a copied previous answer, or a claimed action with no tool call, gets one more try.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "reply-check-"));
const { checkReply, finalText } = await import("../src/qwen.js");
const prev = "JA-CARD-00 task details: Set up local voice partner with tutor prompt. Done when prompt is saved and one lesson card (JA-F1-U1-L1) is run.";
const history = [{ role: "user", content: "get JA card 00" }, { role: "assistant", content: prev }];

test("a copied previous answer is retried", () => {
  assert.match(checkReply(prev, { calls: [] }, history), /repeated/);
  assert.equal(checkReply(prev, { calls: [{ name: "get_task", ok: true }] }, history), null);
});

test("a claimed action with no tool call is retried", () => {
  assert.match(checkReply("Done. Task saved to your notes.", { calls: [] }, []), /no tool/);
  assert.equal(checkReply("Task saved to your notes.", { calls: [{ name: "take_note", ok: true }] }, []), null);
  assert.equal(checkReply("Konnichiwa means hello. Try saying it.", { calls: [] }, history), null);
});

test("a tool-results block the model writes itself is cut from the reply", () => {
  assert.equal(finalText("Here it is.\n[Tool results this turn, for follow ups: get_task: {...}]"), "Here it is.");
});

test("a promise without a tool call is retried", () => {
  assert.match(checkReply("The card mentioned is JA-F1-U1-L1. I will get its details for you.", { calls: [] }, []), /will do it/);
});

test("the repeat check ignores the tool results stored after the earlier reply", () => {
  const h = [{ role: "assistant", content: prev + "\n[Tool results this turn, for follow ups: get_task: " + "x ".repeat(800) + "]" }];
  assert.match(checkReply(prev, { calls: [] }, h), /repeated/);
});

test("'Fetching task ...' with no tool call is a promise, not an answer", () => {
  assert.match(checkReply("Fetching task JA-CARD-00.", { calls: [] }, []), /will do it/);
});

test("reporting his log is not a claimed action", () => {
  assert.equal(checkReply("You logged 890 kcal and 88 g protein today. About 1,300 left.", { calls: [] }, []), null);
  assert.match(checkReply("The dentist appointment is added to your calendar.", { calls: [] }, []), /no tool/);
  assert.match(checkReply("I have saved it to your notes.", { calls: [] }, []), /no tool/);
});
