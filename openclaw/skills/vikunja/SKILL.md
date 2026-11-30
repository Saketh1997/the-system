---
name: vikunja
description: Saketh's tasks and projects in his self-hosted Vikunja (the quests in The System). Use it to list, add, reschedule and finish tasks, and to plan the day.
---

# Vikunja (tasks and projects)

Vikunja holds Saketh's projects (campaigns) and tasks (quests). When a task is marked done, Chip pays XP in
The System. Labels: `xp:N` (N x 10 XP), `claude` or `mine:N` (his share), `boss`, `test`.

```bash
curl -s -H "Authorization: Bearer $VIKUNJA_TOKEN" "$VIKUNJA_URL/api/v1/projects"
curl -s -H "Authorization: Bearer $VIKUNJA_TOKEN" "$VIKUNJA_URL/api/v1/tasks/all?filter=done%3Dfalse&sort_by=due_date&per_page=50"
curl -s -H "Authorization: Bearer $VIKUNJA_TOKEN" -H "Content-Type: application/json" \
     -X PUT "$VIKUNJA_URL/api/v1/projects/PROJECT_ID/tasks" -d '{"title":"Read DDIA ch 5","due_date":"2026-12-01T17:00:00-05:00"}'
curl -s -H "Authorization: Bearer $VIKUNJA_TOKEN" -H "Content-Type: application/json" \
     -X POST "$VIKUNJA_URL/api/v1/tasks/TASK_ID" -d '{"done":true}'
```

| Request | What |
| --- | --- |
| GET /api/v1/projects | Projects (id, title, archived) |
| GET /api/v1/tasks/all?filter=...&sort_by=due_date | Tasks across projects. Filters use `&&` and `\|\|`, e.g. `done = false && due_date < now+1d` |
| GET /api/v1/tasks/ID | One task |
| PUT /api/v1/projects/ID/tasks | New task: title, description, due_date (RFC 3339), priority 1-5 |
| POST /api/v1/tasks/ID | Update a task (send the full task back with the change; read it first) |
| PUT /api/v1/projects | New project: {"title"} |

## Rules

- Marking a task done pays real XP: do it only when he says it is done.
- Ask before deleting a task or project, and before archiving a project.
- New tasks: a small first step and a realistic due date. Keep titles short and concrete.
- POST /api/v1/tasks/ID replaces the task: read it first and send every field back, or fields are cleared.
