// Cross-workspace authorization for ID-based record access.
// Mirrors the multi-workspace visibility rules of list/bootstrap/calendar views:
// - Legacy rows with group_id IS NULL stay accessible.
// - Members of a record's workspace have full access (including when viewing from their Personal hub).
// - Directional group_sync_rules grant access to records synced into any workspace the user belongs to,
//   applying the same assignee/member/owner privacy filter as the list queries.
import type { DB } from "../db/db.ts";
import { isGroupMember } from "./groups.ts";

export type RecordKind =
  | "task"
  | "block"
  | "checklist"
  | "comment"
  | "sprint"
  | "retroItem"
  | "epic"
  | "category"
  | "recurringRule"
  | "calendarEvent"
  | "eventRule"
  | "habit"
  | "habitLog"
  | "ordinaryPreset"
  | "birthday";

type GroupRow = { group_id: number | null };

export type GroupScopedTable = "tasks" | "sprints" | "categories" | "epics" | "bad_habits";

const GROUP_TABLE_SQL: Record<GroupScopedTable, string> = {
  tasks: "SELECT group_id FROM tasks WHERE id = ?",
  sprints: "SELECT group_id FROM sprints WHERE id = ?",
  categories: "SELECT group_id FROM categories WHERE id = ?",
  epics: "SELECT group_id FROM epics WHERE id = ?",
  bad_habits: "SELECT group_id FROM bad_habits WHERE id = ?",
};

/** Returns true when `(table, id)` exists and its `group_id` matches `groupId` (legacy `NULL` rows match any workspace). */
export function sameGroup(
  db: DB,
  table: GroupScopedTable,
  id: number,
  groupId: number | null | undefined,
): boolean {
  const r = db.prepare(GROUP_TABLE_SQL[table]).get(id) as GroupRow | undefined;
  if (!r) return false;
  // Legacy rows without a workspace (group_id IS NULL) stay compatible with any workspace.
  if (r.group_id == null || groupId == null) return true;
  return r.group_id === groupId;
}

/**
 * Returns true when every user in `ids` exists and (when `groupId != null`) is a member of `groupId`.
 * For a personal workspace (single member), any existing user is allowed, as before.
 */
export function usersInGroup(db: DB, ids: number[], groupId: number | null | undefined): boolean {
  if (ids.length === 0) return true;
  const unique = [...new Set(ids)];
  const ph = unique.map(() => "?").join(",");
  if (groupId == null) {
    const row = db.prepare(`SELECT count(*) AS n FROM users WHERE id IN (${ph})`).get(...unique) as { n: number };
    return row.n === unique.length;
  }
  // A Personal workspace has one member, but the app lets its owner assign other people there
  // (for example the partner). Only check that those users exist.
  const personal = db.prepare("SELECT is_personal FROM groups WHERE id = ?").get(groupId) as { is_personal: number } | undefined;
  if (personal?.is_personal === 1) {
    const row = db.prepare(`SELECT count(*) AS n FROM users WHERE id IN (${ph})`).get(...unique) as { n: number };
    return row.n === unique.length;
  }
  const row = db
    .prepare(
      `SELECT count(DISTINCT gm.user_id) AS n
       FROM group_members gm JOIN users u ON u.id = gm.user_id
       WHERE gm.group_id = ? AND gm.user_id IN (${ph})`,
    )
    .get(groupId, ...unique) as { n: number };
  return row.n === unique.length;
}

function isMemberOrLegacy(db: DB, userId: number, groupId: number | null | undefined): boolean {
  if (groupId == null) return true;
  return isGroupMember(db, groupId, userId);
}

function hasWorkspaceSync(
  db: DB,
  userId: number,
  sourceGroupId: number,
  syncColumn: "sync_ordinary" | "sync_birthdays",
): boolean {
  return !!db
    .prepare(
      `SELECT 1
       FROM group_sync_rules r
       JOIN group_members gm ON gm.group_id = r.target_group_id AND gm.user_id = ?
       WHERE r.source_group_id = ? AND r.${syncColumn} = 1
       LIMIT 1`,
    )
    .get(userId, sourceGroupId);
}

function canAccessTask(db: DB, userId: number, taskId: number): boolean {
  const row = db.prepare("SELECT group_id FROM tasks WHERE id = ?").get(taskId) as GroupRow | undefined;
  if (!row) return false;
  if (isMemberOrLegacy(db, userId, row.group_id)) return true;
  return !!db
    .prepare(
      `SELECT 1
       FROM group_sync_rules r
       JOIN group_members gm ON gm.group_id = r.target_group_id AND gm.user_id = ?
       JOIN task_assignees ta ON ta.task_id = ? AND ta.user_id = r.user_id
       WHERE r.source_group_id = ? AND r.sync_tasks = 1
       LIMIT 1`,
    )
    .get(userId, taskId, row.group_id);
}

function canAccessHabit(db: DB, userId: number, habitId: number): boolean {
  const row = db.prepare("SELECT group_id FROM bad_habits WHERE id = ?").get(habitId) as GroupRow | undefined;
  if (!row) return false;
  if (isMemberOrLegacy(db, userId, row.group_id)) return true;
  return !!db
    .prepare(
      `SELECT 1
       FROM group_sync_rules r
       JOIN group_members gm ON gm.group_id = r.target_group_id AND gm.user_id = ?
       JOIN habit_members hm ON hm.habit_id = ? AND hm.user_id = r.user_id
       WHERE r.source_group_id = ? AND r.sync_habits = 1
       LIMIT 1`,
    )
    .get(userId, habitId, row.group_id);
}

