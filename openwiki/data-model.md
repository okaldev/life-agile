# Data model

SQLite file: `data/agile.db`. Migrations run at start (`server/src/db/migrations.ts`). Migrations are additive only. Never drop or rewrite user data.

Dates are `YYYY-MM-DD` strings in the app time zone (`APP_TIMEZONE`, default Europe/Istanbul). Times are `HH:MM`. Timestamps are ISO-8601 UTC strings.

## Tables

### users
`id`, `email` (unique), `name`, `avatar_url`, `color`, `password_hash` (v6, scrypt string or NULL), `is_admin` (v6), `last_seen_at` (v14, last API request, written at most once a minute; used by the idle nudge). Rows come from `ALLOWED_EMAILS` at start, the first-run setup, or an accepted invite. At start, if no user is admin, the oldest user becomes admin.

### invites (v6)
`id`, `token_hash` (SHA-256 of the link token, unique), `email`, `name`, `created_by`, `expires_at`, `used_at`, `created_at`.

### sessions
`id` (random token), `user_id`, `expires_at`.

### api_tokens (v25)
`id`, `user_id`, `name`, `token_hash` (SHA-256 of the Bearer token, unique), `token_prefix` (first 14 chars for display), `last_used_at`, `created_at`, `revoked_at`. Used by `/mcp` ([mcp.md](mcp.md)).

### oauth_clients, oauth_codes (v26)
`oauth_clients`: `client_id` (PK), `client_secret_hash`, `client_name`, `redirect_uris` (JSON array), `created_by`, `created_at`.
`oauth_codes`: `code_hash` (PK), `client_id`, `user_id`, `redirect_uri`, `code_challenge`, `code_challenge_method` (`S256`), `scope`, `expires_at`, `used_at`, `created_at`. Single-use 5-minute codes for MCP OAuth 2.1 ([mcp.md](mcp.md)).

### v27: ordinary daily activities ("Günlük iş")
- `calendar_events.ordinary` (INTEGER, default 0) and `event_rules.ordinary` (INTEGER, default 0): marks an ordinary daily activity (such as meals or prep). Always stores `sp = NULL` and is excluded from `busyHours` and `SprintReport` metrics. `v_calendar_events` is recreated with `ordinary`.
- `ordinary_presets`: `id`, `name`, `archived`, `created_at`. Reusable quick-pick chips for ordinary activities (seeded with Yemek yemek, Yemek hazırlamak, Duş, Yol). One-off entries do not require a preset.

### v28: birthdays
- `birthdays`: `id`, `name`, `month` (1–12), `day` (1–31), `year` (nullable), `note`, `created_at`. Managed in Settings (`Ayarlar`) and shown on Takvim and Bugün alongside holidays.

### v29: per-user UI feature toggles and onboarding
- `user_ui_prefs`: `user_id` (PK), `features_json` (`focus`, `habits`, `recurring`, `ordinary`, `birthdays` — all true by default), `onboarded_at`. Controls client-side UI visibility only.

### v30 / v35 / v36: multi-tenant workspaces and directional sync
- `groups`: `id`, `name`, `kind` (`private` | `shared`), `is_personal` (v35, 0/1), `created_by`, `created_at`. Max 5 workspaces per user: 1 permanent `Kişisel` hub (`is_personal = 1`, cannot be closed, aggregates all workspaces) + up to 4 additional workspaces (each with its own sprints and planning, solo or shared via invite).
- `group_members`: `group_id`, `user_id`, `role` (`owner` | `member`), legacy `sync_*` columns, `joined_at`.
- `group_sync_rules` (v35): `user_id`, `source_group_id`, `target_group_id`, `sync_tasks`, `sync_habits`, `sync_recurring`, `sync_ordinary`, `sync_birthdays`. Primary key (`user_id`, `source_group_id`, `target_group_id`). Direct 1-hop sharing only; exposes only `user_id`'s own items from `source_group_id` into `target_group_id`.
- `group_invites`: `id`, `group_id`, `token_hash` (unique), `created_by`, `expires_at`, `used_at`, `created_at`.
- `group_id` added to all 13 tenant tables (`sprints`, `tasks`, `epics`, `categories`, `recurring_rules`, `calendar_events`, `event_rules`, `bad_habits`, `ordinary_presets`, `birthdays`, `retro_items`, `availability`, `activity`) and `users.active_group_id`. Composite index `tasks_group_sprint` on `tasks(group_id, sprint_id)` (v35).
- v34 (`is_work` columns) kept in `MIGRATIONS` for schema version compatibility. v36 migrates existing `is_work = 1` tasks, epics, and recurring rules into a dedicated `İş` workspace per user.

