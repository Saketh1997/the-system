// Phone actions for Optimus: tools that run on Saketh's phone (alarms, music, calls, messages, calendar, notes...).
//
// The model calls them like any tool. The server cannot do them itself, so a turn started by the phone app
// (POST /api/optimus with `phone`) is a PhoneTurn: when a phone tool runs, the HTTP answer to the app is
// { pending: { id, tool, args } }; the app does it and posts the result to /api/optimus/phone, whose answer is
// the next pending action or the final reply. The model's loop just awaits the tool result as usual.
//
// Safety: calls and message replies need a spoken yes. The phone enforces it (PhoneActions.kt): the first call
// returns "ask him to confirm"; only a later turn may pass confirmed=true.
// Privacy: message text never goes to the Claude fallback (CLAUDE_HIDDEN).
import crypto from "node:crypto";
import { z } from "zod";
import { toolbox } from "./toolbox.js";
import * as fleet from "./fleet.js";

const PHONE_TIMEOUT_MS = 90_000;
const NOTION_TOKEN = process.env.NOTION_TOKEN || "";
const NOTION_CALENDAR_DB = process.env.NOTION_CALENDAR_DB || "";
const TZ = process.env.TZ || "America/New_York";

// ------------------------------------------------------------------ turn bridge
const turns = new Map();

export class PhoneTurn {
  constructor(info = {}) {
    this.id = crypto.randomUUID();
    this.info = info; // { tools: [...], calendar: "google" | "outlook" | "notion" | "" }
    this.waiter = null;
    this.buffered = [];
    this.toolDone = null;
    this.timer = null;
    turns.set(this.id, this);
  }

  emit(ev) {
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(ev); } else this.buffered.push(ev);
    if (ev.done || ev.error) setTimeout(() => turns.delete(this.id), 5000).unref?.();
  }

  /** The next thing for the app: a pending phone action, the final reply ({done}) or a failure ({error}). */
  next() {
    return new Promise((res) => { if (this.buffered.length) res(this.buffered.shift()); else this.waiter = res; });
  }

  /** Runs a phone action: hands it to the app and waits for its result. */
  run(tool, args) {
    return new Promise((res) => {
      this.toolDone = res;
      this.timer = setTimeout(() => { this.toolDone = null; res({ ok: false, text: "The phone did not answer in time." }); }, PHONE_TIMEOUT_MS);
      this.emit({ pending: { id: this.id, tool, args } });
    });
  }

  answer(r) {
    clearTimeout(this.timer);
    const f = this.toolDone;
    this.toolDone = null;
    f?.({ ok: r?.ok !== false, text: String(r?.text ?? "") });
  }

  static get(id) { return turns.get(id); }
}

const HERE_WORDS = /^(this|here|this one|this device|same)$/i;

/** The fleet device a tool's `device` argument names, or null for the device he is talking from. */
export function targetDevice(device, ctx) {
  const name = String(device || "").trim();
  if (!name || HERE_WORDS.test(name)) return null;
  let d;
  try { d = fleet.resolve(name); } catch (e) {
    // An app from before the fleet: "on my phone" while talking from the phone still means here.
    if (ctx.phone && /^(the |my )?(phone|mobile|cell)$/i.test(name)) return null;
    throw e;
  }
  return ctx.phone?.info?.device === d.id ? null : d;
}

/** Who asked, for the fleet log: the device he talks from, or "web". */
export const askedFrom = (ctx) => fleet.nameOf(ctx.phone?.info?.device) || (ctx.phone ? "phone" : ctx.from || "web");

/** Runs a tool on the device he talks from (the phone turn), logged like fleet runs. */
async function runHere(tool, args, ctx) {
  const r = await ctx.phone.run(tool, args);
  const me = askedFrom(ctx);
  fleet.log({ src: me, dst: me, tool, args, ok: r.ok, text: r.text });
  return r;
}

/** Runs a device tool where `device` says: here, one fleet device, or "all" (every online device that has it). */
export async function runOn(device, tool, args, ctx) {
  if (fleet.ALL_WORDS.test(String(device || "").trim().replace(/^(on |to )?(the |my )?/i, ""))) {
    const here = ctx.phone?.info?.device;
    const out = await fleet.runAll(tool, args, { skip: here ? [here] : [], from: askedFrom(ctx) });
    if (ctx.phone && (!Array.isArray(ctx.phone.info?.tools) || ctx.phone.info.tools.includes(tool))) out.unshift({ device: "This device", ...(await runHere(tool, args, ctx)) });
    if (!out.length) return { ok: false, text: "No online device can do that." };
    return { ok: out.some((r) => r.ok), text: out.map((r) => `${r.device}: ${r.ok ? r.text || "done" : `failed (${r.text})`}`).join("; "), all: true };
  }
  const there = targetDevice(device, ctx);
  if (!there && !ctx.phone) throw new Error(`Say which device to do it on, or talk from the phone app. Devices: ${fleet.describe()}.`);
  const r = there ? await fleet.run(there, tool, args, askedFrom(ctx)) : await runHere(tool, args, ctx);
  return { ...r, there };
}

