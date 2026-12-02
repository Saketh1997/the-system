# The System

An RPG layer on your life, with the Cut Log fat-loss tracker inside it. XP, levels, skills, and five attributes (STR, DEX, INT, WIS, END). Phone web app, Node server, one SQLite file, and Optimus from Cut Log.

This replaced Cut Log on 2026-11-26. It took over Cut Log's data, app token and phone address (NodePort 30880). The phone app upgrades in place.

```
phone (Android WebView app "The System", or Chrome)
  │  Tailscale, Bearer APP_TOKEN
  ▼
the-system :8080 (k3s ns tools) ── SQLite /data/system.db
  │   ├─ Cut Log: foods, sets, body (+ runs), Optimus chat
  │   └─ xp_events, attr_points, test_results
  ├─ Optimus (local Qwen 4B, Claude fallback): log_food, log_body, log_sets, delete_entry, get_history,
  │                          get_exercise_history, log_activity, record_test, get_status
  ▲
  │  POST /api/xp/ingest (INGEST_TOKEN)
Chip (quest-agent) ◀── Vikunja webhooks (quest closed)
```

## The two progress systems

**XP and levels.** Everything you do pays XP into a skill. Total XP sets your level (100, 300, 600, 1,000 ...; the same curve Chip used), and a level sets your rank title. Skills level faster (50, 150, 300 ...).

| Source | XP | Toughness |
| --- | --- | --- |
| Lifting | 2 per set, up to 30 sets | 1 |
| Beating last session (per exercise) | +5, up to 5 exercises a day | 2 (hard) |
| Runs | 10 per mile, up to 60 | 1; 2 at 3 mi or more |
| Cardio | 1 per minute, up to 30 | 1 |
| Steps | 3 per 1,000 (up to 15k); +10 at the 7,000 goal | 0.5 (routine) |
| Food | protein target +20; calories in range +25 (judged after the day ends) | 0.5 |
| Sleep, weigh-ins | sleep 7 h+ +15; weigh-in +5; waist check +5 | 0.5 |
| Logged activity (reading, study, meditation ...; also Paper Desk timer sessions) | 10 per 15 min, up to 120 min | 1 |
| Vikunja quests | Chip's amount (xp:N = N × 10, +25% on time) | 1; 2 for `test` or xp:4; 3 for `boss`; or the N in `int:N` |

**No habituation (since 2026-11-30).** Everything pays its full amount however often you do it: daily habits, lifting, logged activity and repeating Vikunja tasks. Doing the same thing every day is the goal, so it is never paid less. Past days were re-scored once (migration `xp_v4_full_pay`). To make one kind decay again, add it to `habituation.half_life` in `config/skills.json`.
- **Fresh start bonus:** the first time in 30 days you do a kind of thing (a day rule like steps or lifting, or logged activity per skill) pays +10 XP on top (`fresh_bonus`).
- **Calories in range** is still judged only after the day ends (never paid early and taken back). The Today tab says "on track for +25 XP, pays at midnight" once you are inside the band with 2+ foods; the server sends the band as `kcalRule` with every day.

**Attributes.** Score = base + trained, on a 0 to 10 scale. The apps show it x10 (5.6 shows as 56), so a gain reads as +1, not +0.1.
- **Base comes from tests.** Each test turns a result into a score from 0 to 10 (5 = an average adult, 10 = the best humans), using the anchors in `config/skills.json`. Base is the average of the attribute's tests that have a result, or 5 when none do.
  - **STR:** estimated 1RM / body weight for bench and squat (Epley, from your sets in the last 60 days, 12 reps or fewer; needs a weigh-in), plus max push-ups.
  - **DEX:** best run pace (runs of 1 mi or more), plus a 100 m sprint.
  - **END:** longest run and 14-day average steps (3+ logged days), plus a plank hold.
  - **INT, WIS:** no tests. Their base is 5.
