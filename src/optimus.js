// Optimus ("Optimus"): Saketh's voice assistant inside The System.
// Brain: Qwen3 4B on the home GPU (src/qwen.js) with tools picked per message from the toolbox (src/tools.js).
// Fallback: Claude through the Claude Agent SDK, used only when the local model is down or fails before it wrote
// anything (so nothing is logged twice). OPTIMUS_BACKEND=claude skips Qwen entirely.
// "Optimus, transform" swaps the brain between Qwen and Claude at runtime (see transformTarget); the choice is kept
// in the meta table, so it survives restarts and wins over OPTIMUS_BACKEND.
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
import { startSpeech, startSpeechParts } from "./voice.js";
import { offerable, CLAUDE_HIDDEN, quickCommand } from "./phone.js";
import * as fleet from "./fleet.js";
import { matchRoutine } from "./routines.js";
import { sessionFor, sessionHistory, addTurn, setLesson, getLesson, openLesson, lastTaskId, lastLessonCard, lessonProgress } from "./sessions.js";
import { getTask, findTasks, setTaskDone } from "./quests.js";

const TZ = process.env.TZ || "America/New_York";
const PLAN_FILE = process.env.PLAN_FILE || path.resolve("config/plan.md");
const MODEL = process.env.CLAUDE_MODEL || undefined; // e.g. claude-sonnet-5-5; unset = Claude Code default
const TIMEOUT_MS = Number(process.env.OPTIMUS_TIMEOUT_MS || 180000);
const ENV_BACKEND = (process.env.OPTIMUS_BACKEND || (OLLAMA_URL ? "qwen" : "claude")).toLowerCase();
const BACKEND_KEY = "optimus_backend";
/** The brain for this turn: "qwen" or "claude". "Optimus, transform" sets it; without a local model it is always Claude. */
export function backend() {
  const b = store.getMeta(BACKEND_KEY) || ENV_BACKEND;
  return b === "qwen" && OLLAMA_URL ? "qwen" : "claude";
}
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
4. Anything else (reminders, to-dos, his study tablet, memory, the web): use the matching tool. If none of your tools fits, call find_tool with a short description of the task. If no tool can do it, or it needs real expertise or building something new, use ask_claude. To change yourself or The System (a feature, a fix, how you behave, the app), use change_optimus; nothing goes live until he says yes through optimus_change.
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

/** His devices, when there is more than one, so the model can pass device: "tablet" to a device tool. */
function devicesLine(phone) {
  const all = fleet.devices();
  if (all.length < 2) return "";
  const here = phone?.info?.device;
  return `DEVICES: ${all.map((d) => `${d.name} (${d.kind}${d.id === here ? ", he is talking from this one" : ""}, ${d.online ? "online" : "offline"})`).join(", ")}. To act on another device, give the device tool device: its name or kind.\n`;
}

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
const LANG_WORDS = "japanese|nihongo|korean|hangul|french|fran[cç]ais|spanish|espa[nñ]ol";
const TEACH = new RegExp(`\\b(teach( me)?|lessons?|quiz me|practi[sc]e|tutor|let'?s (do|start|begin|go)( it| that| this)?|start (it|the (lesson|card))|(continue|resume|next) (the |my )?((${LANG_WORDS}) )?(lessons?|cards?|class(?:es)?))\\b`, "i");
// The non-English forms are what the phone hears when it listens in the lesson language (see lessonLang).
const STOP_LESSON = /\b(stop|end|finish|quit|pause) (the |this )?(lesson|class|tutoring|teaching)\b|ストップ|(レッスン|授業)を?(終わ|おわ|やめ|止め|ストップ)|수업\s*(끝|그만|멈춰)|(arr[eê]te[rz]?|fin de) (la |le )?(le[cç]on|cours)|(para|termina|terminar|parar|fin de) (la )?(lecci[oó]n|clase)/i;
const TEACH_MARK = "Optimus: how to teach this card";
// Card codes start with the language: JA-F1-U1-L1, KO-F1-U1-L1, FR-..., ES-...
const LANGS = {
  JA: { said: /\b(japanese|nihongo)\b|日本語|にほんご/i, listen: "ja-JP", name: "Japanese" },
  KO: { said: /\b(korean|hangul)\b|한국어/i, listen: "ko-KR", name: "Korean" },
  FR: { said: /\b(french|fran[cç]ais)\b/i, listen: "fr-FR", name: "French" },
  ES: { said: /\b(spanish|espa[nñ]ol)\b/i, listen: "es-ES", name: "Spanish" },
};
const CODES = Object.keys(LANGS).join("|");
// Without a card named or just fetched, "teach me Japanese" picks one: only when a language or a lesson is mentioned,
// so "teach me about taxes" doesn't start a language class.
const LANGUAGE_ASK = new RegExp(`\\b(${LANG_WORDS}|lesson|class|card)\\b`, "i");
const NEXT = new RegExp(`\\bnext ((${LANG_WORDS}) )?(lessons?|cards?|class(?:es)?)\\b`, "i");
// Lesson cards (and their part 2, 3 ...), and the F0 script and sound quests (JA-F0-W1, -G1, -R1, -L1, -S1) that
// come before them. Kanji, system, setup (X) and boss (E) cards are not picked by themselves.
const lessonCode = (code) => new RegExp(`^${code}-(F\\d+-(U\\d+-)?L\\d+|F0-[WGRLS]\\d+)\\b`);
// Course order: F0 quests in board order (their ids), then lessons by code (F1-U1-L1, its part 2, F1-U1-L2 ...).
const courseOrder = (a, b) => {
  const f0 = (t) => /^[A-Z]{2}-F0-/.test(t.title);
  if (f0(a) !== f0(b)) return f0(a) ? -1 : 1;
  return f0(a) ? a.id - b.id : a.title.localeCompare(b.title, "en", { numeric: true });
};
const cardCode = (title) => (String(title).match(new RegExp(`^(${CODES})-`)) || [])[1] || null;

