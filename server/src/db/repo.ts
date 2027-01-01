// Row mappers and common queries.
import type {
  Activity,
  Availability,
  BadHabit,
  Category,
  ChecklistItem,
  Comment,
  CommentListItem,
  CommentPage,
  Epic,
  HabitLog,
  HabitMember,
  HabitPeriod,
  HabitTargetUnit,
  NotificationPrefs,
  RecurringRule,
  RetroItem,
  Sprint,
  SprintMember,
  Task,
  TaskBlock,
  TaskDetail,
  User,
} from "../../../shared/types.ts";
import { computeProgress } from "../domain/blocks.ts";
import { localNow } from "../domain/time.ts";
import type { DB } from "./db.ts";

type Row = Record<string, any>;

const ids = (s: string | null | undefined): number[] =>
  s ? s.split(",").map(Number).sort((a, b) => a - b) : [];

/** Columns for user rows: adds the custom photo version (avatar_v) next to users.*. Use with alias "u". */
export const USER_COLS = "u.*, (SELECT a.updated_at FROM user_avatars a WHERE a.user_id = u.id) AS avatar_v";

/** A custom photo wins over the Google photo. */
export function mapUser(r: Row): User {
  const avatarUrl = r.avatar_v ? `/api/avatars/${r.id}?v=${encodeURIComponent(r.avatar_v)}` : (r.avatar_url ?? null);
  return { id: r.id, email: r.email, name: r.name, avatarUrl, color: r.color, isAdmin: !!r.is_admin };
}

export function mapCategory(r: Row): Category {
  return { id: r.id, name: r.name, color: r.color, archived: !!r.archived };
}

export const TASK_SELECT = `
  SELECT t.*,
    (SELECT group_concat(user_id) FROM task_assignees a WHERE a.task_id = t.id) AS assignee_ids,
    (SELECT count(*) FROM checklist_items c WHERE c.task_id = t.id) AS cl_total,
    (SELECT count(*) FROM checklist_items c WHERE c.task_id = t.id AND c.done = 1) AS cl_done,
    (SELECT count(*) FROM comments m WHERE m.task_id = t.id) AS comment_count,
    (SELECT json_group_array(json_object('id', b.id, 'taskId', b.task_id, 'date', b.date, 'endDate', b.end_date,
        'startTime', b.start_time, 'endTime', b.end_time, 'status', b.status))
     FROM (SELECT * FROM v_task_blocks WHERE task_id = t.id ORDER BY date, coalesce(start_time, ''), id) b) AS blocks_json
  FROM tasks t`;

export function mapTask(r: Row): Task {
  const blocks: TaskBlock[] = r.blocks_json ? JSON.parse(r.blocks_json) : [];
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    categoryId: r.category_id ?? null,
    epicId: r.epic_id ?? null,
    sprintId: r.sprint_id ?? null,
    status: r.status,
    sp: r.points ?? null,
    unplannedAt: r.unplanned_at ?? null,
    cancelledAt: r.cancelled_at ?? null,
    priority: r.priority,
    dueDate: r.due_date ?? null,
    date: r.date ?? null,
    startTime: r.start_time ?? null,
    endTime: r.end_time ?? null,
    backlogRank: r.backlog_rank,
    recurringRuleId: r.recurring_rule_id ?? null,
    occurrenceDate: r.occurrence_date ?? null,
    carriedFromSprintId: r.carried_from_sprint_id ?? null,
    startedAt: r.started_at ?? null,
    doneAt: r.done_at ?? null,
    createdBy: r.created_by ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    assigneeIds: ids(r.assignee_ids),
    checklistTotal: r.cl_total ?? 0,
    checklistDone: r.cl_done ?? 0,
    commentCount: r.comment_count ?? 0,
    blocks,
    progressManual: r.progress_manual ?? null,
    groupId: r.group_id ?? null,
    missedAt: r.missed_at ?? null,
    progress: computeProgress({
      status: r.status,
      progressManual: r.progress_manual ?? null,
      blocks,
      checklistTotal: r.cl_total ?? 0,
      checklistDone: r.cl_done ?? 0,
    }),
  };
}

export function getTask(db: DB, id: number): Task | null {
  const r = db.prepare(`${TASK_SELECT} WHERE t.id = ?`).get(id) as Row | undefined;
  return r ? mapTask(r) : null;
}

export function listTasks(db: DB, where: string, ...params: any[]): Task[] {
  return (db.prepare(`${TASK_SELECT} WHERE ${where}`).all(...params) as Row[]).map(mapTask);
}

