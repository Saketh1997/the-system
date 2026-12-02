// Long-term notes for the assistant: remember, recall (by meaning when Ollama is up, else by words), forget.
import { db } from "./db.js";
import { embed, cosine, keywordScore, OLLAMA_URL } from "./toolbox.js";

db.exec(`CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  vec TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now'))
)`);

async function vector(text, kind) {
  if (!OLLAMA_URL) return null;
  try { return (await embed([text], kind))[0]; } catch { return null; }
}

export async function remember(text) {
  const v = await vector(text, "document");
  const r = db.prepare("INSERT INTO memories(text, vec) VALUES(?, ?)").run(text, v ? JSON.stringify(v) : null);
  return { id: Number(r.lastInsertRowid), saved: text };
}

export async function recall(query, limit = 5) {
  const rows = db.prepare("SELECT id, text, vec, created FROM memories ORDER BY id DESC LIMIT 2000").all();
  if (!rows.length) return [];
  const q = query ? await vector(query, "query") : null;
  return rows
    .map((r) => ({ r, score: query ? (q && r.vec ? cosine(q, JSON.parse(r.vec)) : 0) + 0.3 * keywordScore(query, r.text) : 0 }))
    .filter((x) => !query || x.score > (q ? 0.4 : 0))
    .sort((a, b) => b.score - a.score || b.r.id - a.r.id)
    .slice(0, limit)
    .map((x) => ({ id: x.r.id, text: x.r.text, saved: x.r.created.slice(0, 10) }));
}

export function forget(id) {
  return db.prepare("DELETE FROM memories WHERE id=?").run(id).changes > 0;
}