/** Which language he asked for; else the one of the card he was last taught; else Japanese. */
function askedLanguage(text, lastTitle) {
  for (const [code, l] of Object.entries(LANGS)) if (l.said.test(text)) return code;
  return cardCode(lastTitle) || "JA";
}

/** The teachable cards of one language still open, in course order (JA-F1-U1-L1, its part 2, JA-F1-U1-L2, ...). */
async function lessonCards(code) {
  // Search by the code alone: with "lesson card" in the query, the other languages' card decks outrank this
  // language's F0 quests (they live in the language project, not in its card deck) and push them past the limit.
  const all = await findTasks(code, 1000);
  const re = lessonCode(code);
  return all.filter((t) => re.test(t.title)).sort(courseOrder);
}

/** A card he named by its code ("JA F1 U1 L2", "ko-f1-u1-l2"), or null. */
async function namedCard(text) {
  const said = String(text).toLowerCase().replace(/[^a-z0-9]+/g, "");
  const code = (t) => String(t.title).split("·")[0].toLowerCase().replace(/[^a-z0-9]+/g, "");
  return (await findTasks(text, 5)).find((t) => cardCode(t.title) && code(t).length >= 6 && said.includes(code(t)))?.id ?? null;
}

/** Cards to try, best first: one named in what he said, the one just fetched, where he left off / the next one,
 *  the first open card. The first that has a teaching section wins. */
async function lessonCandidates(session, text) {
  const out = [];
  const named = await namedCard(text);
  if (named) return [named];
  const recent = lastTaskId(session.id);
  if (recent && !NEXT.test(text)) out.push(recent);
  if (!LANGUAGE_ASK.test(text)) return out;
  const last = lastLessonCard();
  const lastTitle = last ? await getTask(last, 1).then((t) => t.title, () => null) : null;
  const cards = await lessonCards(askedLanguage(text, lastTitle));
  const i = last ? cards.findIndex((c) => c.id === last) : -1;
  if (i >= 0) out.push((NEXT.test(text) ? cards[i + 1] || cards[i] : cards[i]).id); // continue = same card
  if (cards[0]) out.push(cards[0].id); // never taught (or that card is done): the first open card
  return out;
}

// Cards written before the "how to teach" section existed (most Japanese, French and Spanish ones) are taught in
// this order, from their own sections.
const DEFAULT_STEPS = `${TEACH_MARK}
(This card has no teaching steps of its own. Teach it in this order, one step per turn.)
1. Say the card's name and its goal in one short line.
2. Words: say 3 to 5 at a time, he repeats each; then ask the meaning of each in random order.
3. Grammar: explain one rule in one or two sentences with one example, then ask him to make one sentence with it. Then the next rule.
4. Example sentences: say each one; he says it in English, then repeats it in the language.
5. Reading text, if the card has one: read it aloud, then ask its questions one at a time.
6. Exercises: one at a time, judged with the answer key.
7. Speaking prompt: play the role, and keep him to its required points.
8. End: tell him the writing practice is homework on Paper Desk.
Whenever a step needs reading a text or writing by hand, first tell him to open the PDF named on the card's PDF line in Paper Desk (library LANGUAGES), and wait until he says it is open.`;

