// Optimus on the local model: Qwen3 4B (32k context) through Ollama's /api/chat with native tool calls.
// Each message gets the core tools, the best search matches for the message (plus the tools they need first),
// and find_tool for anything else. Tools found during the turn join the list for the following rounds.
import { OLLAMA_URL } from "./toolbox.js";
import { offerable } from "./phone.js";

export const QWEN_MODEL = process.env.OPTIMUS_MODEL || "qwen3-4b-instruct-32k";
const MAX_ROUNDS = Number(process.env.OPTIMUS_MAX_ROUNDS || 8);
const TOP_K = Number(process.env.TOOL_TOP_K || 4);
const THINK = process.env.OPTIMUS_THINK === "1";

const FIND_TOOL = {
  type: "function",
  function: {
    name: "find_tool",
    description: "Find more tools when none of yours fits. Describe the task in plain words. The matching tools become available; then call one.",
    parameters: { type: "object", properties: { query: { type: "string", description: "What you need to do" } }, required: ["query"] },
  },
};

async function chat(messages, tools, signal, numPredict = 1500) {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: QWEN_MODEL, messages, tools, stream: false, think: THINK, keep_alive: -1,
      options: { temperature: 0.3, num_predict: numPredict },
    }),
    signal,
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/** Tool calls the model wrote as text instead of structured calls (happens now and then with small models). */
export function textToolCalls(content) {
  const calls = [];
  for (const m of String(content || "").matchAll(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g)) {
    try {
      const j = JSON.parse(m[1]);
      if (j.name) calls.push({ function: { name: j.name, arguments: j.arguments || {} } });
    } catch {}
  }
  return calls;
}

// Reasoning sometimes arrives as plain text ending in </think> (no opening tag): keep only what follows it.
export const finalText = (s) => {
  let t = String(s || "");
  if (t.includes("</think>")) t = t.slice(t.lastIndexOf("</think>") + 8);
  return t.replace(/<think>[\s\S]*$/g, "").replace(/<tool_call>[\s\S]*?<\/tool_call>/g, "").trim();
};

/**
 * One Optimus turn. Returns the reply text; throws when the model is unreachable or never answers.
 * ctx.offered and ctx.calls record what happened, for the logs.
 */
/** A failed tool's result, worded so a small model cannot mistake it for an empty result. */
export function failureContent(name, text) {
  return JSON.stringify({
    ERROR: `${name} FAILED. This is an error, not an empty result.`,
    detail: String(text || "").slice(0, 400),
    tell_saketh: "Say this tool failed and, in a few words, why. Do not say nothing was found.",
  });
}

export async function runQwen({ system, history = [], prompt, query, box, ctx, signal, core, voice = false }) {
  if (!OLLAMA_URL) throw new Error("OLLAMA_URL is not set.");
  const active = new Map();
  const add = (name) => {
    const e = box.get(name);
    if (!e || active.has(name) || !offerable(e, ctx)) return;
    active.set(name, e);
    for (const n of e.needs) add(n);
  };
  (core || box.list().filter((e) => e.core).map((e) => e.name)).forEach(add);
  for (const h of await box.search(query, TOP_K)) add(h.entry.name);
  ctx.offered = [...active.keys()];
  ctx.calls = [];

  // Qwen3's soft switch: /no_think keeps it from reasoning out loud (seconds instead of a minute per reply).
  // Earlier turns of this session (src/sessions.js) as real chat, then this message with today's context.
  const messages = [{ role: "system", content: system }, ...history, { role: "user", content: THINK ? prompt : `${prompt}\n/no_think` }];
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const tools = [FIND_TOOL, ...[...active.values()].map((e) => box.ollamaTool(e))];
    // Voice replies are short; tool calls fit well under this too.
    const out = await chat(messages, tools, signal, voice ? 400 : 1500);
    const msg = out.message || {};
    ctx.promptTokens = Math.max(ctx.promptTokens || 0, out.prompt_eval_count || 0);
    const calls = msg.tool_calls?.length ? msg.tool_calls : textToolCalls(msg.content);
    messages.push({ role: "assistant", content: msg.content || "", ...(calls.length ? { tool_calls: calls } : {}) });
    if (!calls.length) {
      const reply = finalText(msg.content);
      if (!reply) throw new Error("empty reply");
      return reply;
    }
    for (const c of calls) {
      const name = c.function?.name || "";
      let args = c.function?.arguments ?? {};
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = {}; } }
      let content;
      if (name === "find_tool") {
        const hits = await box.search(String(args.query || ""), 3, { exclude: [...active.keys()] });
        hits.forEach((h) => add(h.entry.name));
        const usable = hits.filter((h) => active.has(h.entry.name));
        content = JSON.stringify({ now_available: usable.map((h) => ({ name: h.entry.name, description: h.entry.description })), next: "Call the best one directly." });
        ctx.calls.push({ name, query: args.query, found: usable.map((h) => h.entry.name) });
      } else {
        const r = box.has(name) && !offerable(box.get(name), ctx)
          ? { ok: false, text: `${name} only works when Saketh talks from the phone app.` }
          : await box.call(name, args, ctx);
        if (box.has(name)) add(name);
        content = r.ok ? r.text : failureContent(name, r.text);
        ctx.calls.push({ name, ok: r.ok });
      }
      messages.push({ role: "tool", tool_name: name, content });
    }
  }
  throw new Error(`no answer after ${MAX_ROUNDS} tool rounds`);
}