- **Trained points are paid every day.** Each day's XP is turned into training stimulus: XP × toughness (0.5 routine, 1 normal, 2 hard feat, 3 boss).
  - The stimulus is split across attributes by each skill's `mix`. For example, running is END 60% / DEX 40%, lifting is STR 85% / END 15%, reading is INT 50% / WIS 50%, and a Vikunja label `int:2` sends it all to INT.
  - It converts at 500 stimulus = 1 point, tapering as the attribute grows: 1 / (1 + earned / 20), so your 20th earned point comes at half rate.
  - Points are computed from the XP ledger, so deleting a wrong log takes its points back. Every write's popup shows the gain ("STR +0.9").
  - A fresh routine day (about 150 XP) is about 0.2 points, 2 on the x10 scale.

**Consistency.** Status shows "N of last 7 days" instead of a bare streak. The streak (shown from 2 days) gets 1 freeze per week (Monday to Sunday): one missed day in a week does not break it. A day without XP yet today never breaks it.

**Quests on Status.** At most 3, as THE THING, WOULD BE NICE and IF I'M ON FIRE. Each shows what Chip will really pay: your share (`claude` = 10%, `mine:N`), and the on-time amount with its deadline ("20 XP, 25 if done by Thu 16:00"). A repeating quest past its date shows "today", never "overdue".

Create the labels in Vikunja once: `str:1..3`, `dex:1..3`, `int:1..3`, `wis:1..3`, `end:1..3` (attribute + toughness), and `test`.

## Change the rules

Edit `config/skills.json` for skills, attributes, tests and anchors, campaign mapping, ranks and targets. Edit `config/plan.md` for Optimus's diet and training plan. Then run `k8s/deploy.sh`. The server reads skills.json at start; Optimus reads plan.md on every message. The calorie targets on the Today tab also live at the top of `public/app.js` (`PLAN`), so keep them in step with `targets`.

## Deploy (k3s, from the laptop)

| Command | What it does |
| --- | --- |
| `k8s/deploy.sh` | Copies the code to machinegun `~/projects/the-system`, installs dependencies if the lockfile changed, applies the manifest and config, restarts |
| `k8s/deploy.sh status` | Level, skills and attributes as JSON |
| `k8s/deploy.sh logs` | Follows the logs |
| `k8s/deploy.sh app-token` / `rotate-app-token` | Prints or replaces the phone's token |
| `k8s/deploy.sh migrate-cutlog` | Done 2026-11-26, one time only: copied cutlog.db and app_token in, scaled cutlog to 0, moved NodePort 30880 |

Secrets: `cutlog-secrets` holds the Claude token and the APP_TOKEN seed, and is shared with Chip. To replace the Claude token, run `cd ../cutlog && k8s/deploy.sh claude-token`. `the-system-secrets` holds INGEST_TOKEN; deploy.sh creates it, and Chip reads it as SYSTEM_TOKEN.

**Rollback to Cut Log:** `kubectl -n tools scale deploy/cutlog --replicas=1`, then re-apply `../cutlog/k8s/cutlog.yaml` for its Service. Its data was left untouched on its own PVC.

**Public address:** https://system.sakethmetta.org, a public hostname on the dashboard-managed my-server Cloudflare tunnel that points at `the-system.tools.svc.cluster.local:80`. It works without Tailscale, and every `/api` route needs the app token. No Cloudflare Access in front, because the app's token-based API calls would break behind a login page. On Tailscale, `http://100.99.137.31:30880` also works.

**Android (native, 3.0, 2026-11-26):** `android-app/` is a Kotlin + Jetpack Compose app; `android-app/build.sh` builds `build/the-system.apk` (about 5 MB, R8 shrink without obfuscation). Same package id `org.sakethmetta.cutlog` and `android/keystore.jks`, so it installs over Cut Log / the WebView app and keeps the server address (prefs `cutlog`) and token (prefs `web`). A saved Tailscale address (`http://100.x`) is moved once to the public one.