function canAccessHabitLog(db: DB, userId: number, logId: number): boolean {
  const row = db
    .prepare(
      `SELECT h.group_id, coalesce(l.user_id, l.created_by) AS owner_id
       FROM habit_logs l JOIN bad_habits h ON h.id = l.habit_id
       WHERE l.id = ?`,
    )
    .get(logId) as { group_id: number | null; owner_id: number | null } | undefined;
  if (!row) return false;
  if (isMemberOrLegacy(db, userId, row.group_id)) return true;
  if (row.owner_id == null) return false;
  return !!db
    .prepare(
      `SELECT 1
       FROM group_sync_rules r
       JOIN group_members gm ON gm.group_id = r.target_group_id AND gm.user_id = ?
       WHERE r.source_group_id = ? AND r.sync_habits = 1 AND r.user_id = ?
       LIMIT 1`,
    )
    .get(userId, row.group_id, row.owner_id);
}

function canAccessRecurringRule(db: DB, userId: number, ruleId: number): boolean {
  const row = db.prepare("SELECT group_id FROM recurring_rules WHERE id = ?").get(ruleId) as GroupRow | undefined;
  if (!row) return false;
  if (isMemberOrLegacy(db, userId, row.group_id)) return true;
  return !!db
    .prepare(
      `SELECT 1
       FROM group_sync_rules r
       JOIN group_members gm ON gm.group_id = r.target_group_id AND gm.user_id = ?
       JOIN recurring_rule_assignees a ON a.rule_id = ? AND a.user_id = r.user_id
       WHERE r.source_group_id = ? AND r.sync_recurring = 1
       LIMIT 1`,
    )
    .get(userId, ruleId, row.group_id);
}

/** Returns true when `userId` may access the record identified by `(kind, id)`. Missing records return false. */
export function canAccessRecord(db: DB, userId: number, kind: RecordKind, id: number): boolean {
  switch (kind) {
    case "task":
      return canAccessTask(db, userId, id);
    case "block": {
      const r = db.prepare("SELECT task_id FROM task_blocks WHERE id = ?").get(id) as { task_id: number } | undefined;
      return r ? canAccessTask(db, userId, r.task_id) : false;
    }
    case "checklist": {
      const r = db.prepare("SELECT task_id FROM checklist_items WHERE id = ?").get(id) as { task_id: number } | undefined;
      return r ? canAccessTask(db, userId, r.task_id) : false;
    }
    case "comment": {
      const r = db.prepare("SELECT task_id FROM comments WHERE id = ?").get(id) as { task_id: number } | undefined;
      return r ? canAccessTask(db, userId, r.task_id) : false;
    }
    case "sprint": {
      const r = db.prepare("SELECT group_id FROM sprints WHERE id = ?").get(id) as GroupRow | undefined;
      return r ? isMemberOrLegacy(db, userId, r.group_id) : false;
    }
    case "retroItem": {
      const r = db
        .prepare("SELECT s.group_id FROM retro_items ri JOIN sprints s ON s.id = ri.sprint_id WHERE ri.id = ?")
        .get(id) as GroupRow | undefined;
      return r ? isMemberOrLegacy(db, userId, r.group_id) : false;
    }
    case "epic": {
      const r = db.prepare("SELECT group_id FROM epics WHERE id = ?").get(id) as GroupRow | undefined;
      return r ? isMemberOrLegacy(db, userId, r.group_id) : false;
    }
    case "category": {
      const r = db.prepare("SELECT group_id FROM categories WHERE id = ?").get(id) as GroupRow | undefined;
      return r ? isMemberOrLegacy(db, userId, r.group_id) : false;
    }
    case "recurringRule":
      return canAccessRecurringRule(db, userId, id);
    case "calendarEvent": {
      const r = db.prepare("SELECT group_id FROM calendar_events WHERE id = ?").get(id) as GroupRow | undefined;
      return r ? isMemberOrLegacy(db, userId, r.group_id) : false;
    }
    case "eventRule": {
      const r = db.prepare("SELECT group_id FROM event_rules WHERE id = ?").get(id) as GroupRow | undefined;
      return r ? isMemberOrLegacy(db, userId, r.group_id) : false;
    }
    case "habit":
      return canAccessHabit(db, userId, id);
    case "habitLog":
      return canAccessHabitLog(db, userId, id);
    case "ordinaryPreset": {
      const r = db.prepare("SELECT group_id FROM ordinary_presets WHERE id = ?").get(id) as GroupRow | undefined;
      if (!r) return false;
      return isMemberOrLegacy(db, userId, r.group_id) || hasWorkspaceSync(db, userId, r.group_id!, "sync_ordinary");
    }
    case "birthday": {
      const r = db.prepare("SELECT group_id FROM birthdays WHERE id = ?").get(id) as GroupRow | undefined;
      if (!r) return false;
      return isMemberOrLegacy(db, userId, r.group_id) || hasWorkspaceSync(db, userId, r.group_id!, "sync_birthdays");
    }
  }
}