/** A device tool's run(): do it here (the phone he talks from), on the named fleet device, or on all; errors reach the model as ERROR. */
const viaPhone = (tool, map = (a) => a) => async (a, ctx) => {
  const { device, ...rest } = a || {};
  const args = map(rest, ctx);
  const r = await runOn(device, tool, args, ctx);
  if (!r.ok) throw new Error(r.text || `${r.there ? r.there.name : "the phone"} refused`);
  ctx.logs?.push(`${r.all ? "All devices" : r.there ? r.there.name : "Phone"}: ${tool.replace(/_/g, " ")}`);
  return r.there ? `${r.there.name}: ${r.text || "Done."}` : r.text || "Done.";
};

// ------------------------------------------------------------------ YouTube (no API key: the results page)
export async function youtubeFind(query) {
  const res = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en`, {
    headers: { "Accept-Language": "en-US,en;q=0.9", "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`YouTube search ${res.status}`);
  const html = await res.text();
  const out = [];
  for (const m of html.matchAll(/"videoRenderer":\{"videoId":"([\w-]{11})"[\s\S]{0,1500}?"title":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/g)) {
    if (!out.some((v) => v.id === m[1])) out.push({ id: m[1], title: JSON.parse(`"${m[2]}"`) });
    if (out.length >= 3) break;
  }
  // YouTube's layout changes: fall back to the first video ids in page order (titles where one follows nearby).
  if (!out.length) {
    for (const m of html.matchAll(/"videoId":"([\w-]{11})"/g)) {
      if (out.some((v) => v.id === m[1])) continue;
      const near = html.slice(m.index, m.index + 3000).match(/"title":\{(?:"runs":\[\{"text"|"simpleText"|"content"):"((?:[^"\\]|\\.)*)"/);
      out.push({ id: m[1], title: near ? JSON.parse(`"${near[1]}"`) : query });
      if (out.length >= 3) break;
    }
  }
  return out;
}

// ------------------------------------------------------------------ Notion calendar (a database with a date property)
async function notion(path, body) {
  if (!NOTION_TOKEN || !NOTION_CALENDAR_DB) throw new Error("Notion calendar is not set up on the server (NOTION_TOKEN, NOTION_CALENDAR_DB).");
  const res = await fetch(`https://api.notion.com/v1/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${NOTION_TOKEN}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`Notion ${res.status}: ${j.message || ""}`);
  return j;
}

