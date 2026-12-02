// Cleans a reply before it is shown or read aloud. Small local models break the style rules now and then:
// a bold persona label as the first line ("**Strength coach**"), markdown, URLs, or a reply far too long to speak.

const LABEL_LINE = /^\s*(\*\*|__)[^*_\n]{1,60}(\*\*|__)\s*:?\s*$/;

/** Drops a first line that is only a bold label, like "**Personal Assistant**". */
export function stripLabel(text) {
  const lines = String(text || "").split("\n");
  while (lines.length > 1 && (LABEL_LINE.test(lines[0]) || !lines[0].trim())) lines.shift();
  return lines.join("\n").trim();
}

/** Plain text for text to speech: no markdown, lists, tables, URLs or emoji. */
export function plain(text) {
  return stripLabel(text)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^\s*\|.*\|\s*$/gm, "")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|\*)(\S[^*\n]*?)\1/g, "$2")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "")
    .replace(/\s*\n+\s*/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Keeps whole sentences up to maxWords (at least the first sentence). */
export function capWords(text, maxWords = 60) {
  const sentences = String(text).match(/[^.!?]+(?:[.!?]+|$)/g) || [String(text)];
  let out = "";
  let n = 0;
  for (const s of sentences) {
    const w = s.trim().split(/\s+/).filter(Boolean).length;
    if (out && n + w > maxWords) break;
    out += s;
    n += w;
  }
  return out.trim();
}

/** The reply as it should be spoken. */
export function forVoice(text, maxWords = Number(process.env.OPTIMUS_VOICE_WORDS || 60)) {
  return capWords(plain(text), maxWords);
}