### v31: global master templates
- `master_templates`: `id`, `kind` (`habit_good` | `habit_bad` | `recurring`), `name`, `normalized_name`, `usage_count`, `created_at`. Unique (`kind`, `normalized_name`).
- `bad_habits.master_id`, `recurring_rules.master_id`: optional link to the global catalog.

### categories
`id`, `name`, `color`, `archived`. Seed: Ev, İş, Sağlık, Finans, Sosyal, Kişisel.

### sprints
`id`, `number`, `start_date` (Monday), `end_date` (Sunday), `status` (`planned` | `active` | `closed`), `goal`, `planning_step` (`retro` | `grooming` | `estimation` | `start` | NULL), `closed_at`, `created_at`.
- Max one `active` and max one `planned` sprint.
- `scheduled_at` (v7): set when a planned sprint waits to start by itself at 00:00 of `start_date` (`planning_step` is then NULL).

### v8 columns
- `tasks.cancelled_at`: cancelled task (not done, never carried, not counted; queries use `cancelled_at IS NULL`).
- `recurring_rules.times_per_week`: "N times a week" rule (see [recurring.md](recurring.md)).
- `calendar_events.end_date`, `task_blocks.end_date`: inclusive last day of a multi-day item. With times, `start_time` is on `date` and `end_time` on `end_date` (task parts and events alike), see [calendar.md](calendar.md). Range queries use overlap: `date <= to AND coalesce(end_date, date) >= from`.
- `retro_items.task_id`: the task made from a retro action (`ON DELETE SET NULL`).

### v9: epics
`epics`: `id`, `title`, `description`, `color`, `status` (`open` | `done`), `rank`, `created_by`, `created_at`, `updated_at`.
`tasks.epic_id`: the epic of the task (`ON DELETE SET NULL`, index `tasks_epic`). See [epics.md](epics.md).

### v10: bad habits
`bad_habits`: `id`, `name`, `color`, `user_id` (owner), `archived_at`, `created_at`.
`habit_logs`: `id`, `habit_id` (cascade delete), `date`, `start_time`, `end_time`, `note`, `created_by`, `created_at`, `updated_at`. Indexes on `date` and (`habit_id`, `date`). See [habits.md](habits.md).

### v11: shared bad habits
`habit_logs.user_id`: who did it (filled from `bad_habits.user_id` for old logs). Habits are shared; `bad_habits.user_id` now only means "created by".

### v15: good habits
`bad_habits.kind`: `bad` (default, all old rows) or `good`. Both kinds share `bad_habits` and `habit_logs`.