let notionProps = null;
async function notionSchema() {
  if (notionProps) return notionProps;
  const res = await fetch(`https://api.notion.com/v1/databases/${NOTION_CALENDAR_DB}`, {
    headers: { Authorization: `Bearer ${NOTION_TOKEN}`, "Notion-Version": "2022-06-28" }, signal: AbortSignal.timeout(20000),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`Notion ${res.status}: ${j.message || ""}`);
  const props = Object.entries(j.properties || {});
  notionProps = { title: props.find(([, p]) => p.type === "title")?.[0], date: props.find(([, p]) => p.type === "date")?.[0] };
  if (!notionProps.title || !notionProps.date) throw new Error("The Notion calendar database needs a title and a date property.");
  return notionProps;
}

async function notionEvents(from, to) {
  const p = await notionSchema();
  const j = await notion(`databases/${NOTION_CALENDAR_DB}/query`, {
    filter: { and: [{ property: p.date, date: { on_or_after: from } }, { property: p.date, date: { on_or_before: to } }] },
    sorts: [{ property: p.date, direction: "ascending" }], page_size: 25,
  });
  return j.results.map((r) => ({
    title: (r.properties[p.title]?.title || []).map((t) => t.plain_text).join("") || "(untitled)",
    start: r.properties[p.date]?.date?.start, end: r.properties[p.date]?.date?.end || undefined,
  }));
}

async function notionAdd(a) {
  const p = await notionSchema();
  await notion("pages", {
    parent: { database_id: NOTION_CALENDAR_DB },
    properties: {
      [p.title]: { title: [{ text: { content: a.title } }] },
      [p.date]: { date: { start: a.start, ...(a.end ? { end: a.end } : {}), ...(a.start.length > 10 ? { time_zone: TZ } : {}) } },
    },
  });
  return `Added "${a.title}" to the Notion calendar.`;
}

const pickCalendar = (a, ctx) => (a.calendar || ctx.phone?.info?.calendar || "google").toLowerCase();
const isoDay = z.string().describe("YYYY-MM-DD");
const isoTime = z.string().describe("YYYY-MM-DDTHH:MM (local time) or YYYY-MM-DD for all day");

// ------------------------------------------------------------------ the tools
const P = { group: "phone", phone: true };
// Guards (toolbox intent): these must come from his own words; a confirmed=true retry is his "yes" turn.
const said = (re) => (t, a) => a?.confirmed === true || re.test(t);
const CALL_WORDS = /\b(call|phone|ring|dial)\b/i;
const MSG_WORDS = /\b(messages?|texts?|sms|whats ?app|telegram|signal|chats?|inbox|read|reply|replies|unread)\b/i;
const REPLY_WORDS = /\b(reply|respond|text|tell|send|say|write back|answer|message)\b/i;
export const PHONE_TOOLS = [
  {
    ...P, name: "set_alarm", write: true,
    description: "Set an alarm on Saketh's phone.",
    examples: ["wake me up at 6:30", "set an alarm for 7 am", "alarm at 5:45 called gym"],
    params: { time: z.string().describe("24 hour HH:MM"), label: z.string().optional() },
    run: viaPhone("set_alarm"),
  },
  {
    ...P, name: "set_timer", write: true,
    description: "Start a countdown timer on the phone.",
    examples: ["set a timer for 10 minutes", "timer 90 seconds for rest", "remind me in 20 minutes with a timer"],
    params: { seconds: z.number().int().positive(), label: z.string().optional() },
    run: viaPhone("set_timer"),
  },
  {
    ...P, name: "media_control", write: true,
    description: "Play, pause, skip or go back in whatever is playing on the phone (music, audiobook, YouTube). app: limit it to one app, e.g. symfonium, audiobookshelf, youtube.",
    examples: ["pause the music", "resume", "next song", "skip", "pause the video", "play the audiobook again", "stop audiobookshelf"],
    params: { action: z.enum(["play", "pause", "next", "previous", "stop"]), app: z.string().optional() },
    run: viaPhone("media_control"),
  },
  {
    ...P, name: "play_media", write: true,
    description: "Play something by name in a music or audiobook app: Symfonium (his music), Audiobookshelf (audiobooks), YouTube Music, Spotify. For a YouTube video use play_youtube.",
    examples: ["play Coldplay on Symfonium", "play my workout playlist", "continue my audiobook", "play Atomic Habits on Audiobookshelf"],
    params: { query: z.string().describe("Song, artist, album, playlist or book"), app: z.string().optional().describe("symfonium (default for music), audiobookshelf, youtube music, spotify") },
    run: async (a, ctx) => {
      // A computer has no music app to drive: play it from YouTube there instead.
      const there = a.device && !fleet.ALL_WORDS.test(a.device) ? targetDevice(a.device, ctx) : null;
      if (there && !(there.tools || []).includes("play_media") && (there.tools || []).includes("open_url")) {
        const hits = await youtubeFind(a.query);
        if (!hits.length) throw new Error(`No video found for "${a.query}".`);
        const r = await viaPhone("open_url")({ url: `https://www.youtube.com/watch?v=${hits[0].id}`, app: "youtube", device: a.device }, ctx);
        return `${r} Playing "${hits[0].title}" on YouTube.`;
      }
      return viaPhone("play_media")(a, ctx);
    },
  },
  {
    ...P, name: "play_youtube", write: true,
    description: "Find a YouTube video and open it in the YouTube app.",
    examples: ["play the latest MKBHD video on YouTube", "open a YouTube video about deadlift form", "put on lofi beats on youtube"],
    params: { query: z.string() },
    run: async (a, ctx) => {
      const hits = await youtubeFind(a.query);
      if (!hits.length) throw new Error(`No YouTube video found for "${a.query}".`);
      const r = await viaPhone("open_url")({ url: `https://www.youtube.com/watch?v=${hits[0].id}`, app: "youtube", device: a.device }, ctx);
      return `${r} Playing "${hits[0].title}".`;
    },
  },
  {
    ...P, name: "open_url", write: true,
    description: "Open a web page or a web search in the phone's browser.",
    examples: ["open reddit", "search the web for protein in paneer on my phone", "open github.com", "show me the weather website"],
    params: { url: z.string().optional().describe("Full address"), search: z.string().optional().describe("Words to search instead of an address") },
    run: viaPhone("open_url", (a) => ({ url: a.url || `https://www.google.com/search?q=${encodeURIComponent(a.search || "")}` })),
  },
  {
    ...P, name: "open_app", write: true,
    description: "Open an app on the phone by its name (camera, recorder, any installed app).",
    examples: ["open the camera", "open WhatsApp", "start the voice recorder", "open Symfonium", "open the calculator"],
    params: {
      name: z.string().describe("App name as on the home screen, or camera / selfie / video / recorder"),
    },
    run: viaPhone("open_app"),
  },
  {
    ...P, name: "open_settings", write: true,
    description: "Open a page of the phone's Settings: wifi, bluetooth, hotspot, battery, display, sound, volume, notifications, location, apps, storage, data, airplane, nfc, accessibility, date, developer, security, or app:<name> for one app.",
    examples: ["open wifi settings", "show bluetooth", "battery settings", "open the settings for WhatsApp", "turn on hotspot"],
    params: { page: z.string() },
    run: viaPhone("open_settings"),
  },
  {
    ...P, name: "screen_action", write: true,
    description: "Act on the screen: home (closes the app on screen), back, recents, notifications, lock (turns the screen off), wake (turns the screen on).",
    examples: ["close this app", "go home", "go back", "show recent apps", "lock the phone", "pull down notifications"],
    params: { action: z.enum(["home", "back", "recents", "notifications", "lock", "wake"]) },
    run: viaPhone("screen_action"),
  },
  {
    ...P, name: "set_volume", write: true,
    description: "Change the media volume (music, videos, Optimus's voice): up, down, mute, unmute, max, a level 0 to 10 (\"volume four\" = 4), or a percent (\"40 percent\").",
    examples: ["volume up", "turn it down", "louder", "mute", "set the volume to 40 percent", "volume four", "max volume", "volume down on the tablet"],
    params: { level: z.string().describe("up, down, mute, unmute, max, a level 0-10 as he said it (\"4\"), or a percent (\"40 percent\")") },
    run: (args, ctx) => viaPhone("set_volume")({ ...args, level: volumeLevel(args.level) }, ctx),
  },
  {
    ...P, name: "read_messages",
    description: "Read Saketh's recent messages on the phone (SMS, WhatsApp, Telegram, any chat app notifications). from: only one person.",
    examples: ["read my messages", "any new texts", "what did Mom send", "read my WhatsApp messages"],
    params: { from: z.string().optional(), app: z.string().optional(), limit: z.number().int().optional() },
    intent: said(MSG_WORDS),
    run: viaPhone("read_messages"),
  },
  {
    ...P, name: "reply_message", write: true, needs: ["read_messages"],
    description: "Reply to a message on the phone. Needs Saketh's spoken yes: call it first WITHOUT confirmed, read back who and what, and ask. Only after he says yes in his next message call again with confirmed true.",
    examples: ["reply to Mom saying I'll be late", "text back ok", "tell Rahul I'm on my way"],
    params: { to: z.string(), text: z.string(), confirmed: z.boolean().optional() },
    intent: said(REPLY_WORDS),
    run: viaPhone("reply_message"),
  },
  {
    ...P, name: "call_contact", write: true,
    description: "Phone call a contact or number. Needs Saketh's spoken yes: call it first WITHOUT confirmed, say who and which number, and ask. Only after he says yes in his next message call again with confirmed true.",
    examples: ["call Mom", "phone Rahul", "call 555 123 4567", "ring dad's mobile"],
    params: { who: z.string().describe("Contact name or phone number"), confirmed: z.boolean().optional() },
    intent: said(CALL_WORDS),
    run: viaPhone("call_contact"),
  },
  {
    ...P, name: "take_note", write: true,
    description: "Save a note in the notes app on the phone.",
    examples: ["take a note", "note that the gym closes at 9", "write down this idea", "save a note: buy creatine", "save it", "save that to my notes", "keep that", "save the task description"],
    params: { text: z.string(), title: z.string().optional() },
    run: viaPhone("take_note"),
  },
  {
    ...P, name: "find_file",
    description: "Search the phone's storage for files by name (documents, PDFs, photos, music, downloads). Returns matches with an id for open_file.",
    examples: ["find my resume pdf", "where is the lease document", "search my phone for the invoice", "find the photo called passport"],
    params: { query: z.string(), kind: z.enum(["any", "document", "image", "audio", "video"]).optional() },
    run: viaPhone("find_file"),
  },
  {
    ...P, name: "open_file", write: true, needs: ["find_file"],
    description: "Open a file found with find_file, by its id.",
    examples: ["open it", "open the first one"],
    params: { id: z.string() },
    run: viaPhone("open_file"),
  },
  {
    ...P, name: "calendar_events",
    description: "Saketh's calendar events between two days. calendar: google, outlook or notion; omit for his default.",
    examples: ["what's on my calendar today", "am I free tomorrow afternoon", "my meetings this week", "what's on my outlook calendar"],
    params: { from: isoDay, to: isoDay, calendar: z.enum(["google", "outlook", "notion"]).optional() },
    run: async (a, ctx) => {
      if (pickCalendar(a, ctx) === "notion") return JSON.stringify(await notionEvents(a.from, a.to));
      return viaPhone("calendar_events", (x) => ({ ...x, calendar: pickCalendar(x, ctx) }))(a, ctx);
    },
  },
  {
    ...P, name: "calendar_add", write: true,
    description: "Add an event to Saketh's calendar. calendar: google, outlook or notion; omit for his default. Use local times.",
    examples: ["add dentist on Friday at 3 pm", "put gym at 6 tomorrow on my calendar", "schedule a call with Priya Monday 10 to 10:30 on outlook"],
    params: { title: z.string(), start: isoTime, end: isoTime.optional().describe("Only if he gave an end time or a length; omit otherwise (1 hour is used)"), calendar: z.enum(["google", "outlook", "notion"]).optional() },
    run: async (a, ctx) => {
      if (pickCalendar(a, ctx) === "notion") { const r = await notionAdd(a); ctx.logs?.push(`Calendar: ${a.title}`); return r; }
      return viaPhone("calendar_add", (x) => ({ ...x, calendar: pickCalendar(x, ctx) }))(a, ctx);
    },
  },
];

PHONE_TOOLS.push(
  {
    ...P, name: "ring", write: true,
    description: "Ring one of his devices loudly to find it (works on silent), or stop the ringing (stop true).",
    examples: ["find my phone", "where is my tablet", "ring my phone", "make the tablet ring", "stop ringing"],
    params: { stop: z.boolean().optional() },
    run: viaPhone("ring"),
  },
  {
    ...P, name: "speak", write: true,
    description: "Say something out loud on a device (an announcement). device \"all\" says it on every device.",
    examples: ["say dinner is ready on the tablet", "announce I'm leaving in 5 minutes", "tell everyone the food is here"],
    params: { text: z.string() },
    run: viaPhone("speak"),
  },
  {
    ...P, name: "do_not_disturb", write: true,
    description: "Turn Do Not Disturb on or off (silences notifications and calls except priority ones).",
    examples: ["turn on do not disturb", "silence my phone", "turn off do not disturb", "dnd off on the tablet"],
    params: { on: z.boolean() },
    run: viaPhone("do_not_disturb"),
  },
);

/** A device's state: here (the phone turn, or its own fleet link) or a named device. */
async function stateOf(device, ctx) {
  const there = device ? targetDevice(device, ctx) : null;
  if (there) return fleet.state(there, askedFrom(ctx));
  const here = ctx.phone?.info?.device;
  if (here && fleet.devices().some((d) => d.id === here && d.online)) return fleet.state(here, askedFrom(ctx));
  if (!ctx.phone) throw new Error("Say which device.");
  const r = await runHere("device_state", {}, ctx);
  try { return { device: "This device", online: true, ...(r.ok ? JSON.parse(r.text) : { error: r.text }) }; } catch { return { device: "This device", online: true, error: "unreadable state" }; }
}

/** Moves what is playing to another device, at the same point. */
async function moveMedia(a, ctx) {
  const here = ctx.phone?.info?.device;
  const to = a.to ? targetDevice(a.to, ctx) : null; // null: here
  if (!to && !ctx.phone) throw new Error("Say which device to move it to.");
  // Where it plays now: the named device, else the playing one (the device he talks from first).
  let src;
  if (a.from) src = await stateOf(a.from, ctx);
  else {
    const all = await fleet.states(askedFrom(ctx));
    const cands = all.filter((s) => s.online && s.playing?.title && fleet.devices().find((d) => d.name === s.device)?.id !== to?.id);
    src = cands.find((s) => s.playing.state === "playing") || cands[0];
  }
  if (!src?.playing?.title) throw new Error("Nothing is playing on your devices.");
  const srcDev = fleet.devices().find((d) => d.name === src.device);
  if (srcDev && to && srcDev.id === to.id) throw new Error(`It's already playing on ${to.name}.`);
  if (srcDev && !to && srcDev.id === here) throw new Error("It's already playing on this device.");
  const p = src.playing;
  const at = Math.max(0, Math.round((p.position || 0) / 1000));
  if (srcDev) await fleet.run(srcDev, "media_control", { action: "pause" }, askedFrom(ctx));
  const query = [p.title, p.artist].filter(Boolean).join(" ");
  const tools = to ? to.tools || [] : ctx.phone.info?.tools;
  const youtube = /youtube/i.test(p.app || "") && !/music/i.test(p.app || "");
  let r;
  if (!youtube && (!Array.isArray(tools) || tools.includes("play_handoff"))) {
    r = await runOn(a.to, "play_handoff", { app: p.pkg || p.app || "", query, position_ms: p.position || 0 }, ctx);
  } else {
    const hits = await youtubeFind(query);
    if (!hits.length) throw new Error(`Couldn't find "${query}" to continue it.`);
    r = await runOn(a.to, "open_url", { url: `https://www.youtube.com/watch?v=${hits[0].id}&t=${at}s`, app: "youtube" }, ctx);
  }
  if (!r.ok) throw new Error(r.text);
  const mm = `${Math.floor(at / 60)}:${String(at % 60).padStart(2, "0")}`;
  const msg = `Moved ${p.title}${p.artist ? ` by ${p.artist}` : ""} from ${src.device} to ${to ? to.name : "this device"}, at ${mm}.`;
  ctx.logs?.push("Fleet: move media");
  return msg;
}

PHONE_TOOLS.push(
  {
    group: "phone", name: "list_devices",
    description: "List Saketh's devices (phone, tablet, computer, watch...) and which are online. Device tools take device: the name or kind of the device to act on, or \"all\".",
    examples: ["what devices are online", "is my tablet connected", "which devices do I have", "list my devices"],
    params: {},
    run: async () => fleet.describe(),
  },
  {
    group: "phone", name: "device_status",
    description: "Battery, charging, network, volume and what is playing on one of his devices, or on all of them (omit device).",
    examples: ["is the tablet charged", "battery on my phone", "what's playing on the tablet", "status of my devices", "how much battery does the laptop have"],
    params: { device: z.string().optional().describe("Name or kind; omit for all devices") },
    run: async (a, ctx) => {
      if (a.device && !fleet.ALL_WORDS.test(a.device)) return fleet.describeState(await stateOf(a.device, ctx));
      const all = await fleet.states(askedFrom(ctx));
      return all.length ? all.map(fleet.describeState).join("\n") : "No devices yet.";
    },
  },
  {
    group: "phone", name: "move_media", write: true,
    description: "Move what is playing (music, audiobook, video) to another device and continue at the same point. from: only if he names where it plays now.",
    examples: ["move the music to the tablet", "continue this on my phone", "switch the song to the computer", "play this on the tab instead"],
    params: { to: z.string().optional().describe("Device to continue on; omit for the one he talks from"), from: z.string().optional() },
    run: moveMedia,
  },
);
// Every device tool can act on another device of the fleet, or on all of them.
for (const t of PHONE_TOOLS) if (t.phone) t.params = { ...t.params, device: z.string().optional().describe("Only to do it on another of his devices: its name or kind (tablet, phone, computer), or \"all\". Omit for the device he is talking from.") };

/** Tools never offered to the Claude fallback (message contents stay on the home server). */
export const CLAUDE_HIDDEN = new Set(["read_messages", "reply_message"]);

/** Whether a tool can be offered for this turn: device tools when this phone or an online fleet device has them. */
export function offerable(entry, ctx) {
  if (!entry.phone) return true;
  const have = ctx.phone?.info?.tools;
  if (ctx.phone && (!Array.isArray(have) || have.includes(entry.name))) return true;
  return fleet.canRun(entry.name);
}

export function loadPhoneTools(box = toolbox) {
  box.removeGroup("phone");
  for (const t of PHONE_TOOLS) box.add(t);
}

// ------------------------------------------------------------------ quick commands
// Short, plain phone commands run directly, with no model in between: faster, and a 4B model sometimes answers
// "Closing the app" without calling the tool. Anything longer or with more detail goes to the model.
const FILLER = /\b(optimus|hey|please|can you|could you|would you|will you|just|now|for me|the|my|this|that|current|currently|right)\b/gi;
const MEDIA_APP = /\b(symfonium|symphonium|symfonia|symphonia|symphonium|simfonium|audiobookshelf|audiobook|youtube music|youtube|spotify)\b/i;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const NUM_WORDS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, "a hundred": 100, "one hundred": 100 };

