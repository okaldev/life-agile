# Sprint flow

Code: `server/src/domain/sprint.ts`, `server/src/routes/planning.ts`, `web/src/components/app/planning/`.

## Lifecycle

```
(Monday 00:00 / first access) --ensureCurrentWeek--> active --(optional planning)--> (active + planned) --Monday 00:00--> closed + active
                                                       \--(no planning, Monday 00:00)--> closed + new active
```

- Every workspace (`groups` row) automatically runs on Monday–Sunday calendar weeks in `APP_TIMEZONE` (default `Europe/Istanbul`).
- There is no "no active week" state and no planning prerequisite to start a week. `ensureCurrentWeek(db, groupId)` runs on `/api/bootstrap`, `/api/sprints`, `/api/metrics`, `/api/planning/start`, and every minute for every workspace via the scheduler (`ensureAllWeeks`).
- First use (0 sprints in a workspace): `ensureCurrentWeek` creates the current calendar week (`weekStart(today)..addDays(start, 6)`) as `active`, seeds `sprint_members` for `listUsers(db, groupId)`, and generates recurring occurrences.
- Automatic Monday 00:00 rollover (per workspace):
  - **When a planned sprint exists for the current week** (scheduled or still open in planning): activates it while preserving grooming choices (tasks moved to backlog stay in backlog; carried tasks finished before Monday 00:00 settle back to the closing week; open tasks added to the closing week after grooming carry over; closing week snapshots `done_sp_snapshot` and marks unfinished recurring occurrences as missed).
  - **When no planned sprint exists**: closes the overdue active week (`done_sp_snapshot`, unfinished recurring occurrences marked missed, `status=closed`), creates the current calendar week as `active`, inherits `sprint_members.target_sp` from the previous sprint, carries over unfinished non-recurring tasks (`carried_from_sprint_id = oldId`, `unplanned_at = NULL`) and open recurring occurrences dated `>= newStart`, and generates recurring occurrences for the new week. Backlog tasks (`sprint_id IS NULL`) are never auto-pulled; done and cancelled tasks are never carried over.
  - **Offline catch-up**: when the server restarts after missed week boundaries, it creates and closes each skipped calendar week between the last week and the current week in chronological order. Each closed intermediate week gets `sprint_members`, a `done_sp_snapshot` from `doneSpByUser`, report support, and empty retro support. Open non-recurring tasks carry chained week to week (`carried_from_sprint_id` points to the immediately previous week); backlog, done, and cancelled tasks do not carry. Existing intermediate planned sprints stay in chronological order with their grooming choices, and existing closed sprints are reused without duplicate `(group_id, start_date)` rows. Workspaces with no sprint history open only the current week. When a workspace has no active sprint, the last closed week is used only to find skipped gap dates and inherit `target_sp`; open tasks left in that already-closed week are not carried over. Past intermediate weeks (including already-past ungroomed planned sprints) do not generate recurring occurrences to avoid retroactive missed spam; existing occurrences stay, and the current week generates occurrences as usual. Long outages cap created intermediate weeks at 104 (the most recent 104 weeks before the current week): older user-created planned sprints are still processed so they are not lost, open work carries directly from the last real week into the first created week, and the server logs a warning.
  - **Existing closed week**: if a closed sprint already exists for the current week's `start_date`, `ensureCurrentWeek` reopens and reuses it (preserving its id, goal, retro items, and tasks; clearing `closed_at`; extending `end_date` to Sunday if it ended before today; carrying open work from any overdue active sprint; adding missing members and recurring occurrences) instead of advancing to a future week. Tasks previously carried out of that week are not pulled back, preserving their later state and user choices. Reused closed or planned sprints keep their original sprint `number` while newly created weeks receive `max(number) + 1`, so sprint numbers may not follow chronological `start_date` order when existing weeks are reused.
  - **Workspace scoping**: workspace-scoped `active` and `planned` sprint lookups match only `group_id = gid` and exclude legacy `group_id IS NULL` sprints. Legacy `NULL`-group sprints are matched only by explicit `groupId = null` (or unscoped internal calls with `groupId = undefined`).
  - Repeated calls for the same week are idempotent; a partial unique index `sprints_group_start_date` on `sprints(group_id, start_date) WHERE group_id IS NOT NULL` guards against duplicates (migration 40 warns and retries on later boots if legacy duplicates exist, without modifying data).
- Week of a newly planned sprint (`POST /api/planning/start`): `ensureCurrentWeek` runs first so planning always targets the upcoming week (after the active week). If that upcoming week already exists (for example from attaching a task via `weekStart`), planning reuses it.
- **Future week attachment without planning**: `POST /api/tasks` and `PATCH /api/tasks/:id` accept optional `weekStart` (YYYY-MM-DD, normalized to Monday). Current week binds to the active week; any future Monday binds to that workspace's week sprint, creating a `'planned'` row if missing (inheriting member targets). Past weeks return HTTP 400 (including `PATCH` with a closed/past `sprintId`). `GET /api/weeks` lists the active week and all existing future weeks ordered by `startDate`, and `/api/bootstrap` loads tasks from all open (active + future planned) weeks.
- Only one planning session exists at a time per workspace. Planning lookups (`getPlanningSprint`) prefer a planned sprint with `planning_step` or `scheduled_at` set, else the planned sprint for the week right after the active week, so far-future weeks never hijack planning or bootstrap.
- A user can cancel planning (`POST /api/planning/cancel`). The planned week record stays (`planning_step = NULL`, `scheduled_at = NULL`, `groomed_at = NULL`). Only tasks moved during that planning session (tracked in `planning_session_moves`, migration 41) and tasks carried from the active week revert to their origin; tasks attached outside the wizard (such as via `weekStart`) and generated recurring occurrences stay.
- **Retro without planning**: The active week's retro (`GET/POST /api/retro/:sprintId`, `PATCH/DELETE /api/retro/items/:id`) is always writable without starting planning, and is embedded directly in the Dashboard ("Bu hafta") with the same three columns as the planning wizard.

