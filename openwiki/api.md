# HTTP API

All `/api/*` routes need a session cookie, except `/api/health`. Write calls (`POST`, `PATCH`, `PUT`, `DELETE`) must send an `Origin` equal to `PUBLIC_URL` and may send `X-Client-Id` (used to skip own SSE echoes). Bodies are JSON. Errors: `{error: string}` with 4xx/5xx.

Workspace authorization: explicit non-member `groupId` values (`X-Group-Id` header, `groupId` query, or `body.groupId`) return `403 forbidden group`. ID-based routes and payload references verify workspace access via `server/src/domain/authz.ts` (`canAccessRecord`): direct workspace membership, legacy `group_id IS NULL` rows, or directional `group_sync_rules` (with the same assignee/member/owner privacy filters as list views). Related IDs (`sprintId`, `categoryId`, `epicId`, retro `taskId`, habit log `habitId`) must also belong to the target record's workspace (`sameGroup`, with legacy `NULL` rows compatible with any workspace), and user IDs (`assigneeIds`, `attendeeIds`, habit `memberIds` and `userId`) must be members of the target record's workspace (`usersInGroup`, including personal workspaces; or exist when `group_id IS NULL`). Inaccessible records (including foreign vision images) return `404 not found` so existence is not leaked; invalid, inaccessible, or cross-workspace related IDs and user IDs in create/update payloads return `400` (or `404` for `habitId` on habit logs). On `PATCH /api/tasks/:id` to another workspace, existing assignees must belong to the target workspace unless `assigneeIds` is sent. Explicit non-null `epicId`, `categoryId`, or `sprintId` must belong to the target workspace (they are not remapped or cleared). Unsent `sprintId` clears, unsent `categoryId` maps by name or clears, and unsent `epicId` clears when it belongs to another workspace.

## Auth

| Method | Path | Notes |
|---|---|---|
| GET | `/auth/options` | `{google, password, setupNeeded, dev}` |
| POST | `/auth/setup` | `{name, email, password}`. Only while there are no users. Creates the admin and a session |
| POST | `/auth/login` | `{email, password}`. 401 on wrong data, 429 after 5 failures in 15 min |
| GET | `/auth/invite/:token` | Open invite `{email, name}` or 404 |
| POST | `/auth/invite/:token` | `{name, password}`. Creates the user, marks the invite used, starts a session |
| GET | `/auth/google` | Redirect to Google (only when `GOOGLE_CLIENT_ID` is set) |
| GET | `/auth/google/callback` | Checks state; the email must belong to an existing user. Sets session, redirects to `/` |
| GET | `/auth/dev?email=` | Only with `DEV_LOGIN=1` and not production |
| POST | `/auth/logout` | Deletes session |
| GET | `/api/me` | Current user or 401 |
| PUT | `/api/me/avatar` | `{dataUrl}` webp/jpeg/png data URL, max 200 KB. Broadcasts `users.changed` |
| DELETE | `/api/me/avatar` | Back to the Google photo |
| GET | `/api/me/password` | `{hasPassword}` |
| PUT | `/api/me/password` | `{current?, password}`. `current` is needed when a password exists |
| GET | `/api/me/tokens` | Active personal MCP tokens (`ApiToken[]`) |
| POST | `/api/me/tokens` | `{name}` → `{item, token, mcpUrl}`. The token is shown once |
| DELETE | `/api/me/tokens/:id` | Revoke an own MCP token |
| GET | `/.well-known/oauth-protected-resource` | RFC 9728 MCP OAuth protected resource metadata |
| GET | `/.well-known/oauth-authorization-server` | RFC 8414 OAuth 2.1 authorization server metadata |
| POST | `/oauth/register` | RFC 7591 Dynamic Client Registration for MCP OAuth clients |
| GET/POST | `/oauth/authorize` | OAuth 2.1 PKCE (`S256`) consent screen and authorization code grant |
| POST | `/oauth/token` | OAuth 2.1 PKCE token exchange; issues a tracked `api_tokens` Bearer token |
| POST | `/mcp` | Streamable HTTP MCP endpoint (`Authorization: Bearer <token>`). See [mcp.md](mcp.md) |
| GET | `/api/admin/invites` | Open invites (admin) |
| POST | `/api/admin/invites` | `{name, email}` → `{invite, url}` (admin). The URL holds the token; it is shown once |
| DELETE | `/api/admin/invites/:id` | Revoke an open invite (admin) |
| GET | `/api/avatars/:userId` | Photo bytes (session required, long cache; the URL carries `?v=updated_at`) |