/** A volume level as he says it -> what the device understands: "four" / "4" / "4 out of 10" -> "40" (0 to 10 is a
 *  10-step scale, like Alexa); "40", "40 percent", "4 percent" -> percent; words (up, mute ...) unchanged. Exported for tests. */
export function volumeLevel(level) {
  let l = String(level ?? "").trim().toLowerCase().replace(/^(to|at|level)\s+/, "");
  for (const [w, n] of Object.entries(NUM_WORDS).sort((a, b) => b[0].length - a[0].length)) l = l.replace(new RegExp(`\\b${w}\\b`, "g"), String(n));
  const m = l.match(/^(\d{1,3})\s*(%|percent|out of 10|of 10|\/\s*10)?$/);
  if (!m) return String(level ?? "").trim();
  const n = Number(m[1]);
  const pct = m[2] === "%" || m[2] === "percent" ? n : (m[2] || n <= 10 ? n * 10 : n);
  return String(Math.min(100, pct));
}

/** Volume commands: "volume up", "louder", "mute", "volume 40 percent", "volume four", "max volume". */
function quickVolume(raw) {
  const v = raw.replace(/[?.!,]+/g, " ").replace(/^\s*(hey )?(optimus\s+)?(please |can you |could you |would you )?/, "")
    .replace(/\b(please|the|a bit|a little|some|more)\b/g, " ").replace(/\s+/g, " ").trim();
  const n = v.match(/^(?:set |turn |put |change )?(?:volume|sound) (?:to |at |level )?((?:\d{1,3}|[a-z]+(?: hundred)?)(?: ?%| percent| out of 10| of 10)?)$/);
  if (n) {
    const p = volumeLevel(n[1]);
    if (/^\d+$/.test(p)) return { tool: "set_volume", args: { level: p }, say: `Volume ${p} percent.` };
  }
  const lv = (level, say) => ({ tool: "set_volume", args: { level }, say });
  if (/^(volume up|louder|turn (it |music |volume |sound )?up|raise volume|increase volume|turn up (volume|music|sound))$/.test(v)) return lv("up", "Louder.");
  if (/^(volume down|quieter|softer|turn (it |music |volume |sound )?down|lower volume|decrease volume|reduce volume|turn down (volume|music|sound))$/.test(v)) return lv("down", "Quieter.");
  if (/^(unmute|unmute (it|music|sound|audio|volume))$/.test(v)) return lv("unmute", "Unmuted.");
  if (/^(mute|mute (it|music|sound|audio|volume)|silence|silent)$/.test(v)) return lv("mute", "Muted.");
  if (/^(max(imum)? volume|volume (to )?(max|maximum|full)|full volume)$/.test(v)) return lv("max", "Full volume.");
  return null;
}