export function getTaskDetail(db: DB, id: number): TaskDetail | null {
  const task = getTask(db, id);
  if (!task) return null;
  const checklist = (
    db.prepare("SELECT * FROM checklist_items WHERE task_id = ? ORDER BY rank, id").all(id) as Row[]
  ).map(mapChecklist);
  const comments = (
    db.prepare("SELECT * FROM comments WHERE task_id = ? ORDER BY created_at, id").all(id) as Row[]
  ).map(mapComment);
  return { ...task, checklist, comments };
}

export function mapChecklist(r: Row): ChecklistItem {
  return { id: r.id, taskId: r.task_id, text: r.text, done: !!r.done, rank: r.rank };
}

export function mapComment(r: Row): Comment {
  return {
    id: r.id,
    taskId: r.task_id,
    userId: r.user_id,
    body: r.body,
    createdAt: r.created_at,
    editedAt: r.edited_at ?? null,
  };
}

export function listComments(db: DB, taskId: number, limit: number, offset: number): CommentPage {
  const total = (db.prepare("SELECT count(*) AS n FROM comments WHERE task_id = ?").get(taskId) as { n: number }).n;
  const rows = db
    .prepare(
      `SELECT c.*, u.name AS author_name
       FROM comments c
       LEFT JOIN users u ON u.id = c.user_id
       WHERE c.task_id = ?
       ORDER BY c.created_at ASC, c.id ASC
       LIMIT ? OFFSET ?`,
    )
    .all(taskId, limit, offset) as Row[];
  const items: CommentListItem[] = rows.map((r) => {
    const c = mapComment(r);
    return {
      ...c,
      authorName: r.author_name ?? null,
      edited: (c.editedAt ?? null) !== null,
    };
  });
  return {
    items,
    total,
    limit,
    offset,
    hasMore: offset + items.length < total,
  };
}

export function setAssignees(db: DB, taskId: number, userIds: number[]): void {
  db.prepare("DELETE FROM task_assignees WHERE task_id = ?").run(taskId);
  const ins = db.prepare("INSERT OR IGNORE INTO task_assignees (task_id, user_id) VALUES (?, ?)");
  for (const u of userIds) ins.run(taskId, u);
}

function membersOf(db: DB, sprintId: number): SprintMember[] {
  return (
    db.prepare("SELECT * FROM sprint_members WHERE sprint_id = ? ORDER BY user_id").all(sprintId) as Row[]
  ).map((m) => ({ userId: m.user_id, targetSp: m.target_sp, doneSpSnapshot: m.done_sp_snapshot ?? null }));
}

export function mapSprint(db: DB, r: Row): Sprint {
  return {
    id: r.id,
    number: r.number,
    startDate: r.start_date,
    endDate: r.end_date,
    status: r.status,
    goal: r.goal,
    planningStep: r.planning_step ?? null,
    groomedAt: r.groomed_at ?? null,
    scheduledAt: r.scheduled_at ?? null,
    closedAt: r.closed_at ?? null,
    members: membersOf(db, r.id),
  };
}

export function getSprint(db: DB, id: number): Sprint | null {
  const r = db.prepare("SELECT * FROM sprints WHERE id = ?").get(id) as Row | undefined;
  return r ? mapSprint(db, r) : null;
}

function inClause(col: string, ids?: number[]): { sql: string; params: number[] } {
  if (!ids || ids.length === 0) return { sql: "", params: [] };
  return { sql: `${col} IN (${ids.map(() => "?").join(",")})`, params: ids };
}

/**
 * Returns the latest active or planned sprint.
 * - `number`: exact workspace match (`group_id = ?`), excluding legacy NULL-group sprints.
 * - `null`: legacy NULL-group sprints only (`group_id IS NULL`).
 * - `undefined`: unscoped legacy internal lookup across all sprints.
 */
export function getSprintByStatus(db: DB, status: "active" | "planned", groupId?: number | null): Sprint | null {
  const r = (
    groupId === undefined
      ? db.prepare("SELECT * FROM sprints WHERE status = ? ORDER BY id DESC LIMIT 1").get(status)
      : groupId === null
        ? db.prepare("SELECT * FROM sprints WHERE status = ? AND group_id IS NULL ORDER BY id DESC LIMIT 1").get(status)
        : db.prepare("SELECT * FROM sprints WHERE status = ? AND group_id = ? ORDER BY id DESC LIMIT 1").get(status, groupId)
  ) as Row | undefined;
  return r ? mapSprint(db, r) : null;
}

export function listSprints(db: DB, groupId?: number): Sprint[] {
  const rows = (
    groupId != null
      ? db.prepare("SELECT * FROM sprints WHERE (group_id = ? OR group_id IS NULL) ORDER BY number, id").all(groupId)
      : db.prepare("SELECT * FROM sprints ORDER BY number, id").all()
  ) as Row[];
  return rows.map((r) => mapSprint(db, r));
}

