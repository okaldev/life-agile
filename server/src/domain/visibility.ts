// Visibility-based SSE recipient workspace calculation.
// Mirrors the multi-workspace visibility rules of list/bootstrap/calendar views so real-time
// events reach every client that can see a record (and no others).
//
// Every lookup loads the visibility data (personal hubs of members, directional sync rules) once per
// call and resolves any number of records in memory, so emitting events for a list of records does
// not run queries per record.
import type { DB } from "../db/db.ts";

type SyncColumn = "sync_tasks" | "sync_habits" | "sync_recurring";

interface VisibilityIndex {
  /** groupId -> userId -> that user's personal workspace id (only members of the group). */
  personalHubs: Map<number, Map<number, number>>;
  /** sync column -> source groupId -> rule userId -> target group ids. */
  syncTargets: Map<SyncColumn, Map<number, Map<number, number[]>>>;
}

function loadIndex(db: DB, groupIds: Iterable<number>): VisibilityIndex {
  const ids = [...new Set(groupIds)];
  const index: VisibilityIndex = { personalHubs: new Map(), syncTargets: new Map() };
  if (ids.length === 0) return index;
  const ph = ids.map(() => "?").join(",");
  const hubRows = db
    .prepare(
      `SELECT sm.group_id AS gid, sm.user_id AS uid, pg.id AS hub
       FROM group_members sm
       JOIN group_members pm ON pm.user_id = sm.user_id
       JOIN groups pg ON pg.id = pm.group_id AND pg.is_personal = 1
       WHERE sm.group_id IN (${ph})`,
    )
    .all(...ids) as { gid: number; uid: number; hub: number }[];
  for (const r of hubRows) {
    let m = index.personalHubs.get(r.gid);
    if (!m) index.personalHubs.set(r.gid, (m = new Map()));
    m.set(r.uid, r.hub);
  }
  const syncRows = db
    .prepare(
      `SELECT source_group_id AS src, target_group_id AS tgt, user_id AS uid, sync_tasks, sync_habits, sync_recurring
       FROM group_sync_rules WHERE source_group_id IN (${ph})`,
    )
    .all(...ids) as Record<string, number>[];
  for (const col of ["sync_tasks", "sync_habits", "sync_recurring"] as SyncColumn[]) {
    const bySource = new Map<number, Map<number, number[]>>();
    for (const r of syncRows) {
      if (!r[col]) continue;
      let byUser = bySource.get(r.src);
      if (!byUser) bySource.set(r.src, (byUser = new Map()));
      const list = byUser.get(r.uid) ?? [];
      list.push(r.tgt);
      byUser.set(r.uid, list);
    }
    index.syncTargets.set(col, bySource);
  }
  return index;
}

function hubsOf(index: VisibilityIndex, gid: number, userIds: number[]): number[] {
  const m = index.personalHubs.get(gid);
  if (!m) return [];
  return userIds.map((u) => m.get(u)).filter((x): x is number => x != null);
}

function allHubsOf(index: VisibilityIndex, gid: number): number[] {
  return [...(index.personalHubs.get(gid)?.values() ?? [])];
}

function syncOf(index: VisibilityIndex, col: SyncColumn, gid: number, userIds: number[]): number[] {
  const byUser = index.syncTargets.get(col)?.get(gid);
  if (!byUser) return [];
  return userIds.flatMap((u) => byUser.get(u) ?? []);
}

const uniq = (xs: number[]) => [...new Set(xs)];

export type TaskLike = { id: number; groupId?: number | null; assigneeIds: number[] };

/** Viewer workspaces for many tasks with a constant number of queries. Legacy NULL group_id -> null. */
export function taskViewerGroupsBatch(db: DB, tasks: TaskLike[]): Map<number, number[] | null> {
  const index = loadIndex(db, tasks.map((t) => t.groupId).filter((g): g is number => g != null));
  const out = new Map<number, number[] | null>();
  for (const t of tasks) {
    if (t.groupId == null) {
      out.set(t.id, null);
      continue;
    }
    const gid = t.groupId;
    out.set(t.id, uniq([gid, ...hubsOf(index, gid, t.assigneeIds), ...syncOf(index, "sync_tasks", gid, t.assigneeIds)]));
  }
  return out;
}

/** Workspaces whose attached clients can see a task: own group + assignee personal hubs + sync_tasks targets. */
export function taskViewerGroups(db: DB, task: TaskLike): number[] | null {
  return taskViewerGroupsBatch(db, [task]).get(task.id) ?? null;
}

