// Open priority quests from the Vikunja board, for the apps and the widget. Read-only; cached for 5 minutes.
// Needs VIKUNJA_TOKEN (k8s: from secret quest-agent, shared with Chip). Without it, /api/quests returns [].
import { CFG, campaignFor, questTag, shareOf } from "./xp.js";

const BASE = (process.env.VIKUNJA_URL || "http://vikunja.tools.svc.cluster.local:3456").replace(/\/+$/, "").replace(/\/api\/v1$/, "") + "/api/v1";
const TOKEN = process.env.VIKUNJA_TOKEN || "";
const BOARD = (process.env.BOARD_URL || "https://tasks.sakethmetta.org").replace(/\/+$/, "");
const SKIP_LABELS = new Set(["locked", "idea", "suggested", "hidden"]);
const NULL_DATE = "0001-01-01";

async function getAll(path) {
  const out = [];
  for (let page = 1; page < 50; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${BASE}${path}${sep}page=${page}&per_page=50`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Vikunja ${res.status} for ${path}`);
    const data = await res.json();
    out.push(...(data || []));
    const pages = Number(res.headers.get("x-pagination-total-pages") || 1);
    if (page >= pages || !data?.length) break;
  }
  return out;
}

let cache = { at: 0, data: [] };

export async function priorityQuests(limit = 8) {
  if (!TOKEN) return [];
  if (Date.now() - cache.at < 5 * 60_000) return cache.data.slice(0, limit);
  const projects = await getAll("/projects");
  const dormant = projects.find((p) => /dormant/i.test(p.title));
  // Active campaigns: top-level, not archived, not the Dormant parent or Inventory (and not under Dormant).
  const active = projects.filter((p) => p.id > 0 && !p.is_archived && !p.parent_project_id && p.id !== dormant?.id && !/inventory/i.test(p.title));
  const quests = [];
  for (const p of active) {
    for (const t of await getAll(`/projects/${p.id}/tasks`)) {
      if (t.done) continue;
      const labels = (t.labels || []).map((l) => l.title);
      if (labels.some((l) => SKIP_LABELS.has(l))) continue;
      const xpLabel = labels.map((l) => /^xp:(\d)$/.exec(l)).find(Boolean);
      const base = xpLabel ? Number(xpLabel[1]) * 10 : 5;
      const tag = questTag(labels, campaignFor(p.title).attr, base);
      const due = t.due_date && !String(t.due_date).startsWith(NULL_DATE) ? t.due_date : null;
      const repeating = (t.repeat_after || 0) > 0 || (t.repeat_mode || 0) !== 0;
      // What Chip will really pay: your share (claude / mine:N labels), +25% when done by the due date.
      // Habituation is off, so a repeating task pays the same every time. Past the due date there is no bonus.
      const share = shareOf(labels);
      const pay = (x) => (x > 0 && share > 0 ? Math.max(1, Math.round(x * share)) : 0);
      const future = due && Date.parse(due) > Date.now();
      quests.push({
        id: t.id, title: t.title, project: p.title, priority: t.priority || 0, due, xp: pay(base),
        xpOnTime: future ? pay(base * 1.25) : null, share,
        attr: tag.attr, short: CFG.attributes.find((a) => a.key === tag.attr)?.short || tag.attr.toUpperCase(),
        boss: labels.includes("boss"), repeating,
        url: `${BOARD}/tasks/${t.id}`,
      });
    }
  }
  const dueKey = (q) => (q.due ? new Date(q.due).getTime() : Infinity);
  // Real deadlines in the next 3 days first, then priority (boss 5 ... optional 1), then nearest due date.
  const soon = Date.now() + 3 * 86400000;
  quests.sort((a, b) => (dueKey(a) <= soon) !== (dueKey(b) <= soon) ? (dueKey(a) <= soon ? -1 : 1)
    : b.priority - a.priority || dueKey(a) - dueKey(b) || a.id - b.id);
  cache = { at: Date.now(), data: quests };
  return quests.slice(0, limit);
}