// Sections Optimus never needs (they are notes for Saketh or for whoever wrote the card).
const SKIP_SECTION = /^(coverage checklist|optimus: how to teach)/i;
// When a card is too long, these go first, in this order. The answer key is never cut.
const TRIM_FIRST = [/writing (practice|and reading)/i, /culture|expressions/i, /listening drill/i, /coverage/i];
// Japanese and Korean script costs about a token a character; Latin text about a quarter. Budget in "Latin chars".
const LESSON_BUDGET = 18000;
const weight = (s) => s.length + 2 * (s.match(/[぀-ヿ一-鿿가-힯]/g) || []).length;

/** What Optimus is given for a card: the teaching section (or DEFAULT_STEPS) and the card's sections, answers kept,
 *  within LESSON_BUDGET. Null for a task that is not a lesson. Exported for tests. */
export function lessonText(title, description) {
  const d = String(description || "");
  const marked = d.indexOf(TEACH_MARK);
  const card = cardCode(title) && !/-(CARD|SYS)-|-EXIT\b/.test(title);
  if (marked < 0 && !(card && d.length > 1500)) return null;
  // Sections: "### Heading\nbody". The part before the first heading holds Goal / Done when / book notes.
  const parts = d.split(/\n(?=#{2,4} )/);
  const head = parts[0].startsWith("#") ? "" : parts.shift();
  const goal = head.split("\n").filter((l) => /^\**(goal|done when|pdf|paper desk|homework[^:]*):/i.test(l.trim())).join("\n");
  const name = (s) => s.split("\n")[0].replace(/^#+\s*/, "");
  let teach = marked >= 0 ? parts.find((p) => name(p).startsWith(TEACH_MARK)) || "" : DEFAULT_STEPS;
  if (marked >= 0 && !teach) teach = d.slice(marked).split(/\n(?=#{2,4} )/)[0]; // marker not in a heading
  let rest = parts.filter((p) => !SKIP_SECTION.test(name(p)));
  // Old cards talk about a "voice partner" and "Claude" checking: in a lesson, that is Optimus.
  const fix = (s) => s.replace(/\b(your |the )?voice partner\b/gi, "Optimus").replace(/\bthe partner\b/gi, "Optimus").replace(/\bPartner (reads|says|plays)\b/g, "Optimus $1")
    .replace(/\b(Claude|the checker|Checker) (checks|looks for)\b/g, "Optimus $2");
  const total = () => weight([goal, teach, ...rest].join("\n\n"));
  for (const re of TRIM_FIRST) {
    if (total() <= LESSON_BUDGET) break;
    rest = rest.filter((p) => !re.test(name(p)) || /answer/i.test(name(p)));
  }
  // Still too long: shorten the longest section that is not the answer key.
  while (total() > LESSON_BUDGET) {
    const i = rest.reduce((b, p, j) => (!/answer/i.test(name(p)) && (b < 0 || weight(p) > weight(rest[b])) ? j : b), -1);
    if (i < 0 || weight(rest[i]) < 600) break;
    const over = total() - LESSON_BUDGET;
    rest[i] = rest[i].slice(0, Math.max(400, Math.floor(rest[i].length - over / (weight(rest[i]) / rest[i].length)) - 20)) + "\n(cut)";
  }
  return fix([goal, teach, ...rest].filter(Boolean).join("\n\n"));
}

async function maybeStartLesson(session, text) {
  if (STOP_LESSON.test(text)) { setLesson(session.id, null); return "stopped"; }
  if (!TEACH.test(text)) return null;
  // Mid lesson, "teach me" only switches when he names another card or asks for the next one.
  if (getLesson(session.id) && !NEXT.test(text) && !(await namedCard(text))) return null;
  for (const id of await lessonCandidates(session, text)) {
    const t = await getTask(id, 60000);
    const body = lessonText(t.title, t.description);
    if (!body) continue; // e.g. JA-CARD-00 (setup notes) or a task that is not a lesson
    setLesson(session.id, `CARD: ${t.title}\n\n${body}`, id);
    console.log(`[optimus] lesson started: ${t.title}`);
    return "started";
  }
  return null;
}

// The language the phone should listen in for the next turn. In English mode a speech recognizer turns Japanese
// into English words ("ohayou" -> "Ohio"), so no answer can be judged. Card codes start with the language: JA-, KO-, FR-, ES-.
export function lessonLang(lesson) {
  const m = String(lesson || "").match(/^CARD:\s*([A-Z]{2})-/);
  return (m && LANGS[m[1]]?.listen) || null;
}
const LANG_NAME = Object.fromEntries(Object.values(LANGS).map((l) => [l.listen, l.name]));
const ENGLISH_WORD = { "ja-JP": "eigo", "ko-KR": "yeongeo", "fr-FR": "anglais", "es-ES": "inglés" };

// While the phone listens in the lesson language, English is not understood. Two ways back to English for one turn:
// he says the language's word for English ("eigo"), or what arrived looks like English written in katakana
// (a Japanese recognizer spells English speech that way). The next turn is then heard in English.
const ASK_ENGLISH = /英語|えいご|エイゴ|イングリッシュ|영어|\b(en )?anglais\b|\b(en )?ingl[eé]s\b/i;
export function englishInKana(text) {
  const t = String(text || "");
  const kata = (t.match(/[\u30A1-\u30FA\u30FC]/g) || []).length;
  const all = (t.match(/[\u3040-\u30FF\u4E00-\u9FFF]/g) || []).length;
  return kata >= 8 && kata / all >= 0.8;
}
/** "ask" when he asked for English, "guess" when his speech looks like English, else null. */
// The word counts only said (nearly) alone: "hablo inglés" or "eigo o hanashimasu" is a lesson answer, not a switch.
export function wantsEnglish(text) {
  const t = String(text || "").replace(/[\s.,!?。、！？¡¿]+/g, " ").trim();
  const m = t.match(ASK_ENGLISH);
  if (m && t.length - m[0].length <= 4) return "ask";
  return englishInKana(text) ? "guess" : null;
}
let englishNext = false; // the next turn is heard in English (turns run one at a time)

// "Optimus, transform" (the wake word may or may not be in the transcript) swaps Qwen <-> Claude.
// "Transform to Claude" / "transform into the local model" picks one. Only the command said on its own counts,
// so "how do I transform this equation" still goes to the model. Speech often hears "Qwen" as "when" or "quen".
const TRANSFORM = /^(?:(?:hey|ok|okay)\s+)?(?:optimus\s+)?transform(?:\s+(?:back\s+)?(?:to|into|in\s+to)\s+(?:the\s+)?(?<to>qwen|quen|kwen|queen|when|local|claude|cloud|clawed|clod)(?:\s+(?:model|mode))?)?$/i;
/** "qwen" or "claude" when the text is the transform command, else null. Exported for tests. */
export function transformTarget(text, current) {
  const t = String(text || "").replace(/[.,!?;:。、！？]+/g, " ").replace(/\s+/g, " ").trim();
  // In a Japanese lesson the phone listens in Japanese, so "Optimus, transform" arrives in katakana.
  if (/^(?:オプティマス\s*)?トランスフォーム$/.test(t)) return current === "qwen" ? "claude" : "qwen";
  const m = t.match(TRANSFORM);
  if (!m) return null;
  const to = (m.groups.to || "").toLowerCase();
  if (!to) return current === "qwen" ? "claude" : "qwen";
  return /^(claude|cloud|clawed|clod)$/.test(to) ? "claude" : "qwen";
}
const BRAIN_NAME = { qwen: "Qwen, the local model", claude: "Claude" };
// Claude's usage-limit errors ("You've hit your weekly limit · resets Dec 8, 11pm ...").
const CLAUDE_LIMIT = /hit your (weekly |daily |5-hour |session )?limit|usage limit|rate limit/i;
// When Claude is out of usage: until when (epoch ms), so "transform" doesn't switch to a brain that can't answer.
const CLAUDE_UNTIL_KEY = "claude_limited_until";
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** When Claude's limit resets, from its message ("resets 11pm (America/New_York)", "resets Dec 8, 3pm"); else in an hour. Exported for tests. */
export function claudeResetAt(text, now = Date.now()) {
  const s = String(text || "");
  const m = s.match(/resets\s+(?:(?:at|on)\s+)?(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s*)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (!m) return now + 3600e3;
  let tz = (s.match(/\(([A-Za-z_]+\/[A-Za-z_/]+)\)/) || [])[1] || TZ;
  const fmt = (zone) => new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23" });
  let f; try { f = fmt(tz); } catch { tz = TZ; f = fmt(tz); }
  const p = Object.fromEntries(f.formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  const nowMin = Math.floor(now / 60000) * 60000;
  const offset = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute) - nowMin; // tz wall clock minus UTC
  const h = (Number(m[3]) % 12) + (m[5].toLowerCase() === "pm" ? 12 : 0);
  let y = +p.year, mo = +p.month - 1, d = +p.day;
  if (m[1] && MONTHS.includes(m[1].toLowerCase())) { mo = MONTHS.indexOf(m[1].toLowerCase()); d = Number(m[2]); if (mo < +p.month - 1 - 6) y++; }
  let t = Date.UTC(y, mo, d, h, Number(m[4] || 0)) - offset;
  if (!m[1] && t <= now) t += 86400e3;
  return t;
}
function claudeLimitedUntil() { const u = Number(store.getMeta(CLAUDE_UNTIL_KEY) || 0); return u > Date.now() ? u : 0; }
function clockTime(ms) { return new Date(ms).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).replace(":00", ""); }
/** Switches the brain. switched: true only on a real change; the phone then plays the transform sound instead of speaking. */
function transform(target) {
  const before = backend();
  if (target === "qwen" && !OLLAMA_URL) return { reply: "I can't switch to Qwen: the local model is not set up on the server. Staying on Claude.", switched: false };
  if (target === before) return { reply: `I'm already running on ${BRAIN_NAME[before]}.`, switched: false };
  const until = target === "claude" && OLLAMA_URL ? claudeLimitedUntil() : 0;
  if (until) return { reply: `Claude is out of usage until ${clockTime(until)}. Staying on Qwen.`, switched: false };
  store.setMeta(BACKEND_KEY, target);
  console.log(`[optimus] transform: ${before} -> ${target}`);
  return { reply: `Transformed. ${BRAIN_NAME[target]} is answering now.`, switched: true };
}

// The model ends its reply with this line when he has met the card's "Done when"; the server then marks the card
// done (the 4B model calls complete_task unreliably, and its intent guard would refuse it anyway).
const PASS_MARK = "LESSON PASSED";
const PASS_RE = /\n?\s*[*_`]*LESSON PASSED[.!]?[*_`]*[.!]?\s*$/i;
// A pass this early is the model jumping ahead: a card has many more steps than this.
const MIN_LESSON_ANSWERS = 8;

/** Marks the lesson's card done when the reply ends with PASS_MARK; returns the reply without it. Exported for tests. */
export async function finishLesson(sessionId, reply, { markDone = setTaskDone, progress = lessonProgress, stop = setLesson } = {}) {
  if (!PASS_RE.test(reply || "")) return { reply, passed: false };
  const text = reply.replace(PASS_RE, "").trim();
  const p = progress(sessionId);
  if (!p) return { reply: text, passed: false };
  if (p.answers < MIN_LESSON_ANSWERS) {
    console.log(`[optimus] lesson pass ignored: only ${p.answers} answers on card ${p.card}`);
    return { reply: text, passed: false };
  }
  try {
    const r = await markDone(p.card, true);
    stop(sessionId, null);
    console.log(`[optimus] lesson passed: card ${p.card} marked done`);
    return { reply: `${text} I marked ${String(r?.title || "the card").split(" · ")[0]} done.`.trim(), passed: true };
  } catch (e) {
    console.error(`[optimus] lesson pass: could not mark card ${p.card} done: ${e.message}`);
    return { reply: `${text} (I couldn't mark the card done: ${e.message.slice(0, 80)})`, passed: false };
  }
}

/** Japanese/Korean lesson reply with almost no English around the script: too much for a beginner. Exported for tests. */
export function tooMuchLessonLang(reply, listen) {
  if (!/^(ja|ko)/.test(listen || "")) return false;
  const t = String(reply || "").replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]/g, " "); // romanization in brackets doesn't count as English
  const script = (t.match(/[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/g) || []).length;
  const english = (t.match(/[A-Za-z]{2,}/g) || []).length;
  return script >= 6 && english < Math.max(4, script / 4);
}
const ENGLISH_NEXT_MARK = "ENGLISH NEXT";
const ENGLISH_NEXT_RE = /^\s*[*_`]*ENGLISH NEXT[.!]?[*_`]*\s*$/im;
/** Removes the ENGLISH NEXT line; english: true when it was there. Exported for tests. */
export function takeEnglishNext(reply) {
  if (!ENGLISH_NEXT_RE.test(reply || "")) return { reply, english: false };
  return { reply: reply.replace(new RegExp(ENGLISH_NEXT_RE.source, "gim"), "").trim(), english: true };
}

const LESSON_START = "(The lesson starts now: say the card's name in one short line, then give its first step.)\n\n";

function lessonSystem(lesson) {
  const listen = lessonLang(lesson);
  const lang = LANG_NAME[listen];
  const word = ENGLISH_WORD[listen];
  const script = { "ja-JP": " script (kana, kanji), not romaji. Compare by sound: the card's romaji and the script he said are the same answer when they read the same", "ko-KR": " script (Hangul), not romanization. Compare by sound: the card's romanization and the Hangul he said are the same answer when they read the same" }[listen]
    || " spelling. Accents and capitals may be missing or wrong in what arrives: do not mark him wrong for those, only for a wrong word or form";
  // The phone speaks the lesson language with that language's voice: Japanese/Korean found by script, French/Spanish
  // by «guillemets» (android-app LessonVoice.kt). Romaji alone would be read by the English voice.
  const voiceRule = !lang ? "" : /^(ja|ko)/.test(listen)
    ? `write every ${lang} word or sentence in ${lang} script (${listen.startsWith("ja") ? "kana or kanji" : "Hangul"}), with romanization in brackets after it if useful. The phone says the script with a ${lang} voice and the rest in English; romanization alone is read with an English accent.`
    : `put every ${lang} word, phrase or sentence inside « » (example: «${listen.startsWith("fr") ? "je m'appelle Saketh" : "me llamo Saketh"}»). The phone says what is inside « » with a ${lang} voice and the rest in English. Never put English inside « ».`;
  const heard = lang ? `\nHOW YOU HEAR HIM IN THIS LESSON: the phone listens in ${lang}, so his answers arrive in ${lang}${script}. English he speaks may arrive as English or turned into ${lang}-sounding words; read it for meaning. The recognizer writes the nearest real word, so if his answer is a different real word than the card's, his pronunciation was off: say which sound to fix.\n` : "";
  return `LESSON MODE. You are teaching Saketh this card now. Follow its teaching steps in order, one step per turn.
Each turn:
1. If he just answered or repeated something, judge it STRICTLY against the card's words and answers. A wrong or garbled answer is wrong: say what was wrong in one short English line, give the right form, and ask him to say it again. Never call a wrong answer correct.
2. Then give exactly ONE next step or question from the teaching steps, and wait.
${voiceRule ? `VOICE: ${voiceRule}\n` : ""}PAPER: when a step needs reading a text or writing by hand (a reading passage, dictation, written exercises), tell him to open the card's PDF in Paper Desk by its exact name from the card's PDF or Paper Desk line (library LANGUAGES), and wait until he says it is open. If the card names no PDF, give the text in your reply instead.
Keep track of which step you are on from the conversation. Never repeat your previous reply. Short replies (it is spoken). He can say "stop the lesson" to end it.
FINISHING: when every teaching step is done AND he has met the card's "Done when" (or, without one, got most exercises right), tell him he passed, then put this exact line last: ${PASS_MARK}
Never write that line earlier, never when he got most answers wrong, and never just because he says he knows it: test him on the card's exercises first. Do not say you marked or completed anything yourself: that line does it, and the system tells him.
${heard}${lang ? `LEVEL: he is a beginner on this card. Talk to him in English. Use ${lang} only for the card's words and phrases, one or two at a time, each with its English meaning. Never write a ${lang} sentence the card has not taught yet, and never write words from other languages (Hindi, Telugu ...) in ${lang} script.
ANSWERS: the phone hears him in ${lang}, so ask for answers in ${lang} (say this, repeat after me, how do you say X). If a step really needs an answer in English, put this exact line last: ${ENGLISH_NEXT_MARK} (the phone then listens in English for his next answer).
` : ""}${lang ? `When he needs English (a question, a command), he says "${word}" and his next message arrives in English: answer it, then go on with the lesson. If his answer makes no sense as ${lang}, tell him in one line he can say "${word}" to speak English.\n` : ""}
${lesson}`;
}

// Tools offered so far in each session (src/qwen.js keeps the list stable so the model can reuse its processed prompt).
const sessionTools = new Map();

let busy = Promise.resolve();

// Runs one optimus turn. Calls are serialized so logs stay in order.
export function ask(text, date = today(), { voice = false, phone = null, audio = false, audioParts = false } = {}) {
  // listen: the speech language for his next turn while a language lesson is on (the phone app uses it).
  // audio: the app (3.11+) plays the robot voice; the conversion starts now and the app fetches the link it gets.
  // Not in a lesson (the phone speaks the lesson languages) and not when the transform sound plays instead.
  const run = busy.then(() => runOnce(text, date, voice, phone)).then((r) => { const l = englishNext ? null : lessonLang(openLesson()); return l ? { ...r, listen: l } : r; })
    .then((r) => {
      if (!(voice && audio && !r.listen && !r.sound)) return r;
      // audioParts (app 3.15+): pieces, so the phone starts playing piece 1 while the rest is still being made.
      if (audioParts) { const parts = startSpeechParts(r.reply); return parts ? { ...r, audio: parts[0].audio, audioParts: parts } : r; }
      const link = startSpeech(r.reply); return link ? { ...r, audio: link } : r;
    });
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
  // "Optimus, transform": switch Qwen <-> Claude. Works mid-lesson too; the session and its history carry over.
  const target = transformTarget(userText, backend());
  if (target) {
    const { reply, switched } = transform(target);
    store.addMessage("user", userText); store.addMessage("assistant", reply, ["Transform"]);
    addTurn(session.id, "user", userText); addTurn(session.id, "assistant", reply);
    // sound: the phone app (3.10+) plays its transform sound in place of speaking the reply; the text still shows.
    return { reply, logs: ["Transform"], via: "Optimus", ...(switched ? { sound: "transform" } : {}) };
  }
  const BACKEND = backend();
  const lessonState = await maybeStartLesson(session, userText).catch((e) => { console.error(`[optimus] lesson: ${e.message}`); return null; });
  if (lessonState === "stopped") {
    const reply = "Lesson stopped. Good work.";
    store.addMessage("user", userText); store.addMessage("assistant", reply, ["Lesson"]);
    addTurn(session.id, "user", userText); addTurn(session.id, "assistant", reply);
    return { reply, logs: ["Lesson"], via: "Optimus" };
  }
  const lesson = getLesson(session.id);
  englishNext = false;
  const english = lesson && lessonLang(lesson) && lessonState !== "started" ? wantsEnglish(userText) : null;
  if (english) {
    englishNext = true;
    const reply = english === "ask" ? "Go ahead in English." : "That sounded like English. Say it again, I am listening in English now.";
    store.addMessage("user", userText); store.addMessage("assistant", reply, ["Lesson"]);
    return { reply, logs: ["Lesson"], via: "Optimus" };
  }
  const history = turnsFor(session.id, userText);
  ctx.sessionId = session.id;
  // Plain phone commands ("close the app", "pause", "next song", "play music") run directly.
  // "… on the tablet": the same commands on another device of the fleet, from any device.
  // A routine said by one of its phrases ("goodnight", "study mode") runs as is.
  const routine = matchRoutine(userText);
  const quick = routine ? { tool: "run_routine", args: { name: routine.name }, result: true, hub: true } : quickCommand(userText, fleet.deviceWords());
  if (quick && (phone || quick.args.device || quick.hub) && offerable(toolbox.get(quick.tool), ctx)) {
    const r = await toolbox.call(quick.tool, quick.args, ctx);
    // The phone says what it did ("Playing on Symfonium.", "Asked YouTube to play."): say that, it names the app.
    const phoneSaid = r.ok && !quick.args.device && /^(Playing on|Asked|Sent|.* is open)/.test(r.text) ? r.text : null;
    const reply = r.ok ? (quick.result ? r.text : phoneSaid || quick.say) : `That didn't work. ${r.text.replace(/^\w+ failed: /, "")}`;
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
  const prompt = (lessonState === "started" ? LESSON_START : "") + devicesLine(phone) + contextBlock(date, userText, voice, await isFitness(userText));
  let reply = null;
  let via = null;
  const failures = [];

  let redo = ""; // a correction for a second try (lesson reply in too much Japanese/Korean)
  const tryQwen = async () => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      // The system text stays the same for the whole lesson (the "starts now" line is in the message, see prompt).
      reply = await runQwen({ system: lesson ? `${systemPrompt()}\n\n${lessonSystem(lesson)}` : systemPrompt(), history, prompt: prompt + redo, query: userText, box: toolbox, ctx, signal: ac.signal, voice, preCalls: preCallsFor(userText), allowRepeat: !!lesson,
        sticky: sessionTools.get(session.id) || [], search: !lesson || lessonState === "started" });
      via = LOCAL_LABEL;
    } catch (e) {
      failures.push(`local model: ${ac.signal.aborted ? `no answer after ${Math.round(TIMEOUT_MS / 1000)} s` : e.message}`);
      console.error(`[optimus] qwen failed (${ctx.writes} writes): ${failures.at(-1)}`);
    } finally {
      clearTimeout(timer);
      if (ctx.activeTools) { sessionTools.set(session.id, ctx.activeTools()); if (sessionTools.size > 20) sessionTools.delete(sessionTools.keys().next().value); }
    }
    if (ctx.offered) console.log(`[optimus] qwen prompt ${ctx.promptTokens || "?"} tokens${ctx.thoughtTokens ? `, ~${ctx.thoughtTokens} thinking` : ""}, read ${((ctx.promptMs || 0) / 1000).toFixed(1)} s, wrote ${((ctx.genMs || 0) / 1000).toFixed(1)} s; offered ${ctx.offered.join(",")}; called ${(ctx.calls || []).map((c) => c.name + (c.args ? c.args : "") + (c.ok === false ? "!" : "")).join(",") || "nothing"}${ctx.nudged ? `; retried: ${ctx.nudged}` : ""}`);
  };
  if (BACKEND === "qwen") await tryQwen();
  // Beginner lesson, reply mostly in the lesson language: he can't follow it. One rewrite (the prompt is cached, so
  // it costs only the writing); if that fails too, the first draft stands.
  if (reply && lesson && via === LOCAL_LABEL && ctx.writes === 0 && tooMuchLessonLang(reply, lessonLang(lesson))) {
    const draft = reply, name = LANG_NAME[lessonLang(lesson)];
    console.log(`[optimus] lesson reply mostly ${name}: asking for a rewrite`);
    redo = `\n\n(Your draft reply was: "${draft.slice(0, 400)}". He is a beginner and can't follow that much ${name}. Rewrite it in English, with ${name} only for the one or two words or phrases being taught, each followed by its English meaning.)`;
    reply = null;
    await tryQwen();
    if (!reply) { reply = draft; via = LOCAL_LABEL; }
    redo = "";
  }
  // Claude only when nothing was written yet, so a half-done local turn is never logged twice.
  if (!reply && ctx.writes === 0) {
    try {
      const earlier = history.map((m) => `${m.role === "user" ? "Saketh" : "Optimus"}: ${m.content}`).join("\n\n");
      reply = await runClaude(`${lesson ? lessonSystem(lesson) + "\n\n" : ""}${earlier ? `THIS CONVERSATION SO FAR\n${earlier}\n\n` : ""}${prompt}`, ctx);
      via = BACKEND === "qwen" ? "Claude (fallback)" : "Claude";
      if (store.getMeta(CLAUDE_UNTIL_KEY)) store.setMeta(CLAUDE_UNTIL_KEY, "0"); // Claude answers again
    } catch (e) {
      failures.push(`Claude: ${e.message}`);
    }
  }
  // Transformed to Claude but Claude failed: Qwen answers instead. When Claude is out of usage, switch back to Qwen
  // for good (and say so once), so every next turn doesn't fail on the same limit first.
  let note = "";
  if (!reply && BACKEND === "claude" && OLLAMA_URL && ctx.writes === 0) {
    if (CLAUDE_LIMIT.test(failures.at(-1) || "")) {
      transform("qwen");
      const until = claudeResetAt(failures.at(-1));
      store.setMeta(CLAUDE_UNTIL_KEY, String(until));
      note = `Claude is out of usage until ${clockTime(until)}, so I switched back to Qwen. `;
    }
    await tryQwen();
    if (reply) via = `${LOCAL_LABEL} (Claude failed)`;
  }

  store.addMessage("user", userText);
  if (reply && lesson) {
    // The model asked a question he answers in English: the phone listens in English for that one turn.
    const en = takeEnglishNext(reply);
    if (en.english) { reply = en.reply; englishNext = true; }
    const done = await finishLesson(session.id, reply);
    reply = done.reply;
    if (done.passed) logs.push("Lesson passed");
  }
  if (reply) reply = voice ? forVoice(reply) : stripLabel(reply);
  if (reply && note) reply = note + reply;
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