/** "play X on the tab" -> { text: "play X", device: "tab" }. words: the names and kinds of his devices. */
export function splitDevice(text, words = []) {
  const s = String(text);
  if (!words.length) return { text: s, device: null };
  const alt = words.map(esc).join("|");
  let m = s.match(new RegExp(`[,\\s]+(?:on|in|at|from|to)\\s+(?:the\\s+|my\\s+)?(${alt})(?:\\s+(?:too|please))?\\s*[?.!]*\\s*$`, "i"));
  if (m) return { text: s.slice(0, m.index), device: m[1] };
  m = s.match(new RegExp(`^\\s*(?:hey\\s+)?(?:optimus[,.]?\\s+)?on\\s+(?:the\\s+|my\\s+)?(${alt})[,\\s]+`, "i"));
  if (m) return { text: s.slice(m[0].length), device: m[1] };
  // "pause the tab": only for one or two command words (checked by quickCommand).
  m = s.match(new RegExp(`^(\\s*(?:hey\\s+)?(?:optimus[,.]?\\s+)?\\w+(?:\\s+\\w+)?)\\s+(?:the|my)\\s+(${alt})\\s*[?.!]*$`, "i"));
  if (m) return { text: m[1], device: m[2], bare: true };
  return { text: s, device: null };
}

