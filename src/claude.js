// ask_claude: the local assistant's way to hand work to Claude (Claude Agent SDK, on the Claude subscription token).
//   answer: one question, answered in plain text, no tools (waits up to CLAUDE_ANSWER_TIMEOUT_MS).
//   build:  a background job that writes a tool, script or small app into its own folder under BUILDS_DIR.
//           File tools are limited to that folder; no shell unless CLAUDE_BUILD_BASH=1. Nothing it writes is
//           installed or run automatically: Saketh reviews the folder first. The result shows up in Optimus chat.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { db, addMessage } from "./db.js";

const MODEL = process.env.CLAUDE_MODEL || undefined;
const BUILD_MODEL = process.env.CLAUDE_BUILD_MODEL || MODEL;
const BUILDS_DIR = path.resolve(process.env.BUILDS_DIR || path.join(process.env.DATA_DIR || "data", "claude-builds"));
const BUILDS_HOST = process.env.BUILDS_HOST_DIR || BUILDS_DIR; // where Saketh finds the folder (shown in replies)
const ANSWER_TIMEOUT_MS = Number(process.env.CLAUDE_ANSWER_TIMEOUT_MS || 150000);
const BUILD_TIMEOUT_MS = Number(process.env.CLAUDE_BUILD_TIMEOUT_MS || 20 * 60000);
const BUILD_BASH = process.env.CLAUDE_BUILD_BASH === "1";

db.exec(`CREATE TABLE IF NOT EXISTS claude_jobs (
  id TEXT PRIMARY KEY,
  request TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  finished TEXT
)`);
// A restart kills running jobs; mark them so they do not look alive forever.
db.prepare("UPDATE claude_jobs SET status='failed', summary='Stopped by a server restart.', finished=datetime('now') WHERE status IN ('queued','running')").run();

async function runQuery(prompt, options, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let result = null;
  let failure = null;
  try {
    for await (const msg of query({ prompt, options: { ...options, abortController: ac, settingSources: [], persistSession: false } })) {
      if (msg.type === "result") {
        if (msg.subtype === "success") result = msg.result;
        else failure = `Claude stopped: ${msg.subtype}`;
      }
    }
  } catch (e) {
    failure = ac.signal.aborted ? `No answer after ${Math.round(timeoutMs / 1000)} s.` : (e?.message || String(e));
  } finally {
    clearTimeout(timer);
  }
  if (result == null) throw new Error(failure || "Claude gave no result.");
  return result;
}

export async function askClaude(request) {
  const answer = await runQuery(request, {
    model: MODEL,
    tools: [],
    maxTurns: 3,
    systemPrompt: "You help Saketh's local voice assistant, a small model that hands you questions it cannot answer well. Answer the request directly and correctly in plain text, under 250 words, no preamble.",
  }, ANSWER_TIMEOUT_MS);
  return { answer };
}

// ------------------------------------------------------------------ build jobs (one at a time)
let queue = Promise.resolve();

const inside = (dir, p) => {
  if (!p) return true;
  const full = path.resolve(dir, String(p));
  return full === dir || full.startsWith(dir + path.sep);
};

function buildRules(dir) {
  return `
YOU ARE BUILDING FOR SAKETH'S HOME SERVER
- Work only inside ${dir}. Every file you create goes there.
- ${BUILD_BASH ? "You may run commands with Bash, but only inside that folder. Never touch /data or /app." : "You have no shell: write the code and tests, you cannot run them."}
- Prefer Node.js 22 (ES modules, no build step) or Python 3 with few dependencies.
- If the request is a new tool for the assistant, write it as one ES module exporting { name, description, examples, params (JSON Schema), run(args) } so it can be added to The System's toolbox.
- Write README.md: what it does, how to run it, and how to install it.
- Finish with a short summary (under 120 words): what you built, the main files, and the next step for Saketh.`;
}

export function startBuild(request) {
  fs.mkdirSync(BUILDS_DIR, { recursive: true });
  const id = new Date().toISOString().slice(0, 10) + "-" + crypto.randomBytes(3).toString("hex");
  const dir = path.join(BUILDS_DIR, id);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "REQUEST.md"), `# Request\n\n${request}\n`);
  db.prepare("INSERT INTO claude_jobs(id, request, status) VALUES(?, ?, 'queued')").run(id, request);
  queue = queue.then(() => runBuild(id, request, dir)).catch(() => {});
  return { job_id: id, status: "started", folder: path.join(BUILDS_HOST, id), note: "Claude works in the background. The result appears in the chat when it is done." };
}

async function runBuild(id, request, dir) {
  db.prepare("UPDATE claude_jobs SET status='running' WHERE id=?").run(id);
  const fileTools = ["Read", "Write", "Edit", "Glob", "Grep"];
  const pathOf = (input) => input?.file_path ?? input?.path ?? input?.notebook_path;
  let status = "done";
  let summary;
  try {
    summary = await runQuery(request, {
      model: BUILD_MODEL,
      cwd: dir,
      tools: [...fileTools, "WebSearch", "WebFetch", ...(BUILD_BASH ? ["Bash"] : [])],
      allowedTools: ["WebSearch", "WebFetch"],
      // Every file tool call goes through this check: the folder or nothing.
      canUseTool: async (name, input) => {
        if (fileTools.includes(name)) {
          return inside(dir, pathOf(input))
            ? { behavior: "allow", updatedInput: input }
            : { behavior: "deny", message: `Only files inside ${dir} are allowed.` };
        }
        if (name === "Bash" && BUILD_BASH) return { behavior: "allow", updatedInput: input };
        return { behavior: "deny", message: `${name} is not available for builds.` };
      },
      systemPrompt: { type: "preset", preset: "claude_code", append: buildRules(dir) },
      maxTurns: 80,
    }, BUILD_TIMEOUT_MS);
  } catch (e) {
    status = "failed";
    summary = e.message;
  }
  fs.writeFileSync(path.join(dir, "RESULT.md"), `# ${status}\n\n${summary}\n`);
  db.prepare("UPDATE claude_jobs SET status=?, summary=?, finished=datetime('now') WHERE id=?").run(status, summary, id);
  addMessage("assistant", `**Claude build ${id} ${status === "done" ? "finished" : "failed"}**\n\n${summary}\n\nFolder: ${path.join(BUILDS_HOST, id)}`, [`Claude build ${id}`]);
}

export function jobStatus(id) {
  if (!id) return db.prepare("SELECT id, status, substr(request,1,120) AS request, created, finished FROM claude_jobs ORDER BY created DESC LIMIT 5").all();
  const j = db.prepare("SELECT * FROM claude_jobs WHERE id=?").get(id);
  if (!j) throw new Error(`No Claude job ${id}.`);
  return { ...j, summary: j.summary ? j.summary.slice(0, 2000) : null, folder: path.join(BUILDS_HOST, id) };
}
