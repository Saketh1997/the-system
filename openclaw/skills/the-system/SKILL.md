---
name: the-system
description: Saketh's The System app (XP, level, streak, attributes, quests, food, lifts, body, study time). Use it to answer how he is doing, log what he tells you he ate, lifted, weighed or studied, and plan the day from his quests.
---

# The System

The System is Saketh's game-style life tracker: XP and levels from daily habits, quests (Vikunja tasks paid by
Chip), attributes (STR, DEX, INT, WIS, END shown 0-100), skills, food, lifts, body and study time.

Call its API with curl. The address and token are in the environment:

```bash
curl -s -H "Authorization: Bearer $SYSTEM_TOKEN" "$SYSTEM_URL/api/status"
curl -s -H "Authorization: Bearer $SYSTEM_TOKEN" -H "Content-Type: application/json" \
     -X POST "$SYSTEM_URL/api/day/2026-11-30/foods" -d '{"name":"Greek yogurt","kcal":150,"protein":20}'
```

Dates are YYYY-MM-DD in America/New_York. "Today" means his local date.

## Read

| Request | Gives |
| --- | --- |
| GET /api/status | Level, rank, XP, last7 ("N of the last 7 days"), streak and freezes, skills, attributes, today's gains, recent log |
| GET /api/quests | Today's quests: title, campaign, due, XP (and XP if done on time), his share |
| GET /api/day/DATE | That day's body, foods, sets and the calorie rule (kcalRule: lo, hi, judged) |
| GET /api/summary | Weekly trends (weight, calories, protein) |
| GET /api/xp/events?days=30 | XP history |
| GET /api/last-sessions?exercises=Bench press\|Squat | Last session of each exercise (top set) |
| GET /api/config | Skills, attributes and the tests |
| GET /api/tests | Recorded attribute tests |
| GET /api/messages | Recent Optimus chat |

## Write (only what he told you; say what you logged)

| Request | Body |
| --- | --- |
| POST /api/day/DATE/foods | {"name", "kcal", "protein"} (estimate kcal and protein when he does not give them, and say so) |
| POST /api/day/DATE/sets | {"exercise", "reps", "weight" (lb), "count" (number of sets)} |
| PUT /api/day/DATE/body | any of weight (lb), waist, steps, cardio_min, sleep_h, run_mi, run_min, note. Send the fields to change only |
| POST /api/xp/activity | {"skill", "minutes", "note", "date"} or {"campaign", "minutes", "note"}: logged practice (15 min = 10 XP). Skills come from /api/config |
| POST /api/tests | {"test", "value", "date", "note"} |

Every write answers with `ding` (XP awards, level ups, attribute gains). Tell him the result in one calm line
("Logged: Greek yogurt, 150 kcal. +0 XP so far today, calories pay at midnight").

## Rules

- Ask before deleting anything (DELETE /api/foods/ID, /api/sets/ID, /api/xp/activity/ID, /api/tests/ID).
- Never invent data: log only what he said. If a number is a guess, say it is.
- Calories pay at midnight when the day is inside the band; never promise XP the server did not give.
- Keep it short and kind. He has ADHD: one next step beats a list of ten. No guilt about missed days.
