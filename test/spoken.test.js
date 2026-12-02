// node --test test/spoken.test.js : reply cleanup for voice and the wording of failed tool results.
import test from "node:test";
import assert from "node:assert/strict";
import { stripLabel, plain, capWords, forVoice } from "../src/spoken.js";
import { failureContent } from "../src/qwen.js";

test("a bold persona line is dropped", () => {
  assert.equal(stripLabel("**Personal Assistant**\nYou have 560 kcal left."), "You have 560 kcal left.");
  assert.equal(stripLabel("**Strength coach**:\n\nDo 3 sets."), "Do 3 sets.");
  assert.equal(stripLabel("You are at **1,640 kcal** today."), "You are at **1,640 kcal** today.");
  assert.equal(stripLabel("**Only a label**"), "**Only a label**"); // never empties a reply
});

test("markdown, lists, links and emoji are removed for speech", () => {
  const t = plain("**Clinical sports dietitian**\n- **Protein**: 112 g\n- Calories: 1,640 💪\nSee [plan](https://x.y/z) or https://a.b/c");
  assert.equal(t, "Protein: 112 g Calories: 1,640 See plan or");
  assert.equal(plain("Run `log_food` now"), "Run log_food now");
  assert.equal(plain("run_mi stays"), "run_mi stays");
});

test("long replies keep whole sentences up to the word limit", () => {
  const long = "One two three. Four five six seven. Eight nine ten eleven twelve.";
  assert.equal(capWords(long, 7), "One two three. Four five six seven.");
  assert.equal(capWords("A very long first sentence that alone is over the limit.", 3), "A very long first sentence that alone is over the limit.");
  assert.ok(forVoice("word ".repeat(200) + ".").split(/\s+/).length > 60); // one sentence is never cut mid-way
  assert.equal(forVoice("**Coach**\nYou ate 900 kcal. " + "More detail here. ".repeat(30), 10), "You ate 900 kcal. More detail here. More detail here.");
});

test("a failed tool result says ERROR and forbids 'nothing found'", () => {
  const j = JSON.parse(failureContent("find_tasks", "find_tasks failed: Vikunja 502"));
  assert.match(j.ERROR, /find_tasks FAILED/);
  assert.match(j.detail, /Vikunja 502/);
  assert.match(j.tell_saketh, /Do not say nothing was found/);
});
