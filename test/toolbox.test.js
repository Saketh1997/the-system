// node --test test/  (Node 22.13+). A fake Ollama (embeddings + scripted chat) stands in for the GPU server.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

// Fake embeddings: hashed bag of words (so shared words = similar vectors). Fake chat: replies from a script.
const script = [];
const seen = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const j = JSON.parse(body || "{}");
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/embed") {
      const vec = (t) => {
        const v = new Array(256).fill(0);
        for (const w of t.replace(/^search_(query|document): /, "").toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length > 2)) {
          let h = 0;
          for (const ch of w.slice(0, 5)) h = (h * 31 + ch.charCodeAt(0)) % 256;
          v[h] += 1;
        }
        return v;
      };
      return res.end(JSON.stringify({ embeddings: j.input.map(vec) }));
    }
    if (req.url === "/api/chat") {
      seen.push(j);
      const next = script.shift() || { content: "(script empty)" };
      return res.end(JSON.stringify({ message: { role: "assistant", content: next.content || "", tool_calls: next.tool_calls }, prompt_eval_count: 100 }));
    }
    res.statusCode = 404;
    res.end("{}");
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
test.after(() => server.close());

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toolbox-test-"));
process.env.DATA_DIR = dir;
process.env.SKILLS_FILE = path.resolve("config/skills.json");
process.env.OLLAMA_URL = `http://127.0.0.1:${server.address().port}`;
const { toolbox, cleanArgs, mcpRoute } = await import("../src/toolbox.js");
await import("../src/tools.js");
const { runQwen, textToolCalls } = await import("../src/qwen.js");
const store = await import("../src/db.js");
const { parseDuckDuckGo, isPrivateIp, htmlToText } = await import("../src/web.js");
const { localToIso } = await import("../src/quests.js");

const call = (name, args) => ({ function: { name, arguments: args } });

test("cleanArgs drops empties and fixes string numbers and booleans", () => {
  const schema = { properties: { kcal: { type: "number" }, n: { type: "integer" }, ok: { type: "boolean" }, name: { type: "string" } } };
  assert.deepEqual(cleanArgs({ kcal: "250", n: "3", ok: "true", name: "egg", date: "", x: null }, schema), { kcal: 250, n: 3, ok: true, name: "egg" });
});

test("search finds the right tool from everyday phrasing", async () => {
  const top = async (q) => (await toolbox.search(q, 3)).map((h) => h.entry.name);
  assert.ok((await top("had 3 eggs and toast for breakfast")).includes("log_food"));
  assert.ok((await top("remind me to call mom tomorrow at 6")).includes("create_task"));
  assert.ok((await top("remember that my gym locker is 42")).includes("remember"));
  assert.ok((await top("search the web for the weather in Boston")).includes("web_search"));
  assert.ok((await top("build me a tool that converts units")).includes("ask_claude"));
});

test("call validates arguments and counts writes", async () => {
  const ctx = { date: "2026-12-01", logs: [], writes: 0 };
  const bad = await toolbox.call("log_food", { name: "egg" }, ctx);
  assert.equal(bad.ok, false);
  assert.match(bad.text, /kcal/);
  const good = await toolbox.call("log_food", { name: "egg", kcal: "78", protein_g: 6 }, ctx);
  assert.equal(good.ok, true);
  assert.equal(ctx.writes, 1);
  assert.equal(store.getDay("2026-12-01").foods.length, 1);
  const missing = await toolbox.call("no_such_tool", {}, ctx);
  assert.match(missing.text, /find_tool/);
});

test("qwen loop: tool call, then the answer", async () => {
  seen.length = 0;
  script.push({ tool_calls: [call("log_food", { name: "protein shake", kcal: 160, protein_g: 30 })] });
  script.push({ content: "<think>x</think>Logged the shake. 160 kcal." });
  const ctx = { date: "2026-12-02", logs: [], writes: 0 };
  const reply = await runQwen({ system: "s", prompt: "p", query: "drank a protein shake", box: toolbox, ctx });
  assert.equal(reply, "Logged the shake. 160 kcal.");
  assert.equal(ctx.writes, 1);
  assert.equal(store.getDay("2026-12-02").foods[0].name, "protein shake");
  // First request: find_tool + core tools + search matches, not the whole registry.
  const names = seen[0].tools.map((t) => t.function.name);
  assert.ok(names.includes("find_tool") && names.includes("log_food") && names.includes("ask_claude"));
  assert.ok(names.length < toolbox.list().length);
  assert.equal(seen[1].messages.at(-1).role, "tool");
});

