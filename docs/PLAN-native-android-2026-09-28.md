# The System — parked plan (2026-09-28)

Status: **PARKED before any code.** Nothing is implemented yet. Resume at "Pick up here".

## Goal
A public app that gamifies the user's life like a xianxia / "System" web novel
("**[Ding!]** Host has walked 10,000 steps. Body +120 XP."). Physical activity from
the phone becomes XP; phone (later laptop) usage is judged productive vs distraction.

## Settled decisions (from Saketh)
- **Android** (Play Store distribution). iOS dropped: Screen Time data can't leave
  Apple's sandbox extension, so an LLM can't see it.
- **Public app, minimal permissions** — replaces the earlier idea of a personal
  server on huntersmachinegun.
- **Small on-device LLM** classifies activity, because an app alone doesn't
  decide it (Instagram can be learning).

## Architecture (local-first, no backend, no account)
Kotlin + Jetpack Compose + Room + WorkManager + Health Connect. minSdk 28.

### Permissions (the complete list)
| Permission | Why |
|---|---|
| Usage access (`PACKAGE_USAGE_STATS`, user-toggled special access) | app, time, duration |
| Health Connect read: steps, exercise sessions, sleep — nothing else | Body / Spirit XP |
| `POST_NOTIFICATIONS` | System messages |

Deliberately NOT used: AccessibilityService (Play restricts non-accessibility use,
and it reads everything on screen), screen capture, location, contacts,
`QUERY_ALL_PACKAGES` (use a `<queries>` launcher-intent filter for app labels),
**`INTERNET`** (model shipped via Play Asset Delivery → listing can say "this app
cannot send your data anywhere").

### The Instagram problem (no content visibility without accessibility)
1. Rules first: unambiguous apps (Anki → Mind, TikTok → distraction) skip the LLM.
2. Behavioural signals: session length, reopen frequency (compulsive pattern),
   time of day, previous/next app, user's declared goals.
3. Ambiguous → System check-in: "Host spent 25 min on Instagram. State your
   purpose." One-tap chips or a short line; the LLM classifies the answer.
4. Personal priors so recurring legit use stops being asked about.
Honour system for self-reports (lying = "Heart Demon", only cheats yourself).

### On-device LLM
- Gemma 3 270M fine-tuned for classification, run with MediaPipe LLM Inference / LiteRT, int4.
- Output JSON: `{verdict: productive|neutral|distraction, attribute: body|mind|spirit, confidence}`.
- Training data: synthetic labelled (app, context, self-report) → label; held-out eval set.
  Fine-tune on the server GPU if present, else Colab.
- Batch inference when idle/charging; only check-ins run immediately.

### Game design (xianxia, pending confirmation)
- Realms: Qi Condensation 1–9 → Foundation Establishment → Core Formation → Nascent Soul …
  Breakthrough = Tribulation (XP + a challenge, e.g. 7-day all-attribute streak).
- Attributes: Body (steps/workouts), Mind (study/coding/reading), Spirit (sleep/meditation),
  Dao Heart (resisting distraction, finishing quests on time).
- Daily quests scaled to the user's own baseline; penalty quests; Qi Deviation debuff for
  doomscrolling; titles and hidden achievements; novel-style status panel.

## Phases
1. Core: skeleton, game engine, status panel UI, manual logging → sideloadable debug APK.
2. Usage access ingestion + rule classifier + check-in prompts.
3. Health Connect → Body / Spirit XP.
4. LLM: dataset, fine-tune, eval, integration.
5. Play Store prep: privacy policy, Health Connect + usage-access declarations, listing
   (Saketh: $25 Play developer account, submits the forms).
6. v2: laptop companion (Tauri, Windows/macOS + browser extension, domain only),
   syncs to phone over LAN.

## Environment notes (2026-09-28)
- WSL has `java` (OpenJDK 25) but **no Android SDK/Gradle**. Plan: install
  cmdline-tools + a JDK 17/21 under `~/Android` (no sudo) — AGP may not support JDK 25.
- Laptop tracking must run on the Windows side, not WSL.

## Pick up here — open decisions
1. App name (needed for the package id).
2. Penalty harshness: real XP loss with a level floor (default) vs pressure only.
3. Theme: xianxia vs Solo-Leveling-style hybrid (more mainstream in the West).
Then start Phase 1.
