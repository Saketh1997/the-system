// Optimus conversations: one session per stretch of talking.
//   - A new session starts after 15 minutes without a message, or when he asks ("new session", "start over").
//   - Inside a session, earlier turns go to the model as real user/assistant messages (src/qwen.js).
//   - Each session is a plain text file, DATA_DIR/conversations/<date>_<id>.txt (easy to read, grep or back up).
//   - SQLite keeps the index (sessions) and a copy of every turn (session_turns), so Optimus can list, search
//     and read old conversations with tools. Simple LIKE search for now.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { db } from "./db.js";
import { toolbox } from "./toolbox.js";

const DATA_DIR = process.env.DATA_DIR || path.resolve("data");
const DIR = path.join(DATA_DIR, "conversations");
const IDLE_MS = Number(process.env.SESSION_IDLE_MIN || 15) * 60_000;
const TZ = process.env.TZ || "America/New_York";
// The whole session goes to the model, up to this many characters (~3.5 per token: about 11k of Qwen's 32k
// tokens, leaving room for the ~5k prompt, tool results and the reply). Only a very long session is cut, oldest first.
const MAX_HISTORY_CHARS = Number(process.env.SESSION_HISTORY_CHARS || 40000);

fs.mkdirSync(DIR, { recursive: true });
db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started TEXT NOT NULL,
  last TEXT NOT NULL,
  title TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  file TEXT NOT NULL,
  closed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS session_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS session_turns_session ON session_turns(session_id);