/** Workspaces whose attached clients should refresh on group-wide changes (own group + all members' personal hubs). */
export function groupAndPersonalHubs(db: DB, groupId: number | null | undefined): number[] | null {
  if (groupId == null) return null;
  return uniq([groupId, ...allHubsOf(loadIndex(db, [groupId]), groupId)]);
}

/** Workspaces whose attached clients can see an epic: own group + all members' personal hubs. */
export function epicViewerGroups(db: DB, groupId: number | null | undefined): number[] | null {
  return groupAndPersonalHubs(db, groupId);
}

export type EventLike = { id: number; groupId?: number | null; attendeeIds: number[] };

/** Viewer workspaces for many calendar events with a constant number of queries. */
export function eventViewerGroupsBatch(db: DB, events: EventLike[]): Map<number, number[] | null> {
  const index = loadIndex(db, events.map((e) => e.groupId).filter((g): g is number => g != null));
  const out = new Map<number, number[] | null>();
  for (const e of events) {
    out.set(e.id, e.groupId == null ? null : uniq([e.groupId, ...hubsOf(index, e.groupId, e.attendeeIds)]));
  }
  return out;
}

/** Workspaces whose attached clients can see a calendar event or event rule: own group + attendee personal hubs. */
export function eventViewerGroups(db: DB, event: { groupId?: number | null; attendeeIds: number[] }): number[] | null {
  if (event.groupId == null) return null;
  const index = loadIndex(db, [event.groupId]);
  return uniq([event.groupId, ...hubsOf(index, event.groupId, event.attendeeIds)]);
}

/** Workspaces whose attached clients can see a habit log: habit's group + log user's personal hub + sync_habits targets. */
export function habitLogViewerGroups(
  db: DB,
  log: { habitId: number; userId: number | null | undefined },
): number[] | null {
  const row = db.prepare("SELECT group_id FROM bad_habits WHERE id = ?").get(log.habitId) as
    | { group_id: number | null }
    | undefined;
  if (!row || row.group_id == null) return null;
  const gid = row.group_id;
  const uids = log.userId != null ? [log.userId] : [];
  const index = loadIndex(db, [gid]);
  return uniq([gid, ...hubsOf(index, gid, uids), ...syncOf(index, "sync_habits", gid, uids)]);
}

/** Workspaces whose attached clients can see a habit definition: own group + member personal hubs + sync_habits targets. */
export function habitViewerGroups(
  db: DB,
  habit: { groupId?: number | null; members: { userId: number }[] },
): number[] | null {
  if (habit.groupId == null) return null;
  const gid = habit.groupId;
  const memberIds = habit.members.map((m) => m.userId);
  const index = loadIndex(db, [gid]);
  return uniq([gid, ...hubsOf(index, gid, memberIds), ...syncOf(index, "sync_habits", gid, memberIds)]);
}

/** Workspaces whose attached clients can see a recurring rule: own group + assignee personal hubs + sync_recurring targets. */
export function recurringViewerGroups(
  db: DB,
  rule: { groupId?: number | null; assigneeIds: number[] },
): number[] | null {
  if (rule.groupId == null) return null;
  const gid = rule.groupId;
  const index = loadIndex(db, [gid]);
  return uniq([gid, ...hubsOf(index, gid, rule.assigneeIds), ...syncOf(index, "sync_recurring", gid, rule.assigneeIds)]);
}

/** All workspaces a user belongs to (used for user-scoped events like focus.changed). */
export function userGroupIds(db: DB, userId: number): number[] {
  const rows = db
    .prepare("SELECT group_id FROM group_members WHERE user_id = ? ORDER BY group_id")
    .all(userId) as { group_id: number }[];
  return rows.map((r) => r.group_id);
}

/** Deduplicated union of two viewer-group lists; returns null if both are null/undefined (legacy fallback). */
export function mergeViewerGroups(
  a: number[] | null | undefined,
  b: number[] | null | undefined,
): number[] | null {
  if (a == null && b == null) return null;
  return uniq([...(a ?? []), ...(b ?? [])]);
}

/**
 * Workspaces that list records of a group through a sync flag (sync_birthdays / sync_ordinary):
 * own group + member personal hubs + non-personal targets syncing that flag from this group.
 */
export function syncedGroupViewers(
  db: DB,
  groupId: number | null | undefined,
  column: "sync_birthdays" | "sync_ordinary",
): number[] | null {
  if (groupId == null) return null;
  const targets = db
    .prepare("SELECT target_group_id FROM group_sync_rules WHERE source_group_id = ? AND " + column + " = 1")
    .all(groupId) as { target_group_id: number }[];
  return uniq([...(groupAndPersonalHubs(db, groupId) ?? []), ...targets.map((t) => t.target_group_id)]);
}
