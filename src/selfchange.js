// Self-change: Saketh asks Optimus by voice to change The System itself; Claude does it, he says yes, it goes live.
//
//   1. change_optimus: the runner on machinegun (scripts/selfchange-runner.py) copies the source into a work folder
//      (/builds/self/work here). Claude edits that copy and runs the tests. Limits: file tools only inside the copy;
//      commands only `node --check`, `node --test`, `npm test`; no web, no kubectl/ssh, nothing outside the copy.
//   2. When Claude is done the job is "ready": Optimus reads him the summary and asks.
//   3. optimus_change ship (after his spoken yes, checked here): the runner backs up the files that change (one
//      backup, the latest), copies the change in, builds the app if needed, deploys. Claude never deploys.
//   4. optimus_change discard / undo (undo also needs his yes).
// The runner answers in /builds/self/host.json. See docs/self-change.md.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { db, addMessage, getMeta, setMeta } from "./db.js";

const BUILDS_DIR = path.resolve(process.env.BUILDS_DIR || path.join(process.env.DATA_DIR || "data", "claude-builds"));
const ROOT = path.join(BUILDS_DIR, "self");
const WORK = path.join(ROOT, "work");
const MODEL = process.env.CLAUDE_SELF_MODEL || process.env.CLAUDE_BUILD_MODEL || process.env.CLAUDE_MODEL || undefined;
const TIMEOUT_MS = Number(process.env.CLAUDE_SELF_TIMEOUT_MS || 30 * 60000);
const CONFIRM_MS = 15 * 60000; // his yes must come within this long after Optimus asked

// Commands Claude may run in the copy. Nothing else: no network tools, no cd, no pipes or redirects.
const SAFE_ARG = String.raw`[\w./*=-]+`;
const ALLOWED_BASH = new RegExp(String.raw`^(node --check ${SAFE_ARG}|node( --disable-warning=ExperimentalWarning)? --test( ${SAFE_ARG})*|npm( run)? test)$`);
const FILE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep"];

const inside = (p) => {
  if (!p) return true;
  const full = path.resolve(WORK, String(p));
  if (!(full === WORK || full.startsWith(WORK + path.sep))) return false;
  return !full.startsWith(path.join(WORK, "node_modules") + path.sep) && full !== path.join(WORK, "node_modules");
};
const pathOf = (input) => input?.file_path ?? input?.path ?? input?.notebook_path;

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const writeJson = (f, o) => { fs.writeFileSync(f + ".tmp", JSON.stringify(o)); fs.renameSync(f + ".tmp", f); };
const host = () => readJson(path.join(ROOT, "host.json"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Asks the runner on machinegun and waits for its answer for that request (phase in `until`). */
async function askRunner(action, id, until, waitMs) {
  fs.mkdirSync(ROOT, { recursive: true });
  writeJson(path.join(ROOT, "request.json"), { action, id, at: new Date().toISOString() });
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    const h = host();
    if (h && h.id === id && h.action === action && (until.includes(h.phase) || h.phase === "failed")) return h;
    await sleep(2000);
  }
  return null;
}

function job() {
  const id = getMeta("self_change_job");
  return id ? db.prepare("SELECT * FROM claude_jobs WHERE id=?").get(id) : null;
}
const setStatus = (id, status, summary) =>
  db.prepare("UPDATE claude_jobs SET status=?, summary=COALESCE(?, summary), finished=CASE WHEN ? IN ('ready','failed','nochange','shipped','discarded','undone') THEN datetime('now') ELSE finished END WHERE id=?")
    .run(status, summary ?? null, status, id);

function rules() {
  return `
YOU ARE CHANGING "THE SYSTEM" ITSELF: Saketh's life tracker server (Node 22, ES modules, src/), its web app (public/),
its Android app (android-app/, Kotlin + Compose) and Optimus, his voice assistant (src/optimus.js and its tools).
Saketh asked for this change by voice through Optimus.
- You work in a COPY at ${WORK}. Change only what the request needs; keep the code style of the files you touch.
- Read README.md and docs/ first when you need the layout. The phone app code is android-app/app/src/main/java/.
- Commands: you may ONLY run \`node --check <file>\`, \`node --test <files>\` or \`npm test\` (cwd is the copy).
  No other command works. You cannot build the Android app: write Kotlin carefully, it is compiled when he ships.
- Do not change versions (versionCode, versionName, $Version): the shipping step bumps them.
- Run \`npm test\` after server changes and fix what you broke. Add a test in test/ when it is cheap.
- Never touch secrets or credentials (none are in the copy).
- Nothing goes live from here: Saketh hears your summary and says yes first.
- FINISH with: first line a spoken summary for him, under 40 words, no markdown, saying what will change;
  then a blank line; then the list of files you changed and whether the tests pass.`;
}

async function runClaude(id, request) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  let result = null, failure = null;
  try {
    for await (const msg of query({
      prompt: request,
      options: {
        model: MODEL, cwd: WORK, abortController: ac, settingSources: [], persistSession: false, maxTurns: 120,
        tools: [...FILE_TOOLS, "Bash"],
        allowedTools: [],
        canUseTool: async (name, input) => {
          if (FILE_TOOLS.includes(name)) {
            return inside(pathOf(input)) ? { behavior: "allow", updatedInput: input }
              : { behavior: "deny", message: `Only files inside ${WORK} (not node_modules) are allowed.` };
          }
          if (name === "Bash") {
            const cmd = String(input?.command || "").trim();
            return ALLOWED_BASH.test(cmd) ? { behavior: "allow", updatedInput: { ...input, command: cmd } }
              : { behavior: "deny", message: "Only `node --check <file>`, `node --test <files>` and `npm test` can run here." };
          }
          return { behavior: "deny", message: `${name} is not available for this job.` };
        },
        systemPrompt: { type: "preset", preset: "claude_code", append: rules() },
      },
    })) {
      if (msg.type === "result") {
        if (msg.subtype === "success") result = msg.result; else failure = `Claude stopped: ${msg.subtype}`;
      }
    }
  } catch (e) {
    failure = ac.signal.aborted ? `Claude ran out of time (${Math.round(TIMEOUT_MS / 60000)} min).` : (e?.message || String(e));
  } finally { clearTimeout(timer); }
  if (result == null) throw new Error(failure || "Claude gave no result.");
  return result;
}

