// Optimus on the local model: Qwen3 4B (32k context) through Ollama's /api/chat with native tool calls.
// Each message gets the core tools, the best search matches for the message (plus the tools they need first),
// and find_tool for anything else. Tools found during the turn join the list for the following rounds.
import { OLLAMA_URL } from "./toolbox.js";
import { offerable } from "./phone.js";

export const QWEN_MODEL = process.env.OPTIMUS_MODEL || "qwen3.5-4b-32k";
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

/** One JSON answer from the model (Ollama format: "json"), for small extraction jobs it does reliably. */
export async function extractJson(messages, signal) {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: QWEN_MODEL, messages, stream: false, think: false, keep_alive: -1, format: "json", options: { temperature: 0, num_predict: 2500 } }),
    signal,
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}`);
  return JSON.parse((await res.json()).message?.content || "{}");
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
  return t.replace(/<think>[\s\S]*$/g, "").replace(/<tool_call>[\s\S]*?<\/tool_call>/g, "").replace(/\[Tool results this turn[\s\S]*$/i, "").trim();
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

// A reply that says something was done ("Task saved", "Alarm set") when no tool succeeded this turn.
const CLAIM = /\bi('ve| have| just)?\s+(\w+\s)?(saved|created|added|logged|sent|marked|completed|scheduled|deleted|removed|booked|opened|started|set|closed|paused|stopped|turned)\b|^\s*(saved|added|created|logged|done|set|sent|opened|closed|playing|paused|closing|opening|calling|scheduled|booked)\b|\b(is|are|was|were|has been|have been) (now )?(saved|created|added|set|logged|sent|scheduled|booked|opened|closed|playing|paused|stopped|completed|marked)\b/i;
// "I will get its details for you": a promise instead of the tool call.
const PROMISE = /\bi('ll| will| am going to| can now)\s+(get|fetch|look|check|save|set|find|open|add|create|send|call|play|search|read)\b|^\s*(fetching|getting|looking up|checking|searching|retrieving|pulling up|loading|finding)\b/i;
const wordSet = (t) => new Set(String(t).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 2));
export function similar(a, b) {
  const x = wordSet(a), y = wordSet(b);
  if (!x.size || !y.size) return 0;
  return [...x].filter((w) => y.has(w)).length / Math.max(x.size, y.size);
}

/** Why a final reply needs one more try, or null. Small models copy their last answer and claim actions they never took. */
export function checkReply(reply, ctx, history) {
  const did = (ctx.calls || []).some((c) => c.ok && c.name !== "find_tool");
  // Compare with the spoken part only, not the tool results stored after it.
  const last = ([...history].reverse().find((m) => m.role === "assistant")?.content || "").split("[Tool results this turn")[0];
  if (!did && last && similar(reply, last) >= 0.8) {
    return "You repeated your previous answer word for word. He asked something new. Do what his last message asks now: call the right tool (get_task, take_note, find_tool...) or answer it directly. If you cannot, say so plainly.";
  }
  if (!did && PROMISE.test(reply)) {
    return "You said you will do it, but you called no tool. Call the tool now in this turn, then answer with the result.";
  }
  if (!did && CLAIM.test(reply)) {
    return "You called no tool this turn, so nothing was saved, set, created or sent. If he asked you to do something, call the tool now. If you were only repeating an earlier fact, say it again without claiming a new action.";
  }
  return null;
}

// Tools offered earlier in a session stay offered, in the same order (sticky). The tool list sits at the start of
// the prompt, and Qwen 3.5 can only reuse its processed prompt when the start is unchanged: a different list per
// message made every turn re-read the whole prompt (about 25 s for 9,000 tokens, measured 2026-12-03).
const MAX_STICKY = Number(process.env.TOOL_STICKY_MAX || 12);

export async function runQwen({ system, history = [], prompt, query, box, ctx, signal, core, voice = false, preCalls = [], allowRepeat = false, sticky = [], search = true }) {
  if (!OLLAMA_URL) throw new Error("OLLAMA_URL is not set.");
  const active = new Map();
  const add = (name) => {
    const e = box.get(name);
    if (!e || active.has(name) || !offerable(e, ctx)) return;
    active.set(name, e);
    for (const n of e.needs) add(n);
  };
  (core || box.list().filter((e) => e.core).map((e) => e.name)).forEach(add);
  const coreCount = active.size;
  // In a lesson (search false) his answers are not requests: no new tools, the list stays as it is.
  const hits = search ? (await box.search(query, TOP_K)).map((h) => h.entry.name) : [];
  // Over the limit, the oldest sticky tools go first (the list changes this once, then is stable again).
  const fresh = hits.filter((n) => !active.has(n) && !sticky.includes(n)).length;
  const keep = sticky.filter((n) => !active.has(n));
  while (keep.length && keep.length + fresh > MAX_STICKY) { const i = keep.findIndex((n) => !hits.includes(n)); if (i < 0) break; keep.splice(i, 1); }
  keep.forEach(add);
  hits.forEach(add);
  ctx.coreCount = coreCount;
  ctx.activeTools = () => [...active.keys()].slice(coreCount);
  ctx.offered = [...active.keys()];
  ctx.calls = [];
  ctx.toolNotes = [];
  let nudged = false;

  // Qwen3's soft switch: /no_think keeps it from reasoning out loud (seconds instead of a minute per reply).
  // Earlier turns of this session (src/sessions.js) as real chat, then this message with today's context.
  const messages = [{ role: "system", content: system }, ...history, { role: "user", content: THINK ? prompt : `${prompt}\n/no_think` }];
  // Calls the server already knows are needed (e.g. get_task for "get task JA card 00"): run them first and hand
  // the model their results, so it only has to answer. A small model often says "Fetching..." and stops.
  for (const pc of preCalls) {
    add(pc.name);
    const r = await box.call(pc.name, pc.args, ctx);
    ctx.calls.push({ name: pc.name, ok: r.ok, args: JSON.stringify(pc.args).slice(0, 80) });
    ctx.toolNotes.push(`${pc.name}${r.ok ? "" : " FAILED"}: ${String(r.text).slice(0, 1500)}`);
    messages.push({ role: "assistant", content: "", tool_calls: [{ function: { name: pc.name, arguments: pc.args } }] });
    messages.push({ role: "tool", tool_name: pc.name, content: r.ok ? r.text : failureContent(pc.name, r.text) });
  }
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const tools = [FIND_TOOL, ...[...active.values()].map((e) => box.ollamaTool(e))];
    // Voice replies are short; tool calls fit well under this too.
    // With thinking on, the reasoning counts toward this limit too, so it is much higher.
    const out = await chat(messages, tools, signal, THINK ? 3000 : voice ? 400 : 1500);
    if (out.message?.thinking) ctx.thoughtTokens = (ctx.thoughtTokens || 0) + Math.round(out.message.thinking.length / 4);
    const msg = out.message || {};
    ctx.promptTokens = Math.max(ctx.promptTokens || 0, out.prompt_eval_count || 0);
    // Seconds spent reading the prompt and writing, per turn: a high reading time means the prompt was not reused.
    ctx.promptMs = (ctx.promptMs || 0) + Math.round((out.prompt_eval_duration || 0) / 1e6);
    ctx.genMs = (ctx.genMs || 0) + Math.round((out.eval_duration || 0) / 1e6);
    const calls = msg.tool_calls?.length ? msg.tool_calls : textToolCalls(msg.content);
    messages.push({ role: "assistant", content: msg.content || "", ...(calls.length ? { tool_calls: calls } : {}) });
    if (!calls.length) {
      const reply = finalText(msg.content);
      if (!reply) throw new Error("empty reply");
      const why = checkReply(reply, ctx, history);
      // Still wrong after the retry: give up on the local model for this turn (Claude takes it if nothing was written).
      if (why && nudged) {
        // In a lesson, asking him again ("Say it again") is a real answer when he hasn't tried yet.
        if (allowRepeat && why.startsWith("You repeated")) return reply;
        throw new Error(`unreliable reply after retry (${why.slice(0, 50)})`);
      }
      if (why && round < MAX_ROUNDS - 1) {
        // One retry with the reason; the second answer stands.
        nudged = true;
        ctx.nudged = why.slice(0, 40);
        add("take_note");
        messages.push({ role: "user", content: `(Automatic check, not from Saketh. Do not mention this check or tools in your reply; just do it and answer him.) ${why}` });
        continue;
      }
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
        ctx.calls.push({ name, ok: r.ok, args: JSON.stringify(args).slice(0, 80) });
        // Kept with this turn in the session, so follow ups ("save it", "the card it mentions") have the facts.
        ctx.toolNotes.push(`${name}${r.ok ? "" : " FAILED"}: ${String(r.text).slice(0, 1500)}`);
      }
      messages.push({ role: "tool", tool_name: name, content });
    }
  }
  throw new Error(`no answer after ${MAX_ROUNDS} tool rounds`);
}