test("qwen loop: find_tool makes new tools available", async () => {
  seen.length = 0;
  script.push({ tool_calls: [call("find_tool", { query: "save a fact to long-term memory" })] });
  script.push({ tool_calls: [call("remember", { text: "Gym locker is 42" })] });
  script.push({ content: "Saved." });
  const ctx = { date: "2026-12-02", logs: [], writes: 0 };
  assert.equal(await runQwen({ system: "s", prompt: "p", query: "xyzzy", box: toolbox, ctx, core: [] }), "Saved.");
  assert.ok(seen[1].tools.some((t) => t.function.name === "remember"));
  assert.deepEqual(ctx.calls.map((c) => c.name), ["find_tool", "remember"]);
  const found = await toolbox.call("recall", { query: "gym locker" }, ctx);
  assert.match(found.text, /locker is 42/);
});

test("the tool list stays the same across a session's turns (so the model reuses its processed prompt)", async () => {
  const names = (req) => req.tools.map((t) => t.function.name);
  seen.length = 0;
  script.push({ content: "First." });
  const c1 = { date: "2026-12-02", logs: [], writes: 0 };
  await runQwen({ system: "s", prompt: "p", query: "log what I ate for lunch", box: toolbox, ctx: c1 });
  const first = names(seen[0]);
  // A different topic next: its tools are added at the end, the earlier ones keep their place.
  script.push({ content: "Second." });
  const c2 = { date: "2026-12-02", logs: [], writes: 0 };
  await runQwen({ system: "s", prompt: "p", query: "save a fact to long-term memory", box: toolbox, ctx: c2, sticky: c1.activeTools() });
  const second = names(seen[1]);
  assert.deepEqual(second.slice(0, first.length), first);
  // Same topic again: exactly the same list.
  script.push({ content: "Third." });
  const c3 = { date: "2026-12-02", logs: [], writes: 0 };
  await runQwen({ system: "s", prompt: "p", query: "log what I ate for lunch", box: toolbox, ctx: c3, sticky: c2.activeTools() });
  assert.deepEqual(names(seen[2]), second);
  // In a lesson (search off) nothing new is added.
  script.push({ content: "Fourth." });
  const c4 = { date: "2026-12-02", logs: [], writes: 0 };
  await runQwen({ system: "s", prompt: "p", query: "set an alarm and play music on youtube", box: toolbox, ctx: c4, sticky: c3.activeTools(), search: false });
  assert.deepEqual(names(seen[3]), second);
});

test("tool calls written as text are understood", () => {
  assert.deepEqual(textToolCalls('ok <tool_call>{"name":"get_status","arguments":{}}</tool_call>'), [call("get_status", {})]);
});

test("MCP: initialize, list, find_tool, call_tool", async () => {
  const route = mcpRoute(toolbox, () => ({ date: "2026-12-03", logs: [], writes: 0 }));
  const send = async (body) => {
    let status = 200, out;
    await route({ body }, { status(s) { status = s; return this; }, json(j) { out = j; }, end() {} });
    return { status, out };
  };
  const init = await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(init.out.result.protocolVersion, "2025-06-18");
  assert.equal((await send({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const list = await send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(list.out.result.tools.map((t) => t.name), ["find_tool", "call_tool"]);
  const found = await send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "find_tool", arguments: { query: "log lifting sets bench" } } });
  const tools = JSON.parse(found.out.result.content[0].text).tools;
  assert.ok(tools.some((t) => t.name === "log_sets" && t.parameters.properties.reps));
  const ran = await send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "call_tool", arguments: { name: "log_sets", arguments: { exercise: "bench", reps: 8, weight_lb: 135, count: 3 } } } });
  assert.match(ran.out.result.content[0].text, /3 set/);
});

test("web helpers: DuckDuckGo parsing, private addresses, page text", () => {
  const html = `<div class="result results_links"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=x">Example &amp; Co</a><a class="result__snippet" href="#">A <b>snippet</b></a></div>`;
  assert.deepEqual(parseDuckDuckGo(html), [{ title: "Example & Co", url: "https://example.com/a", snippet: "A snippet" }]);
  for (const ip of ["10.42.1.1", "127.0.0.1", "192.168.1.5", "100.106.106.104", "169.254.1.1", "::1", "fd00::1", "::ffff:10.0.0.1"]) assert.ok(isPrivateIp(ip), ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700::1111"]) assert.ok(!isPrivateIp(ip), ip);
  const t = htmlToText("<html><title>T</title><script>x()</script><p>Hello</p><p>World</p></html>");
  assert.equal(t.title, "T");
  assert.equal(t.text, "Hello\nWorld");
});

test("local times become UTC across daylight saving", () => {
  process.env.TZ = "America/New_York";
  assert.equal(localToIso("2026-07-01T09:00"), "2026-07-01T13:00:00.000Z");
  assert.equal(localToIso("2026-12-02T18:00"), "2026-12-02T23:00:00.000Z");
  assert.equal(localToIso("2026-12-02", "23:59"), "2026-12-03T04:59:00.000Z");
  assert.equal(localToIso("2026-12-02T18:00:00Z"), "2026-12-02T18:00:00.000Z");
});
