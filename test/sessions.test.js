// Sessions: a new one after 15 idle minutes or on request; turns kept in SQLite and a text file; search finds them.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-test-"));
process.env.DATA_DIR = dir;
const S = await import("../src/sessions.js");

test("same session within 15 minutes, a new one after, or when asked", () => {
  const t0 = new Date("2026-12-02T20:00:00Z");
  const a = S.sessionFor("teach me Japanese", t0);
  S.addTurn(a.session.id, "user", "teach me Japanese", t0);
  S.addTurn(a.session.id, "assistant", "Konnichiwa means hello.", t0);
  const b = S.sessionFor("what was that word again", new Date(t0.getTime() + 10 * 60000));
  assert.equal(b.session.id, a.session.id);
  assert.equal(b.fresh, false);
  assert.deepEqual(S.sessionHistory(a.session.id).map((m) => m.role), ["user", "assistant"]);
  S.addTurn(b.session.id, "user", "what was that word again", new Date(t0.getTime() + 10 * 60000));
  const c = S.sessionFor("hello", new Date(t0.getTime() + 26 * 60000));
  assert.notEqual(c.session.id, a.session.id);
  const d = S.sessionFor("start a new conversation", new Date(t0.getTime() + 27 * 60000));
  assert.notEqual(d.session.id, c.session.id);
  assert.equal(d.onlyReset, true);
  assert.equal(S.sessionFor("new session, what's the weather in Boston", new Date(t0.getTime() + 28 * 60000)).onlyReset, false);
});

test("conversations are text files and can be searched and read", () => {
  const hits = S.searchSessions("japanese");
  assert.ok(hits.length >= 1);
  assert.match(hits[0].line, /Japanese/);
  const text = S.readSession(hits[0].session);
  assert.match(text, /Saketh: teach me Japanese/);
  assert.match(text, /Optimus: Konnichiwa/);
  assert.ok(fs.readdirSync(path.join(dir, "conversations")).some((f) => f.endsWith(".txt")));
  assert.ok(S.listSessions({ days: 3650 }).length >= 1);
});

test("the whole session goes to the model; only a very long one is cut, with a note", () => {
  const { session } = S.sessionFor("start over", new Date("2026-12-03T10:00:00Z"));
  for (let i = 0; i < 40; i++) {
    S.addTurn(session.id, "user", `question ${i}`, new Date("2026-12-03T10:01:00Z"));
    S.addTurn(session.id, "assistant", `answer ${i}`, new Date("2026-12-03T10:01:00Z"));
  }
  assert.equal(S.sessionHistory(session.id).length, 80);
  const cut = S.sessionHistory(session.id, 100);
  assert.match(cut[0].content, /cut for length/);
  assert.equal(cut[2].role, "user");
  assert.equal(cut.at(-1).content, "answer 39");
});

test("lesson mode: the last fetched task is found in the session, and a lesson can be pinned and cleared", () => {
  const { session } = S.sessionFor("start over", new Date("2026-12-03T12:00:00Z"));
  S.addTurn(session.id, "user", "get task JA-F1-U1-L1", new Date("2026-12-03T12:00:00Z"));
  S.addTurn(session.id, "assistant", 'It is the greetings card.\n[Tool results this turn, for follow ups: get_task: {"id":285,"title":"JA-F1-U1-L1"}]', new Date("2026-12-03T12:00:00Z"));
  assert.equal(S.lastTaskId(session.id), 285);
  S.setLesson(session.id, "CARD: JA-F1-U1-L1\n\nOptimus: how to teach this card ...");
  assert.match(S.getLesson(session.id), /how to teach/);
  S.setLesson(session.id, null);
  assert.equal(S.getLesson(session.id), null);
});

test("lesson mode: the last lesson's card is remembered after it stops and in later sessions", () => {
  const { session } = S.sessionFor("start over", new Date("2026-12-03T13:00:00Z"));
  S.setLesson(session.id, "CARD: JA-F1-U1-L2\n\nOptimus: how to teach this card ...", 286);
  S.setLesson(session.id, null);
  assert.equal(S.lastLessonCard(), 286);
  const next = S.sessionFor("start over", new Date("2026-12-03T14:00:00Z")).session;
  assert.equal(next.lesson_card ?? null, null);
  assert.equal(S.lastLessonCard(), 286);
});