### v16: planned good habits
`habit_logs.status`: `planned` | `done` | `missed`, default `done` (all old rows). Only good habits use `planned` and `missed`. Stats count only `done`. See [habits.md](habits.md#planned-good-habits).

### v17: calendar_items (one table for task parts, events and habit logs)

Class-table inheritance. The shared fields of a calendar item live in one table; each kind keeps its own fields in its detail table.

- `calendar_items`: `id`, `type` (`part` | `event` | `habit`), `date`, `end_date`, `start_time`, `end_time`, `status` (`planned` | `done` | `missed`), `created_at`, `updated_at`. Indexes (`type`, `date`) and (`date`).
- Detail tables keep their own `id` (so API URLs, notification keys and history do not change) and get `item_id` (unique, references `calendar_items`):
  - `task_blocks`: `id`, `task_id`, `item_id`.
  - `calendar_events`: `id`, `title`, `note`, `kind`, `rule_id`, `occurrence_date`, `created_by`, `item_id`.
  - `habit_logs`: `id`, `habit_id`, `user_id`, `note`, `created_by`, `item_id`.
- Triggers: a detail row needs an `item_id` (BEFORE INSERT); deleting a detail row deletes its item (AFTER DELETE, also on cascades from `tasks` and `bad_habits`).
- Read through the views `v_task_blocks`, `v_calendar_events`, `v_habit_logs` (detail columns plus the shared ones, same names as before v17). Recreate the views when `calendar_items` gets a new column.
- Write with `server/src/db/items.ts`: `insertItem` (then insert the detail row with its `item_id`) and `updateItem` (shared fields of one detail row). Bulk changes use `UPDATE calendar_items … WHERE id IN (SELECT item_id FROM <detail> …)`.
- People stay where they were: task assignees, event attendees and the log's `user_id`.
- Migration 17 (`server/src/db/migration17.ts`) is a function: it copies the rows in id order, then checks the counts per type, no NULL or duplicate `item_id`, every shared value through the views, and `PRAGMA foreign_key_check`. A failed check throws, and the transaction rolls back to v16. This is the one non-additive migration (approved data move, see AGENTS.md).

### v18: SP for events and habit logs

- `calendar_items.sp` (REAL, nullable): SP of one event or one habit log. Task parts leave it NULL (they use the task SP).
- `event_rules.sp`, `bad_habits.sp`: default SP, copied to each new occurrence or log. A rule change also sets it on future planned occurrences.
- The three views are recreated with `sp`. See [SP rules](#sp-rules).

### v20: focus sessions
See [focus.md](focus.md).
- `focus_sessions`: `id`, `user_id`, `mode` (`open` | `timed`), `status` (`active` | `finished` | `cancelled` | `auto_stopped`), `phase` (`work` | `break` | `interrupted` | `review`, NULL when not active), `started_at`, `ended_at`, `expected_min`, `last_confirmed_at`, `block_id` (task part, set null on delete), `cancel_reason`, `note`, timestamps. Unique (`user_id`) where `status = 'active'`.
- `focus_rounds`: `id`, `session_id` (cascade), `idx`, `work_min`, `break_min`, `extra_min`, `lost_min`, `note`. Unique (`session_id`, `idx`).
- `focus_segments`: `id`, `session_id`, `round_id` (cascade), `kind` (`work` | `break` | `interruption`), `started_at`, `ended_at` (NULL = open), `task_id` (set null), `reason` (`phone` | `person` | `urgent` | `other`), `break_category` (`move` | `rest` | `food` | `screen` | `hobby` | `social` | `other`), `break_activity_id`, `note`.
- `focus_session_tasks`: `session_id`, `task_id` (the tasks named for the session).
- `focus_task_results`: `round_id`, `task_id`, `outcome` (`done` | `progress`), `note`.
- `break_activities`: `id`, `user_id`, `category` (same list as `break_category`), `name` (for example "Ahşap"), `habit_id`, `archived`, `created_at`. Phase 2.
- `focus_prefs`: `user_id`, `share_stats` (default 0), `check_min` (default 120). Phase 2 and 4.

### v21: focus reminders and auto stop
- `focus_reminders`: `id`, `session_id` (cascade), `remind_at`, `note`, `sent_at`.
- `focus_sessions.stop_limit_at`: latest end the user can give to an auto-stopped session. `focus_sessions.stop_resolved` (default 1): 0 while the app must ask "Ne zaman bitirdin?".

### v12: task_embeddings
`task_id` (PK, cascade delete), `model`, `text_hash` (SHA-1 of the embedded text), `vector` (256 float32, normalized), `updated_at`. Rebuilt when the text or the model changes. See [suggest.md](suggest.md).

### v13: api_usage
`day` (Pacific date, like Google's quota reset), `kind` (`text` | `embed`), `count`. Gemini calls per day for the quota guard; rows older than 31 days are removed. See [suggest.md](suggest.md).

### sprint_members
`sprint_id`, `user_id`, `target_sp`, `done_sp_snapshot` (set on close). Primary key (`sprint_id`, `user_id`).

### availability
`id`, `user_id`, `date`, `kind` (`off` | `half`), `note`. Unique (`user_id`, `date`).

### tasks
`id`, `title`, `description`, `category_id`, `sprint_id` (NULL = backlog), `status` (`todo` | `in_progress` | `done`), `sp` (1–5 or NULL), `priority` (0 none, 1 low, 2 high, 3 urgent), `due_date`, `date`, `start_time`, `end_time`, `backlog_rank` (REAL, lower = higher in list), `recurring_rule_id`, `occurrence_date`, `carried_from_sprint_id`, `started_at`, `done_at`, `created_by`, `created_at`, `updated_at`.
- `start_time` needs `date`. `end_time` needs `start_time`.
- `started_at` is set when status first becomes `in_progress`. `done_at` is set when status becomes `done`, cleared when it leaves `done`.
- Unique (`recurring_rule_id`, `occurrence_date`) for generated tasks.

### task_blocks (v2)
`id`, `task_id` (cascade delete), `date`, `start_time`, `end_time`, `status` (`planned` | `done` | `missed`), `created_at`, `updated_at`. Calendar parts of a task. See [calendar.md](calendar.md).

v2 also adds `tasks.progress_manual` (0–100 or NULL) and `tasks.missed_at`. Since v2, `tasks.date/start_time/end_time` are a cache of the earliest part.

### tasks: story points and unplanned flag (v3)
- `tasks.points` (REAL): story points, one of 0, 0.5, 1, 2, 3, 4, 5 or NULL (not estimated). The v3 migration copied `sp` into it.
- `tasks.sp` is legacy since v3 (its CHECK only allows 1–5). Do not read or write it; it is kept so old rows stay untouched.
- `tasks.unplanned_at`: set when a task enters the **active** sprint (created there, moved there, or a recurring occurrence generated there by a rule added mid-sprint). Cleared when the task leaves the sprint or is carried into a new sprint in grooming. Users can toggle it in the task dialog.
- `recurring_rules.default_sp` has no CHECK and also stores 0.5.

### user_avatars (v4)
`user_id` (PK), `mime` (`image/webp` | `image/jpeg` | `image/png`), `data` (BLOB, max 200 KB, 256×256 from the client crop), `updated_at`. A custom photo wins over `users.avatar_url` (the Google photo, updated at every login). Stored in the DB so the backups include it.

### calendar_events, calendar_event_attendees (v2)
`id`, `title`, `note`, `kind` (`meet` | `guest` | `out` | `busy` | `other`), `date`, `start_time`, `end_time`, `status` (`planned` | `done` | `missed`), `rule_id`, `occurrence_date`, `created_by`, timestamps. Unique (`rule_id`, `occurrence_date`).

### event_rules, event_rule_attendees (v2)
`id`, `title`, `note`, `kind`, `freq`, `weekdays_mask`, `start_time`, `end_time`, `start_date`, `active`, `deleted_at`, `created_by`, `created_at`.

### task_history (v5)
`id`, `task_id` (cascade delete), `user_id`, `field`, `old_value`, `new_value` (JSON), `created_at`. One row per change: task fields (title, status, sp, priority, categoryId, sprintId, dueDate, assigneeIds, progressManual, unplannedAt, missedAt; description only as "changed"), `created`, `part.add/remove/move/status`, `checklist.add/done`, `comment`, `comment.edit`, `comment.remove`. Code: `server/src/domain/history.ts`.

### task_assignees
`task_id`, `user_id`. One or two rows per task.

### checklist_items
`id`, `task_id`, `text`, `done`, `rank`.

### comments
`id`, `task_id`, `user_id`, `body`, `created_at`, `edited_at` (v39, nullable ISO timestamp set when a comment is edited).

### recurring_rules
`id`, `title`, `description`, `category_id`, `freq` (`daily` | `weekdays` | `weekly`), `weekdays_mask` (bit 0 = Monday … bit 6 = Sunday, used by `weekly`), `start_time`, `end_time`, `default_sp`, `active`, `created_by`, `created_at`.

### recurring_rule_assignees
`rule_id`, `user_id`.

### retro_items
`id`, `sprint_id` (the sprint being reviewed), `user_id`, `kind` (`good` | `bad` | `try`), `text`, `created_at`.

### activity
`id`, `user_id`, `action`, `entity`, `entity_id`, `summary`, `created_at`. Keep the last 1000 rows.

### push_subscriptions
`id`, `user_id`, `endpoint` (unique), `p256dh`, `auth`, `created_at`.

### notification_prefs
`user_id`, `planning_reminder`, `daily_summary`, `task_reminder_min` (0 = off, default 10; v14 changed old 15 values to 10), `partner_changes`, `nudges` (v14, default 1), `bedtime` (v14, HH:MM, default `23:00`, NULL = evening review off).

### sent_notifications
`key` (unique, e.g. `task-reminder:42:2026-11-16`), `sent_at`. Stops double sends.

## SP rules

SP has three sources (`SprintStats.bySource`, and `bySource` of each person):

| Source | Planned | Done | Who |
|---|---|---|---|
| Task | `points` of the sprint's tasks (not cancelled) | tasks with status `done` | each assignee |
| Event | `sp` of events that start in the sprint dates, not `missed` | events marked `done` | each attendee |
| Habit log | `sp` of good-habit logs dated in the sprint, not `missed` | good-habit logs with status `done` | the log's person |

- Bad-habit logs with `sp` are excluded from `plannedSp`, `doneSp`, and `done_sp_snapshot`. They are tracked separately as `SprintStats.badHabitSp` (opportunity-cost SP).
- Person planned / done SP = the sum of the three sources. The target stays the total capacity, so events and good habits leave less room for tasks.
- Total SP = the same sum, but a shared task or an event with two attendees counts once.
- A closed sprint keeps the done SP per person it had at close (`done_sp_snapshot`, now with events and habits). Sprints closed before v18 have no event or habit SP.
- Velocity, hit rate and "Bu sprint" use the totals with all sources.
- Busy hours (`/api/busy`) count only events without SP. An event with SP already takes from the target.