export function mapRule(r: Row): RecurringRule {
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    categoryId: r.category_id ?? null,
    freq: r.freq,
    weekdaysMask: r.weekdays_mask,
    timesPerWeek: r.times_per_week ?? null,
    dayOfMonth: r.day_of_month ?? null,
    startTime: r.start_time ?? null,
    endTime: r.end_time ?? null,
    defaultSp: r.default_sp ?? null,
    active: !!r.active,
    assigneeIds: ids(r.assignee_ids),
    groupId: r.group_id ?? null,
  };
}

const RULE_SELECT = `
  SELECT r.*, (SELECT group_concat(user_id) FROM recurring_rule_assignees a WHERE a.rule_id = r.id) AS assignee_ids
  FROM recurring_rules r`;

export function listRules(db: DB, groupIds?: number[]): RecurringRule[] {
  const g = inClause("r.group_id", groupIds);
  const where = g.sql ? `r.deleted_at IS NULL AND (${g.sql} OR r.group_id IS NULL)` : "r.deleted_at IS NULL";
  return (db.prepare(`${RULE_SELECT} WHERE ${where} ORDER BY r.id`).all(...g.params) as Row[]).map(mapRule);
}

export function getRule(db: DB, id: number): RecurringRule | null {
  const r = db.prepare(`${RULE_SELECT} WHERE r.id = ?`).get(id) as Row | undefined;
  return r ? mapRule(r) : null;
}