// ------------------------------------------------------------------ Optimus tools: find and complete tasks
// Used by Optimus (voice agent) so "I did my workout" or "done with the laundry" closes the Vikunja task.
// Completing a task fires Vikunja's webhook, so Chip pays the quest XP into The System as usual.
async function req(method, path, body) {
  if (!TOKEN) throw new Error("Vikunja is not connected (no VIKUNJA_TOKEN).");
  const res = await fetch(`${BASE}${path}`, {
    method, headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Vikunja ${res.status} for ${method} ${path}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

const brief = (t, project) => ({
  id: t.id, title: t.title, project: project ?? null, done: !!t.done, priority: t.priority || 0,
  due: t.due_date && !String(t.due_date).startsWith(NULL_DATE) ? t.due_date.slice(0, 10) : null,
  repeating: (t.repeat_after || 0) > 0 || (t.repeat_mode || 0) !== 0,
  labels: (t.labels || []).map((l) => l.title),
});

const words = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 1);

/** Open tasks in active projects whose title (or project) shares words with the query, best match first.
 *  Empty query = the open tasks due soonest / highest priority. */
export async function findTasks(query = "", limit = 10) {
  const projects = await getAll("/projects");
  const dormant = projects.find((p) => /dormant/i.test(p.title));
  const byId = new Map(projects.map((p) => [p.id, p]));
  const underDormant = (p) => { for (let q = p; q; q = byId.get(q.parent_project_id)) if (q.id === dormant?.id) return true; return false; };
  // Dormant campaigns are searched too (their tasks can still be finished), ranked a little below active ones.
  const active = projects.filter((p) => p.id > 0 && !p.is_archived);
  const q = words(query);
  // A spoken task code ("JA card 00", "ja-card-00") matches the code before " · " in the title exactly: rank it first.
  const compact = String(query).toLowerCase().replace(/[^a-z0-9]+/g, "");
  const hits = [];
  for (const p of active) {
    for (const t of await getAll(`/projects/${p.id}/tasks`)) {
      if (t.done) continue;
      const labels = (t.labels || []).map((l) => l.title);
      if (labels.includes("hidden")) continue;
      const tw = new Set(words(`${t.title} ${p.title}`));
      const code = String(t.title).split("·")[0].toLowerCase().replace(/[^a-z0-9]+/g, "");
      const exact = code.length >= 4 && compact.includes(code) ? 1 : 0;
      const score = exact + (q.length ? q.filter((w) => tw.has(w) || [...tw].some((x) => x.startsWith(w) || w.startsWith(x) && x.length > 3)).length / q.length : 1)
        * (underDormant(p) ? 0.9 : 1);
      if (score > 0) hits.push({ score, t: { ...brief(t, p.title), ...(underDormant(p) ? { dormant: true } : {}) } });
    }
  }
  const due = (x) => (x.t.due ? Date.parse(x.t.due) : Infinity);
  hits.sort((a, b) => b.score - a.score || due(a) - due(b) || b.t.priority - a.t.priority);
  return hits.slice(0, limit).map((h) => ({ ...h.t, match: Math.round(h.score * 100) / 100 }));
}

/** One task with its description (HTML stripped), by Vikunja id. */
export async function getTask(id, max = 4000) {
  const t = await req("GET", `/tasks/${Number(id)}`);
  return { ...brief(t), description: htmlToText(t.description).slice(0, max) || "(no description)" };
}

/** Task HTML as plain text that keeps its shape: headings as "### ", list items as "- ", table rows as "a | b | c". */
export function htmlToText(html) {
  return String(html || "")
    .replace(/<h(\d)[^>]*>/gi, (_, n) => `\n${"#".repeat(Math.max(2, Math.min(4, +n)))} `)
    .replace(/<li[^>]*>(\s*<p[^>]*>)?/gi, "\n- ")
    .replace(/<\/p>\s*(?=<\/t[dh]>)/gi, "").replace(/<\/t[dh]>\s*(?=<t[dh])/gi, " | ")
    .replace(/<br\s*\/?>|<\/(p|li|h\d|div|tr)>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Marks a task done (or open again with done = false). Vikunja needs the whole task in the update. */
export async function setTaskDone(id, done = true) {
  const cur = await req("GET", `/tasks/${Number(id)}`);
  const out = await req("POST", `/tasks/${Number(id)}`, { ...cur, done });
  cache.at = 0; // the apps' quest list changes
  const r = brief(out);
  // A repeating task comes back open with a new due date; that still counts as done.
  if (done && cur.repeat_after > 0 || done && (cur.repeat_mode || 0) !== 0) r.note = `Repeating task: done, next due ${r.due || "later"}.`;
  return r;
}

/** "2026-12-02T18:00" (no zone) is read as local time in TZ; a date alone gets `defaultTime`. Returns ISO UTC. */
export function localToIso(s, defaultTime = "09:00") {
  const str = String(s).trim();
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(str)) return new Date(str).toISOString();
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{1,2}:\d{2})(?::\d{2})?)?$/.exec(str);
  if (!m) throw new Error(`Bad date/time "${s}". Use YYYY-MM-DD or YYYY-MM-DDTHH:MM.`);
  const local = `${m[1]}T${(m[2] || defaultTime).padStart(5, "0")}:00`;
  const tz = process.env.TZ || "America/New_York";
  // Offset of TZ at that moment (twice, so a guess on the far side of a DST switch corrects itself).
  let t = Date.parse(local + "Z");
  for (let i = 0; i < 2; i++) {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" }).formatToParts(new Date(t)).find((p) => p.type === "timeZoneName").value;
    const o = /GMT([+-])(\d\d):?(\d\d)?/.exec(name);
    const off = o ? (o[1] === "-" ? -1 : 1) * (Number(o[2]) * 60 + Number(o[3] || 0)) : 0;
    t = Date.parse(local + "Z") - off * 60000;
  }
  return new Date(t).toISOString();
}

/** New task in the named project (closest title match) or Saketh's default Vikunja project. remind_at adds a reminder. */
export async function createTask({ title, description = "", due, remind_at, project, priority = 0 }) {
  let p = null;
  if (project) {
    const projects = (await getAll("/projects")).filter((x) => x.id > 0 && !x.is_archived);
    const q = words(project);
    const scored = projects.map((x) => ({ x, s: q.filter((w) => words(x.title).some((t) => t.startsWith(w) || w.startsWith(t))).length }))
      .filter((r) => r.s > 0).sort((a, b) => b.s - a.s);
    p = scored[0]?.x || null;
    if (!p) throw new Error(`No project matching "${project}". Leave project empty for the default project.`);
  } else {
    const user = await req("GET", "/user");
    const id = user?.settings?.default_project_id;
    if (!id) throw new Error("No default Vikunja project is set. Name a project.");
    p = await req("GET", `/projects/${id}`);
  }
  const body = { title, description, priority };
  if (due) body.due_date = localToIso(due, "23:59");
  if (remind_at) body.reminders = [{ reminder: localToIso(remind_at) }];
  const t = await req("PUT", `/projects/${p.id}/tasks`, body);
  cache.at = 0;
  return { ...brief(t, p.title), ...(remind_at ? { remind_at: body.reminders[0].reminder } : {}) };
}

// For one-off maintenance scripts (scripts/lesson-pdfs.mjs).
export { req as vikunjaRequest, getAll as vikunjaGetAll };
