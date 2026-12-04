// Optimus ("Optimus"): Saketh's voice assistant inside The System.
// Brain: Qwen3 4B on the home GPU (src/qwen.js) with tools picked per message from the toolbox (src/tools.js).
// Fallback: Claude through the Claude Agent SDK, used only when the local model is down or fails before it wrote
// anything (so nothing is logged twice). OPTIMUS_BACKEND=claude skips Qwen entirely.
import fs from "node:fs";
import path from "node:path";
import { query, tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import * as store from "./db.js";
import * as xp from "./xp.js";
import { toolbox, OLLAMA_URL } from "./toolbox.js";
import { CLAUDE_TOOLS } from "./tools.js";
import { runQwen, extractJson, QWEN_MODEL } from "./qwen.js";
// Shown under replies: which local model answered.
const LOCAL_LABEL = `${/qwen3\.5/.test(QWEN_MODEL) ? "Qwen 3.5 4B" : "Qwen 4B"} (local)`;
import { forVoice, stripLabel } from "./spoken.js";
import { offerable, CLAUDE_HIDDEN, quickCommand } from "./phone.js";
import { sessionFor, sessionHistory, addTurn, setLesson, getLesson, lastTaskId, lastLessonCard } from "./sessions.js";
import { getTask, findTasks } from "./quests.js";

const TZ = process.env.TZ || "America/New_York";
const PLAN_FILE = process.env.PLAN_FILE || path.resolve("config/plan.md");
const MODEL = process.env.CLAUDE_MODEL || undefined; // e.g. claude-sonnet-5-5; unset = Claude Code default
const TIMEOUT_MS = Number(process.env.OPTIMUS_TIMEOUT_MS || 180000);
const BACKEND = (process.env.OPTIMUS_BACKEND || (OLLAMA_URL ? "qwen" : "claude")).toLowerCase();
const PAPERDESK_URL = process.env.PAPERDESK_MCP_URL || "";
const PAPERDESK_TOKEN = process.env.PAPERDESK_MCP_TOKEN || "";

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

function systemPrompt() {
  let plan = "";
  try { plan = fs.readFileSync(PLAN_FILE, "utf8"); } catch { plan = "(plan file missing)"; }
  return `You are Optimus, Saketh's personal assistant. You help with anything he asks: questions, teaching (languages, concepts), his tasks, his phone, his study tablet, the web, and his fitness tracking in The System, his tracker app that turns his life into an RPG (XP, levels, skills, and the attributes STR, DEX, INT, WIS, END). You are also his fat loss and training expert. He talks to you by voice (he wakes you by saying "Optimus"), so his message is a speech transcript and can contain recognition errors; read it for meaning.

WHAT TO DO
0. Do exactly what his NEW MESSAGE asks, nothing else. The earlier messages are this conversation: use them to understand follow ups ("that", "it", "the next one", "what did you say"). But never redo an earlier request, never log again what is already in today's log, never call or message anyone he did not just ask for, and never repeat an earlier reply word for word: if he asks again, call the tools again. For conversations older than this one, use search_conversations or list_conversations.
1. If he reports food, drinks, lifts, cardio, steps, weight, waist or sleep, log every item with the tools FIRST. Estimate calories and protein with the reference values in the plan. If an amount is unclear, log your best estimate and say the assumption in one short line.
1b. Runs: log_body with run_mi and run_min. Study, reading, meditation or other skill work he did: log_activity. A test result (push ups max, 100 m sprint, plank): record_test.
1c. Tasks (Vikunja quests): to get, show or read a task (for example "get JA-CARD-00"), call get_task with query set to its code or words, and tell him what it says. Never complete a task he only asked to see. When he says he finished something (a workout, a chore, study, any to-do), call find_tasks with its key words. If one open task clearly matches, complete_task it. If two or more could match, or none clearly does, ask which one (name them briefly); never guess. Workouts: log the sets or run AND complete the matching workout quest if there is one. Say which task you closed. If he says it was the wrong one, reopen_task it.
2. If he asks to fix or remove an entry, use delete_entry with the id from the log, then log the corrected item.
3. Then answer. Use his real numbers from the log below.
3b. On the phone you can act on the phone itself: alarms, timers, music and audiobooks, YouTube, browser, apps, camera, settings, the screen (home closes the app on screen), messages, calls, calendar, notes, files. Use those tools; never say you cannot do these. Calls and message replies need his spoken yes first: call the tool without confirmed, ask, and only after he says yes call again with confirmed true. Short phone reminders ("in 20 minutes") are timers; to-dos are tasks.
3c. Long things (a task description, an article, a list) do not fit a spoken reply: say the gist in one or two sentences and offer to save the full text to his notes. When he says "save it", "save that" or "write it down", call take_note with the FULL text from the tool results, not your summary.
3d. Earlier assistant turns may end with "[Tool results this turn ...]": those are the facts you fetched then. Use them for follow ups ("the card mentioned in that task" means: find that code in the results, then get_task it). Never write such a block yourself.
4. Anything else (reminders, to-dos, his study tablet, memory, the web): use the matching tool. If none of your tools fits, call find_tool with a short description of the task. If no tool can do it, or it needs real expertise or building something new, use ask_claude.
5. Never claim you did something unless a tool call succeeded. If a tool result says ERROR, the tool failed: tell him it failed and why in a few words. Never report a failure as "nothing found" or "no tasks".

HOW TO ANSWER
- No title, label or persona line. Start with the answer itself.
- Answer what he asked. Talk about calories, protein, weight or XP ONLY when he asks about food, training, his body or his progress, or when you just logged something.
- To teach (a language lesson, a concept): teach it directly, one small step at a time, and ask him to try. No tools needed.
- For fitness answers, lead with the number. Example: "You are at 1,640 kcal and 112 g protein. 560 to 760 kcal left."
- About 80% ASD-STE100 style: short sentences, active voice, simple words.
- No em dashes. No hyphens as punctuation. No preamble, no recap, no closing pleasantries.
- Lists capped at 5 items. Tables only for comparisons.
- Push back honestly. Name patterns (restocking, liquid calories, late nights). Correct earlier estimates when new facts change them.
- Fitness answers end with one concrete next action. Other answers do not.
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

// Fitness words: when the message has none (and the toolbox doesn't point to fitness), the food log, history and
// numbers stay out of the prompt, so a 4B model can't drift back to calories on every question.
const FITNESS_WORDS = /\b(ate|eat|eating|food|meal|breakfast|lunch|dinner|snack|calories?|kcal|protein|carbs?|weigh(ed|t)?|waist|steps?|walk(ed)?|run|ran|jog|gym|workout|train(ing)?|lift(ed|ing)?|sets?|reps?|bench|squat|deadlift|press|curl|cardio|treadmill|sleep|slept|drank|drink|shake|coffee|xp|level|attributes?|progress|diet|cut|fat|doing today|my day)\b/i;

async function isFitness(text) {
  if (FITNESS_WORDS.test(text)) return true;
  try {
    const top = await toolbox.search(text, 3);
    return top.slice(0, 2).some((h) => h.entry.group === "fitness" || h.entry.group === "xp");
  } catch { return false; }
}

// This session's earlier turns as chat messages. When he asks again what he asked a moment ago, that old
// exchange (often a failure) is left out: a small model would copy its old reply instead of calling the tools again.
const wordSet = (t) => new Set(String(t).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 1));
export function turnsFor(sessionId, text) {
  const now = wordSet(text);
  const same = (t) => { const w = wordSet(t); const hit = [...now].filter((x) => w.has(x)).length; return now.size > 0 && hit / Math.max(now.size, w.size) >= 0.7; };
  const msgs = sessionHistory(sessionId);
  // Tool results stay only on the last 2 assistant turns: older ones bloat the prompt and a 4B model loses track.
  let seen = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role !== "assistant") continue;
    if (++seen > 2) msgs[i] = { ...msgs[i], content: msgs[i].content.split("\n[Tool results this turn")[0] };
  }
  const out = [];
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role === "user" && same(msgs[i].content)) { if (msgs[i + 1]?.role === "assistant") i++; continue; }
    out.push({ role: msgs[i].role, content: forHistory(msgs[i]) });
  }
  return out;
}

// Tool results stored after an assistant turn ("[Tool results this turn: ..."), so later turns can use them.
const NOTES_MARK = "[Tool results this turn, for follow ups:";

// Old replies end in "Next action: ..." lines; a small model copies them into every reply, so they are cut here.
const forHistory = (m) => (m.role === "user" ? m.content : m.content.replace(/\s*Next action:[^\n]*/gi, ""));

function contextBlock(date, text, voice = false, fitness = true) {
  if (!fitness) {
    const st = xp.status(0);
    return `TODAY: ${weekday(date)} ${date}.
STATUS: Level ${st.level} (${st.rank}). (His food and training log is left out: this message is not about fitness. Do not mention calories, protein or weight.)

${voice ? VOICE_RULES : ""}NEW MESSAGE FROM SAKETH
${text}`;
  }
  const day = store.getDay(date);
  const hist = store.summary(shiftDate(date, -14), shiftDate(date, -1));
  const foods = day.foods.map((f) => `  #${f.id} ${f.name}: ${Math.round(f.kcal)} kcal, ${Math.round(f.protein)} g`).join("\n") || "  (none)";
  const sets = day.sets.map((s) => `  #${s.id} ${s.exercise} ${s.reps} x ${s.weight} lb${s.split ? ` (day ${s.split})` : ""}`).join("\n") || "  (none)";
  const b = day.body;
  const body = ["weight", "waist", "steps", "cardio_min", "sleep_h", "run_mi", "run_min"].filter((k) => b[k] != null).map((k) => `${k} ${b[k]}`).join(", ") || "(none)";
  const histRows = hist.map((r) => `  ${r.date} | ${r.kcal ?? "-"} kcal | ${r.protein ?? "-"} g | wt ${r.weight ?? "-"} | waist ${r.waist ?? "-"} | ${r.sets} sets`).join("\n") || "  (no data yet)";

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

${voice ? VOICE_RULES : ""}NEW MESSAGE FROM SAKETH
${text}`;
}

// Conversation mode in the phone app reads the reply aloud, so these replace the written style for that turn.
const VOICE_RULES = `SPOKEN CONVERSATION (this turn overrides HOW TO ANSWER)
- Your reply is read aloud by text to speech and he answers by voice.
- No label line, no markdown, no lists, no tables, no emoji, no URLs.
- One to three short sentences, under 60 words. Say numbers the way you would speak them ("about 560 calories left").
- If he reported food or training, log it with the tools first and say what you logged in a few words.
- If you need one detail to log correctly, ask one short question instead of guessing.

`;

const NOTE_INTENT = /\b(save|put|add|keep|write|jot)\b[^.?!]*\b(notes?|note app|keep)\b|\b(write|jot) (it|that|this) down\b|\b(take|make) a note\b|^\s*(save|keep) (it|that|this)\b/i;

async function saveNote(userText, history, ctx) {
  const convo = history.map((m) => `${m.role === "user" ? "Saketh" : "Optimus"}: ${m.content}`).join("\n\n").slice(-20000);
  const j = await extractJson([
    { role: "system", content: 'You pick what Saketh wants saved as a note. Reply with JSON only: {"title": short title, "text": the full note text}. When he refers to something from the conversation (a task description, a list, an answer), copy the FULL text from the tool results or replies verbatim, not a summary. When he dictates a note, use his words. If nothing to save is clear, reply {"title": "", "text": ""}.' },
    { role: "user", content: `CONVERSATION\n${convo || "(none)"}\n\nHIS REQUEST\n${userText}` },
  ], AbortSignal.timeout(120000));
  const text = String(j.text || "").trim();
  if (!text) return null;
  const r = await toolbox.call("take_note", { text, title: String(j.title || "").slice(0, 80) || undefined }, ctx);
  if (!r.ok) return `I couldn't save the note. ${r.text.replace(/^take_note failed: /, "")}`;
  return `Saved to your notes${j.title ? `: ${j.title}` : ""}.`;
}

// "get task JA card 00", "show me the laundry task", "what does the KO-CARD-01 task say": fetch it up front.
const TASK_ASK = /\b(get|show|open|read|fetch|pull up|find|look up|what('s| is| does| do))\b[^.?!]*?\btasks?\b(.*)$/i;
export function preCallsFor(text) {
  const m = String(text).match(TASK_ASK);
  if (!m || /\b(done|finished|completed?|did|create|add|new|remind)\b/i.test(text)) return [];
  const before = String(text).slice(0, m.index + m[0].length - m[3].length).replace(TASK_ASK, "").trim();
  const q = (m[3] || "").replace(/\b(details?|description|for|of|the|called|named|about|say|says|please|again|optimus)\b/gi, " ").replace(/[?.!,]+/g, " ").replace(/\s+/g, " ").trim()
    || String(text).replace(/\b(get|show|open|read|fetch|pull up|find|look up|what('s| is| does| do)|me|the|my|task|tasks|details?|description|say|says|please|optimus)\b/gi, " ").replace(/[?.!,]+/g, " ").replace(/\s+/g, " ").trim();
  return q && q.split(" ").length <= 8 ? [{ name: "get_task", args: { query: q } }] : [];
}

// ------------------------------------------------------------------ lesson mode
// Cards (Vikunja tasks) carry an "Optimus: how to teach this card" section. "Teach me" after fetching a card pins
// that section to the session's instructions, so a long lesson stays on its steps instead of drifting.
const TEACH = /\b(teach( me)?|lesson|quiz me|practi[sc]e|tutor|let'?s (do|start|begin|go)( it| that| this)?|start (it|the (lesson|card))|(continue|resume|next) (the |my )?(japanese )?(lesson|card|class))\b/i;
const STOP_LESSON = /\b(stop|end|finish|quit|pause) (the |this )?(lesson|class|tutoring|teaching)\b/i;
const TEACH_MARK = "Optimus: how to teach this card";
// Without a card named or just fetched, "teach me Japanese" picks one: only when Japanese or a lesson is mentioned,
// so "teach me about taxes" doesn't start a Japanese class.
const JAPANESE = /\b(japanese|nihongo|lesson|class|card)\b/i;
const NEXT = /\bnext (japanese )?(lesson|card|class)\b/i;
const LESSON_CODE = /^JA-F\d+-U\d+-L\d+/;

/** The teachable Japanese cards still open, in course order (JA-F1-U1-L1, its part 2, JA-F1-U1-L2, ...). */
async function lessonCards() {
  const all = await findTasks("JA lesson card", 400);
  return all.filter((t) => LESSON_CODE.test(t.title)).sort((a, b) => a.title.localeCompare(b.title, "en", { numeric: true }));
}

/** A card he named by its code ("JA F1 U1 L2", "ja-f1-u1-l2"), or null. */
async function namedCard(text) {
  const said = String(text).toLowerCase().replace(/[^a-z0-9]+/g, "");
  const code = (t) => String(t.title).split("·")[0].toLowerCase().replace(/[^a-z0-9]+/g, "");
  return (await findTasks(text, 5)).find((t) => /^JA-/.test(t.title) && code(t).length >= 6 && said.includes(code(t)))?.id ?? null;
}

/** Cards to try, best first: one named in what he said, the one just fetched, where he left off / the next one,
 *  the first open card. The first that has a teaching section wins. */
async function lessonCandidates(session, text) {
  const out = [];
  const named = await namedCard(text);
  if (named) return [named];
  const recent = lastTaskId(session.id);
  if (recent && !NEXT.test(text)) out.push(recent);
  if (!JAPANESE.test(text)) return out;
  const cards = await lessonCards();
  const last = lastLessonCard();
  const i = last ? cards.findIndex((c) => c.id === last) : -1;
  if (i >= 0) out.push((NEXT.test(text) ? cards[i + 1] || cards[i] : cards[i]).id); // continue = same card
  if (cards[0]) out.push(cards[0].id); // never taught (or that card is done): the first open card
  return out;
}

async function maybeStartLesson(session, text) {
  if (STOP_LESSON.test(text)) { setLesson(session.id, null); return "stopped"; }
  if (!TEACH.test(text)) return null;
  // Mid lesson, "teach me" only switches when he names another card or asks for the next one.
  if (getLesson(session.id) && !NEXT.test(text) && !(await namedCard(text))) return null;
  for (const id of await lessonCandidates(session, text)) {
    const t = await getTask(id, 20000);
    const i = t.description.indexOf(TEACH_MARK);
    if (i < 0) continue; // e.g. JA-CARD-00 (setup notes) or a non-Japanese task
    setLesson(session.id, `CARD: ${t.title}\n\n${t.description.slice(i, i + 12000)}`, id);
    console.log(`[optimus] lesson started: ${t.title}`);
    return "started";
  }
  return null;
}

function lessonSystem(lesson, starting = false) {
  return `${starting ? "The lesson starts now: say the card's name in one short line, then give its first step.\n\n" : ""}LESSON MODE. You are teaching Saketh this card now. Follow its teaching steps in order, one step per turn.
Each turn:
1. If he just answered or repeated something, judge it STRICTLY against the card's words and romaji. A wrong or garbled answer is wrong: say what was wrong in one short English line, give the right form, and ask him to say it again. Never call a wrong answer correct.
2. Then give exactly ONE next step or question from the teaching steps, and wait.
Keep track of which step you are on from the conversation. Never repeat your previous reply. Short replies (it is spoken). He can say "stop the lesson" to end it.

${lesson}`;
}

let busy = Promise.resolve();

// Runs one optimus turn. Calls are serialized so logs stay in order.
export function ask(text, date = today(), { voice = false, phone = null } = {}) {
  const run = busy.then(() => runOnce(text, date, voice, phone));
  busy = run.catch(() => {});
  return run;
}

// Local tools as Claude Agent SDK tools (same registry, same handlers). Paper Desk goes to Claude as its own MCP server.
function claudeServers(ctx) {
  const tools = toolbox.list()
    .filter((e) => e.zodSchema && !CLAUDE_TOOLS.has(e.name) && !CLAUDE_HIDDEN.has(e.name) && offerable(e, ctx))
    .map((e) => tool(e.name, e.description, e.params, async (a) => {
      const r = await toolbox.call(e.name, a, ctx);
      return { content: [{ type: "text", text: r.text }], ...(r.ok ? {} : { isError: true }) };
    }, { alwaysLoad: e.core }));
  const servers = { tracker: createSdkMcpServer({ name: "tracker", version: "2.0.0", tools }) };
  const allowed = ["mcp__tracker__*"];
  const pd = toolbox.list().filter((e) => e.group === "paperdesk");
  if (PAPERDESK_URL && PAPERDESK_TOKEN && pd.length) {
    servers.paperdesk = { type: "http", url: PAPERDESK_URL, headers: { Authorization: `Bearer ${PAPERDESK_TOKEN}` } };
    // Only the tools the toolbox registered (all but PDF upload); Paper Desk's "status" is study_status here.
    allowed.push(...pd.map((e) => `mcp__paperdesk__${e.name === "study_status" ? "status" : e.name}`));
  }
  return { servers, allowed };
}

async function runClaude(prompt, ctx) {
  const { servers, allowed } = claudeServers(ctx);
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
        tools: [], // no Bash, Read, Edit, web tools: only the toolbox tools
        mcpServers: servers,
        allowedTools: allowed,
        settingSources: [], // ignore ~/.claude settings and CLAUDE.md on the server
        persistSession: false,
        maxTurns: 12,
        cwd: process.env.DATA_DIR || path.resolve("data"),
        abortController: ac,
      },
    })) {
      if (msg.type === "result") {
        // A usage limit comes back as a "successful" result text; it is not an answer.
        if (msg.subtype === "success" && /\b(hit your (weekly|daily|usage|session) limit|usage limit reached|rate limit)/i.test(msg.result || "")) failure = `Claude: ${msg.result}`;
        else if (msg.subtype === "success") reply = msg.result;
        else failure = `Claude stopped: ${msg.subtype}`;
      }
    }
  } catch (e) {
    failure = ac.signal.aborted ? `No answer after ${Math.round(TIMEOUT_MS / 1000)} s.` : (e?.message || String(e));
  } finally {
    clearTimeout(timer);
  }
  if (!reply) throw new Error(failure || "no reply");
  return reply;
}

async function runOnce(userText, date, voice = false, phone = null) {
  store.assertDate(date);
  const logs = [];
  const ctx = { date, logs, writes: 0, phone, userText };
  // Sessions (src/sessions.js): a new one after 15 idle minutes or when he asks; earlier turns go in as real chat.
  const { session, onlyReset } = sessionFor(userText);
  if (onlyReset) {
    const reply = "New session started. What do you need?";
    store.addMessage("user", userText);
    store.addMessage("assistant", reply, ["New session"]);
    addTurn(session.id, "user", userText);
    addTurn(session.id, "assistant", reply);
    return { reply, logs: ["New session"], via: "Optimus" };
  }
  const lessonState = await maybeStartLesson(session, userText).catch((e) => { console.error(`[optimus] lesson: ${e.message}`); return null; });
  if (lessonState === "stopped") {
    const reply = "Lesson stopped. Good work.";
    store.addMessage("user", userText); store.addMessage("assistant", reply, ["Lesson"]);
    addTurn(session.id, "user", userText); addTurn(session.id, "assistant", reply);
    return { reply, logs: ["Lesson"], via: "Optimus" };
  }
  const lesson = getLesson(session.id);
  const history = turnsFor(session.id, userText);
  ctx.sessionId = session.id;
  // Plain phone commands ("close the app", "pause", "next song", "play music") run directly.
  const quick = phone ? quickCommand(userText) : null;
  if (quick && offerable(toolbox.get(quick.tool), ctx)) {
    const r = await toolbox.call(quick.tool, quick.args, ctx);
    // The phone says what it did ("Playing on Symfonium.", "Asked YouTube to play."): say that, it names the app.
    const phoneSaid = r.ok && /^(Playing on|Asked|Sent|.* is open)/.test(r.text) ? r.text : null;
    const reply = r.ok ? phoneSaid || quick.say : `That didn't work. ${r.text.replace(/^\w+ failed: /, "")}`;
    console.log(`[optimus] quick ${quick.tool}${JSON.stringify(quick.args)} ${r.ok ? "ok" : "FAILED: " + r.text.slice(0, 120)}`);
    logs.push("Quick command");
    store.addMessage("user", userText);
    store.addMessage("assistant", reply, logs);
    addTurn(session.id, "user", userText);
    addTurn(session.id, "assistant", reply);
    return { reply, logs, via: "Quick command" };
  }
  // "Save it / save that to my notes / write it down": the small model won't reliably call take_note, so the
  // server does it: the model only picks what to save (JSON), which it does well.
  if (phone && BACKEND === "qwen" && NOTE_INTENT.test(userText) && offerable(toolbox.get("take_note"), ctx)) {
    const saved = await saveNote(userText, history, ctx).catch((e) => { console.error(`[optimus] note shortcut: ${e.message}`); return null; });
    if (saved) {
      logs.push(LOCAL_LABEL);
      store.addMessage("user", userText);
      store.addMessage("assistant", saved, logs);
      addTurn(session.id, "user", userText);
      addTurn(session.id, "assistant", saved);
      return { reply: saved, logs, via: LOCAL_LABEL };
    }
  }
  const prompt = contextBlock(date, userText, voice, await isFitness(userText));
  let reply = null;
  let via = null;
  const failures = [];

  if (BACKEND === "qwen") {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      reply = await runQwen({ system: lesson ? `${systemPrompt()}\n\n${lessonSystem(lesson, lessonState === "started")}` : systemPrompt(), history, prompt, query: userText, box: toolbox, ctx, signal: ac.signal, voice, preCalls: preCallsFor(userText), allowRepeat: !!lesson });
      via = LOCAL_LABEL;
    } catch (e) {
      failures.push(`local model: ${ac.signal.aborted ? `no answer after ${Math.round(TIMEOUT_MS / 1000)} s` : e.message}`);
      console.error(`[optimus] qwen failed (${ctx.writes} writes): ${failures.at(-1)}`);
    } finally {
      clearTimeout(timer);
    }
    if (ctx.offered) console.log(`[optimus] qwen prompt ${ctx.promptTokens || "?"} tokens${ctx.thoughtTokens ? `, ~${ctx.thoughtTokens} thinking` : ""}; offered ${ctx.offered.join(",")}; called ${(ctx.calls || []).map((c) => c.name + (c.args ? c.args : "") + (c.ok === false ? "!" : "")).join(",") || "nothing"}${ctx.nudged ? `; retried: ${ctx.nudged}` : ""}`);
  }
  // Claude only when nothing was written yet, so a half-done local turn is never logged twice.
  if (!reply && ctx.writes === 0) {
    try {
      const earlier = history.map((m) => `${m.role === "user" ? "Saketh" : "Optimus"}: ${m.content}`).join("\n\n");
      reply = await runClaude(`${lesson ? lessonSystem(lesson, lessonState === "started") + "\n\n" : ""}${earlier ? `THIS CONVERSATION SO FAR\n${earlier}\n\n` : ""}${prompt}`, ctx);
      via = BACKEND === "qwen" ? "Claude (fallback)" : "Claude";
    } catch (e) {
      failures.push(`Claude: ${e.message}`);
    }
  }

  store.addMessage("user", userText);
  if (reply) reply = voice ? forVoice(reply) : stripLabel(reply);
  if (reply) {
    logs.push(via);
    store.addMessage("assistant", reply, logs);
    addTurn(session.id, "user", userText);
    addTurn(session.id, "assistant", reply + (ctx.toolNotes?.length ? `\n${NOTES_MARK} ${ctx.toolNotes.join("\n").slice(0, 3000)}]` : ""));
    return { reply, logs, via };
  }
  // Spoken turns: a short line instead of raw errors (the details stay in the server log and the chat history).
  if (voice) {
    const say = logs.length ? "I did part of that, then got stuck. Check the app for what was saved." : "Sorry, I got stuck on that. Say it another way, or say new session.";
    console.error(`[optimus] failed: ${failures.join("; ")}`);
    store.addMessage("assistant", `${say} (${failures.join("; ").slice(0, 300)})`, logs);
    return { reply: say, logs, via: "error" };
  }
  // Tool writes that already happened stay; tell the user what was saved.
  const errText = `Optimus error: ${failures.join("; ") || "no reply"}.${logs.length ? " These entries were saved before the error." : ""}`;
  store.addMessage("assistant", errText, logs);
  const err = new Error(errText);
  err.logs = logs;
  throw err;
}