**Optimus on the phone (3.3, 2026-12-02):** voice only. `OptimusService` (foreground service, type microphone) runs the wake word and the whole conversation, so it works with the screen off or in another app. Wake word "Optimus" (also "Hey Optimus", "Optimus, wake up"): sherpa-onnx keyword spotter, model in `app/src/main/assets/kws` (5 MB, offline), sensitivity Strict / Normal / Sensitive in Settings. A conversation ends after a long pause or on "stop", "that's all", "goodbye". Bluetooth headset mic: the call link (SCO) is on only during a conversation, with replies played over it; "Wake word through the headset" keeps it on all the time (call-quality audio, more battery). Android does not allow a microphone service to start at boot: open the app once after a restart.
- **Offline first:** every GET is cached in Room; writes made offline go to an outbox, show at once (marked "queued"), and a WorkManager job sends them when the network is back (and every 15 minutes refreshes status, quests and the widget). Optimus needs the network.
- **Screens:** Status (level, segmented XP bar, attributes with tests, banked points, priority quests, skills, activity and test logging, XP feed with habituation), Today, Lift, Optimus (voice via the system recognizer), Trends, Settings. "[ LEVEL UP ]" popups from each write's `ding`, and a notification for level-ups that happen elsewhere (Chip quests).
- **Display mode** (monitor icon, or "Open in display mode" in Settings): full-screen, keep-awake status screen for a spare phone. Clock, level, attributes, quests and today; two columns in landscape; refreshes every 5 min, shifts a few dp each minute against burn-in, dims 23:00 to 06:30. Tap for Exit.
- **Widget** "The System": stretch it to a full home-screen page. Level, rank, XP bar, the five attributes, as many priority quests as fit (tap one to open it in Vikunja), and today's intake. Glass background in the same theme.
- **Health Connect** (Settings toggle): fills steps, sleep, runs (miles + minutes), other cardio and the morning weight for today and the 2 days before. It only raises a value or fills an empty one, so typed entries win.
- **Look:** translucent "System window" panels with electric-blue edges and corner brackets over a grid; with See-through on, the wallpaper shows behind.
- **Checks:** `./build.sh shots` renders every screen and the widget from saved server answers (`app/src/test/resources/fixtures`) into `android-app/screenshots/`; `SYSTEM_TOKEN=... ./build.sh live` runs the data layer (cache + outbox round trip) against the real server. No emulator here: /dev/kvm needs the kvm group.
- The old WebView shell in `android/` is kept only for its keystore and `server.url`.

The server side for the apps: `/api/config` also returns `ui` (`config/ui.json`: plan targets, quick foods, splits, Optimus prompts; keep in step with `config/plan.md`), and `GET /api/quests` lists open priority quests from Vikunja (5-minute cache, read-only, token from secret `quest-agent`/VIKUNJA_TOKEN).

**Tests:** `npm test` (needs Node 22.13 or newer).

## API (Bearer APP_TOKEN)

Everything from Cut Log (`/api/day/...`, `/api/summary`, `/api/optimus`, `/api/export` ...). Body logging also takes `run_mi` and `run_min`. Every write replies with `ding: {awards, levelUps, attrUps}` for the "[Ding!]" toasts. New routes:

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/api/status` | Level, rank, XP, last7, streak and freezes, skills, attributes with their tests, today's gains, activity usage, recent log |
| GET | `/api/last-sessions?exercises=a\|b&before=` | Last session of several exercises (Lift tab) |
| GET | `/api/xp/summary` | Short status (also accepts INGEST_TOKEN) |
| GET | `/api/xp/events?days=30` | XP history |
| POST / DELETE | `/api/xp/activity`, `/api/xp/activity/:id` | `{skill, minutes, note, date}`, or `{campaign, minutes, note, ref}` (Paper Desk timer; INGEST_TOKEN works; idempotent on ref) |
| GET / POST / DELETE | `/api/tests`, `/api/tests/:id` | `{test, value, date, note}` (manual tests only) |
| POST | `/api/xp/ingest` | Chip only (INGEST_TOKEN): `{ref, title, project, xp, at, labels}`. Idempotent on ref |

The earlier native-Android plan for The System (on-device LLM, usage access, Health Connect) is parked in `docs/PLAN-native-android-2026-09-28.md`.
