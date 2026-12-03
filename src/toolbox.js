// The toolbox: one registry entry per tool (what it does, how to call it, example phrases, which tools it needs),
// an embedding index over those entries, and search.
//   - Optimus's Qwen loop sends only a few core tools plus the best matches for each message (src/qwen.js).
//   - /api/mcp serves the same registry to any MCP client as two tools: find_tool and call_tool.
// Embeddings: Ollama nomic-embed-text, kept loaded on the GPU next to the chat model (both fit in 6 GB; see warmModels).
// Without Ollama, search falls back to keyword overlap with the descriptions and example phrases.
import crypto from "node:crypto";
import { z } from "zod";
import { db } from "./db.js";

export const OLLAMA_URL = (process.env.OLLAMA_URL || "").replace(/\/+$/, "");
const EMBED_MODEL = process.env.EMBED_MODEL || "nomic-embed-text";
const EMBED_NUM_GPU = Number(process.env.EMBED_NUM_GPU ?? 99); // all layers on the GPU (Ollama's own estimate is too cautious)
const MAX_RESULT_CHARS = Number(process.env.TOOL_RESULT_MAX_CHARS || 6000);

db.exec(`CREATE TABLE IF NOT EXISTS tool_embeddings (name TEXT PRIMARY KEY, hash TEXT NOT NULL, vec TEXT NOT NULL)`);

const unit = (v) => { const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1; return v.map((x) => x / n); };
export const cosine = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

/** Loads the given models into Ollama and keeps them there (keep_alive -1), so no message waits for a cold start.
 *  Run at startup and every few minutes: after an Ollama restart the models come back on their own. */
export async function warmModels(chatModel) {
  if (!OLLAMA_URL) return;
  const ps = await fetch(`${OLLAMA_URL}/api/ps`, { signal: AbortSignal.timeout(10000) }).then((r) => r.json());
  const loaded = new Set((ps.models || []).map((m) => m.name.replace(/:latest$/, "")));
  const strip = (n) => n.replace(/:latest$/, "");
  // Chat model first: it needs the big block of GPU memory.
  if (!loaded.has(strip(chatModel))) {
    await fetch(`${OLLAMA_URL}/api/generate`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: chatModel, keep_alive: -1 }), signal: AbortSignal.timeout(180000) });
    console.log(`[ollama] loaded ${chatModel}`);
  }
  if (!loaded.has(strip(EMBED_MODEL))) {
    await embed(["warm up"], "query");
    console.log(`[ollama] loaded ${EMBED_MODEL}`);
  }
}

/** Unit-length embeddings for texts. kind "query" for a search, "document" for something stored. */
export async function embed(texts, kind = "document") {
  if (!OLLAMA_URL) throw new Error("OLLAMA_URL is not set.");
  const prefix = kind === "query" ? "search_query: " : "search_document: ";
  const res = await fetch(`${OLLAMA_URL}/api/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: EMBED_MODEL, input: texts.map((t) => prefix + t), keep_alive: -1, options: { num_gpu: EMBED_NUM_GPU } }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`Ollama embed ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).embeddings.map(unit);
}

const STOP = new Set("a an and are as at be by can do for from had has have he his how i in is it its me my of on or our so that the this to was we what when where which who will with you your".split(" "));
export const words = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w));

/** Share of the query's words found in the text (a word also matches a longer word it starts). */
export function keywordScore(query, text) {
  const q = words(query);
  if (!q.length) return 0;
  const t = new Set(words(text));
  const hit = (w) => t.has(w) || (w.length > 3 && [...t].some((x) => x.startsWith(w) || (x.length > 3 && w.startsWith(x))));
  return q.filter(hit).length / q.length;
}

/** Undo the usual small-model slips before validation: empty optional fields, numbers and booleans sent as strings. */
export function cleanArgs(args, schema) {
  const out = {};
  const props = schema?.properties || {};
  for (const [k, v] of Object.entries(args && typeof args === "object" ? args : {})) {
    if (v === null || v === "") continue;
    const type = props[k]?.type;
    if ((type === "number" || type === "integer") && typeof v === "string" && v.trim() && !isNaN(Number(v))) out[k] = Number(v);
    else if (type === "boolean" && (v === "true" || v === "false")) out[k] = v === "true";
    else out[k] = v;
  }
  return out;
}

