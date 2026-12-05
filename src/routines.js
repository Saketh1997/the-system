// Routines: named scenes over the fleet ("goodnight": pause everything, lock the computer, Do Not Disturb on),
// said by a phrase, run at a time of day, or started when a device's state crosses a line (phone battery < 15%).
// Stored in the meta table ("routines"); edited over HTTP (/api/routines) or by Optimus (save_routine).
//
// A routine: { name, phrases: [...], say?, steps: [...], schedule?: { time: "HH:MM", days: [0-6] }, trigger?: cond, enabled }
// Steps:   { device, tool, args }        a device tool; device: a name, a kind, "all", or "here" (the one he talks from)
//          { wait: seconds }             at most 600
//          { if: cond, then: [...], else: [...] }
//          { routine: "name" }           another routine
// cond:    { device, field, op, value }  field: battery, charging, playing, online, volume, muted, dnd, network;
//                                        op: < > <= >= = !=
import { z } from "zod";
import { getMeta, setMeta } from "./db.js";
import * as fleet from "./fleet.js";
import { runOn } from "./phone.js";

const TZ = process.env.TZ || "America/New_York";
const TRIGGER_EVERY_MS = 10 * 60_000;

export const DEFAULT_ROUTINES = [
  {
    name: "goodnight", enabled: true,
    phrases: ["goodnight", "good night", "goodnight optimus", "good night optimus"],
    say: "Goodnight. Everything is paused and Do Not Disturb is on.",
    steps: [
      { device: "all", tool: "media_control", args: { action: "pause" } },
      { device: "computer", tool: "screen_action", args: { action: "lock" } },
      { device: "phone", tool: "do_not_disturb", args: { on: true } },
    ],
  },
  {
    name: "good morning", enabled: true,
    phrases: ["good morning optimus", "morning optimus"],
    say: "Good morning. Do Not Disturb is off.",
    steps: [{ device: "phone", tool: "do_not_disturb", args: { on: false } }],
  },
  {
    name: "study mode", enabled: true,
    phrases: ["study mode", "start study mode", "focus mode", "start focus mode"],
    say: "Study mode: music paused, Do Not Disturb on, 50 minute timer.",
    steps: [
      { device: "all", tool: "media_control", args: { action: "pause" } },
      { device: "phone", tool: "do_not_disturb", args: { on: true } },
      { device: "phone", tool: "set_timer", args: { seconds: 3000, label: "Study" } },
    ],
  },
  {
    name: "end study mode", enabled: true,
    phrases: ["end study mode", "stop study mode", "study mode off", "focus mode off", "end focus mode"],
    say: "Study mode is off.",
    steps: [{ device: "phone", tool: "do_not_disturb", args: { on: false } }],
  },
  {
    name: "phone battery low", enabled: false,
    phrases: [],
    trigger: { device: "phone", field: "battery", op: "<", value: 15 },
    steps: [{ if: { device: "phone", field: "charging", op: "=", value: false }, then: [{ device: "computer", tool: "speak", args: { text: "Your phone battery is low." } }] }],
  },
];

const cond = z.object({ device: z.string(), field: z.enum(["battery", "charging", "playing", "online", "volume", "muted", "dnd", "network"]), op: z.enum(["<", ">", "<=", ">=", "=", "!="]), value: z.union([z.number(), z.boolean(), z.string()]) });
const step = z.lazy(() => z.union([
  z.object({ device: z.string(), tool: z.string(), args: z.record(z.string(), z.any()).optional() }),
  z.object({ wait: z.number().min(0).max(600) }),
  z.object({ if: cond, then: z.array(step), else: z.array(step).optional() }),
  z.object({ routine: z.string() }),
]));
export const routineSchema = z.object({
  name: z.string().min(1).max(60),
  phrases: z.array(z.string().max(80)).max(10).default([]),
  say: z.string().max(300).optional(),
  steps: z.array(step).min(1).max(30),
  schedule: z.object({ time: z.string().regex(/^\d{2}:\d{2}$/), days: z.array(z.number().int().min(0).max(6)).default([0, 1, 2, 3, 4, 5, 6]) }).optional(),
  trigger: cond.optional(),
  enabled: z.boolean().default(true),
});

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\b(hey|please)\b/g, " ").replace(/\s+/g, " ").trim();

