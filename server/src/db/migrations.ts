// Additive migrations. Never edit an old entry; append a new one.
// An entry is SQL, or a function for a data move that checks itself (migration 17 only, see AGENTS.md).
import type { DatabaseSync } from "node:sqlite";
import { migration17 } from "./migration17.ts";
import { migration30 } from "./migration30.ts";
import { migration32 } from "./migration32.ts";
import { migration33 } from "./migration33.ts";
import { migration35 } from "./migration35.ts";
import { migration36 } from "./migration36.ts";
import { migration39 } from "./migration39.ts";
import { migration40 } from "./migration40.ts";

export type Migration = string | ((db: DatabaseSync) => void | boolean);

export const MIGRATIONS: Migration[] = [
  // 1: initial schema
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    avatar_url TEXT,
    color TEXT NOT NULL DEFAULT '#3b82f6'
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at TEXT NOT NULL
  );
  CREATE TABLE categories (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE sprints (
    id INTEGER PRIMARY KEY,
    number INTEGER NOT NULL,
    start_date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('planned','active','closed')),
    goal TEXT NOT NULL DEFAULT '',
    planning_step TEXT,
    groomed_at TEXT,
    closed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE sprint_members (
    sprint_id INTEGER NOT NULL REFERENCES sprints(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    target_sp INTEGER NOT NULL DEFAULT 0,
    done_sp_snapshot INTEGER,
    PRIMARY KEY (sprint_id, user_id)
  );
  CREATE TABLE availability (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('off','half')),
    note TEXT NOT NULL DEFAULT '',
    UNIQUE (user_id, date)
  );
  CREATE TABLE recurring_rules (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category_id INTEGER REFERENCES categories(id),
    freq TEXT NOT NULL CHECK (freq IN ('daily','weekdays','weekly')),
    weekdays_mask INTEGER NOT NULL DEFAULT 0,
    start_time TEXT,
    end_time TEXT,
    default_sp INTEGER,
    active INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE recurring_rule_assignees (
    rule_id INTEGER NOT NULL REFERENCES recurring_rules(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (rule_id, user_id)
  );
  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category_id INTEGER REFERENCES categories(id),
    sprint_id INTEGER REFERENCES sprints(id),
    status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','done')),
    sp INTEGER CHECK (sp IS NULL OR (sp BETWEEN 1 AND 5)),
    priority INTEGER NOT NULL DEFAULT 0,
    due_date TEXT,
    date TEXT,
    start_time TEXT,
    end_time TEXT,
    backlog_rank REAL NOT NULL DEFAULT 0,
    recurring_rule_id INTEGER REFERENCES recurring_rules(id),
    occurrence_date TEXT,
    carried_from_sprint_id INTEGER REFERENCES sprints(id),
    started_at TEXT,
    done_at TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX tasks_sprint ON tasks(sprint_id);
  CREATE UNIQUE INDEX tasks_occurrence ON tasks(recurring_rule_id, occurrence_date) WHERE recurring_rule_id IS NOT NULL;
  CREATE TABLE task_assignees (
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (task_id, user_id)
  );
  CREATE TABLE checklist_items (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    rank REAL NOT NULL DEFAULT 0
  );
  CREATE TABLE comments (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE retro_items (
    id INTEGER PRIMARY KEY,
    sprint_id INTEGER NOT NULL REFERENCES sprints(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('good','bad','try')),
    text TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE activity (
    id INTEGER PRIMARY KEY,
    user_id INTEGER REFERENCES users(id),
    action TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id INTEGER,
    summary TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE push_subscriptions (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE notification_prefs (
    user_id INTEGER PRIMARY KEY REFERENCES users(id),
    planning_reminder INTEGER NOT NULL DEFAULT 1,
    daily_summary INTEGER NOT NULL DEFAULT 1,
    task_reminder_min INTEGER NOT NULL DEFAULT 15,
    partner_changes INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE sent_notifications (
    key TEXT PRIMARY KEY,
    sent_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  INSERT INTO categories (name, color) VALUES
    ('Ev', '#f59e0b'), ('İş', '#3b82f6'), ('Sağlık', '#10b981'),
    ('Finans', '#8b5cf6'), ('Sosyal', '#ec4899'), ('Kişisel', '#64748b');
  `,
  // 2: calendar blocks (split tasks), missed marks, manual progress, calendar events.
  // Additive only. tasks.date/start_time/end_time stay as a cache of the earliest block.
  `
  CREATE TABLE task_blocks (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    start_time TEXT,
    end_time TEXT,
    status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','done','missed')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX task_blocks_date ON task_blocks(date);
  CREATE INDEX task_blocks_task ON task_blocks(task_id);
  INSERT INTO task_blocks (task_id, date, start_time, end_time, status, created_at, updated_at)
    SELECT id, date, start_time, CASE WHEN start_time IS NULL THEN NULL ELSE end_time END,
      CASE status WHEN 'done' THEN 'done' ELSE 'planned' END, created_at, updated_at
    FROM tasks WHERE date IS NOT NULL;
  ALTER TABLE tasks ADD COLUMN progress_manual INTEGER;
  ALTER TABLE tasks ADD COLUMN missed_at TEXT;

  CREATE TABLE event_rules (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'other' CHECK (kind IN ('meet','guest','out','busy','other')),
    freq TEXT NOT NULL CHECK (freq IN ('daily','weekdays','weekly')),
    weekdays_mask INTEGER NOT NULL DEFAULT 0,
    start_time TEXT,
    end_time TEXT,
    start_date TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE event_rule_attendees (
    rule_id INTEGER NOT NULL REFERENCES event_rules(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (rule_id, user_id)
  );
  CREATE TABLE calendar_events (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'other' CHECK (kind IN ('meet','guest','out','busy','other')),
    date TEXT NOT NULL,
    start_time TEXT,
    end_time TEXT,
    status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','done','missed')),
    rule_id INTEGER REFERENCES event_rules(id),
    occurrence_date TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX calendar_events_date ON calendar_events(date);
  CREATE UNIQUE INDEX calendar_events_occurrence ON calendar_events(rule_id, occurrence_date) WHERE rule_id IS NOT NULL;
  CREATE TABLE calendar_event_attendees (
    event_id INTEGER NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (event_id, user_id)
  );
  `,
  // 3: story points allow 0 and 0.5 (new column without the old 1-5 CHECK; tasks.sp is legacy and no longer written),
  // unplanned flag for work added to a running sprint.
  `
  ALTER TABLE tasks ADD COLUMN points REAL;
  UPDATE tasks SET points = sp;
  ALTER TABLE tasks ADD COLUMN unplanned_at TEXT;
  `,
  // 4: custom profile photos, stored in the DB so backups include them. users.avatar_url stays the Google photo.
  `
  CREATE TABLE user_avatars (
    user_id INTEGER PRIMARY KEY REFERENCES users(id),
    mime TEXT NOT NULL,
    data BLOB NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // 5: per-task change history (field changes, part marks, checklist, comments).
  `
  CREATE TABLE task_history (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id),
    field TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX task_history_task ON task_history(task_id, id);
  `,
  // 6: email/password login, admin flag and invite links (Google login stays as it is).
  `
  ALTER TABLE users ADD COLUMN password_hash TEXT;
  ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE invites (
    id INTEGER PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL,
    name TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id),
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  `,
  // 7: a planned sprint can start by itself at 00:00 of its start date (scheduled_at = when it was scheduled).
  `
  ALTER TABLE sprints ADD COLUMN scheduled_at TEXT;
  `,
  // 8: cancelled tasks (not done, never carried), "N times a week" recurring rules without a day,
  // multi-day events and task parts (inclusive end date), and retro actions turned into tasks.
  `
  ALTER TABLE tasks ADD COLUMN cancelled_at TEXT;
  ALTER TABLE recurring_rules ADD COLUMN times_per_week INTEGER;
  ALTER TABLE calendar_events ADD COLUMN end_date TEXT;
  ALTER TABLE task_blocks ADD COLUMN end_date TEXT;
  ALTER TABLE retro_items ADD COLUMN task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL;
  `,
  // 9: epics (a big goal that groups tasks). Deleting an epic keeps its tasks (epic_id becomes NULL).
  `
  CREATE TABLE epics (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
    rank REAL NOT NULL DEFAULT 0,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  ALTER TABLE tasks ADD COLUMN epic_id INTEGER REFERENCES epics(id) ON DELETE SET NULL;
  CREATE INDEX tasks_epic ON tasks(epic_id);
  `,
  // 10: bad habits (one owner each) and their logs: facts that happened, shown on the calendar.
  `
  CREATE TABLE bad_habits (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id),
    archived_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE habit_logs (
    id INTEGER PRIMARY KEY,
    habit_id INTEGER NOT NULL REFERENCES bad_habits(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    start_time TEXT,
    end_time TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX habit_logs_date ON habit_logs(date);
  CREATE INDEX habit_logs_habit ON habit_logs(habit_id, date);
  `,
  // 11: bad habits are shared; each log keeps who did it. bad_habits.user_id now only means "created by".
  `
  ALTER TABLE habit_logs ADD COLUMN user_id INTEGER REFERENCES users(id);
  UPDATE habit_logs SET user_id = (SELECT b.user_id FROM bad_habits b WHERE b.id = habit_logs.habit_id);
  `,
  // 12: task text vectors (Gemini embeddings) for the similar-task search of suggestions.
  `
  CREATE TABLE task_embeddings (
    task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    vector BLOB NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // 13: Gemini calls per day (Pacific day, like Google's quota), so the quota guard survives a restart.
  `
  CREATE TABLE api_usage (
    day TEXT NOT NULL,
    kind TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, kind)
  );
  `,
  // 14: nudges (idle and unmarked-item reminders), evening review before bedtime (NULL = off),
  // last app visit per user, and task reminders 10 min before by default (was 15).
  `
  ALTER TABLE users ADD COLUMN last_seen_at TEXT;
  ALTER TABLE notification_prefs ADD COLUMN nudges INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE notification_prefs ADD COLUMN bedtime TEXT DEFAULT '23:00';
  UPDATE notification_prefs SET task_reminder_min = 10 WHERE task_reminder_min = 15;
  `,
  // 15: good habits: the habit tables hold both kinds. Existing habits stay "bad".
  `
  ALTER TABLE bad_habits ADD COLUMN kind TEXT NOT NULL DEFAULT 'bad' CHECK (kind IN ('bad', 'good'));
  `,
  // 16: planned habits: a good habit log can be planned, then done or missed (like a task part). Old logs stay done.
  `
  ALTER TABLE habit_logs ADD COLUMN status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('planned', 'done', 'missed'));
  `,
  // 17: one calendar_items table (shared date, time and status of parts, events and habit logs); a checked data move.
  migration17,
  // 18: SP for events and habit logs (calendar_items.sp; task parts keep using the task SP), with defaults on
  // event rules and habits. The views get the new column.
  `
  ALTER TABLE calendar_items ADD COLUMN sp REAL;
  ALTER TABLE event_rules ADD COLUMN sp REAL;
  ALTER TABLE bad_habits ADD COLUMN sp REAL;
  DROP VIEW v_task_blocks;
  DROP VIEW v_calendar_events;
  DROP VIEW v_habit_logs;
  CREATE VIEW v_task_blocks AS
    SELECT b.id, b.task_id, b.item_id, i.date, i.end_date, i.start_time, i.end_time, i.status, i.sp, i.created_at, i.updated_at
    FROM task_blocks b JOIN calendar_items i ON i.id = b.item_id;
  CREATE VIEW v_calendar_events AS
    SELECT e.id, e.title, e.note, e.kind, e.rule_id, e.occurrence_date, e.created_by, e.item_id,
           i.date, i.end_date, i.start_time, i.end_time, i.status, i.sp, i.created_at, i.updated_at
    FROM calendar_events e JOIN calendar_items i ON i.id = e.item_id;
  CREATE VIEW v_habit_logs AS
    SELECT l.id, l.habit_id, l.user_id, l.note, l.created_by, l.item_id,
           i.date, i.end_date, i.start_time, i.end_time, i.status, i.sp, i.created_at, i.updated_at
    FROM habit_logs l JOIN calendar_items i ON i.id = l.item_id;
  `,
  // 19: per-person habit membership and goals (target_period: day/week/month, target_count).
  // Backfills existing habits from users who logged them, or the habit creator if there are no logs yet.
  `
  CREATE TABLE habit_members (
    habit_id INTEGER NOT NULL REFERENCES bad_habits(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_period TEXT NOT NULL DEFAULT 'day' CHECK (target_period IN ('day', 'week', 'month')),
    target_count INTEGER NOT NULL DEFAULT 1,
    joined_date TEXT NOT NULL,
    PRIMARY KEY (habit_id, user_id)
  );
  CREATE INDEX habit_members_user ON habit_members(user_id);
  INSERT OR IGNORE INTO habit_members (habit_id, user_id, target_period, target_count, joined_date)
    SELECT DISTINCT l.habit_id, coalesce(l.user_id, b.user_id), 'day',
           CASE WHEN b.kind = 'good' THEN 1 ELSE 0 END,
           substr(b.created_at, 1, 10)
    FROM habit_logs l JOIN bad_habits b ON b.id = l.habit_id
    WHERE coalesce(l.user_id, b.user_id) IS NOT NULL;
  INSERT OR IGNORE INTO habit_members (habit_id, user_id, target_period, target_count, joined_date)
    SELECT b.id, b.user_id, 'day',
           CASE WHEN b.kind = 'good' THEN 1 ELSE 0 END,
           substr(b.created_at, 1, 10)
    FROM bad_habits b
    WHERE NOT EXISTS (SELECT 1 FROM habit_members m WHERE m.habit_id = b.id);
  `,
  `
  CREATE TABLE focus_sessions (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('open', 'timed')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'finished', 'cancelled', 'auto_stopped')),
    phase TEXT CHECK (phase IN ('work', 'break', 'interrupted', 'review')),
    started_at TEXT NOT NULL,
    ended_at TEXT,
    expected_min INTEGER,
    last_confirmed_at TEXT,
    block_id INTEGER REFERENCES task_blocks(id) ON DELETE SET NULL,
    cancel_reason TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE UNIQUE INDEX focus_sessions_one_active ON focus_sessions(user_id) WHERE status = 'active';
  CREATE INDEX focus_sessions_user_start ON focus_sessions(user_id, started_at);
  CREATE TABLE focus_rounds (
    id INTEGER PRIMARY KEY,
    session_id INTEGER NOT NULL REFERENCES focus_sessions(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    work_min INTEGER,
    break_min INTEGER,
    extra_min INTEGER NOT NULL DEFAULT 0,
    lost_min INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    UNIQUE (session_id, idx)
  );
  CREATE TABLE break_activities (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category TEXT NOT NULL CHECK (category IN ('move', 'rest', 'food', 'screen', 'hobby', 'social', 'other')),
    name TEXT NOT NULL,
    habit_id INTEGER REFERENCES bad_habits(id) ON DELETE SET NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE focus_segments (
    id INTEGER PRIMARY KEY,
    session_id INTEGER NOT NULL REFERENCES focus_sessions(id) ON DELETE CASCADE,
    round_id INTEGER NOT NULL REFERENCES focus_rounds(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('work', 'break', 'interruption')),
    started_at TEXT NOT NULL,
    ended_at TEXT,
    task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    reason TEXT CHECK (reason IN ('phone', 'person', 'urgent', 'other')),
    break_category TEXT CHECK (break_category IN ('move', 'rest', 'food', 'screen', 'hobby', 'social', 'other')),
    break_activity_id INTEGER REFERENCES break_activities(id) ON DELETE SET NULL,
    note TEXT
  );
  CREATE INDEX focus_segments_session ON focus_segments(session_id);
  CREATE INDEX focus_segments_start ON focus_segments(started_at);
  CREATE TABLE focus_session_tasks (
    session_id INTEGER NOT NULL REFERENCES focus_sessions(id) ON DELETE CASCADE,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    PRIMARY KEY (session_id, task_id)
  );
  CREATE TABLE focus_task_results (
    round_id INTEGER NOT NULL REFERENCES focus_rounds(id) ON DELETE CASCADE,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    outcome TEXT NOT NULL CHECK (outcome IN ('done', 'progress')),
    note TEXT,
    PRIMARY KEY (round_id, task_id)
  );
  CREATE TABLE focus_prefs (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    share_stats INTEGER NOT NULL DEFAULT 0,
    check_min INTEGER NOT NULL DEFAULT 120
  );
  `,
  `
  CREATE TABLE focus_reminders (
    id INTEGER PRIMARY KEY,
    session_id INTEGER NOT NULL REFERENCES focus_sessions(id) ON DELETE CASCADE,
    remind_at TEXT NOT NULL,
    note TEXT,
    sent_at TEXT
  );
  CREATE INDEX focus_reminders_session ON focus_reminders(session_id);
  ALTER TABLE focus_sessions ADD COLUMN stop_limit_at TEXT;
  ALTER TABLE focus_sessions ADD COLUMN stop_resolved INTEGER NOT NULL DEFAULT 1;
  `,
  // 22: per-person habit goal unit ("count" times per period, or "minutes" duration per period).
  `
  ALTER TABLE habit_members ADD COLUMN target_unit TEXT NOT NULL DEFAULT 'count' CHECK (target_unit IN ('count', 'minutes'));
  `,
  // 23: counter-based habits (bad_habits.counter) and per-log quantity (habit_logs.quantity, default 1).
  `
  ALTER TABLE bad_habits ADD COLUMN counter INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE habit_logs ADD COLUMN quantity INTEGER NOT NULL DEFAULT 1;
  DROP VIEW v_habit_logs;
  CREATE VIEW v_habit_logs AS
    SELECT l.id, l.habit_id, l.user_id, l.note, l.quantity, l.created_by, l.item_id,
           i.date, i.end_date, i.start_time, i.end_time, i.status, i.sp, i.created_at, i.updated_at
    FROM habit_logs l JOIN calendar_items i ON i.id = l.item_id;
  `,
  // 24: monthly recurring rules (day_of_month 1..31; NULL = not monthly).
  `
  ALTER TABLE recurring_rules ADD COLUMN day_of_month INTEGER;
  `,
  // 25: personal API tokens for MCP access (SHA-256 hash only).
  `
  CREATE TABLE api_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    last_used_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    revoked_at TEXT
  );
  CREATE INDEX api_tokens_user ON api_tokens(user_id);
  `,
  // 26: OAuth 2.1 clients (DCR) and PKCE authorization codes for MCP clients (Gemini, Claude.ai).
  `
  CREATE TABLE oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_secret_hash TEXT,
    client_name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    code_challenge_method TEXT NOT NULL DEFAULT 'S256',
    scope TEXT NOT NULL DEFAULT 'mcp',
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX oauth_codes_expires ON oauth_codes(expires_at);
  `,
  // 27: ordinary daily activities ("Günlük iş"): zero-SP non-metric calendar events + reusable presets.
  `
  ALTER TABLE calendar_events ADD COLUMN ordinary INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE event_rules ADD COLUMN ordinary INTEGER NOT NULL DEFAULT 0;
  DROP VIEW v_calendar_events;
  CREATE VIEW v_calendar_events AS
    SELECT e.id, e.title, e.note, e.kind, e.ordinary, e.rule_id, e.occurrence_date, e.created_by, e.item_id,
           i.date, i.end_date, i.start_time, i.end_time, i.status, i.sp, i.created_at, i.updated_at
    FROM calendar_events e JOIN calendar_items i ON i.id = e.item_id;
  CREATE TABLE ordinary_presets (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  INSERT INTO ordinary_presets (name) VALUES ('Yemek yemek'), ('Yemek hazırlamak'), ('Duş'), ('Yol');
  `,
  // 28: birthdays managed in Settings and shown on Takvim & Bugün alongside holidays.
  `
  CREATE TABLE birthdays (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
    day INTEGER NOT NULL CHECK (day BETWEEN 1 AND 31),
    year INTEGER,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX birthdays_md ON birthdays(month, day);
  `,
  // 29: per-user UI feature toggles (client-only visibility) and first-run onboarding state.
  `
  CREATE TABLE user_ui_prefs (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    features_json TEXT NOT NULL DEFAULT '{"focus":true,"habits":true,"recurring":true,"ordinary":true,"birthdays":true}',
    onboarded_at TEXT
  );
  INSERT OR IGNORE INTO user_ui_prefs (user_id, onboarded_at)
    SELECT id, strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM users;
  `,
  // 30: multi-tenant groups (private + shared workspaces) with zero-loss prod backfill.
  migration30,
  // 31: global master templates for habits and recurring rules (shared suggestions across users).
  `
  CREATE TABLE master_templates (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('habit_good', 'habit_bad', 'recurring')),
    name TEXT NOT NULL,
    normalized_name TEXT NOT NULL,
    usage_count INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (kind, normalized_name)
  );
  CREATE INDEX master_templates_kind_usage ON master_templates(kind, usage_count DESC);
  ALTER TABLE bad_habits ADD COLUMN master_id INTEGER REFERENCES master_templates(id) ON DELETE SET NULL;
  ALTER TABLE recurring_rules ADD COLUMN master_id INTEGER REFERENCES master_templates(id) ON DELETE SET NULL;
  INSERT OR IGNORE INTO master_templates (kind, name, normalized_name, usage_count) VALUES
    ('habit_good', 'Kitap okuma', 'kitap okuma', 5),
    ('habit_good', 'Yürüyüş', 'yuruyus', 5),
    ('habit_good', 'Koşu', 'kosu', 5),
    ('habit_good', 'Su içme', 'su icme', 5),
    ('habit_good', 'Meditasyon', 'meditasyon', 4),
    ('habit_good', 'Spor', 'spor', 5),
    ('habit_bad', 'Sigara', 'sigara', 5),
    ('habit_bad', 'Gece atıştırma', 'gece atistirma', 4),
    ('habit_bad', 'Fazla ekran', 'fazla ekran', 4),
    ('habit_bad', 'Geç uyuma', 'gec uyuma', 4),
    ('recurring', 'Haftalık market', 'haftalik market', 5),
    ('recurring', 'Ev temizliği', 'ev temizligi', 5),
    ('recurring', 'Fatura ödeme', 'fatura odeme', 4);
  `,
  // 32: extend global master_templates to categories & ordinary presets and merge same-group duplicates.
  migration32,
  // 33: Vision Board infinite canvas tables (vision_images and vision_items).
  migration33,
  // 34: work tracking add-on: a work flag on tasks, epics and recurring rules (kept for schema_version compatibility).
  `
  ALTER TABLE tasks ADD COLUMN is_work INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE epics ADD COLUMN is_work INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE recurring_rules ADD COLUMN is_work INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX tasks_is_work ON tasks(is_work) WHERE is_work = 1;
  `,
  // 35: multi-workspace (max 5, permanent Personal hub) and directional group_sync_rules.
  migration35,
  // 36: migrate existing is_work = 1 items into a dedicated "İş" workspace per user.
  migration36,
  // 37: optional custom icon and color for workspaces.
  `
  ALTER TABLE groups ADD COLUMN icon TEXT;
  ALTER TABLE groups ADD COLUMN color TEXT;
  `,
  // 38: backfill NULL group_id on generated recurring tasks, event_rules, and materialized calendar_events.
  `
  UPDATE tasks
  SET group_id = COALESCE(
    (SELECT group_id FROM recurring_rules WHERE id = tasks.recurring_rule_id),
    (SELECT group_id FROM sprints WHERE id = tasks.sprint_id)
  )
  WHERE group_id IS NULL AND (recurring_rule_id IS NOT NULL OR sprint_id IS NOT NULL);

  UPDATE event_rules
  SET group_id = COALESCE(
    (SELECT id FROM groups WHERE is_personal = 0 ORDER BY id LIMIT 1),
    (SELECT g.id FROM groups g JOIN group_members m ON m.group_id = g.id WHERE m.user_id = event_rules.created_by AND g.is_personal = 1 LIMIT 1)
  )
  WHERE group_id IS NULL;

  UPDATE calendar_events
  SET group_id = (SELECT group_id FROM event_rules WHERE id = calendar_events.rule_id)
  WHERE group_id IS NULL AND rule_id IS NOT NULL;
  `,
  // 39: nullable edited_at column on comments.
  migration39,
  // 40: partial unique index preventing duplicate sprints per (group_id, start_date).
  migration40,
  // 41: track tasks moved during an open planning session so cancel reverts only wizard moves.
  `
  CREATE TABLE IF NOT EXISTS planning_session_moves (
    sprint_id INTEGER NOT NULL REFERENCES sprints(id) ON DELETE CASCADE,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    from_sprint_id INTEGER REFERENCES sprints(id) ON DELETE SET NULL,
    PRIMARY KEY (sprint_id, task_id)
  );
  CREATE INDEX IF NOT EXISTS planning_session_moves_task ON planning_session_moves(task_id);
  `,
];
