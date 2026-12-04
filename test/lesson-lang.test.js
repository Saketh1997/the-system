// A language lesson tells the phone which language to listen in, so "ohayou" is not written as "Ohio".
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lesson-lang-test-"));
process.env.SKILLS_FILE = path.resolve("config/skills.json");
const { lessonLang, wantsEnglish } = await import("../src/optimus.js");
const { sessionFor, setLesson, openLesson, addTurn } = await import("../src/sessions.js");

test("the card's code picks the listening language", () => {
  assert.equal(lessonLang("CARD: JA-F1-U1-L1 · Greetings\n\nOptimus: how to teach this card"), "ja-JP");
  assert.equal(lessonLang("CARD: KO-CARD-01 · Hangul"), "ko-KR");
  assert.equal(lessonLang("CARD: FR-F1-U1-L1 · Se présenter"), "fr-FR");
  assert.equal(lessonLang("CARD: ES-F1-U1-L1 · Saludos"), "es-ES");
  assert.equal(lessonLang("CARD: ML-P0-H3 · Backprop"), null);
  assert.equal(lessonLang(null), null);
});

test("only the open session's lesson counts, and it ends when the lesson stops", () => {
  const { session } = sessionFor("teach me Japanese");
  addTurn(session.id, "user", "teach me Japanese");
  assert.equal(openLesson(), null);
  setLesson(session.id, "CARD: JA-F1-U1-L1 · Greetings", 7);
  assert.equal(lessonLang(openLesson()), "ja-JP");
  assert.equal(openLesson(Date.now() + 16 * 60_000), null); // session idle past 15 minutes
  setLesson(session.id, null);
  assert.equal(openLesson(), null);
});

test("English during a lesson: asked for by name, or guessed from katakana", () => {
  assert.equal(wantsEnglish("英語"), "ask");
  assert.equal(wantsEnglish("えいごで"), "ask");
  assert.equal(wantsEnglish("ワットダズザットミーン"), "guess");
  for (const t of ["おはようございます", "ありがとう", "コーヒー", "テレビを見ます", "わたしはサケスです"]) assert.equal(wantsEnglish(t), null, t);
  assert.equal(wantsEnglish("영어"), "ask");
  assert.equal(wantsEnglish("Anglais."), "ask");
  assert.equal(wantsEnglish("en inglés"), "ask");
  // The word inside a real answer is the lesson, not a switch.
  for (const t of ["Hablo inglés y español", "Je parle anglais", "英語を話します", "저는 영어를 해요"]) assert.equal(wantsEnglish(t), null, t);
});