## Core

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `{ok: true}` |
| GET | `/api/bootstrap` | me (with `isAdmin`), users, categories, epics, habits (archived too), active + planned sprint with members, their tasks and the backlog, recurring rules, presence, VAPID public key, `timeZone`, `sourceUrl`, `holidays` |
| GET | `/api/events` | SSE stream ([realtime.md](realtime.md)) |
| POST | `/api/presence` | `{page, taskId}` |
| GET | `/api/activity?limit=` | Recent activity |

## Tasks

| Method | Path | Notes |
|---|---|---|
| GET | `/api/tasks?sprintId=` / `?backlog=1` | Task list |
| GET | `/api/tasks/:id` | Task with checklist and comments |
| GET | `/api/tasks/:id/history` | Change history, newest first |
| POST | `/api/tasks` | Create. `assigneeIds` required. `epicId` optional (400 if the epic does not exist) |
| PATCH | `/api/tasks/:id` | Partial update (any field, `assigneeIds`, `progressManual`, `unplanned: boolean`, `cancelled: boolean`). `sp` must be 0, 0.5, 1, 2, 3, 4, 5 or null. `date/startTime/endTime` edit the single part; 409 if the task has several parts |
| DELETE | `/api/tasks/:id` | Delete |
| POST | `/api/backlog/reorder` | `{ids: number[]}` sets `backlog_rank` in this order |
| POST | `/api/tasks/:id/blocks` | `{date, endDate?, startTime?, endTime?}` adds a calendar part (span rules: [calendar.md](calendar.md)) |
| PATCH | `/api/blocks/:id` | `{date?, endDate?, startTime?, endTime?, status?}` (`planned`/`done`/`missed`). Moving keeps a multi-day length |
| DELETE | `/api/blocks/:id` | Removes a part |
| POST | `/api/tasks/:id/checklist` | `{text}` |
| PATCH/DELETE | `/api/checklist/:id` | `{text?, done?}` |
| GET | `/api/tasks/:id/comments?limit=&offset=` | Paginated task comments in chronological order (`items`, `total`, `limit`, `offset`, `hasMore`) with `authorName`, `editedAt`, and `edited` |
| POST | `/api/tasks/:id/comments` | `{body}` |
| PATCH | `/api/comments/:id` | `{body}`. Own comments only (403 otherwise). Sets `editedAt`, writes `comment.edit` to task history and activity feed |
| DELETE | `/api/comments/:id` | Own comments only. Writes `comment.remove` to the task history and the activity feed |

## Epics

| Method | Path | Notes |
|---|---|---|
| GET | `/api/epics` | Epics with `taskCount`, `doneCount`, `totalSp`, `doneSp` ([epics.md](epics.md)) |
| POST | `/api/epics` | `{title, description?, color?}` |
| PATCH | `/api/epics/:id` | `{title?, description?, color?, status?: 'open'|'done', rank?}` |
| DELETE | `/api/epics/:id` | Deletes the epic; its tasks stay without an epic |
| GET | `/api/epics/:id/tasks` | All tasks of the epic (all sprints and the backlog) |

