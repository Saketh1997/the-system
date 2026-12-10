// Every tool the assistant can use, registered in the toolbox (src/toolbox.js).
// Each entry: what it does, its parameters (zod), phrases people say for it (they drive search), and the tools
// it needs first. `core` tools go to the local model on every message; the rest are found by search.
// ctx (per message): { date, logs[] (chips under the reply), writes }.
import { z } from "zod";
import * as store from "./db.js";
import * as xp from "./xp.js";
import { findTasks, setTaskDone, createTask, getTask } from "./quests.js";
import { webSearch, webFetch } from "./web.js";
import { remember, recall, forget } from "./memory.js";
import { askClaude, startBuild, jobStatus } from "./claude.js";
import { startChange, changeAction } from "./selfchange.js";
import { toolbox } from "./toolbox.js";

const TZ = process.env.TZ || "America/New_York";
export const today = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });
export function shiftDate(date, days) {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const dateArg = ymd.optional().describe("YYYY-MM-DD. Omit for today.");
const day = (a, ctx) => a.date || ctx.date || today();
const log = (ctx, line) => ctx.logs?.push(line);
// Words that mean he finished something (complete_task's guard: "get me task X" must never complete it).
export const DONE_WORDS = /\b(done|finish(ed)?|complete(d)?|did|i've|ive|mark(ed)?|close|closed|tick(ed)?|check(ed)? off|cross(ed)? off|wrapped up)\b/i;
const AGAIN_WORDS = /\b(another|again|second|more|extra|also|too|repeat)\b/i;

const TOOLS = [
  // ------------------------------------------------------------------ fitness log
  {
    name: "log_food", group: "fitness", core: true, write: true,
    description: "Log one food or meal with your best calorie and protein estimate. Call once per item.",
    examples: ["had 3 eggs and toast", "ate chicken biryani for lunch", "drank a protein shake", "coffee with milk", "log my dinner"],
    params: {
      name: z.string().describe("Short name, e.g. '4 egg bhurji + half rice'"),
      kcal: z.number().describe("Estimated calories"),
      protein_g: z.number().describe("Estimated protein in grams"),
      date: dateArg,
    },
    run: (a, ctx) => {
      // A small model sometimes re-logs foods it sees in today's log: refuse an exact repeat unless he said "another".
      const dup = store.getDay(day(a, ctx)).foods.find((f) => Math.round(f.kcal) === Math.round(a.kcal) && Math.round(f.protein) === Math.round(a.protein_g));
      if (dup && !(typeof ctx.userText === "string" && AGAIN_WORDS.test(ctx.userText)) && !ctx.logged?.has(dup.id)) {
        throw new Error(`Already logged as #${dup.id} (${dup.name}). Not logged again. Only log foods he reports in THIS message.`);
      }
      const id = store.addFood(day(a, ctx), { name: a.name.replace(/^#?\d+\s+/, ""), kcal: a.kcal, protein: a.protein_g }, "optimus");
      (ctx.logged ||= new Set()).add(id);
      log(ctx, `Food: ${a.name}, ${Math.round(a.kcal)} kcal, ${Math.round(a.protein_g)} g protein`);
      return `Logged food id ${id}.`;
    },
  },
  {
    name: "log_body", group: "fitness", core: true, write: true,
    description: "Log body and activity numbers: weight, waist, steps, cardio, sleep, runs. Send only the fields given.",
    examples: ["weighed 182 this morning", "walked 9000 steps", "slept 7 hours", "30 minutes on the treadmill", "ran 3 miles in 28 minutes", "waist is 34 inches"],
    params: {
      weight_lb: z.number().optional(),
      waist_in: z.number().optional().describe("Navel waist in inches"),
      steps: z.number().optional(),
      cardio_min: z.number().optional().describe("Treadmill or other cardio minutes"),
      sleep_h: z.number().optional(),
      run_mi: z.number().optional().describe("Distance run in miles (km x 0.621)"),
      run_min: z.number().optional().describe("Minutes the run took"),
      date: dateArg,
    },
    run: (a, ctx) => {
      const map = { weight_lb: "weight", waist_in: "waist", steps: "steps", cardio_min: "cardio_min", sleep_h: "sleep_h", run_mi: "run_mi", run_min: "run_min" };
      // Zeros are never real readings (a small model fills "waist 0"); values equal to today's are not news.
      const cur = store.getDay(day(a, ctx)).body || {};
      const f = {};
      for (const [k, col] of Object.entries(map)) if (a[k] != null && a[k] > 0 && a[k] !== cur[col]) f[col] = a[k];
      if (!Object.keys(f).length) throw new Error("Nothing new to log: only log numbers he gives in THIS message.");
      store.setBody(day(a, ctx), f);
      log(ctx, "Body: " + Object.entries(f).map(([k, v]) => `${k} ${v}`).join(", "));
      return "Saved.";
    },
  },
  {
    name: "log_sets", group: "fitness", core: true, write: true,
    description: "Log lifting sets. Use count for several identical sets (3x8 at 135 = reps 8, weight_lb 135, count 3).",
    examples: ["3 sets of 8 bench at 135", "did squats 5x5 at 185", "10 pull ups", "deadlift 2 sets of 5 at 225"],
    params: {
      exercise: z.string(),
      reps: z.number().int(),
      weight_lb: z.number().describe("0 for bodyweight"),
      count: z.number().int().optional().describe("Number of identical sets, default 1"),
      split_day: z.number().int().min(1).max(3).optional().describe("1 chest/bi/tri, 2 back/shoulders/abs, 3 legs"),
      date: dateArg,
    },
    run: (a, ctx) => {
      const ids = store.addSets(day(a, ctx), { exercise: a.exercise, reps: a.reps, weight: a.weight_lb, split: a.split_day, count: a.count || 1 }, "optimus");
      log(ctx, `Lift: ${a.exercise} ${ids.length}x${a.reps} @ ${a.weight_lb} lb`);
      return `Logged ${ids.length} set(s).`;
    },
  },
  {
    name: "delete_entry", group: "fitness", write: true,
    description: "Delete a food or set entry by id (ids are in today's log). Use only when asked to remove or correct an entry.",
    examples: ["remove the last food", "delete that entry, it was wrong", "undo the rice I logged", "that set was wrong, delete it"],
    params: { kind: z.enum(["food", "set"]), id: z.number().int() },
    run: (a, ctx) => {
      const n = a.kind === "food" ? store.deleteFood(a.id) : store.deleteSet(a.id);
      if (!n) throw new Error(`No ${a.kind} with id ${a.id}.`);
      log(ctx, `Removed ${a.kind} #${a.id}`);
      return "Deleted.";
    },
  },
  {
    name: "get_history", group: "fitness",
    description: "Daily totals (kcal, protein, weight, waist, steps, sets) for a date range, oldest first.",
    examples: ["how did I do last week", "calories over the past 7 days", "weight trend this month", "protein average lately"],
    params: { from: ymd, to: ymd },
    run: (a) => store.summary(a.from, a.to),
  },
  {
    name: "get_exercise_history", group: "fitness",
    description: "The last earlier session of one exercise (date and sets) before a date.",
    examples: ["what did I bench last time", "last squat session", "how much did I deadlift before"],
    params: { exercise: z.string(), before: ymd.optional() },
    run: (a) => store.lastSession(a.exercise, a.before || shiftDate(today(), 1)) || "No earlier session.",
  },
  {
    name: "log_activity", group: "xp", write: true,
    description: "Log minutes spent on a non-fitness skill (study, reading, meditation, coding outside the quest board). Pays 10 XP per 15 min, at most 120 min per entry. Only for things he says he did.",
    examples: ["studied for an hour", "read for 30 minutes", "meditated 15 minutes", "coded on my side project for 2 hours"],
    params: {
      skill: z.enum(xp.CFG.skills.map((k) => k.key)),
      minutes: z.number().int().min(1).max(xp.CFG.activity.max_minutes),
      note: z.string().describe("Short description, e.g. 'Read DDIA ch. 5'"),
      date: dateArg,
    },
    run: (a, ctx) => {
      const r = xp.logActivity({ skill: a.skill, minutes: a.minutes, note: a.note, date: day(a, ctx) });
      log(ctx, `Activity: ${r.title}, +${r.xp} XP`);
      return `Logged, +${r.xp} XP.`;
    },
  },
  {
    name: "record_test", group: "xp", write: true,
    description: `Record a manual attribute test result. Tests: ${xp.CFG.tests.filter((t) => !t.auto).map((t) => `${t.key} (${t.name}, ${t.unit})`).join("; ")}. Lifting and run tests come from the log.`,
    examples: ["max push ups was 32", "held a plank for 2 minutes", "100 m sprint in 14 seconds", "test result"],
    params: {
      test: z.enum(xp.CFG.tests.filter((t) => !t.auto).map((t) => t.key)),
      value: z.number(),
      note: z.string().optional(),
      date: dateArg,
    },
    run: (a, ctx) => {
      const r = xp.recordTest({ test: a.test, value: a.value, note: a.note, date: day(a, ctx) });
      log(ctx, `Test: ${a.test} ${a.value} -> score ${r.score}`);
      return `Saved. Test score ${r.score}.`;
    },
  },
  {
    name: "get_status", group: "xp", core: true,
    description: "His level, XP, streak, skills, attributes (base from tests + points from quests) and test results.",
    examples: ["what level am I", "how much XP do I have", "how are my attributes", "what's my streak", "my stats"],
    params: {},
    run: () => {
      const s = xp.status(10);
      return { level: s.level, rank: s.rank, total: s.total, today: s.today, streak: s.streak,
        skills: s.skills.filter((k) => k.xp > 0).map((k) => ({ name: k.name, level: k.level, xp: k.xp })),
        attributes: s.attributes.map((a) => ({ attr: a.short, score: a.score, base: a.base, tested: a.tested, points: a.points,
          tests: a.tests.map((t) => ({ test: t.key, value: t.value, unit: t.unit, score: t.score, date: t.date })) })) };
    },
  },

  // ------------------------------------------------------------------ tasks (Vikunja quests) and reminders
  {
    name: "find_tasks", group: "tasks", core: true,
    description: "Search his open Vikunja tasks (quests) by words from the title, code (like JA-CARD-00) or project, best match first. Empty query lists what is due soonest. To show or read a task use get_task with the id; to finish one use complete_task.",
    examples: ["what's on my list", "what tasks are due", "find my laundry task", "what should I do next"],
    params: { query: z.string().optional(), limit: z.number().int().min(1).max(20).optional() },
    run: (a) => findTasks(a.query || "", a.limit || 8),
  },
  {
    name: "get_task", group: "tasks", core: true,
    description: "Show one Vikunja task with its full description. Pass query: its code (like JA-CARD-00) or words from its title. Use when he asks to get, show, open or read a task. This never changes the task.",
    examples: ["get me the task JA-CARD-00", "show me the laundry task", "what does the KO-CARD-01 task say", "open my resume task"],
    params: { query: z.string().describe("Task code (like JA-CARD-00) or words from its title") },
    run: async (a) => {
      // Search only: a small model guesses ids, and a wrong id reads like a real error ("task is in the trash").
      const hit = /^\d+$/.test(a.query.trim()) ? { id: Number(a.query) } : (await findTasks(a.query, 1))[0];
      if (!hit) throw new Error(`No open task matches "${a.query}".`);
      return getTask(hit.id);
    },
  },
  {
    name: "complete_task", group: "tasks", core: true, write: true, needs: ["find_tasks"],
    description: "Mark a Vikunja task done (id from find_tasks) ONLY when he says he finished it. Its quest XP arrives within a minute. Repeating tasks reopen with the next due date. Never use it to show or get a task: that is get_task.",
    examples: ["I finished the laundry", "done with my workout", "mark the report done", "I did my reading"],
    params: { id: z.number().int() },
    intent: (t) => DONE_WORDS.test(t),
    run: async (a, ctx) => {
      const r = await setTaskDone(a.id, true);
      log(ctx, `Quest done: ${r.title}${r.note ? ` (${r.note})` : ""}`);
      return r;
    },
  },
  {
    name: "reopen_task", group: "tasks", write: true, needs: ["find_tasks"],
    description: "Undo complete_task: mark a Vikunja task open again (when he says it was the wrong task).",
    examples: ["that was the wrong task, reopen it", "undo that, I didn't finish it"],
    params: { id: z.number().int() },
    run: async (a, ctx) => {
      const r = await setTaskDone(a.id, false);
      log(ctx, `Quest reopened: ${r.title}`);
      return r;
    },
  },
  {
    name: "create_task", group: "tasks", write: true,
    description: "Create a Vikunja task, optionally with a due date and a reminder (Vikunja notifies him at remind_at). Use for to-dos and 'remind me to...'. Times are local, YYYY-MM-DDTHH:MM.",
    examples: ["remind me to call mom tomorrow at 6", "add a task to buy groceries", "make a todo to renew my passport by Friday", "set a reminder for 9 pm to take my pills"],
    params: {
      title: z.string(),
      due: z.string().optional().describe("Due date, YYYY-MM-DD or YYYY-MM-DDTHH:MM (local time)"),
      remind_at: z.string().optional().describe("Reminder time, YYYY-MM-DDTHH:MM (local time)"),
      project: z.string().optional().describe("Project name; omit for his default project"),
      description: z.string().optional(),
      priority: z.number().int().min(0).max(5).optional(),
    },
    run: async (a, ctx) => {
      const r = await createTask(a);
      log(ctx, `Task added: ${r.title}${r.remind_at ? " (reminder set)" : ""}`);
      return r;
    },
  },

  // ------------------------------------------------------------------ memory
  {
    name: "remember", group: "memory", write: true,
    description: "Save a fact or preference to long-term memory, so it can be recalled in later conversations.",
    examples: ["remember that my gym locker is 42", "note that I prefer morning workouts", "don't forget I'm allergic to peanuts", "keep in mind my sister's birthday is March 3"],
    params: { text: z.string().describe("The fact to save, in one clear sentence") },
    run: async (a, ctx) => {
      const r = await remember(a.text);
      log(ctx, `Remembered: ${a.text.slice(0, 60)}`);
      return r;
    },
  },
  {
    name: "recall", group: "memory",
    description: "Search long-term memory for saved facts and preferences.",
    examples: ["what did I tell you about my locker", "do you remember my preferences", "when is my sister's birthday", "what do you know about me"],
    params: { query: z.string().optional().describe("What to look for; omit for the newest notes"), limit: z.number().int().min(1).max(20).optional() },
    run: async (a) => {
      const r = await recall(a.query || "", a.limit || 5);
      return r.length ? r : "Nothing saved about that.";
    },
  },
  {
    name: "forget", group: "memory", write: true, needs: ["recall"],
    description: "Delete one saved memory by id (id from recall).",
    examples: ["forget the note about my locker", "delete that memory"],
    params: { id: z.number().int() },
    run: (a, ctx) => {
      if (!forget(a.id)) throw new Error(`No memory with id ${a.id}.`);
      log(ctx, `Forgot memory #${a.id}`);
      return "Deleted.";
    },
  },

  // ------------------------------------------------------------------ web
  {
    name: "web_search", group: "web",
    description: "Search the web. Returns titles, links and snippets. Use web_fetch to read a result in full.",
    examples: ["search the web for", "look up the latest news on", "what's the weather in Boston", "who won the game last night", "how much does a PS5 cost"],
    params: { query: z.string(), limit: z.number().int().min(1).max(10).optional() },
    run: (a) => webSearch(a.query, a.limit || 5),
  },
  {
    name: "web_fetch", group: "web",
    description: "Read a web page (public http/https link) as plain text.",
    examples: ["read this page", "summarize this article", "open this link", "what does this website say"],
    params: { url: z.string().url(), max_chars: z.number().int().min(500).max(20000).optional() },
    run: (a) => webFetch(a.url, a.max_chars || 6000),
  },

  // ------------------------------------------------------------------ Claude
  {
    name: "ask_claude", group: "claude", core: true,
    description: "Hand work to Claude, a much stronger AI. mode 'answer': a hard question, careful reasoning or writing; Claude replies in text. mode 'build': create a new tool, script or app; Claude works in the background and posts the result in the chat. Use when no other tool fits or the task is beyond you.",
    examples: ["ask Claude", "build me a tool that", "create an app for", "I need a script that", "explain this in depth", "write a cover letter"],
    params: {
      request: z.string().describe("The full request with every detail Claude needs"),
      mode: z.enum(["answer", "build"]).optional().describe("answer (default) or build"),
    },
    run: async (a, ctx) => {
      if (a.mode === "build") {
        const r = startBuild(a.request);
        log(ctx, `Claude build started: ${r.job_id}`);
        return r;
      }
      log(ctx, "Asked Claude");
      return askClaude(a.request);
    },
  },
  {
    name: "claude_job", group: "claude", needs: [],
    description: "Status and result of a Claude build job (id from ask_claude); omit the id to list the latest jobs.",
    examples: ["is the Claude build done", "check on the Claude job", "what did Claude build"],
    params: { job_id: z.string().optional() },
    run: (a) => jobStatus(a.job_id),
  },
  {
    // Self-change (src/selfchange.js, docs/self-change.md): Claude edits a copy; nothing goes live without his yes.
    name: "change_optimus", group: "claude",
    description: "Have Claude change Optimus or The System itself: a new feature, a fix, how Optimus behaves or answers, the phone app, the web app. Claude edits a copy in the background (5-15 min); when it is ready you read him the summary and he decides with optimus_change. Put his whole request, with every detail, in request.",
    examples: ["change yourself so that", "fix the way you", "add a feature to the app", "make Optimus do", "change how you answer", "update the system app so", "when I say X you should"],
    params: { request: z.string().describe("His full request: what to change and how it should behave") },
    run: (a, ctx) => { log(ctx, "Optimus change started"); return startChange(a.request); },
  },
  {
    name: "optimus_change", group: "claude", core: true,
    description: "The change Claude is making to Optimus (from change_optimus). action status: is it done, what does it change. ship: make it live. discard: throw it away. undo: go back to before the last shipped change. ship and undo need his spoken yes: call WITHOUT confirmed, read him the question it returns, and only after he says yes in his next message call again with confirmed true.",
    examples: ["is the change ready", "ship it", "yes ship it", "make the change live", "discard the change", "undo the last change", "roll back the change", "what did Claude change"],
    params: {
      action: z.enum(["status", "ship", "discard", "undo"]),
      confirmed: z.boolean().optional().describe("true only in the turn where he said yes to the question"),
    },
    run: (a, ctx) => changeAction(a.action, a.confirmed === true, ctx?.userText),
  },
];

for (const t of TOOLS) toolbox.add(t);

/** Tools that hand work to Claude; the Claude fallback path does not get these. */
export const CLAUDE_TOOLS = new Set(["ask_claude", "claude_job"]);
