// Claude's usage limit is remembered; "transform" in katakana (heard in a Japanese lesson); ENGLISH NEXT marker.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "claude-limit-test-"));
process.env.SKILLS_FILE = path.resolve("config/skills.json");
process.env.OLLAMA_URL = process.env.OLLAMA_URL || "http://ollama.invalid:11434";
delete process.env.OPTIMUS_BACKEND;
const { claudeResetAt, transformTarget, takeEnglishNext } = await import("../src/optimus.js");

// 2026-12-08 18:20 EST = 23:20 UTC
const NOW = Date.UTC(2026, 11, 8, 23, 20);

test("reset time today in the message's time zone", () => {
  const t = claudeResetAt("You've hit your limit · resets 11pm (America/New_York)", NOW);
  assert.equal(new Date(t).toISOString(), "2026-12-09T04:00:00.000Z");
});
test("a reset hour already past means tomorrow", () => {
  const t = claudeResetAt("You've hit your limit · resets 3pm (America/New_York)", NOW);
  assert.equal(new Date(t).toISOString(), "2026-12-09T20:00:00.000Z");
});
test("a reset with a date", () => {
  const t = claudeResetAt("You've hit your weekly limit · resets Dec 15, 3:30pm (America/New_York)", NOW);
  assert.equal(new Date(t).toISOString(), "2026-12-15T20:30:00.000Z");
});
test("no reset time: an hour from now", () => {
  assert.equal(claudeResetAt("usage limit reached", NOW), NOW + 3600e3);
});
test("transform heard in katakana flips the brain", () => {
  for (const said of ["トランスフォーム", "オプティマス トランスフォーム", "トランスフォーム。"]) {
    assert.equal(transformTarget(said, "qwen"), "claude", said);
    assert.equal(transformTarget(said, "claude"), "qwen", said);
  }
  assert.equal(transformTarget("トランスフォームとは", "qwen"), null);
});
test("ENGLISH NEXT is removed and reported", () => {
  assert.deepEqual(takeEnglishNext("How do you say hello in a language you know?\nENGLISH NEXT"), { reply: "How do you say hello in a language you know?", english: true });
  assert.deepEqual(takeEnglishNext("Say こんにちは."), { reply: "Say こんにちは.", english: false });
});

test("a beginner lesson reply mostly in Japanese is caught", async () => {
  const { tooMuchLessonLang } = await import("../src/optimus.js");
  assert.equal(tooMuchLessonLang("おはよう。Sakethが言いますか？", "ja-JP"), true);
  assert.equal(tooMuchLessonLang("おはようございます。英語の hello とテルグ語の名ASTE、よく覚えていますね。今日は日本語で挨拶と自己紹介を学びます。まず、この時間にはどう言いますか？", "ja-JP"), true);
  assert.equal(tooMuchLessonLang("Good. In the morning you say おはようございます (ohayou gozaimasu), good morning. Say it once.", "ja-JP"), false);
  assert.equal(tooMuchLessonLang("こんにちは (konnichiwa) means hello. Now you try: say こんにちは.", "ja-JP"), false);
  assert.equal(tooMuchLessonLang("«Bonjour» means hello.", "fr-FR"), false);
});