export class Toolbox {
  constructor() {
    this.entries = new Map();
    this.vecs = new Map();
    this.indexing = null;
  }

  /** entry: { name, group, description, examples[], needs[], core, write, params (zod shape) | jsonSchema, run(args, ctx),
   *           intent(userText, args) -> true when his message really asks for this (guards writes a small model
   *           might call by mistake; skipped when there is no user text, e.g. MCP) } */
  add(entry) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(entry.name)) throw new Error(`Bad tool name "${entry.name}".`);
    if (typeof entry.run !== "function") throw new Error(`Tool ${entry.name} has no run().`);
    const zodSchema = entry.params ? z.object(entry.params) : null;
    let schema = entry.jsonSchema || (zodSchema ? z.toJSONSchema(zodSchema) : { type: "object", properties: {} });
    schema = { ...schema };
    delete schema.$schema;
    this.entries.set(entry.name, { examples: [], needs: [], group: "misc", core: false, write: false, ...entry, zodSchema, schema });
    this.vecs.delete(entry.name);
    this.indexing = null;
  }

  removeGroup(group) {
    for (const [n, e] of this.entries) if (e.group === group) { this.entries.delete(n); this.vecs.delete(n); }
  }

  has(name) { return this.entries.has(name); }
  get(name) { return this.entries.get(name); }
  list() { return [...this.entries.values()]; }

  docText(e) {
    return `${e.name.replace(/_/g, " ")}: ${e.description} Examples: ${e.examples.join("; ")}`;
  }

  /** Embeds every entry once (cached in SQLite by a hash of its text). Errors leave search on keywords only. */
  index() {
    if (!this.indexing) {
      this.indexing = (async () => {
        const todo = [];
        for (const e of this.entries.values()) {
          if (this.vecs.has(e.name)) continue;
          const text = this.docText(e);
          const hash = crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
          const row = db.prepare("SELECT hash, vec FROM tool_embeddings WHERE name=?").get(e.name);
          if (row && row.hash === hash) this.vecs.set(e.name, JSON.parse(row.vec));
          else todo.push({ e, text, hash });
        }
        for (let i = 0; i < todo.length; i += 16) {
          const batch = todo.slice(i, i + 16);
          const vecs = await embed(batch.map((b) => b.text), "document");
          batch.forEach((b, j) => {
            this.vecs.set(b.e.name, vecs[j]);
            db.prepare("INSERT INTO tool_embeddings(name,hash,vec) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET hash=excluded.hash, vec=excluded.vec")
              .run(b.e.name, b.hash, JSON.stringify(vecs[j]));
          });
        }
      })().catch((err) => {
        this.indexing = null;
        throw err;
      });
    }
    return this.indexing;
  }

  /** Best k tools for a plain-language need: meaning (embeddings) plus a small keyword boost. */
  async search(query, k = 3, { exclude = [] } = {}) {
    let qv = null;
    if (OLLAMA_URL) {
      try {
        await this.index();
        qv = (await embed([query], "query"))[0];
      } catch (err) {
        console.error(`[toolbox] embeddings unavailable, keyword search only: ${err.message}`);
      }
    }
    const skip = new Set(exclude);
    return this.list()
      .filter((e) => !skip.has(e.name))
      .map((e) => {
        const v = this.vecs.get(e.name);
        const score = (qv && v ? cosine(qv, v) : 0) + 0.25 * keywordScore(query, this.docText(e));
        return { entry: e, score: Math.round(score * 1000) / 1000 };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }

  /** Ollama /api/chat tool format. */
  ollamaTool(e) {
    return { type: "function", function: { name: e.name, description: e.description, parameters: e.schema } };
  }

  /** What find_tool returns about one tool: enough to call it. */
  card(e) {
    return { name: e.name, description: e.description, parameters: e.schema, ...(e.needs.length ? { use_first: e.needs } : {}) };
  }

  /** Runs a tool. Never throws: returns { ok, text } so the model can read and react to errors. */
  async call(name, args, ctx = {}) {
    const e = this.get(name);
    if (!e) return { ok: false, text: `No tool named "${name}". Call find_tool with what you need to do.` };
    let input = cleanArgs(args, e.schema);
    if (e.zodSchema) {
      const p = e.zodSchema.safeParse(input);
      if (!p.success) {
        const why = p.error.issues.map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`).join("; ");
        return { ok: false, text: `Bad arguments for ${name}: ${why}` };
      }
      input = p.data;
    }
    if (e.intent && typeof ctx.userText === "string" && !e.intent(ctx.userText, input)) {
      return { ok: false, text: `${name} refused: his message did not ask for this. Do not call ${name} unless he asks. Answer what he actually said.` };
    }
    try {
      const out = await e.run(input, ctx);
      if (e.write) ctx.writes = (ctx.writes || 0) + 1;
      let text = typeof out === "string" ? out : JSON.stringify(out);
      if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + ` ... (cut at ${MAX_RESULT_CHARS} characters)`;
      return { ok: true, text };
    } catch (err) {
      return { ok: false, text: `${name} failed: ${err?.message || err}` };
    }
  }
}

export const toolbox = new Toolbox();

// ------------------------------------------------------------------ MCP: find_tool + call_tool over Streamable HTTP
// Stateless JSON responses (no sessions, no SSE). Mounted at POST /api/mcp behind the app token.
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export const FIND_TOOL = {
  name: "find_tool",
  description: "Find the right tool for a task. Describe what you need to do in plain words (for example \"log what I ate\" or \"add a PDF to a reading list\"). Returns the best matching tools with their parameters.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "What you need to do, in plain words." },
      limit: { type: "integer", minimum: 1, maximum: 10, description: "How many tools to return, default 3." },
    },
    required: ["query"],
  },
};

const CALL_TOOL = {
  name: "call_tool",
  description: "Run a tool found with find_tool. Pass its exact name and its arguments as an object.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Exact tool name from find_tool." },
      arguments: { type: "object", description: "The tool's arguments.", additionalProperties: true },
    },
    required: ["name"],
  },
};

export function mcpRoute(box, makeCtx) {
  const reply = (id, result) => ({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

  async function handle(m) {
    if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return fail(m?.id, -32600, "Invalid request");
    if (m.id === undefined || m.id === null) return null; // notification
    const p = m.params || {};
    switch (m.method) {
      case "initialize":
        return reply(m.id, {
          protocolVersion: PROTOCOLS.includes(p.protocolVersion) ? p.protocolVersion : PROTOCOLS[1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "the-system-toolbox", version: "1.0.0" },
          instructions: "Call find_tool with what you need to do, then call_tool with the chosen tool's name and arguments.",
        });
      case "ping":
        return reply(m.id, {});
      case "tools/list":
        return reply(m.id, { tools: [FIND_TOOL, CALL_TOOL] });
      case "tools/call": {
        const args = p.arguments || {};
        if (p.name === "find_tool") {
          if (!String(args.query || "").trim()) return reply(m.id, text("query is empty.", true));
          const hits = await box.search(String(args.query), Math.min(Math.max(Number(args.limit) || 3, 1), 10));
          return reply(m.id, text(JSON.stringify({ tools: hits.map((h) => ({ ...box.card(h.entry), score: h.score })) })));
        }
        if (p.name === "call_tool") {
          const r = await box.call(String(args.name || ""), args.arguments || {}, makeCtx());
          return reply(m.id, text(r.text, !r.ok));
        }
        return fail(m.id, -32602, `Unknown tool: ${p.name}`);
      }
      default:
        return fail(m.id, -32601, `Method not found: ${m.method}`);
    }
  }

  return async (req, res) => {
    const batch = Array.isArray(req.body);
    const out = [];
    for (const m of batch ? req.body : [req.body]) {
      let r;
      try { r = await handle(m); } catch (e) { r = fail(m?.id, -32603, e?.message || "Internal error"); }
      if (r) out.push(r);
    }
    if (!out.length) return void res.status(202).end();
    res.json(batch ? out : out[0]);
  };
}
