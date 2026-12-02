// Paper Desk tools in the toolbox: reads the Paper Desk MCP server's tool list and registers every tool, calling it
// over MCP (Streamable HTTP, JSON or SSE replies). Auth: the server's cluster-only login (PAPERDESK_MCP_TOKEN is its
// INTERNAL_TOKEN). Only PDF upload is skipped: it sends files as base64 chunks, which a voice assistant can't produce.
// get_page returns a picture of the page; the local model gets the page's text details, not the image.
const URL_ = process.env.PAPERDESK_MCP_URL || "";
const TOKEN = process.env.PAPERDESK_MCP_TOKEN || "";
const SKIP = new RegExp(process.env.PAPERDESK_SKIP || "^upload_pdf_");

// Clearer names next to The System's own tools, and phrases people actually say.
const RENAME = { status: "study_status" };
const EXAMPLES = {
  recent_pages: ["what did I write on the tablet today", "pages I worked on this week"],
  status: ["how is my study plan going", "study tracker status", "latest reviews"],
  list_comments: ["what comments did Claude leave on my paper"],
  get_page: ["show me page 3 of my workbook", "open the page I wrote last"],
  add_comment: ["leave a note on that page", "comment on my answer in the workbook"],
  delete_comment: ["remove that comment", "delete the note on page 2"],
  add_page: ["add a page to the workbook", "append a practice page to that paper"],
  list_reading_lists: ["show my reading lists", "what reading lists do I have"],
  get_reading_list: ["what's in my phase 3 reading list", "next paper to read"],
  find_pdf: ["find the attention paper", "is the DDIA book in my library"],
  create_reading_list: ["make a new reading list for transformers"],
  add_to_reading_list: ["add the attention paper to my reading list", "queue this PDF"],
  move_in_reading_list: ["move that paper to the top of the list"],
  remove_from_reading_list: ["take that paper off my reading list"],
  list_libraries: ["what projects are on the tablet", "list my libraries"],
  create_project: ["create a new tablet project for system design"],
};
const NEEDS = {
  add_to_reading_list: ["find_pdf", "list_reading_lists"],
  get_reading_list: ["list_reading_lists"],
  move_in_reading_list: ["get_reading_list"],
  remove_from_reading_list: ["get_reading_list"],
  get_page: ["recent_pages"],
  add_comment: ["recent_pages"],
  delete_comment: ["list_comments"],
  add_page: ["recent_pages"],
};

let session = null; // only when the server hands one out
let ready = false;
let nextId = 1;

async function post(body) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${TOKEN}` };
  if (session) headers["Mcp-Session-Id"] = session;
  const res = await fetch(URL_, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(180000) });
  if (res.headers.get("mcp-session-id")) session = res.headers.get("mcp-session-id");
  if (res.status === 202) return null;
  const text = await res.text();
  if (!res.ok) throw new Error(`Paper Desk MCP ${res.status}: ${text.slice(0, 200)}`);
  const json = (res.headers.get("content-type") || "").includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).pop()
    : text;
  const msg = JSON.parse(json);
  if (msg.error) throw new Error(`Paper Desk MCP: ${msg.error.message}`);
  return msg.result;
}

async function rpc(method, params = {}) {
  if (!ready) await init();
  try {
    return await post({ jsonrpc: "2.0", id: nextId++, method, params });
  } catch (e) {
    if (!/ 40[04]:/.test(e.message) || !session) throw e;
    ready = false; // session expired: start a new one once
    await init();
    return post({ jsonrpc: "2.0", id: nextId++, method, params });
  }
}

async function init() {
  session = null;
  await post({ jsonrpc: "2.0", id: nextId++, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "the-system", version: "1.0.0" } } });
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  ready = true;
}

export async function callPaperDesk(name, args) {
  const r = await rpc("tools/call", { name, arguments: args });
  const text = (r?.content || []).map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
  if (r?.isError) throw new Error(text || "Paper Desk tool failed.");
  return text;
}

/** Registers the Paper Desk tools; retries every minute until the server answers. */
export function loadPaperDesk(box) {
  if (!URL_ || !TOKEN) {
    console.log("[paperdesk] PAPERDESK_MCP_URL or PAPERDESK_MCP_TOKEN missing; Paper Desk tools off.");
    return;
  }
  const attempt = async () => {
    try {
      const { tools } = await rpc("tools/list");
      box.removeGroup("paperdesk");
      let n = 0;
      for (const t of tools) {
        if (SKIP.test(t.name)) continue;
        const name = RENAME[t.name] || t.name;
        box.add({
          name,
          group: "paperdesk",
          description: `Paper Desk (study tablet): ${t.description || t.name}`,
          examples: EXAMPLES[t.name] || [],
          needs: NEEDS[t.name] || [],
          jsonSchema: t.inputSchema || { type: "object", properties: {} },
          write: !t.annotations?.readOnlyHint && /^(create|add|move|remove|delete)_/.test(t.name),
          run: (args) => callPaperDesk(t.name, args),
        });
        n++;
      }
      console.log(`[paperdesk] ${n} tools registered`);
      box.index().catch(() => {});
    } catch (e) {
      console.error(`[paperdesk] ${e.message}; retrying in 60 s`);
      setTimeout(attempt, 60000).unref();
    }
  };
  attempt();
}