/**
 * Fleet commands that name a device inside the sentence: "find my phone", "move the music to the tab",
 * "pause everything", "announce X", "device status". result: say the tool's own answer.
 */
function quickFleet(text, words) {
  const s = String(text).toLowerCase().replace(/^\s*(hey )?(optimus[,.]?\s+)?(please |can you |could you |would you )?/, "").replace(/[?.!]+$/, "").trim();
  const isDev = (w) => words.some((x) => x === w.replace(/^(the|my) /, ""));
  let m;
  if (/^stop (the )?ring(ing)?$/.test(s)) return { tool: "ring", args: { stop: true, device: "all" }, say: "Stopped.", hub: true };
  if ((m = s.match(/^(?:find|ring|locate|where(?:'s| is)) (?:my |the )?([\w ]+?)$/)) && isDev(m[1])) return { tool: "ring", args: { device: m[1] }, say: `Ringing the ${m[1]}.`, hub: true };
  // "play/put" only with this/that/it ("play this on the tab"): "play music on the tab" starts music there instead.
  if ((m = s.match(/^(?:move|switch|transfer|send|continue|take) (?:the |this |my |that )?(?:music|song|audio|video|playback|audiobook|it|this|that)?(?: instead)? ?(?:to|on|over to) (?:the |my )?([\w ]+?)(?: instead)?$/))
    || (m = s.match(/^(?:play|put) (?:this|that|it)(?: song| video| music)?(?: instead)? (?:on|to) (?:the |my )?([\w ]+?)(?: instead)?$/))) {
    // "play this video on my laptop on my computer": several device words are fine when they all mean one device
    // (2026-12-09: the extra "on my laptop" made this a Symfonium search for "this video on my laptop").
    const to = oneDevice(m[1], isDev);
    if (to) return { tool: "move_media", args: { to }, result: true, hub: true };
  }
  if ((m = s.match(/^(pause|stop|mute) (?:on )?(everything|all(?: devices| music| my devices)?|every device|everywhere)$/)))
    return m[1] === "mute" ? { tool: "set_volume", args: { level: "mute", device: "all" }, say: "Muted everywhere.", hub: true }
      : { tool: "media_control", args: { action: m[1], device: "all" }, say: "Paused everywhere.", hub: true };
  if ((m = s.match(/^(?:announce|tell everyone|broadcast) (?:that )?(.+)$/))) return { tool: "speak", args: { text: m[1], device: "all" }, say: "Announced.", hub: true };
  if (/^(device|devices|fleet) status$|^status of (all )?(my )?devices$/.test(s)) return { tool: "device_status", args: {}, result: true, hub: true };
  return null;
}

/** "laptop on my computer" -> "laptop" when every part names a device and they are all the same one; else null. */
function oneDevice(target, isDev) {
  const parts = String(target).split(/\s+(?:on|to|and|or)\s+(?:the |my )?|\s*,\s*(?:the |my )?/).map((x) => x.trim()).filter(Boolean);
  if (!parts.length || !parts.every(isDev)) return null;
  if (parts.length === 1) return parts[0];
  try {
    const ids = new Set(parts.map((x) => fleet.resolve(x).id));
    return ids.size === 1 ? parts[0] : null;
  } catch { return null; }
}

/** { tool, args, say } for a plain command, or null. words: his device names, for "… on the tablet". */
export function quickCommand(text, words = []) {
  if (words.length) { const f = quickFleet(text, words); if (f) return f; }
  const { text: rest, device, bare } = splitDevice(text, words);
  // "say dinner is ready on the tablet": speak there (only with a device; plain "say X" is talking to Optimus).
  const sayIt = device && rest.trim().match(/^(?:hey\s+)?(?:optimus[,.]?\s+)?(?:say|announce|tell (?:them|everyone))\s+(?:that\s+)?(.+)$/i);
  if (sayIt) return { tool: "speak", args: { text: sayIt[1], device }, say: fleet.ALL_WORDS.test(device) ? "Said everywhere." : `Said on the ${device}.` };
  const q = quickCore(rest);
  if (!q) return null;
  if (!device) return q;
  if (bare && !["media_control", "screen_action", "set_volume"].includes(q.tool)) return null;
  const where = fleet.ALL_WORDS.test(device) ? " everywhere." : ` on the ${device}.`;
  return { ...q, args: { ...q.args, device }, say: q.say.replace(/\.$/, where) };
}

function quickCore(text) {
  const raw = String(text).toLowerCase();
  const vol = quickVolume(raw);
  if (vol) return vol;
  const app = raw.match(MEDIA_APP)?.[1];
  const t = raw.replace(FILLER, " ").replace(MEDIA_APP, " ").replace(/\b(on|in|app|apps)\b/g, (m) => (m === "app" || m === "apps" ? " app " : " ")).replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
  // "play X", "play X on Symfonium", "put on X on YouTube": the thing to play is plain text, no model needed.
  const lead = raw.replace(/^\s*(hey )?(optimus[,.]?\s+)?(please |can you |could you |would you )?/, "").replace(/[?.!]+$/, "").trim();
  // "play on Symfonium", "resume music in Spotify": resume that app. Before the search below, which read "on symphonium"
  // as the song to look for (2026-12-06: Symfonium opened and searched for "on symphonium").
  const playOn = lead.match(/^(?:play|resume|continue|start playing|start)(?:\s+(?:the\s+)?(?:music|songs?|it|audiobook))?\s+(?:on|in|from|using)\s+(symfonium|symphonium|symfonia|symphonia|simfonium|audiobookshelf|audiobooks?|youtube music|yt music|spotify)(?:\s+please)?$/i);
  if (playOn) {
    const w = playOn[1].toLowerCase();
    const appName = /^s[iy]m/.test(w) ? "symfonium" : w.startsWith("audiobook") ? "audiobookshelf" : w === "yt music" ? "youtube music" : w;
    return { tool: "media_control", args: { action: "play", app: appName }, say: "Playing." };
  }
  const play = lead.match(/^(?:play|put on|start playing|listen to)\s+(.+?)(?:\s+(?:on|in|from|using)\s+(symfonium|symphonium|symfonia|symphonia|simfonium|audiobookshelf|audiobooks?|youtube music|yt music|youtube|spotify))?(?:\s+please)?$/i);
  // "play this video ...", "play that song": what "this" is depends on the screen, so the model handles it, never a search.
  if (play && /^(this|that|it)\b/i.test(play[1].trim())) return null;
  if (play && !/^(music|it|again|something|a song|song|audiobook|video|the music|my music)$/i.test(play[1].trim())) {
    const what = play[1].replace(/^(the )?(song|album|playlist|artist|video|book|audiobook) /i, "").trim();
    const where = (play[2] || "").toLowerCase().replace(/^(symphonium|symfonia|symphonia|simfonium)$/, "symfonium");
    if (where === "youtube") return { tool: "play_youtube", args: { query: what }, say: `Playing ${what} on YouTube.` };
    return { tool: "play_media", args: { query: what, app: where.startsWith("audiobook") ? "audiobookshelf" : where || "symfonium" }, say: `Playing ${what}.` };
  }
  if (t.split(" ").length > 4) return null;
  // "play music" means his music app (Symfonium) unless he names another; plain "play"/"resume" is whatever played last.
  const musicApp = (app && /^s[iy]m/.test(app) ? "symfonium" : app) || (/\bmusic|songs?\b/.test(raw) ? "symfonium" : undefined);
  const media = (action, say) => ({ tool: "media_control", args: { action, ...(musicApp ? { app: musicApp } : {}) }, say });
  if (/^(close|exit|quit|leave|get out of|minimi[sz]e) (app|it)$|^(go |take me |back |return )?(to )?home( screen| page)?$|^close$/.test(t)) return { tool: "screen_action", args: { action: "home" }, say: "Closed." };
  if (/^(go )?back$/.test(t)) return { tool: "screen_action", args: { action: "back" }, say: "Done." };
  if (/^(show )?recent( apps)?$/.test(t)) return { tool: "screen_action", args: { action: "recents" }, say: "Done." };
  // Screen on / off: matched before "on" is dropped (t has no "on" left, so "screen on" would read as "screen").
  const sc = raw.replace(FILLER, " ").replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
  if (/^lock( phone| screen| it)?$|^(turn |switch )?(screen|display) off$|^turn off (screen|display)$/.test(sc)) return { tool: "screen_action", args: { action: "lock" }, say: "Screen off." };
  if (/^(turn |switch )?(screen|display) on$|^turn on (screen|display)$|^wake( up)?( screen| it)?$/.test(sc)) return { tool: "screen_action", args: { action: "wake" }, say: "Woke the screen." };
  if (/^(pause|stop)( music| song| video| audiobook| it| playing| playback)?$/.test(t)) return media(t.startsWith("stop") ? "stop" : "pause", "Paused.");
  if (/^turn (music|song|video|audiobook|it) off$|^turn off (music|song|video|audiobook)$|^(music|song|video|audiobook) off$/.test(t)) return media("pause", "Paused.");
  if (/^(resume|continue|unpause)( music| song| video| audiobook| it| playing)?$|^play$|^play (music|it|again|song|audiobook|video)$/.test(t)) return media("play", "Playing.");
  if (/^(next|skip)( song| track| one| it| video| chapter)?$|^skip (this|song|track)$/.test(t)) return media("next", "Next.");
  if (/^(previous|go back a|last|back a)( song| track| one| video| chapter)?$|^previous$/.test(t)) return media("previous", "Previous.");
  return null;
}
