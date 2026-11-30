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

// ------------------------------------------------------------------ coach tools: find and complete tasks
// Used by the coach (voice agent) so "I did my workout" or "done with the laundry" closes the Vikunja task.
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
  const hits = [];
  for (const p of active) {
    for (const t of await getAll(`/projects/${p.id}/tasks`)) {
      if (t.done) continue;
      const labels = (t.labels || []).map((l) => l.title);
      if (labels.includes("hidden")) continue;
      const tw = new Set(words(`${t.title} ${p.title}`));
      const score = (q.length ? q.filter((w) => tw.has(w) || [...tw].some((x) => x.startsWith(w) || w.startsWith(x) && x.length > 3)).length / q.length : 1)
        * (underDormant(p) ? 0.9 : 1);
      if (score > 0) hits.push({ score, t: { ...brief(t, p.title), ...(underDormant(p) ? { dormant: true } : {}) } });
    }
  }
  const due = (x) => (x.t.due ? Date.parse(x.t.due) : Infinity);
  hits.sort((a, b) => b.score - a.score || due(a) - due(b) || b.t.priority - a.t.priority);
  return hits.slice(0, limit).map((h) => ({ ...h.t, match: Math.round(h.score * 100) / 100 }));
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
