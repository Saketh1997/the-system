// One-off: give every language lesson card without a PDF its own Paper Desk PDF (library LANGUAGES), made from the
// card's own written parts (exercises, writing practice, reading text) with no answers, plus blank pages to write on.
// Then the card gets a "PDF:" line with the exact name, which Optimus reads out when a step needs paper.
// Run inside the the-system pod (it has the Vikunja and Paper Desk tokens):
//   node scripts/lesson-pdfs.mjs            dry run: what would be made, and one sample
//   node scripts/lesson-pdfs.mjs --run      make them (safe to run again: cards with a PDF line are skipped)
//   node scripts/lesson-pdfs.mjs --run 517  only these card ids
import { vikunjaRequest as req, vikunjaGetAll as getAll } from "../src/quests.js";
import { callPaperDesk } from "../src/paperdesk.js";

const DECKS = [25, 26, 27, 28]; // JA, KO, FR, ES lesson cards
const RUN = process.argv.includes("--run");
const V2 = process.argv.includes("--v2"); // a second version, when the first PDF came out wrong (names are never reused)
const ONLY = new Set(process.argv.slice(2).filter((a) => /^\d+$/.test(a)).map(Number));
const LESSON = /^(JA|KO|FR|ES)-F\d+-U\d+-L\d+\b/;
const HAS_PDF = /library LANGUAGES/i;
// Sections the learner does on paper. Never the answer key, speaking, teaching notes or the word list.
const KEEP = /exercise|writing|reading|dictation|text|letter|story|passage|translate|composition|lecture|écrit|lectura|escrit/i;
const DROP = /answer|key|speaking|teaching|optimus|coverage|role|listening drill|how to teach|steps|grammar|new words|^words|vocabulary|culture|example/i;

const ent = (s) => s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&#39;|&apos;/g, "'").replace(/&quot;|&#34;/g, '"');

/** Vikunja HTML -> the markdown Paper Desk typesets: numbered lists keep their numbers, table rows become bullets. */
export function toMarkdown(html) {
  let s = String(html || "");
  s = s.replace(/<ol([^>]*)>([\s\S]*?)<\/ol>/gi, (_, attrs, body) => {
    let n = Number((attrs.match(/start="(\d+)"/) || [])[1] || 1);
    return "\n" + body.replace(/<li[^>]*>/gi, () => `\n${n++}. `) + "\n";
  });
  s = s.replace(/<li[^>]*>/gi, "\n- ");
  s = s.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_, row) => {
    const cells = [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    return /<th/i.test(row) ? `\n- **${cells.join(" | ")}**\n` : `\n- ${cells.join(" | ")}\n`;
  });
  s = s.replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, (_, __, x) => (x.trim() ? `**${x.trim()}**` : ""))
    .replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, (_, __, x) => (x.trim() ? `*${x.trim()}*` : ""));
  s = s.replace(/<br\s*\/?>|<\/(p|li|div|blockquote|ul|ol|table)>/gi, "\n").replace(/<[^>]+>/g, "");
  s = ent(s).replace(/[ \t]+\n/g, "\n").replace(/\n(\d+\.|-)\s*\n+/g, "\n$1 ").replace(/\n{3,}/g, "\n\n");
  // One list, not many one-item lists (the typesetter numbers each list from 1): no blank line between items.
  for (let i = 0; i < 3; i++) s = s.replace(/(\n(?:\d+\.|-) [^\n]*)\n\n(?=(?:\d+\.|-) )/g, "$1\n");
  return s.trim();
}

/** Splits card HTML at h2/h3 headings: [{heading, html}]; the part before the first heading has heading "". */
function sections(html) {
  const parts = String(html || "").split(/(?=<h[23][^>]*>)/i);
  return parts.map((p) => {
    const m = p.match(/^<h[23][^>]*>([\s\S]*?)<\/h[23]>/i);
    return { heading: m ? ent(m[1].replace(/<[^>]+>/g, "")).trim() : "", html: m ? p.slice(m[0].length) : p };
  });
}

