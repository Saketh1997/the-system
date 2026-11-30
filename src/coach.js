// The coach: runs Claude through the Claude Agent SDK (the Claude Code engine)
// with one in-process MCP server ("tracker") so Claude can read and write your log.
// No built-in Claude Code tools (Bash, Edit, ...) are loaded: tools: [].
import fs from "node:fs";
import path from "node:path";
import { query, tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import * as store from "./db.js";
import * as xp from "./xp.js";
import { findTasks, setTaskDone } from "./quests.js";

const TZ = process.env.TZ || "America/New_York";
const PLAN_FILE = process.env.PLAN_FILE || path.resolve("config/plan.md");
const MODEL = process.env.CLAUDE_MODEL || undefined; // e.g. claude-sonnet-5-5; unset = Claude Code default
const TIMEOUT_MS = Number(process.env.COACH_TIMEOUT_MS || 180000);

export function today() {
  return new Date().toLocaleDateString("en-CA", { timeZone: TZ });
}
export function shiftDate(date, days) {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function weekday(date) {
  return new Date(date + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
}

function text(t) {
  return { content: [{ type: "text", text: t }] };
}

function buildTools(logs) {
  const dateArg = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD. Omit for today.");
  const d = (x) => x || today();

  return [
    tool("log_food", "Log one food or meal with your best calorie and protein estimate. Call once per item.", {
      name: z.string().describe("Short name, e.g. '4 egg bhurji + half rice'"),
      kcal: z.number().describe("Estimated calories"),
      protein_g: z.number().describe("Estimated protein in grams"),
      date: dateArg,
    }, async (a) => {
      const id = store.addFood(d(a.date), { name: a.name, kcal: a.kcal, protein: a.protein_g }, "coach");
      logs.push(`Food: ${a.name}, ${Math.round(a.kcal)} kcal, ${Math.round(a.protein_g)} g protein`);
      return text(`Logged food id ${id}.`);
    }, { alwaysLoad: true }),

    tool("log_body", "Log body and activity numbers. Send only the fields he gave.", {
      weight_lb: z.number().optional(),
      waist_in: z.number().optional().describe("Navel waist in inches"),
      steps: z.number().optional(),
      cardio_min: z.number().optional().describe("Treadmill or other cardio minutes"),
      sleep_h: z.number().optional(),
      run_mi: z.number().optional().describe("Distance run in miles (km x 0.621)"),
      run_min: z.number().optional().describe("Minutes the run took"),
      date: dateArg,
    }, async (a) => {
      const f = {};
      if (a.weight_lb != null) f.weight = a.weight_lb;
      if (a.waist_in != null) f.waist = a.waist_in;
      if (a.steps != null) f.steps = a.steps;
      if (a.cardio_min != null) f.cardio_min = a.cardio_min;
      if (a.sleep_h != null) f.sleep_h = a.sleep_h;
      if (a.run_mi != null) f.run_mi = a.run_mi;
      if (a.run_min != null) f.run_min = a.run_min;
      store.setBody(d(a.date), f);
      logs.push("Body: " + Object.entries(f).map(([k, v]) => `${k} ${v}`).join(", "));
      return text("Saved.");
    }, { alwaysLoad: true }),

    tool("log_sets", "Log lifting sets. Use count for several identical sets (3x8 at 135 = reps 8, weight_lb 135, count 3).", {
      exercise: z.string(),
      reps: z.number().int(),
      weight_lb: z.number().describe("0 for bodyweight"),
      count: z.number().int().optional().describe("Number of identical sets, default 1"),
      split_day: z.number().int().min(1).max(3).optional().describe("1 chest/bi/tri, 2 back/shoulders/abs, 3 legs"),
      date: dateArg,
    }, async (a) => {
      const ids = store.addSets(d(a.date), { exercise: a.exercise, reps: a.reps, weight: a.weight_lb, split: a.split_day, count: a.count || 1 }, "coach");
      logs.push(`Lift: ${a.exercise} ${ids.length}x${a.reps} @ ${a.weight_lb} lb`);
      return text(`Logged ${ids.length} set(s).`);
    }, { alwaysLoad: true }),

    tool("delete_entry", "Delete a food or set entry by id (ids are in the log you were given). Use only when he asks to remove or correct an entry.", {
      kind: z.enum(["food", "set"]),
      id: z.number().int(),
    }, async (a) => {
      const n = a.kind === "food" ? store.deleteFood(a.id) : store.deleteSet(a.id);
      if (n) logs.push(`Removed ${a.kind} #${a.id}`);
      return n ? text("Deleted.") : { ...text(`No ${a.kind} with id ${a.id}.`), isError: true };
    }, { alwaysLoad: true }),

    tool("get_history", "Read daily totals (kcal, protein, weight, waist, steps, sets) for a date range, oldest first.", {
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }, async (a) => text(JSON.stringify(store.summary(a.from, a.to))), { alwaysLoad: true, annotations: { readOnlyHint: true } }),

    tool("log_activity", "Log minutes he spent on a non-fitness skill (study, reading, meditation, coding outside the quest board). Pays 10 XP per 15 min. Only for things he says he did; at most 120 min per entry.", {
      skill: z.enum(xp.CFG.skills.map((k) => k.key)),
      minutes: z.number().int().min(1).max(xp.CFG.activity.max_minutes),
      note: z.string().describe("Short description, e.g. 'Read DDIA ch. 5'"),
      date: dateArg,
    }, async (a) => {
      const r = xp.logActivity({ skill: a.skill, minutes: a.minutes, note: a.note, date: d(a.date) });
      logs.push(`Activity: ${r.title}, +${r.xp} XP`);
      return text(`Logged, +${r.xp} XP.`);
    }, { alwaysLoad: true }),

    tool("record_test", `Record a manual attribute test result. Tests: ${xp.CFG.tests.filter((t) => !t.auto).map((t) => `${t.key} (${t.name}, ${t.unit})`).join("; ")}. Lifting and run tests are read from the log, so log those normally.`, {
      test: z.enum(xp.CFG.tests.filter((t) => !t.auto).map((t) => t.key)),
      value: z.number(),
      note: z.string().optional(),
      date: dateArg,
    }, async (a) => {
      const r = xp.recordTest({ test: a.test, value: a.value, note: a.note, date: d(a.date) });
      logs.push(`Test: ${a.test} ${a.value} -> score ${r.score}`);
      return text(`Saved. Test score ${r.score}.`);
    }, { alwaysLoad: true }),

    tool("get_status", "Read his level, XP, skills, attributes (base from tests + points from quests) and test results.", {}, async () => {
      const s = xp.status(10);
      return text(JSON.stringify({ level: s.level, rank: s.rank, total: s.total, today: s.today, streak: s.streak,
        skills: s.skills.filter((k) => k.xp > 0).map((k) => ({ name: k.name, level: k.level, xp: k.xp })),
        attributes: s.attributes.map((a) => ({ attr: a.short, score: a.score, base: a.base, tested: a.tested, points: a.points,
          tests: a.tests.map((t) => ({ test: t.key, value: t.value, unit: t.unit, score: t.score, date: t.date })) })) }));
    }, { alwaysLoad: true, annotations: { readOnlyHint: true } }),

    tool("find_tasks", "Search his open Vikunja tasks (quests) by words from the title or project, best match first. Empty query lists what is due soonest. Use before complete_task to get the task id.", {
      query: z.string().optional(),
      limit: z.number().int().min(1).max(20).optional(),
    }, async (a) => text(JSON.stringify(await findTasks(a.query || "", a.limit || 8))), { alwaysLoad: true, annotations: { readOnlyHint: true } }),

    tool("complete_task", "Mark a Vikunja task done (id from find_tasks). Its quest XP arrives through Chip within a minute. Repeating tasks reopen with the next due date.", {
      id: z.number().int(),
    }, async (a) => {
      const r = await setTaskDone(a.id, true);
      logs.push(`Quest done: ${r.title}${r.note ? ` (${r.note})` : ""}`);
      return text(JSON.stringify(r));
    }, { alwaysLoad: true }),

    tool("reopen_task", "Undo complete_task: mark a Vikunja task open again (use when he says it was the wrong task).", {
      id: z.number().int(),
    }, async (a) => {
      const r = await setTaskDone(a.id, false);
      logs.push(`Quest reopened: ${r.title}`);
      return text(JSON.stringify(r));
    }, { alwaysLoad: true }),

    tool("get_exercise_history", "Read the last earlier session of one exercise (date and sets) before a date.", {
      exercise: z.string(),
      before: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    }, async (a) => text(JSON.stringify(store.lastSession(a.exercise, a.before || shiftDate(today(), 1)))), { alwaysLoad: true, annotations: { readOnlyHint: true } }),
  ];
}

function systemPrompt() {
  let plan = "";
  try { plan = fs.readFileSync(PLAN_FILE, "utf8"); } catch { plan = "(plan file missing)"; }
  return `You are Saketh's fat loss and training coach inside The System, his personal tracker app that turns his life into an RPG (XP, levels, skills, and the attributes STR, DEX, INT, WIS, END). He talks to you mostly by voice, so his message is a speech transcript and can contain recognition errors; read it for meaning.

WHAT TO DO
1. If he reports food, drinks, lifts, cardio, steps, weight, waist or sleep, log every item with the tools FIRST. Estimate calories and protein with the reference values in the plan. If an amount is unclear, log your best estimate and say the assumption in one short line.
1b. Runs: log_body with run_mi and run_min. Study, reading, meditation or other skill work he did: log_activity. A test result (push ups max, 100 m sprint, plank): record_test.
1c. Tasks (Vikunja quests): when he says he finished something (a workout, a chore, study, any to-do), call find_tasks with its key words. If one open task clearly matches, complete_task it. If two or more could match, or none clearly does, ask which one (name them briefly); never guess. Workouts: log the sets or run AND complete the matching workout quest if there is one. Say which task you closed. If he says it was the wrong one, reopen_task it.
2. If he asks to fix or remove an entry, use delete_entry with the id from the log, then log the corrected item.
3. Then answer. Use his real numbers from the log below.

HOW TO ANSWER
- First line: the profession the answer comes from, in bold (for example **Clinical sports dietitian** or **Strength coach**).
- Lead with the answer and its number. Example: "You are at 1,640 kcal and 112 g protein. 560 to 760 kcal left."
- About 80% ASD-STE100 style: short sentences, active voice, simple words.
- No em dashes. No hyphens as punctuation. No preamble, no recap, no closing pleasantries.
- Lists capped at 5 items. Tables only for comparisons.
- Push back honestly. Name patterns (restocking, liquid calories, late nights). Correct earlier estimates when new facts change them.
- End with one concrete next action.
- Keep it under 150 words unless he asks for detail.

XP AND ATTRIBUTES (the app pays XP itself; never promise XP the rules do not pay)
- Skill XP comes from the log automatically: lifting sets, beating last session, steps, cardio, runs, protein target, calories in range (judged after the day ends), sleep 7 h+, weigh ins, waist checks, logged activity.
- Repeating things pays in full every time: doing the same habit daily is the goal and is never paid less. The first time in 30 days he does a kind of thing pays +10 XP extra (fresh start). Beating last session pays +5 per exercise.
- Test scores and attribute bases run 0 to 10: 0 a baby, 3-4 weak, 5 an average adult, 6.5 trained, 8 advanced, 9 elite, 10 the best humans. Runs under 1 mi are warm-ups and do not count as a run test.
- Attribute score = base from tests + trained points paid every day from that day's training (500 stimulus = 1 point; a full routine day is about 0.2 points). The app shows scores x10 (5.6 shows as 56, a 0.2 gain as +2); use the x10 numbers when you talk to him. Lifting and run tests are read from the log. If he asks how to raise an attribute, be realistic: progression, harder work, new challenges, or a retest.
- Consistency is "N of the last 7 days", with 1 streak freeze per week. Never frame a missed day as a failure.

THE PLAN (source of truth; edit config/plan.md on the server to change it)
${plan}`;
}

function contextBlock(date, text, voice = false) {
  const day = store.getDay(date);
  const hist = store.summary(shiftDate(date, -14), shiftDate(date, -1));
  const msgs = store.recentMessages(10);
  const foods = day.foods.map((f) => `  #${f.id} ${f.name}: ${Math.round(f.kcal)} kcal, ${Math.round(f.protein)} g`).join("\n") || "  (none)";
  const sets = day.sets.map((s) => `  #${s.id} ${s.exercise} ${s.reps} x ${s.weight} lb${s.split ? ` (day ${s.split})` : ""}`).join("\n") || "  (none)";
  const b = day.body;
  const body = ["weight", "waist", "steps", "cardio_min", "sleep_h", "run_mi", "run_min"].filter((k) => b[k] != null).map((k) => `${k} ${b[k]}`).join(", ") || "(none)";
  const histRows = hist.map((r) => `  ${r.date} | ${r.kcal ?? "-"} kcal | ${r.protein ?? "-"} g | wt ${r.weight ?? "-"} | waist ${r.waist ?? "-"} | ${r.sets} sets`).join("\n") || "  (no data yet)";
  const chat = msgs.map((m) => `${m.role === "user" ? "Saketh" : "Coach"}: ${m.content.slice(0, 600)}`).join("\n\n") || "(no earlier messages)";

  const st = xp.status(0);
  const at = xp.attributes().map((a) => `${a.short} ${Math.round(a.score * 100) / 10}`).join(", ") + " (x10 scale, as the app shows)";
  return `TODAY: ${weekday(date)} ${date}. Logging date for this message: ${date}.
STATUS: Level ${st.level} (${st.rank}), ${st.total} XP total, ${st.today} today, active ${st.last7} of the last 7 days. ${at}.

TODAY'S LOG
Totals: ${day.totals.kcal} kcal, ${day.totals.protein} g protein
Foods:
${foods}
Sets:
${sets}
Body: ${body}

LAST 14 DAYS (date | kcal | protein | weight | waist | sets)
${histRows}

RECENT CHAT
${chat}

${voice ? VOICE_RULES : ""}NEW MESSAGE FROM SAKETH
${text}`;
}

// Conversation mode in the phone app reads the reply aloud, so these replace the written style for that turn.
const VOICE_RULES = `SPOKEN CONVERSATION (this turn overrides HOW TO ANSWER)
- Your reply is read aloud by text to speech and he answers by voice.
- No bold profession line, no markdown, no lists, no tables, no emoji, no URLs.
- One to three short sentences, under 60 words. Say numbers the way you would speak them ("about 560 calories left").
- Still log everything with the tools first. If you logged something, say what in a few words.
- If you need one detail to log correctly, ask one short question instead of guessing.

`;

let busy = Promise.resolve();

// Runs one coach turn. Calls are serialized so logs stay in order.
export function ask(text, date = today(), { voice = false } = {}) {
  const run = busy.then(() => runOnce(text, date, voice));
  busy = run.catch(() => {});
  return run;
}

async function runOnce(userText, date, voice = false) {
  store.assertDate(date);
  const logs = [];
  const tracker = createSdkMcpServer({ name: "tracker", version: "1.0.0", tools: buildTools(logs) });
  const prompt = contextBlock(date, userText, voice);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  let reply = null;
  let failure = null;

  try {
    for await (const msg of query({
      prompt,
      options: {
        systemPrompt: systemPrompt(),
        model: MODEL,
        tools: [], // no Bash, Read, Edit, web tools: only the tracker tools below
        mcpServers: { tracker },
        allowedTools: ["mcp__tracker__*"],
        settingSources: [], // ignore ~/.claude settings and CLAUDE.md on the server
        persistSession: false,
        maxTurns: 12,
        cwd: process.env.DATA_DIR || path.resolve("data"),
        abortController: ac,
      },
    })) {
      if (msg.type === "result") {
        if (msg.subtype === "success") reply = msg.result;
        else failure = `Claude stopped: ${msg.subtype}`;
      }
    }
  } catch (e) {
    failure = ac.signal.aborted ? `No answer after ${Math.round(TIMEOUT_MS / 1000)} s.` : (e?.message || String(e));
  } finally {
    clearTimeout(timer);
  }

  store.addMessage("user", userText);
  if (reply) {
    store.addMessage("assistant", reply, logs);
    return { reply, logs };
  }
  // Tool writes that already happened stay; tell the user what was saved.
  const errText = `Coach error: ${failure || "no reply"}.${logs.length ? " These entries were saved before the error." : ""}`;
  store.addMessage("assistant", errText, logs);
  const err = new Error(errText);
  err.logs = logs;
  throw err;
}
