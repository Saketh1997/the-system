// What Optimus is given for a lesson card: the teaching steps first, tables kept, answers never cut.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lesson-text-test-"));
process.env.SKILLS_FILE = path.resolve("config/skills.json");
const { lessonText } = await import("../src/optimus.js");
const { htmlToText } = await import("../src/quests.js");

test("HTML from Vikunja keeps headings, lists and table columns", () => {
  const t = htmlToText("<p><strong>Goal:</strong> greet</p><h3>Words</h3><table><thead><tr><th><p>Korean</p></th><th><p>English</p></th></tr></thead>"
    + "<tbody><tr><td><p>인사</p></td><td><p>greeting</p></td></tr></tbody></table><ul><li><p>one</p></li><li><p>two</p></li></ul>");
  assert.match(t, /### Words/);
  assert.match(t, /Korean \| English/);
  assert.match(t, /인사 \| greeting/);
  assert.match(t, /\n- one\n/);
});

const OLD = `**Goal:** Talk about the past.

**Done when:** 7 of 8 right.

**Book:** Gramática de uso Unit 58

**PDF:** Paper Desk, library LANGUAGES: "409 ES-F2-U1-L1"

### New words

ayer | yesterday

### Teaching notes

- Hablo and habló differ.

### Writing practice (Paper Desk)

*Write by hand on Paper Desk. Claude checks it later.* ${"x ".repeat(800)}

### Speaking prompt (voice partner)

The partner plays Javier. Partner reads: "hola".

### Answer key (checker only)

1. compré`;

test("a card without teaching steps gets the default steps, goal kept, book line dropped, names fixed", () => {
  const t = lessonText("ES-F2-U1-L1 · Pretérito indefinido", OLD);
  assert.ok(t.startsWith("**Goal:**"));
  assert.match(t, /Optimus: how to teach this card\n\(This card has no teaching steps/);
  assert.doesNotMatch(t, /Book:/);
  assert.match(t, /PDF:\*\* Paper Desk, library LANGUAGES: "409 ES-F2-U1-L1"/);
  assert.match(t, /Optimus plays Javier\. Optimus reads/);
  assert.match(t, /Optimus checks it later/);
  assert.match(t, /1\. compré/);
});

test("setup and system cards are not lessons", () => {
  assert.equal(lessonText("ES-CARD-00 · How to use these cards", OLD), null);
  assert.equal(lessonText("JA-SYS-05 · Reading", OLD), null);
  assert.equal(lessonText("ML-P0-H3 · Backprop", OLD), null);
});

test("a card with its own teaching section starts with it and skips the coverage checklist", () => {
  const d = `**Goal:** greet\n\n**Written from:** book pp. 1-2\n\n### Optimus: how to teach this card\n\n- One step at a time.\n\n### Teaching steps\n\n1. Greet.\n\n### Coverage checklist\n\n- everything\n\n### Answers (for Optimus only)\n\nA: 안녕하세요?`;
  const t = lessonText("KO-F1-U1-L1 · Greetings", d);
  assert.match(t, /^\*\*Goal:\*\* greet\n\n### Optimus: how to teach this card/);
  assert.doesNotMatch(t, /Written from|Coverage checklist|no teaching steps/);
  assert.match(t, /### Teaching steps[\s\S]*### Answers/);
});

test("a long card loses the writing practice and then the longest section, never the answers", () => {
  const long = `**Goal:** g\n\n### Optimus: how to teach this card\n\n- steps\n\n### Words\n\n${"単語 | word\n".repeat(1500)}\n### Writing practice (Paper Desk)\n\n${"write ".repeat(2000)}\n### Answers\n\n${"答え ".repeat(300)}END`;
  const t = lessonText("JA-F1-U1-L1 · Greetings", long);
  assert.doesNotMatch(t, /### Writing practice/);
  assert.match(t, /\(cut\)/);
  assert.match(t, /END$/);
  const w = t.length + 2 * (t.match(/[぀-ヿ一-鿿가-힯]/g) || []).length;
  assert.ok(w <= 18500, `weight ${w}`);
});

const { finishLesson } = await import("../src/optimus.js");

test("LESSON PASSED marks the card done and ends the lesson, but not too early", async () => {
  const marked = [];
  const stopped = [];
  const deps = (answers) => ({
    markDone: async (id) => { marked.push(id); return { title: "JA-F1-U1-L1 · Greetings" }; },
    progress: () => ({ card: 285, answers }),
    stop: (sid) => stopped.push(sid),
  });
  let r = await finishLesson(1, "Great work, you passed!\nLESSON PASSED", deps(12));
  assert.equal(r.passed, true);
  assert.equal(r.reply, "Great work, you passed! I marked JA-F1-U1-L1 done.");
  assert.deepEqual(marked, [285]);
  assert.deepEqual(stopped, [1]);

  r = await finishLesson(1, "You passed! **LESSON PASSED.**", deps(3)); // the model jumped ahead
  assert.equal(r.passed, false);
  assert.equal(r.reply, "You passed!");
  assert.deepEqual(marked, [285]);

  r = await finishLesson(1, "Say it again: こんにちは.", deps(20));
  assert.equal(r.passed, false);
  assert.equal(r.reply, "Say it again: こんにちは.");
});