function pdfMarkdown(task) {
  const code = task.title.split("·")[0].trim();
  const keep = sections(task.description).filter((s) => s.heading && KEEP.test(s.heading) && !DROP.test(s.heading));
  if (!keep.length) return null;
  const body = keep.map((s) => `# ${s.heading.replace(/\s*\((paper desk|checker only)[^)]*\)/i, "")}\n\n${toMarkdown(s.html)
    .replace(/Claude checks it later\./g, "Optimus checks it with you during the lesson.")}`).join("\n\n");
  return `**Card ${code}.** Do this when Optimus tells you to open this PDF. Write your answers on the blank pages at the end; `
    + `say them to Optimus and he checks them against the card. No answers are in this PDF.\n\n${body}`;
}

// Paper Desk names: 1 to 80 characters, none of / \\ : * ? " < > |. Full-width look-alikes keep them readable.
const FULL = { "/": "／", "\\": "＼", ":": "：", "*": "＊", "?": "？", '"': "＂", "<": "＜", ">": "＞", "|": "｜" };
function pdfTitle(title) {
  const t = title.replace(/[\/\\:*?"<>|]/g, (c) => FULL[c]).replace(/^\.+|\.+$/g, "").trim();
  const short = [...t].length <= 72 ? t : [...t].slice(0, 71).join("").trim() + "…";
  return V2 ? `${short} (v2)` : short;
}

function nameFrom(text) {
  try { const j = JSON.parse(text); return j.name || j.result?.name || null; } catch { return (text.match(/"name":\s*"([^"]+)"/) || [])[1] || null; }
}

async function existingName(id) {
  const r = await callPaperDesk("find_pdf", { query: `${id} `, limit: 50 });
  const m = [...r.matchAll(/"name":\s*"([^"]+)"/g)].map((x) => x[1]).find((n) => n.startsWith(`${id} `));
  return m || null;
}

// --link ID "exact PDF name": set a card's PDF line to a PDF made by hand (replaces its old PDF line).
async function link(id, name) {
  const cur = await req("GET", `/tasks/${id}`);
  const line = `<p><strong>PDF:</strong> Paper Desk, library LANGUAGES: "${name.replace(/&/g, "&amp;").replace(/</g, "&lt;")}"</p>`;
  const d = String(cur.description || "");
  const old = /<p><strong>PDF:?<\/strong>:?[\s\S]*?<\/p>/i;
  const description = old.test(d) ? d.replace(old, line) : d.replace(/(?=<h[23][^>]*>)/i, line);
  await req("POST", `/tasks/${id}`, { ...cur, description });
  console.log(`LINKED ${id} ${name}`);
}

async function main() {
  if (process.argv.includes("--queue")) { // lesson cards still to rewrite from the books (no Optimus section), in course order
    const rows = [];
    for (const p of DECKS) for (const t of await getAll(`/projects/${p}/tasks`)) {
      if (!LESSON.test(t.title) || t.done || /how to teach this card/i.test(t.description || "")) continue;
      const k = t.title.split("·")[0].trim().match(/^(\w\w)-F(\d+)-U(\d+)-L(\d+)/);
      rows.push({ key: [k[1], +k[2], +k[3], +k[4], /part 2/i.test(t.title) ? 1 : 0], line: `${t.id}\t${t.title}` });
    }
    const order = { JA: 0, FR: 1, ES: 2, KO: 3 };
    rows.sort((a, b) => order[a.key[0]] - order[b.key[0]] || a.key[1] - b.key[1] || a.key[2] - b.key[2] || a.key[3] - b.key[3] || a.key[4] - b.key[4]);
    console.log(rows.map((r) => r.line).join("\n"));
    return;
  }
  const li = process.argv.indexOf("--link");
  if (li > 0) return link(Number(process.argv[li + 1]), process.argv[li + 2]);
  const cards = [];
  for (const p of DECKS) for (const t of await getAll(`/projects/${p}/tasks`)) {
    if (!LESSON.test(t.title) || HAS_PDF.test(t.description || "") && !V2) continue;
    // Rewritten cards describe PDF parts that are not on the card: those PDFs are written by hand.
    if (/how to teach this card/i.test(t.description || "")) continue;
    if (ONLY.size && !ONLY.has(t.id)) continue;
    cards.push(t);
  }
  if (V2 && !ONLY.size) throw new Error("--v2 needs card ids");
  const plan = cards.map((t) => ({ t, md: pdfMarkdown(t) }));
  const none = plan.filter((x) => !x.md);
  console.log(`${cards.length} lesson cards without a PDF line; ${plan.length - none.length} have written parts, ${none.length} have none.`);
  if (none.length) console.log("No written parts:", none.map((x) => `${x.t.id} ${x.t.title.split("·")[0].trim()} [${sections(x.t.description).map((s) => s.heading).filter(Boolean).join("; ")}]`).join("\n  "));
  if (process.argv.includes("--peek")) {
    for (const x of plan) {
      const sec = sections(x.t.description);
      if (sec.some((s) => /how to teach/i.test(s.heading))) console.log("REWRITTEN", x.t.id, x.t.title);
      const pd = sec.find((s) => s.heading === "Paper Desk");
      if (pd && !globalThis.shown) { globalThis.shown = 1; console.log("PAPER DESK SECTION", x.t.id, toMarkdown(pd.html).slice(0, 600)); }
    }
    return;
  }
  if (!RUN) {
    const heads = {};
    for (const x of plan) for (const s of sections(x.t.description)) if (s.heading) heads[s.heading.replace(/\(.*\)/, "").trim()] = (heads[s.heading.replace(/\(.*\)/, "").trim()] || 0) + 1;
    console.log("Headings:", Object.entries(heads).sort((a, b) => b[1] - a[1]).map(([h, n]) => `${n} ${h}`).join(" | "));
    const s = plan.find((x) => x.md);
    if (s) console.log(`\n--- sample: ${s.t.id} ${s.t.title}\n${s.md}`);
    return;
  }
  let made = 0;
  for (const { t, md } of plan) {
    if (!md) continue;
    let name;
    try {
      const r = await callPaperDesk("create_pdf", { title: pdfTitle(t.title), item_id: String(t.id), library: "LANGUAGES", markdown: md, blank_pages: 2 });
      name = nameFrom(r) || await existingName(t.id);
    } catch (e) {
      if (!/taken|exists/i.test(e.message)) { console.log(`FAIL ${t.id}: ${e.message.slice(0, 200)}`); continue; }
      name = await existingName(t.id);
    }
    if (!name) { console.log(`FAIL ${t.id}: PDF made but its name not found`); continue; }
    const cur = await req("GET", `/tasks/${t.id}`);
    if (V2) cur.description = String(cur.description || "").replace(/<p><strong>PDF:<\/strong>[^<]*<\/p>/i, "");
    if (HAS_PDF.test(cur.description || "")) continue;
    const line = `<p><strong>PDF:</strong> Paper Desk, library LANGUAGES: "${name.replace(/&/g, "&amp;").replace(/</g, "&lt;")}"</p>`;
    const d = String(cur.description || "");
    const at = d.search(/<h[23][^>]*>/i);
    const description = at < 0 ? d + line : d.slice(0, at) + line + d.slice(at);
    await req("POST", `/tasks/${t.id}`, { ...cur, description });
    made++;
    console.log(`OK ${t.id} ${name}`);
  }
  console.log(`Done: ${made} PDFs made and linked.`);
}

if (process.argv[1]?.endsWith("lesson-pdfs.mjs")) main().catch((e) => { console.error(e); process.exit(1); });