/** Hashes of the copy's files now vs when it was made: what Claude changed. */
function changedFiles() {
  const before = readJson(path.join(ROOT, "manifest.json")) || {};
  const now = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const rel = path.relative(WORK, full).split(path.sep).join("/");
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (!["node_modules", ".git", "build", ".gradle"].includes(e.name)) walk(full); continue; }
      if (rel in before || !/\.(log|tmp)$/.test(rel)) now[rel] = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
    }
  };
  walk(WORK);
  const added = Object.keys(now).filter((r) => !(r in before));
  const modified = Object.keys(now).filter((r) => r in before && now[r] !== before[r]);
  const deleted = Object.keys(before).filter((r) => !(r in now));
  return [...modified, ...added.map((r) => `${r} (new)`), ...deleted.map((r) => `${r} (deleted)`)];
}

async function runJob(id, request) {
  setStatus(id, "running");
  try {
    const h = await askRunner("prepare", id, ["prepared"], 5 * 60000);
    if (!h) throw new Error("The runner on machinegun did not answer (is the-system-selfchange running?).");
    if (h.phase !== "prepared") throw new Error(`The runner could not make the copy: ${h.message}`);
    const result = await runClaude(id, request);
    const files = changedFiles();
    if (!files.length) {
      setStatus(id, "nochange", result);
      await askRunner("discard", id, ["discarded"], 60000);
      addMessage("assistant", `**Optimus change ${id}: nothing changed**\n\n${result}`, [`Optimus change ${id}`]);
      return;
    }
    setStatus(id, "ready", `${result}\n\nFiles: ${files.join(", ")}`);
    addMessage("assistant", `**Optimus change ${id} is ready**\n\n${result}\n\nFiles: ${files.join(", ")}\n\nSay "ship it" to make it live, or "discard it".`, [`Optimus change ${id}`]);
  } catch (e) {
    setStatus(id, "failed", e.message);
    addMessage("assistant", `**Optimus change ${id} failed**\n\n${e.message}`, [`Optimus change ${id}`]);
  }
}