`);
// Lesson mode: a card's teaching instructions, pinned to the session (src/optimus.js).
try { db.exec("ALTER TABLE sessions ADD COLUMN lesson TEXT"); } catch {}
// The card's task id, kept after the lesson stops, so "continue the lesson" / "next lesson" knows where he was.
try { db.exec("ALTER TABLE sessions ADD COLUMN lesson_card INTEGER"); } catch {}

// Where the lesson began (the session's turn count then), so a lesson's own length can be measured.
try { db.exec("ALTER TABLE sessions ADD COLUMN lesson_turn INTEGER"); } catch {}

export function setLesson(sessionId, text, cardId) {
  db.prepare("UPDATE sessions SET lesson = ? WHERE id = ?").run(text, sessionId);
  if (cardId) db.prepare("UPDATE sessions SET lesson_card = ?, lesson_turn = turns WHERE id = ?").run(cardId, sessionId);
}
/** The open lesson's card id and how many of his messages it has had so far, or null when no lesson is on. */
export function lessonProgress(sessionId) {
  const s = db.prepare("SELECT lesson, lesson_card, lesson_turn, id FROM sessions WHERE id = ?").get(sessionId);
  if (!s?.lesson || !s.lesson_card) return null;
  const answers = db.prepare("SELECT COUNT(*) AS n FROM (SELECT role FROM session_turns WHERE session_id = ? ORDER BY id LIMIT -1 OFFSET ?) WHERE role = 'user'")
    .get(sessionId, s.lesson_turn || 0).n;
  return { card: s.lesson_card, answers };
}
/** The card of the most recent lesson in any session, or null. */
export function lastLessonCard() {
  return db.prepare("SELECT lesson_card FROM sessions WHERE lesson_card IS NOT NULL ORDER BY id DESC LIMIT 1").get()?.lesson_card ?? null;
}
/** The lesson pinned to the open session (the one the next message will join), or null. */
export function openLesson(now = Date.now()) {
  const s = db.prepare("SELECT lesson, last FROM sessions WHERE closed = 0 ORDER BY id DESC LIMIT 1").get();
  return s && now - Date.parse(s.last) <= IDLE_MS ? s.lesson || null : null;
}
export function getLesson(sessionId) { return db.prepare("SELECT lesson FROM sessions WHERE id = ?").get(sessionId)?.lesson || null; }

/** The last task id fetched in this session (from the tool results stored with its turns), or null. */
export function lastTaskId(sessionId) {
  const rows = db.prepare("SELECT content FROM session_turns WHERE session_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 6").all(sessionId);
  for (const r of rows) {
    const m = [...r.content.matchAll(/get_task: \{"id":(\d+)/g)].pop();
    if (m) return Number(m[1]);
  }
  return null;
}

/** "new session", "start over", "new conversation", "reset the chat", "fresh start". */
export const NEW_SESSION = /\b(new|fresh|another) (session|conversation|chat|topic)\b|\bstart (over|fresh|a new (session|conversation|chat))\b|\b(reset|clear) (the |this |our )?(chat|conversation|session)\b|\bfresh start\b/i;

const local = (iso) => new Date(iso).toLocaleString("en-CA", { timeZone: TZ, hour12: false }).replace(",", "").slice(0, 16);
const clip = (s, n) => (s.length > n ? s.slice(0, n) + " ..." : s);

/** The open session, if its last message is under 15 minutes old. */
function openSession(now = Date.now()) {
  const s = db.prepare("SELECT * FROM sessions WHERE closed = 0 ORDER BY id DESC LIMIT 1").get();
  if (!s) return null;
  if (now - Date.parse(s.last) > IDLE_MS) { db.prepare("UPDATE sessions SET closed = 1 WHERE id = ?").run(s.id); return null; }
  return s;
}

function newSession(now = new Date()) {
  db.prepare("UPDATE sessions SET closed = 1 WHERE closed = 0").run();
  const iso = now.toISOString();
  const day = local(iso).slice(0, 10);
  const r = db.prepare("INSERT INTO sessions(started,last,file) VALUES(?,?,?)").run(iso, iso, "");
  const file = `${day}_${r.lastInsertRowid}.txt`;
  db.prepare("UPDATE sessions SET file = ? WHERE id = ?").run(file, r.lastInsertRowid);
  fs.writeFileSync(path.join(DIR, file), `Optimus conversation ${r.lastInsertRowid}, started ${local(iso)}\n\n`);
  return db.prepare("SELECT * FROM sessions WHERE id = ?").get(r.lastInsertRowid);
}

/**
 * The session for a new message: the open one, or a new one after 15 idle minutes or when he asks.
 * Returns { session, fresh, onlyReset } — onlyReset when the message was just "new session" with nothing else.
 */
export function sessionFor(text, now = new Date()) {
  const asked = NEW_SESSION.test(text);
  const cur = asked ? null : openSession(now.getTime());
  const session = cur || newSession(now);
  const rest = text.replace(NEW_SESSION, "").replace(/\b(optimus|please|let's|lets|a|and|ok(ay)?|hey)\b/gi, "").replace(/[^a-z0-9]+/gi, " ").trim();
  return { session, fresh: !cur, onlyReset: asked && rest.split(" ").filter(Boolean).length < 2 };
}

/**
 * The whole session so far, oldest first, as chat messages for the model. Past maxChars the oldest turns are
 * dropped and a note says so (read_conversation has the full text).
 */
export function sessionHistory(sessionId, maxChars = MAX_HISTORY_CHARS) {
  const all = db.prepare("SELECT role, content FROM session_turns WHERE session_id = ? ORDER BY id").all(sessionId)
    .map((t) => ({ role: t.role, content: clip(t.content, 4000) }));
  let used = 0, from = all.length;
  while (from > 0 && used + all[from - 1].content.length <= maxChars) used += all[--from].content.length;
  if (from < all.length && all[from].role === "assistant") from++; // start on his message
  const kept = all.slice(from);
  if (from > 0) kept.unshift({ role: "user", content: `(The first ${from} messages of this conversation are cut for length. read_conversation with id ${sessionId} has them.)` },
    { role: "assistant", content: "Understood." });
  return kept;
}

/** Appends one turn to the session's text file and to SQLite. role: user | assistant. */
export function addTurn(sessionId, role, content, now = new Date()) {
  const iso = now.toISOString();
  const s = db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId);
  if (!s) return;
  db.prepare("INSERT INTO session_turns(session_id,role,content,at) VALUES(?,?,?,?)").run(sessionId, role, content, iso);
  db.prepare("UPDATE sessions SET last = ?, turns = turns + 1, title = COALESCE(title, ?) WHERE id = ?")
    .run(iso, role === "user" ? clip(content, 80) : null, sessionId);
  fs.appendFileSync(path.join(DIR, s.file), `[${local(iso).slice(11)}] ${role === "user" ? "Saketh" : "Optimus"}: ${content}\n\n`);
}

// ------------------------------------------------------------------ retrieval
export function listSessions({ days = 7, limit = 15 } = {}) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  return db.prepare("SELECT id, started, last, title, turns FROM sessions WHERE last >= ? AND turns > 0 ORDER BY id DESC LIMIT ?").all(since, limit)
    .map((s) => ({ id: s.id, started: local(s.started), ended: local(s.last), turns: s.turns, about: s.title }));
}

export function searchSessions(query, limit = 8) {
  const words = String(query).toLowerCase().split(/\s+/).filter((w) => w.length > 2).slice(0, 6);
  if (!words.length) return [];
  const where = words.map(() => "LOWER(t.content) LIKE ?").join(" OR ");
  const rows = db.prepare(`SELECT t.session_id, t.role, t.content, t.at, s.title FROM session_turns t JOIN sessions s ON s.id = t.session_id
    WHERE ${where} ORDER BY t.id DESC LIMIT 200`).all(...words.map((w) => `%${w}%`));
  const best = new Map();
  for (const r of rows) {
    const score = words.filter((w) => r.content.toLowerCase().includes(w)).length;
    const cur = best.get(r.session_id);
    if (!cur || score > cur.score) best.set(r.session_id, { score, session: r.session_id, when: local(r.at), about: r.title, line: `${r.role === "user" ? "Saketh" : "Optimus"}: ${clip(r.content, 200)}` });
  }
  return [...best.values()].sort((a, b) => b.score - a.score || b.session - a.session).slice(0, limit).map(({ score, ...x }) => x);
}

export function readSession(id, maxChars = 5000) {
  const s = db.prepare("SELECT * FROM sessions WHERE id = ?").get(id);
  if (!s) throw new Error(`No conversation ${id}.`);
  let text = "";
  try { text = fs.readFileSync(path.join(DIR, s.file), "utf8"); } catch { throw new Error(`The file for conversation ${id} is missing.`); }
  return text.length > maxChars ? "... (start cut)\n" + text.slice(-maxChars) : text;
}

// ------------------------------------------------------------------ tools
const TOOLS = [
  {
    name: "list_conversations", group: "memory",
    description: "List his past conversations with Optimus (id, when, what it was about). Use when he asks what you talked about.",
    examples: ["what did we talk about yesterday", "list our conversations", "what were we discussing this morning"],
    params: { days: z.number().int().min(1).max(365).optional().describe("How far back, default 7") },
    run: (a) => listSessions({ days: a.days || 7 }),
  },
  {
    name: "search_conversations", group: "memory",
    description: "Search everything said in past conversations for words. Returns matching conversations with the line that matched; then read_conversation for the whole one.",
    examples: ["what did I ask you about Japanese before", "when did we talk about my resume", "find the conversation about the deadlift"],
    params: { query: z.string() },
    run: (a) => searchSessions(a.query),
  },
  {
    name: "read_conversation", group: "memory",
    description: "Read one past conversation in full by its id (from list_conversations or search_conversations).",
    examples: ["read that conversation", "what exactly did we say then"],
    params: { id: z.number().int() },
    run: (a) => readSession(a.id),
  },
];

export function loadSessionTools(box = toolbox) {
  for (const t of TOOLS) box.add(t);
}