export function routines() {
  const raw = getMeta("routines");
  if (raw == null) { setMeta("routines", JSON.stringify(DEFAULT_ROUTINES)); return structuredClone(DEFAULT_ROUTINES); }
  try { return JSON.parse(raw); } catch { return []; }
}
function save(list) { setMeta("routines", JSON.stringify(list)); }

export function getRoutine(name) {
  const n = norm(name);
  return routines().find((r) => norm(r.name) === n || (r.phrases || []).some((p) => norm(p) === n)) || null;
}

/** The routine a whole sentence names by one of its phrases ("goodnight"), or null. */
export function matchRoutine(text) {
  const n = norm(text).replace(/^optimus /, "");
  if (!n || n.split(" ").length > 6) return null;
  return routines().find((r) => (r.phrases || []).some((p) => norm(p) === n)) || null;
}

/** Adds or replaces a routine (validated). */
export function saveRoutine(r) {
  const v = routineSchema.parse(r);
  save([...routines().filter((x) => norm(x.name) !== norm(v.name)), v]);
  return v;
}

export function deleteRoutine(name) {
  const list = routines();
  const left = list.filter((x) => norm(x.name) !== norm(name));
  save(left);
  return left.length < list.length;
}

async function check(c, ctx) {
  let s;
  try { s = await fleet.state(fleet.resolve(c.device), `routine`); } catch { s = { online: false }; }
  const v = c.field === "playing" ? s.playing?.state === "playing" : s[c.field];
  if (v === undefined || v === null) return false;
  const x = c.value;
  switch (c.op) {
    case "<": return v < x; case ">": return v > x; case "<=": return v <= x; case ">=": return v >= x;
    case "=": return v === x || String(v) === String(x); case "!=": return v !== x && String(v) !== String(x);
  }
  return false;
}

/** Runs a routine's steps in order; a failed step is reported and the rest go on. Returns what to say. */
export async function runRoutine(r, ctx, depth = 0) {
  if (depth > 3) return "Routines nest too deep.";
  const fails = [];
  const runSteps = async (steps) => {
    for (const s of steps || []) {
      try {
        if (s.wait != null) await new Promise((res) => setTimeout(res, Math.min(600, s.wait) * 1000));
        else if (s.if) await runSteps((await check(s.if, ctx)) ? s.then : s.else);
        else if (s.routine) { const sub = getRoutine(s.routine); if (sub) await runRoutine(sub, ctx, depth + 1); else fails.push(`no routine "${s.routine}"`); }
        else if (s.tool) {
          const dev = /^(here|this)$/i.test(s.device || "") ? "" : s.device;
          const res = await runOn(dev, s.tool, s.args || {}, ctx);
          if (!res.ok) fails.push(`${s.device}: ${res.text}`);
        }
      } catch (e) { fails.push(`${s.device || "step"}: ${e.message}`); }
    }
  };
  await runSteps(r.steps);
  console.log(`[routine] ${r.name}${fails.length ? ` (${fails.length} failed: ${fails.join("; ").slice(0, 200)})` : " ok"}`);
  const said = r.say || `Done: ${r.name}.`;
  return fails.length ? `${said} Some steps failed: ${fails.join("; ")}.` : said;
}

// ------------------------------------------------------------------ schedule and triggers
const ranToday = new Map(); // name -> date
const lastTrigger = new Map(); // name -> was true
const nowParts = () => {
  const d = new Date();
  const hm = d.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
  const date = d.toLocaleDateString("en-CA", { timeZone: TZ });
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  return { hm, date, day };
};