## Wizard steps

Both users see the same step. `planning_step` is stored on the planned sprint and broadcast by SSE. Any user can move to the next or previous step.

### 1. Retro (`retro`)
- Shows the closing (active) sprint result in the sprint report below.
- Three columns: İyi giden (`good`), Kötü giden (`bad`), Aksiyonlar (`try`). Both users add and delete items live. The text box grows with the text; Enter adds, Shift+Enter makes a new line; on phones a send button adds.
- An action can become a backlog task with one click (`retro_items.task_id`, v8); the card then shows the task state.
- At the top: "Sprint verisi", the sprint report of the closing sprint (SP per person and source, burndown, open tasks, missed items, habits; see [metrics.md](metrics.md#sprint-report)). It is open by default and folds away.
- Above the columns: the actions of the previous retro with their task state, to check them.
- Skipped for the first sprint.

### 2. Grooming (`grooming`)
- When the step opens the first time, the server:
  1. Moves unfinished tasks (`todo`, `in_progress`) of the active sprint to the planned sprint. It sets `carried_from_sprint_id` and keeps the status. Recurring occurrences of the old week stay in the old sprint. Open occurrences already dated in the new week (`occurrence_date >= new start`) move to the new sprint; they get `carried_from_sprint_id` so cancel can move them back, but they do not count as carry-over.
  2. Generates recurring occurrences for the new week (see [recurring.md](recurring.md)).
- Person filter (`ViewTabs`) filters backlog tasks, sprint tasks, and sprint events by person, shared, or all.
- Left side: backlog (smart sort). Right side: new sprint (carried tasks marked "Devreden", recurring tasks marked "Tekrarlayan").
- A user moves a task between backlog and sprint (desktop: drag a row to the other pane; also arrow buttons), edits it, or creates a new one.
- From grooming on, "Planlanan hafta" (collapsible, `PlanWeek.tsx`) shows the sprint week day by day: holidays, leave, events, task parts (multi-day items on each of their days) and how many tasks have no calendar place.
- "Onayla ve puanla" goes to estimation.

### 3. Estimation (`estimation`)
- Non-recurring sprint tasks: SP buttons 1–5. Each user can see which task the other user focuses on.
- Recurring tasks: one row per rule. Default SP = SP of the latest occurrence of the rule before this sprint, else `default_sp`. A change updates all occurrences of the rule in this sprint and the rule `default_sp`.
- Capacity panel: per person leave days in the sprint week and SP target. Suggestion = last target (or average done SP of the last 3 sprints) × available days / 7, rounded.
- Live bar: planned SP vs target per person.
- Sprint goal input.
- Unestimated tasks are allowed but shown as a warning.

### 4. Save plan (`start`)
- Summary: task count, SP per person, targets, goal.
- Single action: **Planı kaydet** (`POST /api/planning/finish`). Early start ("Şimdi başlat") is removed: saving the plan runs `enterGrooming` if needed, sets `planning_step = NULL` and `scheduled_at = now` (same saved state as `POST /api/planning/schedule`), keeps `planning_session_moves` (cleared only when planning is cancelled or when the week rolls over), and keeps the current week active. Calling finish again on a saved plan is idempotent.

### Saved plan (automatic Monday 00:00 start)

- Both `POST /api/planning/finish` and `POST /api/planning/schedule` save the plan so it starts automatically at Monday 00:00 of its start date via `ensureCurrentWeek` / the scheduler, reusing the existing planned row (no duplicate `(group_id, start_date)` weeks).
- Until Monday 00:00, the active sprint keeps running. Tasks carried in grooming are already in the planned sprint, but the board and the calendar side panel still show them as work of the running week (`isActiveWork`, `web/src/lib/store.tsx`).
- The scheduler (`server/src/jobs/scheduler.ts`, every minute) runs `ensureAllWeeks(db, now.date)` independently for every workspace. Legacy `NULL`-group due scheduled sprints still activate via the internal `activatePlannedSprint` path. When a workspace starts or rolls over a week (including after multi-week offline catch-up), it writes one group-scoped activity row, broadcasts one `sprint.changed` and one `planning.changed` to that workspace and its members' personal hubs (`groupAndPersonalHubs`), and sends one "Hafta N başladı" push per workspace member on actual rollover or Monday start (no per-intermediate-week events and no mid-week bootstrap spam for brand-new workspaces).
- At Monday 00:00 activation of a planned sprint, carried tasks that became `done` before the start settle back to the closing week (they count there), and open non-recurring tasks added to the closing week after grooming carry over (backlog items stay in backlog).
- Planlama page shows the saved plan: **Planı düzenle** (`POST /api/planning/start` opens the wizard at the save step and clears `scheduled_at`), **Planı iptal et** (same as cancel). A banner on other pages shows the start time.

## Mid-sprint

- Users can add tasks to the active sprint, move tasks to the backlog, and change targets.
- A task moved to the backlog keeps its SP.
