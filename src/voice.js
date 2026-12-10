// Optimus's robot voice (RVC model on machinegun's GPU, ~/LLM_Projects/optimus-voice, reached through ollama-bridge).
// When a reply is ready the server starts converting it at once and hands the app a link; the app fetches
// GET /api/optimus/audio/:id, which waits for the conversion. If anything fails the app falls back to its own voice.

import crypto from "node:crypto";

export const VOICE_URL = (process.env.VOICE_URL || "").replace(/\/+$/, "");
const TIMEOUT_MS = Number(process.env.VOICE_TIMEOUT_MS || 20000);
const KEEP_MS = 5 * 60 * 1000;   // a clip nobody fetched is dropped after this
const MAX_CLIPS = 40;          // a reply in pieces holds several

const clips = new Map();         // id -> { at, audio: Promise<Buffer> }

function prune() {
  const now = Date.now();
  for (const [id, c] of clips) if (now - c.at > KEEP_MS) clips.delete(id);
  while (clips.size > MAX_CLIPS) clips.delete(clips.keys().next().value);
}

async function convert(text) {
  const t0 = Date.now();
  const res = await fetch(`${VOICE_URL}/speak`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }), signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`voice service ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const buf = Buffer.from(await res.arrayBuffer());
  console.log(`[voice] ${text.length} chars -> ${Math.round(buf.length / 1024)} KB in ${Date.now() - t0} ms (service ${res.headers.get("x-voice-ms")} ms)`);
  return buf;
}

/** Starts converting text to the robot voice. Returns the app's link, or null when the voice is not set up. */
export function startSpeech(text, convertFn = convert) {
  if (!VOICE_URL && convertFn === convert) return null;
  const t = String(text || "").trim();
  if (!t) return null;
  prune();
  const id = crypto.randomUUID();
  const audio = convertFn(t);
  audio.catch((e) => console.error(`[voice] ${e.message}`));
  clips.set(id, { at: Date.now(), audio });
  return `/api/optimus/audio/${id}`;
}

const PIECE_CHARS = Number(process.env.VOICE_PIECE_CHARS || 220);
// The first piece is kept short (usually the first sentence): the phone starts talking as soon as it is made.
const FIRST_PIECE_CHARS = Number(process.env.VOICE_FIRST_PIECE_CHARS || 90);

/** Whole sentences joined up to `max` characters; a longer sentence is cut at a comma, else at a space. */
export function splitSpeech(text, max = PIECE_CHARS, firstMax = FIRST_PIECE_CHARS) {
  const sentences = String(text || "").split(/(?<=[.!?;:])\s+/).map((s) => s.trim()).filter(Boolean);
  const pieces = [];
  for (let s of sentences) {
    while (s.length > max) {
      let cut = Math.max(s.lastIndexOf(", ", max), s.lastIndexOf(" ", max));
      if (cut <= 0) cut = max;
      pieces.push(s.slice(0, cut + 1).trim()); s = s.slice(cut + 1).trim();
    }
    if (s) pieces.push(s);
  }
  const out = [];
  for (const p of pieces) {
    if (out.length && out[out.length - 1].length + 1 + p.length <= (out.length === 1 ? firstMax : max)) out[out.length - 1] += " " + p;
    else out.push(p);
  }
  return out;
}

/**
 * The reply as pieces the app plays one after another (app 3.15+): every piece starts converting now, each right after
 * the one before (so piece 1 is first on the GPU and no piece waits in a queue on its own timeout). While the phone
 * plays piece 1, piece 2 is being made. Returns [{ audio: link, text }], or null when the voice is not set up.
 */
export function startSpeechParts(text, convertFn = convert) {
  if (!VOICE_OK(convertFn)) return null;
  const parts = splitSpeech(text);
  if (!parts.length) return null;
  prune();
  let prev = Promise.resolve();
  return parts.map((t) => {
    const id = crypto.randomUUID();
    const audio = prev.catch(() => {}).then(() => convertFn(t));
    audio.catch((e) => console.error(`[voice] piece: ${e.message}`));
    prev = audio;
    clips.set(id, { at: Date.now(), audio });
    return { audio: `/api/optimus/audio/${id}`, text: t };
  });
}
const VOICE_OK = (convertFn) => !!VOICE_URL || convertFn !== convert;

/** The clip for one id: a Buffer, or null when the id is unknown or expired. Throws when the conversion failed. */
export async function getSpeech(id) {
  const c = clips.get(String(id));
  if (!c) return null;
  const buf = await c.audio;
  clips.delete(String(id));      // each clip is played once
  return buf;
}