export async function tickSchedule() {
  const { hm, date, day } = nowParts();
  for (const r of routines()) {
    if (!r.enabled || !r.schedule || r.schedule.time !== hm || !(r.schedule.days || []).includes(day) || ranToday.get(r.name) === date) continue;
    ranToday.set(r.name, date);
    await runRoutine(r, { logs: [], writes: 0, from: `routine ${r.name}` }).catch((e) => console.error(`[routine] ${r.name}: ${e.message}`));
  }
}

export async function tickTriggers() {
  for (const r of routines()) {
    if (!r.enabled || !r.trigger) continue;
    const on = await check(r.trigger).catch(() => false);
    if (on && !lastTrigger.get(r.name)) await runRoutine(r, { logs: [], writes: 0, from: `routine ${r.name}` }).catch(() => {});
    lastTrigger.set(r.name, on);
  }
}

export function startRoutines() {
  setInterval(() => tickSchedule().catch(() => {}), 30_000).unref?.();
  setInterval(() => tickTriggers().catch(() => {}), TRIGGER_EVERY_MS).unref?.();
}

// ------------------------------------------------------------------ tools
export const ROUTINE_TOOLS = [
  {
    group: "routines", name: "run_routine", write: true,
    description: "Run one of Saketh's routines (scenes over his devices) by name, e.g. goodnight, study mode.",
    examples: ["goodnight", "start study mode", "run the goodnight routine", "end study mode"],
    params: { name: z.string() },
    run: async (a, ctx) => {
      const r = getRoutine(a.name);
      if (!r) throw new Error(`No routine "${a.name}". Routines: ${routines().map((x) => x.name).join(", ")}.`);
      ctx.logs?.push(`Routine: ${r.name}`);
      return runRoutine(r, ctx);
    },
  },
  {
    group: "routines", name: "list_routines",
    description: "List Saketh's routines: name, phrases, schedule, trigger and steps.",
    examples: ["what routines do I have", "show my routines", "what does goodnight do"],
    params: {},
    run: async () => JSON.stringify(routines()),
  },
  {
    group: "routines", name: "save_routine", write: true,
    description: "Create or replace a routine. steps: JSON array of steps ({device, tool, args} | {wait: seconds} | {if: {device, field, op, value}, then: [...], else: [...]}). schedule: {time: \"HH:MM\", days: [0-6, 0 = Sunday]} to run it at a time. Read list_routines first to see the format.",
    examples: ["make a routine called movie night that pauses everything and mutes the phone", "every weekday at 6:30 turn off do not disturb", "add a routine"],
    params: {
      name: z.string(), phrases: z.array(z.string()).optional(), say: z.string().optional(),
      steps: z.string().describe("JSON array of steps"),
      schedule: z.object({ time: z.string(), days: z.array(z.number()).optional() }).optional(),
      enabled: z.boolean().optional(),
    },
    run: async (a, ctx) => {
      let steps;
      try { steps = JSON.parse(a.steps); } catch { throw new Error("steps must be a JSON array."); }
      const old = getRoutine(a.name);
      const r = saveRoutine({ ...(old || {}), name: a.name, phrases: a.phrases ?? old?.phrases ?? [], say: a.say ?? old?.say, steps, schedule: a.schedule ?? old?.schedule, enabled: a.enabled ?? true });
      ctx.logs?.push(`Routine saved: ${r.name}`);
      return `Saved routine "${r.name}" (${r.steps.length} steps${r.schedule ? `, at ${r.schedule.time}` : ""}).`;
    },
  },
  {
    group: "routines", name: "delete_routine", write: true,
    description: "Delete a routine by name.",
    examples: ["delete the movie night routine"],
    params: { name: z.string() },
    run: async (a) => (deleteRoutine(a.name) ? `Deleted "${a.name}".` : `No routine "${a.name}".`),
  },
];

export function loadRoutineTools(box) {
  box.removeGroup("routines");
  for (const t of ROUTINE_TOOLS) box.add(t);
}
