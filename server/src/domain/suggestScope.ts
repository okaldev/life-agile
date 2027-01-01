// Visibility for suggestions and master templates. Mirrors bootstrap, GET /tasks?backlog=1,
// and visibleRules so suggestion data matches the active view.
import type { DB } from "../db/db.ts";
import { isPersonalGroup, resolveTargetSync, userOtherGroupIds, type SyncSourcePair } from "./groups.ts";

export interface SuggestScope {
  groupId: number;
  userId: number;
  /** Extra source groups and the user whose membership grants visibility. */
  taskOwners: SyncSourcePair[];
  habitOwners: SyncSourcePair[];
  recurringOwners: SyncSourcePair[];
  ordinaryGroupIds: number[];
}

export interface SqlClause {
  sql: string;
  params: number[];
}

/** Builds the visibility scope of the active view for `userId`. The active group membership is checked by auth. */
export function suggestScope(db: DB, groupId: number, userId: number): SuggestScope {
  if (isPersonalGroup(db, groupId)) {
    // The Personal hub aggregates groups the user belongs to, with record-level user filters.
    const owners: SyncSourcePair[] = userOtherGroupIds(db, userId).map((sourceGroupId) => ({ sourceGroupId, userId }));
    return {
      groupId,
      userId,
      taskOwners: owners,
      habitOwners: owners,
      recurringOwners: owners,
      ordinaryGroupIds: [groupId, ...owners.map((p) => p.sourceGroupId)],
    };
  }
  // A sync target shows only the records named by incoming sync rules for their own user.
  // Only source workspaces where the requesting user is a member are included.
  const sync = resolveTargetSync(db, groupId);
  const members = new Set(
    (db.prepare("SELECT group_id FROM group_members WHERE user_id = ?").all(userId) as { group_id: number }[]).map((r) => r.group_id),
  );
  const allowed = (pairs: SyncSourcePair[]) => pairs.filter((p) => members.has(p.sourceGroupId));
  return {
    groupId,
    userId,
    taskOwners: allowed(sync.tasks),
    habitOwners: allowed(sync.habits),
    recurringOwners: allowed(sync.recurring),
    ordinaryGroupIds: [...new Set([groupId, ...allowed(sync.ordinary).map((p) => p.sourceGroupId)])],
  };
}

function ownerClause(
  pairs: SyncSourcePair[],
  alias: string,
  memberTable: string,
  refCol: string,
): string {
  return pairs
    .map(
      (p) =>
        `(${alias}.group_id = ? AND EXISTS (SELECT 1 FROM ${memberTable} m WHERE m.${refCol} = ${alias}.id AND m.user_id = ?))`,
    )
    .join(" OR ");
}

function scopeClause(
  baseGroupId: number,
  owners: SyncSourcePair[],
  alias: string,
  memberTable: string,
  refCol: string,
): SqlClause {
  const parts = [`(${alias}.group_id = ? OR ${alias}.group_id IS NULL)`];
  const params = [baseGroupId];
  if (owners.length > 0) {
    parts.push(ownerClause(owners, alias, memberTable, refCol));
    for (const p of owners) params.push(p.sourceGroupId, p.userId);
  }
  return { sql: parts.join(" OR "), params };
}

/** WHERE clause over tasks alias `alias`, including legacy NULL group_id. */
export function taskScope(scope: SuggestScope, alias = "t"): SqlClause {
  return scopeClause(scope.groupId, scope.taskOwners, alias, "task_assignees", "task_id");
}

/** WHERE clause over bad_habits alias `alias`, including legacy NULL group_id. */
export function habitScope(scope: SuggestScope, alias = "h"): SqlClause {
  return scopeClause(scope.groupId, scope.habitOwners, alias, "habit_members", "habit_id");
}

/** WHERE clause over recurring_rules alias `alias`, including legacy NULL group_id. */
export function recurringScope(scope: SuggestScope, alias = "r"): SqlClause {
  return scopeClause(scope.groupId, scope.recurringOwners, alias, "recurring_rule_assignees", "rule_id");
}

/**
 * Active-workspace category id matching `alias.category_id`, or NULL.
 * Only a category of the task's own workspace (or legacy NULL) is considered, so stale and foreign
 * references are never used. Equivalent names map to the active workspace's unarchived category.
 */
export function mappedCategorySql(alias: string, activeGroupId: number): { sql: string; params: number[] } {
  return {
    // Native and legacy NULL categories keep their id; foreign categories map by name to the active workspace.
    sql: `(SELECT CASE WHEN c.group_id = ? OR c.group_id IS NULL THEN c.id ELSE ac.id END
          FROM categories c
          LEFT JOIN categories ac ON ac.group_id = ? AND ac.archived = 0 AND lower(ac.name) = lower(c.name)
          WHERE c.id = ${alias}.category_id AND (c.group_id = ${alias}.group_id OR c.group_id IS NULL OR (${alias}.group_id IS NULL AND c.group_id = ?)) LIMIT 1)`,
    params: [activeGroupId, activeGroupId, activeGroupId],
  };
}