## Habits (good and bad)

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/api/habits` | `{name, color?, kind?, sp?}` (`sp`: default SP of new logs) (`kind`: `bad` default, or `good`). Habits are shared ([habits.md](habits.md)) |
| PATCH | `/api/habits/:id` | `{name?, color?, archived?, kind?, sp?}` |
| GET | `/api/habit-stats?userId=` | `HabitStats[]` of active habits, from one person's logs or (no `userId`) from all logs |
| GET | `/api/motivation` | Motivation lines of the current user, best first (`MotivationMessage[]`, may be empty) |
| DELETE | `/api/habits/:id` | Archives a habit with logs, deletes one without logs. Returns `{ok, archived}` |
| GET | `/api/habit-logs?from=&to=` | Logs in the range (max 63 days) |
| POST | `/api/habit-logs` | `{habitId, userId?, date, startTime?, endTime?, note?, status?, sp?}` (`sp`: default from the habit; `userId`: who did it, default own user; `status`: `planned` \| `done` \| `missed`, default `done`, only `done` for a bad habit). 400 for an archived habit |
| PATCH/DELETE | `/api/habit-logs/:id` | `{habitId?, userId?, date?, startTime?, endTime?, note?, status?, sp?}` |

## Categories, recurring, availability

| Method | Path |
|---|---|
| POST | `/api/suggest` `{title, description, taskId?}` → `{categoryId, newCategory, sp, epicId?, source, basedOn: string[]}` scoped to the visible records of the active view (+ legacy `group_id IS NULL`); returns 404 for inaccessible `taskId` ([suggest.md](suggest.md)) |
| GET | `/api/suggest/usage` → `{enabled, provider, day, text: {used, limit}, embed: {used, limit}}` (today's AI calls, Pacific day) |
| POST | `/api/categories/suggest` → `[{name, reason, tasks: [{id, title, categoryId}]}]` scoped to the visible records of the active view (+ legacy `group_id IS NULL`); 409 without AI key, 403 without Premium |
| GET | `/api/masters?kind=&q=` → predefined seed templates plus custom items visible in the active view (`habit_good`, `habit_bad`, `recurring`, `category`, `ordinary`) |
| GET/POST | `/api/categories` |
| PATCH | `/api/categories/:id` |
| GET/POST | `/api/recurring` |
| PATCH/DELETE | `/api/recurring/:id` |
| GET | `/api/availability?from=&to=` |
| PUT | `/api/availability` `{date, kind: 'off'|'half'|null, note?, userId?}` (default: own user) |

## Sprints and planning

| Method | Path | Notes |
|---|---|---|
| GET | `/api/sprints` | All sprints with members and SP stats |
| GET | `/api/sprints/:id/report?userId=` | `SprintReport` of one sprint: stats, burndown, open tasks, missed and unmarked items, habits, focus hours per person. See [metrics.md](metrics.md#sprint-report) |
| GET | `/api/sprints/:id/tasks` | Tasks of any sprint (also closed) |
| PATCH | `/api/sprints/:id` | `{goal}` |
| PUT | `/api/sprints/:id/members/:userId` | `{targetSp}` |
| POST | `/api/planning/start` | Creates the planned sprint, step `retro` (or `grooming` for the first sprint). On a scheduled plan: opens it again at step `start` |
| POST | `/api/planning/step` | `{step}`; entering `grooming` the first time carries tasks and generates occurrences |
| POST | `/api/planning/recurring-sp` | `{ruleId, sp}` |
| POST | `/api/planning/schedule` | Closes the wizard; the planned sprint starts by itself at 00:00 of its start date. 409 when the week has begun |
| POST | `/api/planning/cancel` | Deletes the planned sprint, restores tasks |
| POST | `/api/planning/finish` | Closes the active sprint, activates the planned one |
| GET | `/api/retro/:sprintId` | Items |
| POST | `/api/retro/:sprintId` | `{kind, text}` |
| PATCH | `/api/retro/items/:id` | `{taskId}`: links an action to the task made from it |
| DELETE | `/api/retro/items/:id` | |

## Calendar

| Method | Path | Notes |
|---|---|---|
| GET | `/api/items?from=&to=` | All calendar items of the range (overlap, max 62 days) as `CalendarItem[]`: `{type: "part", taskId, block}`, `{type: "event", event}`, `{type: "habit", log}`. Creates missing event occurrences first. The client hook is `useCalendarItems` (`web/src/lib/items.ts`) |
| GET | `/api/calendar-events?from=&to=` | Events in range (max 62 days). Creates missing occurrences of event rules first |
| POST | `/api/calendar-events` | `{title, kind, date, endDate?, startTime?, endTime?, note?, attendeeIds, sp?, repeat?: {freq, weekdaysMask}}` (with `repeat`, `sp` is the rule default) (`endDate` only for one-off events; max 32 days). With `repeat` it creates a rule; returns the created events |
| PATCH | `/api/calendar-events/:id` | Any field, `status` (`planned`/`done`/`missed`), `sp` |
| DELETE | `/api/calendar-events/:id` | One-off: deletes. Occurrence of a series: marks it `missed` (so the rule does not create it again) |
| GET | `/api/event-rules` | Active series |
| PATCH/DELETE | `/api/event-rules/:id` | Edit or soft-delete a series (`sp` is the default of the occurrences); future planned occurrences follow |
| GET | `/api/calendar?from=&to=` | Tasks that have parts in the range (also closed sprints) |
| GET | `/api/busy?from=&to=` | `[{userId, hours}]` event hours per user (events without SP only) |
| POST | `/api/tasks/:id/to-recurring` | `{freq, weekdaysMask?, timesPerWeek?, dayOfMonth?, startTime?, endTime?, assigneeIds?, defaultSp?, title?, description?, categoryId?, active?}` → `{rule, linked}` |

## Metrics and push

| Method | Path |
|---|---|
| GET | `/api/metrics?userId=` |
| POST | `/api/push/subscribe` |
| POST | `/api/push/unsubscribe` |
| POST | `/api/push/test` |
| GET/PUT | `/api/notification-prefs` |

## Focus sessions

See [focus.md](focus.md). All routes act on the current user's sessions.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/focus/current` | Running session (`FocusSession`) or `null`. Closes a timed block whose end has passed |
| POST | `/api/focus/start` | `{mode: open\|timed, workMin?, rounds?: [{workMin, breakMin}], expectedMin?, breakMin?, taskIds?, activeTaskId?, note?, blockId?}`. `rounds` (1 to 12, the last `breakMin` may be null) is the rhythm of a timed session. `expectedMin` (open) sets the first check. 409 when one is running |
| POST | `/api/focus/current/switch` | `{taskId\|null}`. Only in `work` |
| POST/DELETE | `/api/focus/current/tasks`, `/api/focus/current/tasks/:taskId` | Add or remove a named task |
| POST | `/api/focus/current/interrupt` | `{reason: phone\|person\|urgent\|other, note?}`. Only in `work` |
| POST | `/api/focus/current/resume` | `{extend?}`. `extend` adds the interruption minutes to a timed block |
| POST | `/api/focus/current/stop` | Closes the open segment, phase `review` |
| POST | `/api/focus/current/extend` | `{minutes}`. Timed only, in `work` or `review` (work goes on) |
| POST | `/api/focus/current/finish` | From `review`: `{note?, results?: [{taskId, outcome: done\|progress, note?}], lostMin?, overtimeMin?}`, needs a note or a result. From `break`: `{breakCategory?, breakActivityId?, note?}`. Removes rounds without time and unsent reminders |
| POST | `/api/focus/current/break` | Same body as finish from `review`, plus `breakMin?` (default: the round's break). Saves the block answers and opens a break |
| POST | `/api/focus/current/next` | `{breakCategory, breakActivityId?, note?}` (category required). Closes the break and starts the next round (a new one when the plan has no more) |
| PUT | `/api/focus/current/plan` | `{breakMin?, rounds?}`. Timed only. Sets the break of the current round and replaces the later rounds |
| POST | `/api/focus/current/confirm` | "Still working": moves the next check |
| POST | `/api/focus/current/reminders` | `{minutes}` or `{time: HH:MM}`, `note?` |
| DELETE | `/api/focus/reminders/:id` | Own reminder |
| GET | `/api/focus/stopped` | Latest auto-stopped session that waits for its end time: `{session, limitAt}` or `null` |
| POST | `/api/focus/sessions/:id/resolve` | `{endedAt?, note?}`. Extends the last work segment up to `limitAt` |
| GET/POST | `/api/focus/activities` | Own break kinds with `lastUsedAt`. POST `{category, name, habitId?}` |
| PATCH/DELETE | `/api/focus/activities/:id` | `{name?, habitId?, archived?}`. DELETE archives a used kind, else deletes it |
| GET | `/api/focus/recent-plans` | Up to 5 different rhythms of the latest timed sessions |
| GET/PATCH | `/api/focus/prefs` | `{checkMin (30 to 480), shareStats}` |
| GET | `/api/focus/stats?userId=&from=&to=` | `FocusStats`. Default: the last 28 days of the current user; at most 180 days. Another user only when they share (else 403) |
| GET | `/api/focus/sharing` | Ids of users who share their focus stats |
| POST | `/api/focus/current/cancel` | `{reason}` (required) |
| GET | `/api/focus/range?from=&to=` | `{days: [{date, workMs, breakMs, interruptionMs}], sessions}`. At most 62 days |
| POST | `/api/focus/sessions` | Manual entry `{date, startTime, endTime, taskId?, note?}`. End before start = next day; max 16 h; not in the future |
| DELETE | `/api/focus/sessions/:id` | Own, not running |
| PATCH/DELETE | `/api/focus/segments/:id` | `{date, startTime, endTime}` and/or `{taskId}`. Own, not running. The last segment cannot be deleted |
| PATCH | `/api/focus/rounds/:id` | `{note?, lostMin?}`. Own, not running |