export function startChange(request) {
  const j = job();
  if (j && ["queued", "running"].includes(j.status)) return { error: `Claude is still working on the last change (${j.id}). Wait for it, or ask for its status.` };
  if (j && j.status === "ready") return { error: `A change is waiting for his yes: "${firstLine(j.summary)}". Ship it or discard it first.` };
  const id = "self-" + new Date().toISOString().slice(0, 10) + "-" + crypto.randomBytes(3).toString("hex");
  db.prepare("INSERT INTO claude_jobs(id, request, status) VALUES(?, ?, 'queued')").run(id, request);
  setMeta("self_change_job", id);
  runJob(id, request).catch(() => {});
  return { job_id: id, status: "started", note: "Claude is changing a copy of The System. When it is done, Optimus reads the summary and asks before anything goes live. Usually 5 to 15 minutes." };
}

const firstLine = (s) => String(s || "").split("\n").find((l) => l.trim()) || "";
const YES = /\b(yes|yeah|yep|sure|ship( it)?|go ahead|deploy( it)?|make it live|do it|confirm(ed)?|undo( it)?|roll ?back|revert)\b/i;

/** status | ship | discard | undo. ship and undo need his spoken yes: first call asks, a later yes turn confirms. */
export async function changeAction(action, confirmed, userText) {
  const j = job();
  if (action === "status") {
    const h = host();
    if (!j) return { status: "none", note: "No change has been asked for yet." };
    return { id: j.id, status: j.status, summary: firstLine(j.summary), details: j.summary?.slice(0, 1500), last_step: h && h.id === j.id ? `${h.action}: ${h.phase} (${h.message})` : null };
  }
  if (action === "discard") {
    if (!j || j.status !== "ready") return { error: "There is no change waiting to be discarded." };
    const h = await askRunner("discard", j.id, ["discarded"], 60000);
    setStatus(j.id, "discarded");
    return { ok: !!h && h.phase === "discarded", say: "Thrown away. Nothing changed." };
  }
  if (action !== "ship" && action !== "undo") return { error: `Unknown action ${action}.` };
  if (action === "ship" && (!j || j.status !== "ready")) return { error: j ? `The last change is ${j.status}, not ready to ship.` : "There is no change to ship." };
  if (action === "undo" && !(j && j.status === "shipped")) return { error: "There is no shipped change to undo (only the latest one can be undone)." };
  // His yes: asked within CONFIRM_MS, and this turn's words say yes.
  const asked = Number(getMeta(`self_change_ask_${action}`) || 0);
  if (!confirmed || Date.now() - asked > CONFIRM_MS || !YES.test(String(userText || ""))) {
    setMeta(`self_change_ask_${action}`, String(Date.now()));
    return action === "ship"
      ? { needs_confirmation: true, ask: `The change: ${firstLine(j.summary)} Ship it? The server restarts${/android-app\//.test(j.summary || "") ? " and the app updates" : ""}.` }
      : { needs_confirmation: true, ask: `Undo the last change (${firstLine(j.summary)}) and go back to the backup?` };
  }
  setMeta(`self_change_ask_${action}`, "0");
  setStatus(j.id, action === "ship" ? "shipping" : "undoing");
  // The deploy restarts this server: the answer is posted after the restart (announceRunner).
  askRunner(action, j.id, [action === "ship" ? "shipped" : "undone"], 60 * 60000)
    .then((h) => { if (h) announce(h); }).catch(() => {});
  return { ok: true, say: action === "ship" ? "Shipping it. The server restarts in a minute or two; ask me if it went live." : "Undoing it. The server restarts in a minute or two." };
}

/** Posts the runner's last answer once (also after a restart, when the deploy killed the waiting promise). */
export function announce(h = host()) {
  if (!h || !["shipped", "undone", "failed"].includes(h.phase) || !["ship", "undo"].includes(h.action)) return;
  const key = `${h.id}:${h.action}:${h.at}`;
  if (getMeta("self_change_announced") === key) return;
  setMeta("self_change_announced", key);
  if (h.phase === "shipped") setStatus(h.id, "shipped");
  else if (h.phase === "undone") setStatus(h.id, "undone");
  else setStatus(h.id, h.action === "ship" ? "ready" : "shipped", null); // failed: nothing changed, he can try again
  addMessage("assistant", `**Optimus change ${h.id}: ${h.action} ${h.phase}**\n\n${h.message}${h.files ? `\n\nFiles: ${h.files.join(", ")}` : ""}`, [`Optimus change ${h.id}`]);
}

// A restart (also the one a ship causes) stops a running Claude job (claude.js marks it failed); report the deploy.
try { announce(); } catch {}