export function listUsers(db: DB, groupId?: number | number[]): User[] {
  if (Array.isArray(groupId)) {
    const uniq = [...new Set(groupId)];
    if (uniq.length === 0) return [];
    const ph = uniq.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT DISTINCT ${USER_COLS} FROM users u JOIN group_members gm ON gm.user_id = u.id AND gm.group_id IN (${ph}) ORDER BY u.id`)
      .all(...uniq) as Row[];
    return rows.map(mapUser);
  }
  const rows = (
    groupId != null
      ? db.prepare(`SELECT ${USER_COLS} FROM users u JOIN group_members gm ON gm.user_id = u.id AND gm.group_id = ? ORDER BY u.id`).all(groupId)
      : db.prepare(`SELECT ${USER_COLS} FROM users u ORDER BY u.id`).all()
  ) as Row[];
  return rows.map(mapUser);
}

export function listCategories(db: DB, groupId?: number): Category[] {
  const rows = (
    groupId != null
      ? db.prepare("SELECT * FROM categories WHERE group_id = ? OR group_id IS NULL ORDER BY id").all(groupId)
      : db.prepare("SELECT * FROM categories ORDER BY id").all()
  ) as Row[];
  return rows.map(mapCategory);
}

export function mapEpic(r: Row): Epic {
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    color: r.color,
    status: r.status,
    rank: r.rank,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listEpics(db: DB, groupId?: number): Epic[] {
  const rows = (
    groupId != null
      ? db.prepare("SELECT * FROM epics WHERE group_id = ? ORDER BY status = 'done', rank, id").all(groupId)
      : db.prepare("SELECT * FROM epics ORDER BY status = 'done', rank, id").all()
  ) as Row[];
  return rows.map(mapEpic);
}

export function getEpic(db: DB, id: number): Epic | null {
  const r = db.prepare("SELECT * FROM epics WHERE id = ?").get(id) as Row | undefined;
  return r ? mapEpic(r) : null;
}

function mapHabitMember(r: Row): HabitMember {
  return {
    userId: r.user_id,
    targetPeriod: (r.target_period === "week" || r.target_period === "month" ? r.target_period : "day") as HabitPeriod,
    targetCount: Number(r.target_count ?? 1),
    targetUnit: (r.target_unit === "minutes" ? "minutes" : "count") as HabitTargetUnit,
    joinedDate: r.joined_date,
  };
}

export function mapHabit(r: Row, members: HabitMember[] = [], logCounts: Record<number, number> = {}): BadHabit {
  return {
    id: r.id,
    name: r.name,
    color: r.color,
    kind: r.kind === "good" ? "good" : "bad",
    archived: !!r.archived_at,
    createdDate: localNow(new Date(r.created_at)).date,
    sp: r.sp ?? null,
    counter: !!r.counter,
    members,
    logCounts,
    groupId: r.group_id ?? null,
  };
}

export function listHabits(db: DB, groupIds?: number[]): BadHabit[] {
  const byHabit = new Map<number, HabitMember[]>();
  for (const r of db.prepare("SELECT * FROM habit_members ORDER BY user_id").all() as Row[]) {
    const list = byHabit.get(r.habit_id) ?? [];
    list.push(mapHabitMember(r));
    byHabit.set(r.habit_id, list);
  }
  const countsByHabit = new Map<number, Record<number, number>>();
  for (const r of db.prepare("SELECT habit_id, user_id, count(*) AS cnt FROM habit_logs GROUP BY habit_id, user_id").all() as Row[]) {
    const counts = countsByHabit.get(r.habit_id) ?? {};
    counts[Number(r.user_id)] = Number(r.cnt);
    countsByHabit.set(r.habit_id, counts);
  }
  const g = inClause("group_id", groupIds);
  const rows = (
    g.sql
      ? db
          .prepare(
            `SELECT * FROM bad_habits WHERE ${g.sql}
             ORDER BY archived_at IS NOT NULL, CASE WHEN group_id = ? THEN 0 ELSE 1 END, id`,
          )
          .all(...g.params, groupIds![0])
      : db.prepare("SELECT * FROM bad_habits ORDER BY archived_at IS NOT NULL, id").all()
  ) as Row[];
  const seenMaster = new Set<string>();
  const out: BadHabit[] = [];
  for (const r of rows) {
    if (groupIds && groupIds.length > 1 && r.master_id != null && !r.archived_at) {
      const key = `${r.kind}:${r.master_id}`;
      if (seenMaster.has(key)) continue;
      seenMaster.add(key);
    }
    out.push(mapHabit(r, byHabit.get(r.id) ?? [], countsByHabit.get(r.id) ?? {}));
  }
  return out;
}

export function getHabit(db: DB, id: number): BadHabit | null {
  const r = db.prepare("SELECT * FROM bad_habits WHERE id = ?").get(id) as Row | undefined;
  if (!r) return null;
  const members = (db.prepare("SELECT * FROM habit_members WHERE habit_id = ? ORDER BY user_id").all(id) as Row[]).map(mapHabitMember);
  const logCounts: Record<number, number> = {};
  for (const c of db.prepare("SELECT user_id, count(*) AS cnt FROM habit_logs WHERE habit_id = ? GROUP BY user_id").all(id) as Row[]) {
    logCounts[Number(c.user_id)] = Number(c.cnt);
  }
  return mapHabit(r, members, logCounts);
}

export function mapHabitLog(r: Row): HabitLog {
  return {
    id: r.id,
    habitId: r.habit_id,
    userId: r.user_id ?? r.created_by,
    date: r.date,
    endDate: r.end_date ?? null,
    startTime: r.start_time ?? null,
    endTime: r.end_time ?? null,
    note: r.note,
    quantity: Math.max(1, Number(r.quantity ?? 1)),
    status: r.status ?? "done",
    sp: r.sp ?? null,
    updatedAt: r.updated_at,
  };
}

export function getHabitLog(db: DB, id: number): HabitLog | null {
  const r = db.prepare("SELECT * FROM v_habit_logs WHERE id = ?").get(id) as Row | undefined;
  return r ? mapHabitLog(r) : null;
}

export function mapRetro(r: Row): RetroItem {
  return { id: r.id, sprintId: r.sprint_id, userId: r.user_id, kind: r.kind, text: r.text, taskId: r.task_id ?? null, createdAt: r.created_at };
}

export function mapAvailability(r: Row): Availability {
  return { userId: r.user_id, date: r.date, kind: r.kind, note: r.note };
}

export function mapActivity(r: Row): Activity {
  return {
    id: r.id,
    userId: r.user_id ?? null,
    action: r.action,
    entity: r.entity,
    entityId: r.entity_id ?? null,
    summary: r.summary,
    createdAt: r.created_at,
  };
}

export function getPrefs(db: DB, userId: number): NotificationPrefs {
  const r = db.prepare("SELECT * FROM notification_prefs WHERE user_id = ?").get(userId) as Row | undefined;
  return {
    planningReminder: r ? !!r.planning_reminder : true,
    dailySummary: r ? !!r.daily_summary : true,
    taskReminderMin: r ? r.task_reminder_min : 10,
    partnerChanges: r ? !!r.partner_changes : true,
    nudges: r ? !!r.nudges : true,
    bedtime: r ? (r.bedtime ?? null) : "23:00",
  };
}

/** Records an app visit (at most one write a minute per user). Used by the idle nudge. */
export function touchSeen(db: DB, userId: number, now = new Date()): void {
  const cutoff = new Date(now.getTime() - 60_000).toISOString();
  db.prepare("UPDATE users SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)").run(now.toISOString(), userId, cutoff);
}
