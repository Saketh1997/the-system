// Free web tools: search (DuckDuckGo's HTML page, or a SearXNG instance when SEARXNG_URL is set) and page reading.
// Page reading refuses private, loopback and cluster addresses, so the assistant cannot be pointed at internal services.
import dns from "node:dns/promises";
import net from "node:net";

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";
const SEARXNG = (process.env.SEARXNG_URL || "").replace(/\/+$/, "");
const MAX_BYTES = 2_000_000;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#x27": "'", "#x2F": "/" };
export const decode = (s) => String(s).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
  if (ENTITIES[e] !== undefined) return ENTITIES[e];
  if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
  return m;
});
const stripTags = (s) => decode(String(s).replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

/** DuckDuckGo HTML results: [{ title, url, snippet }]. Ads are skipped. */
export function parseDuckDuckGo(html, limit = 5) {
  const out = [];
  const blocks = html.split(/<div[^>]+class="[^"]*\bresult\b[^"]*"/).slice(1);
  for (const b of blocks) {
    if (/result--ad/.test(b.slice(0, 200))) continue;
    const a = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(b);
    if (!a) continue;
    let url = decode(a[1]);
    const m = /[?&]uddg=([^&]+)/.exec(url);
    if (m) url = decodeURIComponent(m[1]);
    if (url.startsWith("//")) url = "https:" + url;
    if (/duckduckgo\.com\/y\.js/.test(url)) continue;
    const sn = /class="result__snippet"[^>]*>([\s\S]*?)<\/(a|div|td)>/.exec(b);
    out.push({ title: stripTags(a[2]), url, snippet: sn ? stripTags(sn[1]) : "" });
    if (out.length >= limit) break;
  }
  return out;
}

export async function webSearch(query, limit = 5) {
  if (SEARXNG) {
    const res = await fetch(`${SEARXNG}/search?format=json&q=${encodeURIComponent(query)}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`SearXNG ${res.status}`);
    return ((await res.json()).results || []).slice(0, limit).map((r) => ({ title: r.title, url: r.url, snippet: r.content || "" }));
  }
  const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" }, signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`DuckDuckGo ${res.status}`);
  const results = parseDuckDuckGo(await res.text(), limit);
  if (!results.length) throw new Error("No results (DuckDuckGo may be rate limiting; try again later).");
  return results;
}

// ------------------------------------------------------------------ page reading
export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPrivateIp(v.slice(7));
  return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
}

async function assertPublic(u) {
  if (!/^https?:$/.test(u.protocol)) throw new Error("Only http and https links.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.local|.*\.internal|.*\.svc|.*\.cluster\.local)$/i.test(host)) throw new Error("That address is private.");
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error("That address is private.");
}

export function htmlToText(html) {
  const title = stripTags((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || "");
  let body = html.replace(/<(head|title|script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ");
  const main = /<(article|main)[^>]*>([\s\S]*?)<\/\1>/i.exec(body);
  if (main && main[2].length > 500) body = main[2];
  body = body.replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>|<br\s*\/?>/gi, "\n");
  const text = decode(body.replace(/<[^>]+>/g, " ")).replace(/[ \t\f\v]+/g, " ").replace(/\s*\n\s*/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { title, text };
}

export async function webFetch(url, maxChars = 6000) {
  let u = new URL(url);
  let res;
  for (let hop = 0; hop < 5; hop++) {
    await assertPublic(u);
    res = await fetch(u, { redirect: "manual", headers: { "User-Agent": UA, Accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" }, signal: AbortSignal.timeout(20000) });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) { u = new URL(res.headers.get("location"), u); continue; }
    break;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${u.href}`);
  const type = res.headers.get("content-type") || "";
  if (!/text\/|json|xml/.test(type)) throw new Error(`Cannot read ${type || "this content type"} (only web pages and text).`);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  while (size < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  reader.cancel().catch(() => {});
  const raw = Buffer.concat(chunks).toString("utf8");
  const { title, text } = /html/.test(type) ? htmlToText(raw) : { title: "", text: raw };
  const cut = text.length > maxChars;
  return { url: u.href, title, text: cut ? text.slice(0, maxChars) : text, ...(cut ? { truncated: true, total_chars: text.length } : {}) };
}
