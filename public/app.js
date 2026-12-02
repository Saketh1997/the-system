(() => {
  "use strict";

  // ---------- small helpers ----------
  const $ = (id) => document.getElementById(id);
  // Settings (token, voice language, auto send). In the Android app they live in the app's own storage,
  // so they survive app updates, a changed server address and cleared web data.
  const APPSTORE = window.CutLogAndroid || null;
  const LS = {
    get(k, d) {
      if (APPSTORE) {
        const v = APPSTORE.getPref(k);
        if (v !== null && v !== undefined) return v;
        try { const old = localStorage.getItem(k); if (old !== null) { APPSTORE.setPref(k, old); return old; } } catch {}
        return d;
      }
      try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; }
    },
    set(k, v) {
      if (APPSTORE) APPSTORE.setPref(k, String(v));
      try { localStorage.setItem(k, v); } catch {}
    },
  };
  const fmt = (n) => Math.round(n).toLocaleString("en-US");
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const shift = (date, days) => { const d = new Date(date + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  const dow = (date) => new Date(date + "T12:00:00Z").getUTCDay(); // 0 Sun ... 6 Sat
  const pretty = (date, opts = { weekday: "short", month: "short", day: "numeric" }) =>
    new Date(date + "T12:00:00Z").toLocaleDateString("en-US", { ...opts, timeZone: "UTC" });

  function toast(msg, cls = "", ms = 2600) {
    if (!cls && document.querySelector(".toast.ding")) return; // the [Ding!] message already says what happened
    document.querySelectorAll(".toast:not(.ding)").forEach((x) => x.remove());
    const t = document.createElement("div");
    t.className = "toast " + cls; t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), ms);
  }

  // "[Ding!]" message for new XP, level ups and attribute changes from one write.
  function showDing(d) {
    const lines = [];
    for (const u of d.levelUps || []) lines.push(u.what === "Level" ? `[Ding!] Level ${u.level} reached. Rank: ${u.rank}` : `[Ding!] ${u.what} is now level ${u.level}`);
    for (const a of d.attrUps || []) lines.push(`${a.short} ${Number(a.from).toFixed(1)} → ${Number(a.to).toFixed(1)}`);
    const aw = d.awards || [];
    for (const a of aw.slice(0, 4)) lines.push(`+${a.xp} ${a.skillName}: ${a.title}`);
    if (aw.length > 4) lines.push(`+${aw.slice(4).reduce((n, a) => n + a.xp, 0)} XP more`);
    if (!lines.length) return;
    document.querySelectorAll(".toast").forEach((x) => x.remove());
    toast(lines.join("\n"), "ding", 2600 + lines.length * 900);
  }

  // ---------- plan constants (match config/plan.md) ----------
  const PLAN = { lo: 2200, hi: 2400, protein: 150, fastKcal: 1565, fastProt: 100, gymGoal: 5 };
  const QUICK = [
    { name: "Morning coffee (2 scoops whey)", kcal: 355, protein: 54 },
    { name: "4 egg bhurji + half rice", kcal: 670, protein: 40 },
    { name: "2 chicken thighs + veg", kcal: 690, protein: 45 },
    { name: "Spinach dal + half rice", kcal: 720, protein: 34 },
    { name: "Evening shake (1 scoop)", kcal: 355, protein: 31 },
    { name: "2 mandarins", kcal: 94, protein: 2 },
    { name: "30 grapes", kcal: 100, protein: 1 },
    { name: "Regular Coke", kcal: 140, protein: 0 },
    { name: "Coke Zero", kcal: 0, protein: 0 },
  ];
  const FAST = [
    { name: "Fast day: dal + full rice", kcal: 990, protein: 40 },
    { name: "Fast day shake (2 scoops)", kcal: 575, protein: 60 },
  ];
  const FREE = [{ name: "Free meal: biryani + raita", kcal: 1500, protein: 50 }];
  const SPLITS = {
    1: { name: "Chest, bi, tri", ex: ["Bench press", "Incline DB press", "Cable fly", "Barbell curl", "Hammer curl", "Preacher curl", "Tricep pushdown", "Overhead tricep extension", "Dips"] },
    2: { name: "Back, shoulders, abs", ex: ["Lat pulldown", "Barbell row", "Seated cable row", "Pull up", "Overhead press", "Lateral raise", "Rear delt fly", "Hanging leg raise"] },
    3: { name: "Legs", ex: ["Squat", "Romanian deadlift", "Leg press", "Leg curl", "Leg extension", "Calf raise"] },
  };
  const PROMPTS = ["Review my day", "What should I eat for dinner?", "Plan today's workout", "How is my week going?"];

  const state = {
    today: null, date: null, day: null, tab: "today",
    split: null, lastSplit: null, exercises: [], summary: [], messages: [], sending: false,
    config: null, status: null, showIdle: false,
  };

  // ---------- API ----------
  async function api(path, opts = {}) {
    const headers = { "Content-Type": "application/json" };
    const token = LS.get("token", "");
    if (token) headers.Authorization = "Bearer " + token;
    let res;
    try {
      res = await fetch(path, { ...opts, headers: { ...headers, ...(opts.headers || {}) } });
    } catch {
      banner("Cannot reach the server. Check Tailscale or the server status.");
      throw new Error("offline");
    }
    if (res.status === 401) {
      banner("The server needs your token. Open settings and paste APP_TOKEN.");
      $("settings").showModal();
      throw new Error("auth");
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(body.error || `Server error ${res.status}`); e.body = body; throw e; }
    banner(null);
    if (body && body.ding) { showDing(body.ding); delete body.ding; if (state.tab === "status") loadStatus().catch(() => {}); }
    return body;
  }
  const send = (method, path, data) => api(path, { method, body: data ? JSON.stringify(data) : undefined });

  function banner(msg) {
    const b = $("banner");
    if (!msg) { b.hidden = true; return; }
    b.textContent = msg; b.hidden = false;
  }

  // ---------- date bar ----------
  function dayRule(date) {
    const d = dow(date);
    if (d === 2) return { cls: "fast", text: "Fast day · 1,565 kcal, 100 g protein, rest", fast: true };
    if (d === 1) return { cls: "free", text: "Free meal at dinner · 1 plate, nothing on top" };
    if (d === 5) return { cls: "", text: "Waist day · measure at the navel this morning" };
    return { cls: "", text: "Normal day · 2,200 to 2,400 kcal, 150 g protein" };
  }

  function renderDateBar() {
    const isToday = state.date === state.today;
    $("dateLabel").textContent = (isToday ? "Today, " : "") + pretty(state.date);
    const rule = dayRule(state.date);
    $("dayTag").textContent = rule.text;
    $("dayTag").className = "daytag " + rule.cls;
    $("goToday").hidden = isToday;
    $("nextDay").disabled = state.date >= state.today;
    $("msg").placeholder = isToday ? "Talk or type: what you ate, lifted, or ask" : `Logging to ${pretty(state.date)}. Talk or type`;
  }

  async function setDate(date) {
    state.date = date;
    renderDateBar();
    await loadDay();
  }

  async function loadDay() {
    const [day, meta] = await Promise.all([api(`/api/day/${state.date}`), api(`/api/meta?date=${state.date}`)]);
    state.day = day; state.today = meta.today; state.lastSplit = meta.lastSplit; state.exercises = meta.exercises;
    const splitToday = day.sets.find((s) => s.split)?.split;
    state.split = splitToday || (state.lastSplit ? (state.lastSplit % 3) + 1 : 1);
    renderDateBar();
    renderToday();
    renderLift();
  }

  // ---------- TODAY ----------
  function renderToday() {
    const day = state.day; if (!day) return;
    const fast = dayRule(state.date).fast;
    const lo = fast ? PLAN.fastKcal - 100 : PLAN.lo, hi = fast ? PLAN.fastKcal + 100 : PLAN.hi;
    const ptarget = fast ? PLAN.fastProt : PLAN.protein;
    const kcal = day.totals.kcal, prot = day.totals.protein;

    $("kcalNum").textContent = fmt(kcal);
    $("kcalTarget").textContent = `/ ${fmt(lo)} to ${fmt(hi)}`;
    const max = hi * 1.3;
    $("kcalBand").style.left = (lo / max) * 100 + "%";
    $("kcalBand").style.width = ((hi - lo) / max) * 100 + "%";
    const fill = $("kcalFill");
    fill.style.width = Math.min(kcal / max, 1) * 100 + "%";
    fill.classList.toggle("over", kcal > hi);
    $("kcalNote").textContent = kcal < lo ? `${fmt(lo - kcal)} to ${fmt(hi - kcal)} kcal left.`
      : kcal <= hi ? "In range. Stop eating for today." : `${fmt(kcal - hi)} kcal over the top of the range.`;

    $("protNum").textContent = fmt(prot);
    $("protTarget").textContent = `/ ${ptarget} g`;
    $("protFill").style.width = Math.min(prot / (ptarget * 1.2), 1) * 100 + "%";
    $("protNote").textContent = prot < ptarget ? `${fmt(ptarget - prot)} g protein to go.` : "Protein target hit.";

    const presets = [...(fast ? FAST : []), ...(dow(state.date) === 1 ? FREE : []), ...QUICK];
    $("quickFoods").innerHTML = presets.map((p, i) =>
      `<button class="chip" data-i="${i}">${esc(p.name)}<small>${p.kcal}/${p.protein}g</small></button>`).join("");
    $("quickFoods").onclick = async (e) => {
      const b = e.target.closest("button"); if (!b) return;
      const p = presets[Number(b.dataset.i)];
      state.day = await send("POST", `/api/day/${state.date}/foods`, p);
      renderToday(); toast(`Added ${p.name}`);
    };

    $("foodList").innerHTML = day.foods.map((f) => `<li>
      <span class="name">${esc(f.name)}${(f.source === "optimus" || f.source === "coach") ? '<span class="src">optimus</span>' : ""}</span>
      <span class="nums">${fmt(f.kcal)} kcal · ${fmt(f.protein)} g</span>
      <button class="del" data-id="${f.id}" aria-label="Delete ${esc(f.name)}">&times;</button></li>`).join("");

    const b = day.body;
    $("bWeight").value = b.weight ?? ""; $("bWaist").value = b.waist ?? ""; $("bSteps").value = b.steps ?? "";
    $("bCardio").value = b.cardio_min ?? ""; $("bSleep").value = b.sleep_h ?? "";
    $("bRunMi").value = b.run_mi ?? ""; $("bRunMin").value = b.run_min ?? "";
  }

  $("foodList").addEventListener("click", async (e) => {
    const b = e.target.closest(".del"); if (!b) return;
    await send("DELETE", `/api/foods/${b.dataset.id}`);
    await loadDay();
  });

  $("foodForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = { name: $("foodName").value.trim(), kcal: Number($("foodKcal").value), protein: Number($("foodProt").value || 0) };
    if (!data.name) return;
    state.day = await send("POST", `/api/day/${state.date}/foods`, data);
    e.target.reset(); renderToday();
  });

  $("bodyForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const v = (id) => ($(id).value === "" ? null : Number($(id).value));
    state.day = await send("PUT", `/api/day/${state.date}/body`, {
      weight: v("bWeight"), waist: v("bWaist"), steps: v("bSteps"), cardio_min: v("bCardio"), sleep_h: v("bSleep"),
      run_mi: v("bRunMi"), run_min: v("bRunMin"),
    });
    renderToday(); toast("Saved");
  });

  // ---------- LIFT ----------
  function renderLift() {
    const day = state.day; if (!day) return;
    const suggested = state.lastSplit ? (state.lastSplit % 3) + 1 : 1;
    $("splitSeg").innerHTML = [1, 2, 3].map((n) =>
      `<button type="button" data-n="${n}" class="${n === state.split ? "on" : ""} ${n === suggested && !day.sets.length ? "suggest" : ""}">
        <b>Day ${n}</b><span>${SPLITS[n].name}</span></button>`).join("");
    $("splitHint").textContent = state.lastSplit ? `Last session was day ${state.lastSplit}. 3 exercises per muscle, 3 sets each. Add weight or reps each week.` : "3 exercises per muscle, 3 sets each. Add weight or reps each week.";

    const doneEx = new Set(day.sets.map((s) => s.exercise.toLowerCase()));
    $("exChips").innerHTML = SPLITS[state.split].ex.map((x) =>
      `<button type="button" class="chip ${doneEx.has(x.toLowerCase()) ? "on" : ""}" data-x="${esc(x)}">${esc(x)}</button>`).join("");
    const all = new Set([...state.exercises, ...Object.values(SPLITS).flatMap((s) => s.ex)]);
    $("exList").innerHTML = [...all].map((x) => `<option value="${esc(x)}">`).join("");

    const groups = [];
    for (const s of day.sets) {
      let g = groups.find((x) => x.name.toLowerCase() === s.exercise.toLowerCase());
      if (!g) groups.push((g = { name: s.exercise, sets: [] }));
      g.sets.push(s);
    }
    $("setCountLabel").textContent = day.sets.length ? `${day.sets.length} sets` : "";
    $("setGroups").innerHTML = groups.length ? groups.map((g) => {
      const vol = g.sets.reduce((a, s) => a + s.reps * s.weight, 0);
      return `<div class="group"><div class="group-head">${esc(g.name)}<span>${fmt(vol)} lb volume</span></div>
        ${g.sets.map((s, i) => `<div class="setrow"><span class="i">${i + 1}</span><span class="v">${s.reps} × ${s.weight || "BW"}${s.weight ? " lb" : ""}</span>
        <button class="del" data-id="${s.id}" aria-label="Delete set">&times;</button></div>`).join("")}</div>`;
    }).join("") : `<div class="empty">No sets yet. Tap an exercise, enter reps and weight, then Log. Or tell Optimus "3 sets of 8 bench at 135".</div>`;
  }

  $("splitSeg").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    state.split = Number(b.dataset.n); renderLift();
  });
  $("exChips").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    $("exName").value = b.dataset.x; showLast(); $("setReps").focus();
  });
  let lastTimer;
  $("exName").addEventListener("input", () => { clearTimeout(lastTimer); lastTimer = setTimeout(showLast, 350); });

  async function showLast() {
    const ex = $("exName").value.trim();
    if (!ex) { $("lastTime").textContent = ""; return; }
    const r = await api(`/api/last-session?exercise=${encodeURIComponent(ex)}&before=${state.date}`).catch(() => null);
    if (!r) { $("lastTime").textContent = "First time logging this one."; return; }
    const top = r.sets.reduce((a, s) => (s.weight > a.weight || (s.weight === a.weight && s.reps > a.reps) ? s : a), r.sets[0]);
    const summary = r.sets.map((s) => `${s.reps}×${s.weight || "BW"}`).join(", ");
    $("lastTime").innerHTML = `Last time ${esc(pretty(r.date, { month: "short", day: "numeric" }))}: <b>${esc(summary)}</b>. Beat it: ${top.reps + 1} reps at ${top.weight || "BW"}${top.weight ? `, or ${top.reps} at ${top.weight + 5}` : ""}.`;
    if (!$("setWeight").value && top.weight) $("setWeight").value = top.weight;
  }

  $("setForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = { exercise: $("exName").value.trim(), reps: Number($("setReps").value), weight: Number($("setWeight").value || 0), count: Number($("setCount").value || 1), split: state.split };
    state.day = await send("POST", `/api/day/${state.date}/sets`, data);
    $("setCount").value = 1;
    renderLift(); toast(`Logged ${data.count} × ${data.reps} ${data.exercise}`);
  });
  $("setGroups").addEventListener("click", async (e) => {
    const b = e.target.closest(".del"); if (!b) return;
    await send("DELETE", `/api/sets/${b.dataset.id}`);
    await loadDay();
  });

  // ---------- OPTIMUS ----------
  function inline(s) {
    return esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>");
  }
  const LIST_RE = /^\s*([-*•]|\d+[.)])\s+/;
  function md(src) {
    const lines = String(src).replace(/\r/g, "").split("\n");
    let out = "", i = 0;
    while (i < lines.length) {
      const l = lines[i];
      if (/^\s*\|/.test(l)) {
        const rows = [];
        while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(lines[i++]);
        const cells = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        const body = rows.filter((r) => !/^\s*\|?\s*:?-{3,}/.test(r));
        out += '<div class="tbl"><table>' + body.map((r, j) => "<tr>" + cells(r).map((c) => j === 0 ? `<th>${inline(c)}</th>` : `<td>${inline(c)}</td>`).join("") + "</tr>").join("") + "</table></div>";
        continue;
      }
      if (LIST_RE.test(l)) {
        const ordered = /^\s*\d/.test(l), items = [];
        while (i < lines.length && LIST_RE.test(lines[i])) items.push(lines[i++].replace(LIST_RE, ""));
        const tag = ordered ? "ol" : "ul";
        out += `<${tag}>` + items.map((x) => `<li>${inline(x)}</li>`).join("") + `</${tag}>`;
        continue;
      }
      if (!l.trim()) { i++; continue; }
      const para = [];
      while (i < lines.length && lines[i].trim() && !/^\s*\|/.test(lines[i]) && !LIST_RE.test(lines[i])) para.push(lines[i++].replace(/^#+\s*/, ""));
      out += "<p>" + para.map(inline).join("<br>") + "</p>";
    }
    return out;
  }

  function bubble(m) {
    if (m.role === "user") return `<div class="bubble user">${esc(m.content)}</div>`;
    const logs = (m.logs || []).length ? `<div class="logs">${m.logs.map((l) => `<span>${esc(l)}</span>`).join("")}</div>` : "";
    const err = /^(Optimus|Coach) error:/.test(m.content) ? " error" : ""; // older messages say "Coach error:"
    return `<div class="bubble assistant${err}">${md(m.content)}${logs}</div>`;
  }

  function renderOptimus(extra = "") {
    const msgs = state.messages;
    $("thread").innerHTML = (msgs.length ? msgs.map(bubble).join("")
      : `<div class="empty">Tap the mic and talk. Example: "Had the morning coffee and 4 egg bhurji with half rice. Did 3 sets of 8 bench at 135." Optimus logs it and answers.</div>`) + extra;
    $("promptChips").innerHTML = PROMPTS.map((p) => `<button class="chip" type="button">${esc(p)}</button>`).join("");
    window.scrollTo(0, document.body.scrollHeight);
  }
  $("promptChips").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b || state.sending) return;
    $("msg").value = b.textContent; sendMsg();
  });

  async function loadMessages() {
    state.messages = await api("/api/messages");
    renderOptimus();
  }

  async function sendMsg() {
    const text = $("msg").value.trim();
    if (!text || state.sending) return;
    if (recog && live) recog.stop();
    state.sending = true; $("sendBtn").disabled = true;
    $("msg").value = ""; autosize();
    state.messages.push({ role: "user", content: text });
    const t0 = Date.now();
    const thinking = () => `<div class="bubble assistant thinking" id="thinking">Thinking… ${Math.round((Date.now() - t0) / 1000)} s</div>`;
    renderOptimus(thinking());
    const tick = setInterval(() => { const el = $("thinking"); if (el) el.textContent = `Thinking… ${Math.round((Date.now() - t0) / 1000)} s`; }, 1000);
    try {
      await send("POST", "/api/optimus", { text, date: state.date });
    } catch (e) {
      if (e.message !== "auth" && e.message !== "offline") toast("Optimus failed. The reply below has the reason.");
    } finally {
      clearInterval(tick);
      state.sending = false; $("sendBtn").disabled = false;
      await loadMessages().catch(() => {});
      await loadDay().catch(() => {});
    }
  }
  $("sendBtn").addEventListener("click", sendMsg);
  $("msg").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && window.matchMedia("(pointer: fine)").matches) { e.preventDefault(); sendMsg(); }
  });
  function autosize() { const t = $("msg"); t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, 140) + "px"; }
  $("msg").addEventListener("input", autosize);

  // Voice: the browser's own speech engine (Google on Android Chrome). Needs HTTPS.
  // Android app (WebView): no Web Speech API there, so the app bridges Android's recognizer.
  const NATIVE = window.CutLogAndroid || null;
  class NativeSR {
    constructor() { this.lang = "en-US"; }
    start() { window.__cutlogSR = this; NATIVE.start(this.lang); }
    stop() { NATIVE.stop(); }
    _ev(type, data) {
      if (type === "partial" || type === "final") {
        const r = [{ transcript: data }]; r.isFinal = type === "final";
        this.onresult && this.onresult({ resultIndex: 0, results: [r] });
      } else if (type === "error") this.onerror && this.onerror({ error: data });
      else if (type === "end") this.onend && this.onend();
    }
  }
  const SR = NATIVE ? NativeSR : (window.SpeechRecognition || window.webkitSpeechRecognition);
  let recog = null, live = false, baseText = "";
  $("micBtn").addEventListener("click", () => {
    if (!SR) { toast("No speech input in this browser. Use the mic key on your keyboard."); $("msg").focus(); return; }
    if (!window.isSecureContext && !NATIVE) { toast("Voice needs HTTPS. Serve the app with tailscale serve."); return; }
    if (live) { recog.stop(); return; }
    recog = new SR();
    recog.lang = LS.get("lang", "en-US");
    recog.interimResults = true;
    recog.continuous = true;
    baseText = $("msg").value ? $("msg").value.trim() + " " : "";
    let finalText = "";
    recog.onresult = (ev) => {
      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i];
        if (r.isFinal) finalText += r[0].transcript + " ";
        else interim += r[0].transcript;
      }
      $("msg").value = (baseText + finalText + interim).replace(/\s+/g, " ").trimStart();
      autosize();
    };
    recog.onerror = (ev) => {
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") toast("Microphone blocked. Allow it for this site in the browser settings.");
      else if (ev.error !== "no-speech" && ev.error !== "aborted") toast("Voice error: " + ev.error);
    };
    recog.onend = () => {
      live = false; $("micBtn").classList.remove("live");
      if (LS.get("autoSend", "0") === "1" && $("msg").value.trim()) sendMsg();
    };
    recog.start();
    live = true; $("micBtn").classList.add("live");
  });

  // ---------- TRENDS ----------
  const NS = "http://www.w3.org/2000/svg";
  function dateRange(from, to) { const out = []; for (let d = from; d <= to; d = shift(d, 1)) out.push(d); return out; }
  function niceTicks(lo, hi, n = 3) {
    const step = Math.max(Math.ceil((hi - lo) / (n - 1)), 1);
    const start = Math.floor(lo);
    return Array.from({ length: n }, (_, i) => start + i * step);
  }

  function lineChart(el, dates, raw, avg, unit, emptyMsg) {
    const pts = dates.map((d, i) => ({ i, d, y: raw[d] })).filter((p) => p.y != null);
    if (pts.length < 2) { el.innerHTML = `<div class="empty">${esc(emptyMsg)}</div>`; return; }
    const W = 360, H = 170, L = 34, R = 8, T = 14, B = 20;
    const ys = pts.map((p) => p.y).concat(avg ? Object.values(avg) : []);
    let lo = Math.floor(Math.min(...ys) - 1), hi = Math.ceil(Math.max(...ys) + 1);
    const ticks = niceTicks(lo, hi, 3); lo = ticks[0]; hi = Math.max(hi, ticks[2]);
    const x = (i) => L + (i / Math.max(dates.length - 1, 1)) * (W - L - R);
    const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
    let s = `<svg viewBox="0 0 ${W} ${H}" xmlns="${NS}" role="img" aria-label="${esc(unit)} chart">`;
    for (const t of ticks) s += `<line class="c-grid" x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}"/><text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${t}</text>`;
    s += `<text x="${L}" y="${H - 6}">${esc(pretty(dates[0], { month: "short", day: "numeric" }))}</text>`;
    s += `<text x="${W - R}" y="${H - 6}" text-anchor="end">${esc(pretty(dates[dates.length - 1], { month: "short", day: "numeric" }))}</text>`;
    for (const p of pts) s += `<circle class="${avg ? "c-dot" : "c-end"}" cx="${x(p.i)}" cy="${y(p.y)}" r="${avg ? 3 : 4}"/>`;
    const line = avg ? dates.map((d, i) => avg[d] != null ? [x(i), y(avg[d])] : null).filter(Boolean)
      : pts.map((p) => [x(p.i), y(p.y)]);
    if (line.length > 1) s += `<polyline class="c-line" points="${line.map((p) => p.join(",")).join(" ")}"/>`;
    const last = line[line.length - 1];
    if (last) {
      const v = avg ? avg[dates.filter((d) => avg[d] != null).pop()] : pts[pts.length - 1].y;
      s += `<circle class="c-end" cx="${last[0]}" cy="${last[1]}" r="5"/><text class="c-endlabel" x="${Math.min(last[0], W - R - 4)}" y="${last[1] - 10}" text-anchor="end">${v.toFixed(1)} ${esc(unit)}</text>`;
    }
    el.innerHTML = s + "</svg>";
  }

  function barChart(el, dates, kcal) {
    if (!dates.some((d) => kcal[d])) { el.innerHTML = `<div class="empty">Log food for a few days to see this chart.</div>`; return; }
    const W = 360, H = 170, L = 34, R = 6, T = 10, B = 20;
    const hi = Math.max(3000, ...dates.map((d) => kcal[d] || 0));
    const y = (v) => T + (1 - v / hi) * (H - T - B);
    const bw = (W - L - R) / dates.length;
    let s = `<svg viewBox="0 0 ${W} ${H}" xmlns="${NS}" role="img" aria-label="Daily calories">`;
    s += `<rect class="c-band" x="${L}" width="${W - L - R}" y="${y(PLAN.hi)}" height="${y(PLAN.lo) - y(PLAN.hi)}"/>`;
    for (const t of [0, 1000, 2000, 3000].filter((t) => t <= hi)) s += `<line class="c-grid" x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}"/><text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${t / 1000}k</text>`;
    dates.forEach((d, i) => {
      const v = kcal[d]; if (!v) return;
      const fast = dow(d) === 2;
      const over = v > (fast ? PLAN.fastKcal + 100 : PLAN.hi);
      s += `<rect class="c-bar${over ? " over" : ""}" x="${L + i * bw + bw * 0.18}" width="${bw * 0.64}" y="${y(v)}" height="${y(0) - y(v)}" rx="2"><title>${d}: ${fmt(v)} kcal</title></rect>`;
    });
    s += `<text x="${L}" y="${H - 6}">${esc(pretty(dates[0], { month: "short", day: "numeric" }))}</text>`;
    s += `<text x="${W - R}" y="${H - 6}" text-anchor="end">${esc(pretty(dates[dates.length - 1], { month: "short", day: "numeric" }))}</text>`;
    el.innerHTML = s + "</svg>";
  }

  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

  async function loadTrends() {
    const rows = await api(`/api/summary?days=56&to=${state.today}`);
    const by = Object.fromEntries(rows.map((r) => [r.date, r]));
    const all = dateRange(shift(state.today, -55), state.today);
    const weight = {}, waist = {}, kcal = {};
    for (const d of all) {
      const r = by[d]; if (!r) continue;
      if (r.weight != null) weight[d] = r.weight;
      if (r.waist != null) waist[d] = r.waist;
      if (r.kcal) kcal[d] = r.kcal;
    }
    const avg7 = {};
    all.forEach((d, i) => {
      if (weight[d] == null) return;
      const w = all.slice(Math.max(0, i - 6), i + 1).map((x) => weight[x]).filter((v) => v != null);
      avg7[d] = mean(w);
    });

    const last7 = all.slice(-7), prev7 = all.slice(-14, -7);
    const wNow = mean(last7.map((d) => weight[d]).filter((v) => v != null));
    const wPrev = mean(prev7.map((d) => weight[d]).filter((v) => v != null));
    const kNow = mean(last7.map((d) => by[d]?.kcal).filter(Boolean));
    const pNow = mean(last7.map((d) => by[d]?.protein).filter(Boolean));
    const gym = last7.filter((d) => by[d]?.sets > 0).length;
    const waistDates = Object.keys(waist).sort();
    const wsNow = waistDates.length ? waist[waistDates[waistDates.length - 1]] : null;
    const wsFirst = waistDates.length > 1 ? waist[waistDates[0]] : null;

    const tile = (k, v, s, cls = "") => `<div class="tile"><div class="k">${k}</div><div class="v">${v}</div><div class="s ${cls}">${s}</div></div>`;
    const delta = wNow != null && wPrev != null ? wNow - wPrev : null;
    $("tiles").innerHTML = [
      tile("Weight, 7 day avg", wNow != null ? wNow.toFixed(1) : "–", delta != null ? `${delta > 0 ? "+" : ""}${delta.toFixed(1)} lb vs prior week` : "Need 2 weeks of weigh ins", delta != null ? (delta <= 0 ? "good" : "warn") : ""),
      tile("Waist, navel", wsNow != null ? wsNow.toFixed(2) + " in" : "–", wsFirst != null ? `${(wsNow - wsFirst).toFixed(2)} in over 8 weeks · goal 35.5` : "Goal under 35.5 in", wsFirst != null && wsNow < wsFirst ? "good" : ""),
      tile("Calories, 7 day avg", kNow ? fmt(kNow) : "–", "Target 2,200 to 2,400", kNow ? (kNow <= PLAN.hi ? "good" : "warn") : ""),
      tile("Gym days, last 7", `${gym} / ${PLAN.gymGoal}`, pNow ? `Protein avg ${fmt(pNow)} g` : "Protein target 150 g", gym >= PLAN.gymGoal ? "good" : ""),
    ].join("");

    const win = all.slice(-42);
    lineChart($("weightChart"), win, weight, avg7, "lb", "Log your morning weight on 2 days to see the trend.");
    lineChart($("waistChart"), all, waist, null, "in", "Measure your waist on 2 Fridays to see the trend.");
    barChart($("kcalChart"), all.slice(-14), kcal);
  }

  // ---------- STATUS ----------
  const pct = (a, b) => Math.max(0, Math.min(100, b ? (a / b) * 100 : 0));
  const shortDay = (d) => (d === state.today ? "today" : pretty(d, { month: "short", day: "numeric" }));

  async function loadStatus() {
    const [st, cfg] = await Promise.all([api("/api/status"), state.config ? state.config : api("/api/config")]);
    state.status = st; state.config = cfg;
    renderStatus();
  }

  function renderStatus() {
    const s = state.status, cfg = state.config; if (!s || !cfg) return;
    $("statusPanel").innerHTML = `
      <div class="panel-tag">[ Status ]</div>
      <div class="panel-row"><span class="lvl">Lv ${s.level}</span><span class="rank">${esc(s.rank)}</span></div>
      <div class="xpbar"><i style="width:${pct(s.into, s.span)}%"></i></div>
      <div class="xpnote">${fmt(s.into)} / ${fmt(s.span)} XP to level ${s.level + 1}</div>
      <div class="panel-nums">
        <div><b>${fmt(s.total)}</b><span>Total XP</span></div>
        <div><b>${fmt(s.today)}</b><span>Today</span></div>
        <div><b>${s.streak}</b><span>Day streak</span></div>
      </div>`;

    $("attrList").innerHTML = s.attributes.map((a) => `
      <details class="attr">
        <summary>
          <span class="ab">${esc(a.short)}</span>
          <span class="av">${a.score.toFixed(1)}</span>
          <span class="am">base <b>${a.base}</b>${a.tested ? "" : ' <span class="untested">(untested)</span>'} · <b>+${a.points.toFixed(2)}</b> trained</span>
          <span class="chev">&#8250;</span>
        </summary>
        <div class="attr-tests">
          ${a.tests.length ? a.tests.map((t) => `<div><span>${esc(t.name)}${t.auto ? " <small>(from log)</small>" : ""}${t.detail ? `<br><span class="td">${esc(t.detail)}</span>` : ""}</span>
            <span class="tv">${t.value == null ? "no result" : `${t.value} ${esc(t.unit)} → ${t.score}`}</span></div>`).join("")
            : `<div class="td">No tests for ${esc(a.short)}. It grows from what you train between level ups (Vikunja label ${esc(a.key)}:N marks a quest as ${esc(a.short)} training, N = toughness 1 to 3).</div>`}
        </div>
      </details>`).join("");

    const pv = s.preview;
    $("banked").textContent = pv && pv.points.length
      ? `Banked toward level ${pv.next}: ${pv.points.map((p) => `${p.short} +${p.points.toFixed(2)}`).join(", ")}. Paid when you reach it.`
      : `Nothing banked toward level ${pv ? pv.next : ""} yet.`;

    const trained = s.skills.filter((k) => k.xp > 0).sort((a, b) => b.xp - a.xp);
    const idle = s.skills.filter((k) => !k.xp);
    const attrShort = Object.fromEntries(cfg.attributes.map((a) => [a.key, a.short]));
    const row = (k) => `<div class="skill ${k.xp ? "" : "idle"}">
        <span class="sn">${esc(k.name)}<small>${esc(attrShort[k.attr] || "")}</small></span><span class="sl">Lv ${k.level}</span>
        <div class="xpbar"><i style="width:${pct(k.into, k.span)}%"></i></div>
        <span class="sf">${fmt(k.xp)} XP · ${esc(k.from)}</span></div>`;
    $("skillList").innerHTML = (trained.length ? trained.map(row).join("") : `<div class="skill"><span class="sf">No XP yet. Log a meal, a set or a quest.</span></div>`)
      + (idle.length ? (state.showIdle ? idle.map(row).join("") : `<button class="skills-more" id="showIdle" type="button">${idle.length} untrained skills</button>`) : "");
    const more = $("showIdle"); if (more) more.onclick = () => { state.showIdle = true; renderStatus(); };

    if (!$("actSkill").options.length) {
      const order = ["reading", "mindfulness", "ml", "engineering", "research", "infra", "career"];
      const sk = [...cfg.skills].sort((a, b) => (order.indexOf(a.key) + 1 || 99) - (order.indexOf(b.key) + 1 || 99));
      $("actSkill").innerHTML = sk.map((k) => `<option value="${esc(k.key)}">${esc(k.name)}</option>`).join("");
      $("testKey").innerHTML = cfg.tests.filter((t) => !t.auto).map((t) => `<option value="${esc(t.key)}">${esc(attrShort[t.attr])} · ${esc(t.name)} (${esc(t.unit)})</option>`).join("");
    }

    const feed = [
      ...s.recent.map((e) => ({ at: e.at, day: e.day, html: `<span class="name">${esc(e.title)}<span class="meta">${esc(cfg.skills.find((k) => k.key === e.skill)?.name || e.skill)} · ${esc(shortDay(e.day))}${e.source === "quest" ? " · quest" : ""}${e.nov != null && e.nov < 0.995 ? ` · routine ${Math.round(e.nov * 100)}% (${e.base_xp} → ${e.xp})` : ""}</span></span><span class="xp">+${e.xp}</span>${e.source === "activity" ? `<button class="del" data-act="${e.id}" aria-label="Delete activity">&times;</button>` : ""}` })),
      ...(s.recentPoints || []).map((p) => ({ at: "", day: p.day, html: `<span class="name">${esc(p.title)}<span class="meta">${esc(shortDay(p.day))}</span></span><span class="xp pt">+${Number(p.points).toFixed(2)} ${esc(attrShort[p.attr] || p.attr)}</span>` })),
    ].sort((a, b) => (b.day + b.at).localeCompare(a.day + a.at)).slice(0, 30);
    $("feed").innerHTML = feed.map((f) => `<li>${f.html}</li>`).join("");
  }

  $("feed").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]"); if (!b) return;
    await send("DELETE", `/api/xp/activity/${b.dataset.act}`);
    await loadStatus();
  });
  $("actForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    await send("POST", "/api/xp/activity", { skill: $("actSkill").value, minutes: Number($("actMin").value), note: $("actNote").value.trim(), date: state.date });
    $("actMin").value = ""; $("actNote").value = "";
    await loadStatus();
  });
  $("testForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const r = await send("POST", "/api/tests", { test: $("testKey").value, value: Number($("testVal").value), date: state.date });
    $("testVal").value = "";
    if (r.result) toast(`Test saved. Score ${r.result.score}.`);
    await loadStatus();
  });

  // ---------- tabs ----------
  const TABS = ["status", "today", "lift", "optimus", "trends"];
  function showTab(tab) {
    if (!TABS.includes(tab)) tab = "status";
    state.tab = tab;
    for (const t of TABS) $("view-" + t).hidden = t !== tab;
    document.querySelectorAll(".tabs a").forEach((a) => a.classList.toggle("on", a.dataset.tab === tab));
    $("composer").hidden = tab !== "optimus";
    document.body.classList.toggle("optimus-open", tab === "optimus");
    if (tab === "optimus") loadMessages().catch(() => {});
    if (tab === "trends") loadTrends().catch(() => {});
    if (tab === "status") loadStatus().catch(() => {});
    if (tab !== "optimus") window.scrollTo(0, 0);
  }
  window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));

  // ---------- date nav ----------
  $("prevDay").addEventListener("click", () => setDate(shift(state.date, -1)));
  $("nextDay").addEventListener("click", () => { if (state.date < state.today) setDate(shift(state.date, 1)); });
  $("goToday").addEventListener("click", () => setDate(state.today));

  // ---------- settings ----------
  $("openSettings").addEventListener("click", () => {
    $("tokenInput").value = LS.get("token", "");
    $("langSelect").value = LS.get("lang", "en-US");
    $("autoSend").checked = LS.get("autoSend", "0") === "1";
    $("settings").showModal();
  });
  $("saveSettings").addEventListener("click", () => {
    LS.set("token", $("tokenInput").value.trim());
    LS.set("lang", $("langSelect").value);
    LS.set("autoSend", $("autoSend").checked ? "1" : "0");
    setTimeout(() => init(), 0);
  });
  $("exportBtn").addEventListener("click", async () => {
    const token = LS.get("token", "");
    const res = await fetch("/api/export", { headers: token ? { Authorization: "Bearer " + token } : {} });
    if (!res.ok) { toast("Export failed: " + res.status); return; }
    if (NATIVE) { NATIVE.saveFile(`the-system-${state.today}.json`, await res.text()); return; }
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url; a.download = `the-system-${state.today}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  });

  if (NATIVE) {
    $("serverBtn").hidden = false;
    $("serverBtn").addEventListener("click", () => NATIVE.changeServer());
  }

  // ---------- boot ----------
  async function init() {
    try {
      const meta = await api("/api/meta");
      state.today = meta.today;
      if (!state.date) state.date = meta.today;
      await loadDay();
      showTab(location.hash.slice(1) || "status");
    } catch (e) {
      if (e.message !== "auth" && e.message !== "offline") banner(e.message);
    }
  }
  // Midnight rollover: when the app comes back to the front, move to the new day.
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible" || !state.today) return;
    const meta = await api("/api/meta").catch(() => null);
    if (meta && meta.today !== state.today) {
      const wasToday = state.date === state.today;
      state.today = meta.today;
      if (wasToday) setDate(meta.today);
    }
  });
  init();
})();
