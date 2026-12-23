// Multi-tenant workspaces (groups): up to 5 per user (1 permanent Personal hub + up to 4 workspaces),
// invite links, and directional cross-workspace sharing rules (group_sync_rules).
import { createHash, randomBytes } from "node:crypto";
import { MAX_WORKSPACES, type GroupInviteInfo, type GroupRole, type GroupSummary, type GroupSyncFlags } from "../../../shared/types.ts";
import { tx, type DB } from "../db/db.ts";
import { linkOrCreateMaster } from "./masters.ts";

type Row = Record<string, any>;

const SEED_CATEGORIES: [string, string][] = [
  ["Ev", "#10b981"],
  ["İş", "#3b82f6"],
  ["Sağlık", "#ef4444"],
  ["Finans", "#f59e0b"],
  ["Sosyal", "#a855f7"],
  ["Kişisel", "#06b6d4"],
];

export const EMPTY_SYNC: GroupSyncFlags = {
  tasks: false,
  habits: false,
  recurring: false,
  ordinary: false,
  birthdays: false,
};

export const DEFAULT_SYNC: GroupSyncFlags = {
  tasks: true,
  habits: true,
  recurring: true,
  ordinary: true,
  birthdays: true,
};

export interface SyncSourcePair {
  userId: number;
  sourceGroupId: number;
}

export interface TargetSyncSources {
  tasks: SyncSourcePair[];
  habits: SyncSourcePair[];
  recurring: SyncSourcePair[];
  ordinary: SyncSourcePair[];
  birthdays: SyncSourcePair[];
}

function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function seedCategoriesForGroup(db: DB, groupId: number): void {
  for (const [name, color] of SEED_CATEGORIES) {
    const masterId = linkOrCreateMaster(db, "category", name);
    db.prepare("INSERT INTO categories (name, color, group_id, master_id) VALUES (?, ?, ?, ?)").run(name, color, groupId, masterId);
  }
}

function seedPersonalGroup(db: DB, userId: number): number {
  return tx(db, () => {
    const privId = Number(
      db.prepare("INSERT INTO groups (name, kind, is_personal, created_by) VALUES ('Kişisel', 'private', 1, ?)").run(userId).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO group_members (group_id, user_id, role, sync_tasks, sync_habits, sync_recurring, sync_ordinary, sync_birthdays)
       VALUES (?, ?, 'owner', 1, 1, 1, 1, 1)`,
    ).run(privId, userId);
    seedCategoriesForGroup(db, privId);
    for (const preset of ["Yemek yemek", "Yemek hazırlamak", "Duş / kişisel bakım", "Yol / ulaşım", "Dinlenme"]) {
      const masterId = linkOrCreateMaster(db, "ordinary", preset);
      db.prepare("INSERT INTO ordinary_presets (name, group_id, master_id) VALUES (?, ?, ?)").run(preset, privId, masterId);
    }
    return privId;
  });
}

/** Ensures a user always has their permanent Personal workspace (is_personal = 1) and a valid active_group_id. */
export function ensureUserGroups(db: DB, userId: number): number {
  let groups = db
    .prepare(
      `SELECT g.id, g.is_personal FROM groups g JOIN group_members m ON m.group_id = g.id
       WHERE m.user_id = ? ORDER BY g.is_personal DESC, g.id`,
    )
    .all(userId) as { id: number; is_personal: number }[];

  if (!groups.some((g) => g.is_personal === 1)) {
    const privId = seedPersonalGroup(db, userId);
    groups = [{ id: privId, is_personal: 1 }, ...groups];
  }

  const user = db.prepare("SELECT active_group_id FROM users WHERE id = ?").get(userId) as { active_group_id: number | null } | undefined;
  if (user?.active_group_id && groups.some((g) => g.id === user.active_group_id)) {
    return user.active_group_id;
  }

  const target = groups[0].id;
  db.prepare("UPDATE users SET active_group_id = ? WHERE id = ?").run(target, userId);
  return target;
}

export function listUserGroups(db: DB, userId: number): GroupSummary[] {
  ensureUserGroups(db, userId);
  const rows = db
    .prepare(
      `SELECT g.id, g.name, g.kind, g.is_personal, g.icon, g.color, m.role, m.sync_tasks, m.sync_habits, m.sync_recurring, m.sync_ordinary, m.sync_birthdays,
              (SELECT count(*) FROM group_members gm WHERE gm.group_id = g.id) AS member_count
       FROM groups g JOIN group_members m ON m.group_id = g.id
       WHERE m.user_id = ?
       ORDER BY g.is_personal DESC, g.id`,
    )
    .all(userId) as Row[];

  const ruleRows = db
    .prepare(
      `SELECT source_group_id, target_group_id, sync_tasks, sync_habits, sync_recurring, sync_ordinary, sync_birthdays
       FROM group_sync_rules WHERE user_id = ?`,
    )
    .all(userId) as Row[];

  const incomingByTarget = new Map<number, Record<number, GroupSyncFlags>>();
  for (const r of ruleRows) {
    let map = incomingByTarget.get(r.target_group_id);
    if (!map) {
      map = {};
      incomingByTarget.set(r.target_group_id, map);
    }
    map[r.source_group_id] = {
      tasks: !!r.sync_tasks,
      habits: !!r.sync_habits,
      recurring: !!r.sync_recurring,
      ordinary: !!r.sync_ordinary,
      birthdays: !!r.sync_birthdays,
    };
  }

  const personalId = rows.find((r) => r.is_personal === 1)?.id ?? null;

  return rows.map((r) => {
    const incomingSync = incomingByTarget.get(r.id) ?? {};
    const legacyFromPersonal = personalId != null && personalId !== r.id ? incomingSync[personalId] : undefined;
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      isPersonal: !!r.is_personal,
      icon: r.icon ?? null,
      color: r.color ?? null,
      role: r.role as GroupRole,
      sync: legacyFromPersonal ?? {
        tasks: !!r.sync_tasks,
        habits: !!r.sync_habits,
        recurring: !!r.sync_recurring,
        ordinary: !!r.sync_ordinary,
        birthdays: !!r.sync_birthdays,
      },
      incomingSync,
      memberCount: r.member_count,
    };
  });
}

export function resolveActiveGroupId(db: DB, userId: number, requestedId: number | null): number {
  if (requestedId != null) {
    const ok = db.prepare("SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?").get(requestedId, userId);
    if (ok) return requestedId;
  }
  return ensureUserGroups(db, userId);
}

export function isGroupMember(db: DB, groupId: number, userId: number): boolean {
  return !!db.prepare("SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?").get(groupId, userId);
}

export function userPersonalGroupId(db: DB, userId: number): number {
  const row = db
    .prepare(
      `SELECT g.id FROM groups g JOIN group_members m ON m.group_id = g.id
       WHERE m.user_id = ? AND g.is_personal = 1 LIMIT 1`,
    )
    .get(userId) as { id: number } | undefined;
  return row ? row.id : seedPersonalGroup(db, userId);
}

export function countUserGroups(db: DB, userId: number): number {
  return (db.prepare("SELECT count(*) AS n FROM group_members WHERE user_id = ?").get(userId) as { n: number }).n;
}

/** Creates a new non-personal workspace (max 5 total workspaces per user). Isolated by default unless sync flags are passed. */
export function createWorkspace(db: DB, userId: number, name: string, syncFromPersonal?: Partial<GroupSyncFlags>): GroupSummary {
  ensureUserGroups(db, userId);
  if (countUserGroups(db, userId) >= MAX_WORKSPACES) throw new Error("MAX_GROUPS");
  const personalId = userPersonalGroupId(db, userId);
  const s: GroupSyncFlags = syncFromPersonal ? { ...EMPTY_SYNC, ...syncFromPersonal } : { ...EMPTY_SYNC };
  const id = tx(db, () => {
    const gid = Number(
      db.prepare("INSERT INTO groups (name, kind, is_personal, created_by) VALUES (?, 'shared', 0, ?)").run(name, userId).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO group_members (group_id, user_id, role, sync_tasks, sync_habits, sync_recurring, sync_ordinary, sync_birthdays)
       VALUES (?, ?, 'owner', ?, ?, ?, ?, ?)`,
    ).run(gid, userId, s.tasks ? 1 : 0, s.habits ? 1 : 0, s.recurring ? 1 : 0, s.ordinary ? 1 : 0, s.birthdays ? 1 : 0);
    if (s.tasks || s.habits || s.recurring || s.ordinary || s.birthdays) {
      db.prepare(
        `INSERT INTO group_sync_rules
         (user_id, source_group_id, target_group_id, sync_tasks, sync_habits, sync_recurring, sync_ordinary, sync_birthdays)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(userId, personalId, gid, s.tasks ? 1 : 0, s.habits ? 1 : 0, s.recurring ? 1 : 0, s.ordinary ? 1 : 0, s.birthdays ? 1 : 0);
    }
    seedCategoriesForGroup(db, gid);
    db.prepare("UPDATE users SET active_group_id = ? WHERE id = ?").run(gid, userId);
    return gid;
  });
  return listUserGroups(db, userId).find((g) => g.id === id)!;
}

export function createGroupInvite(db: DB, groupId: number, userId: number): { token: string; expiresAt: string } {
  const g = db.prepare("SELECT is_personal FROM groups WHERE id = ?").get(groupId) as { is_personal: number } | undefined;
  if (!g || g.is_personal === 1) throw new Error("NOT_SHARED_GROUP");
  if (!isGroupMember(db, groupId, userId)) throw new Error("FORBIDDEN");
  const token = randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
  db.prepare("INSERT INTO group_invites (group_id, token_hash, created_by, expires_at) VALUES (?, ?, ?, ?)").run(
    groupId,
    hashToken(token),
    userId,
    expiresAt,
  );
  return { token, expiresAt };
}

export function previewGroupInvite(db: DB, token: string): GroupInviteInfo | null {
  const row = db
    .prepare(
      `SELECT i.group_id, i.expires_at, i.used_at, g.name AS group_name
       FROM group_invites i JOIN groups g ON g.id = i.group_id
       WHERE i.token_hash = ?`,
    )
    .get(hashToken(token)) as Row | undefined;
  if (!row || row.used_at || row.expires_at < new Date().toISOString()) return null;
  const members = (
    db
      .prepare("SELECT u.name FROM users u JOIN group_members m ON m.user_id = u.id WHERE m.group_id = ? ORDER BY u.id")
      .all(row.group_id) as { name: string }[]
  ).map((x) => x.name);
  return { groupId: row.group_id, groupName: row.group_name, members, expiresAt: row.expires_at };
}

export function joinGroupByInvite(db: DB, userId: number, token: string, sync: Partial<GroupSyncFlags> = {}): GroupSummary {
  ensureUserGroups(db, userId);
  const info = previewGroupInvite(db, token);
  if (!info) throw new Error("INVALID_INVITE");
  if (isGroupMember(db, info.groupId, userId)) {
    db.prepare("UPDATE users SET active_group_id = ? WHERE id = ?").run(info.groupId, userId);
    return listUserGroups(db, userId).find((g) => g.id === info.groupId)!;
  }
  if (countUserGroups(db, userId) >= MAX_WORKSPACES) throw new Error("MAX_GROUPS");
  const personalId = userPersonalGroupId(db, userId);
  const s: GroupSyncFlags = {
    tasks: sync.tasks ?? false,
    habits: sync.habits ?? false,
    recurring: sync.recurring ?? false,
    ordinary: sync.ordinary ?? false,
    birthdays: sync.birthdays ?? false,
  };
  tx(db, () => {
    db.prepare(
      `INSERT INTO group_members (group_id, user_id, role, sync_tasks, sync_habits, sync_recurring, sync_ordinary, sync_birthdays)
       VALUES (?, ?, 'member', ?, ?, ?, ?, ?)`,
    ).run(info.groupId, userId, s.tasks ? 1 : 0, s.habits ? 1 : 0, s.recurring ? 1 : 0, s.ordinary ? 1 : 0, s.birthdays ? 1 : 0);
    if (s.tasks || s.habits || s.recurring || s.ordinary || s.birthdays) {
      db.prepare(
        `INSERT OR REPLACE INTO group_sync_rules
         (user_id, source_group_id, target_group_id, sync_tasks, sync_habits, sync_recurring, sync_ordinary, sync_birthdays)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(userId, personalId, info.groupId, s.tasks ? 1 : 0, s.habits ? 1 : 0, s.recurring ? 1 : 0, s.ordinary ? 1 : 0, s.birthdays ? 1 : 0);
    }
    db.prepare("UPDATE group_invites SET used_at = ? WHERE token_hash = ?").run(new Date().toISOString(), hashToken(token));
    db.prepare("UPDATE users SET active_group_id = ? WHERE id = ?").run(info.groupId, userId);
  });
  return listUserGroups(db, userId).find((g) => g.id === info.groupId)!;
}

/** Updates directional sharing flags (sourceGroupId -> targetGroupId) for one user. */
export function updateGroupSyncRule(
  db: DB,
  userId: number,
  sourceGroupId: number,
  targetGroupId: number,
  sync: Partial<GroupSyncFlags>,
): GroupSummary {
  if (sourceGroupId === targetGroupId) throw new Error("SAME_GROUP");
  if (!isGroupMember(db, sourceGroupId, userId) || !isGroupMember(db, targetGroupId, userId)) throw new Error("FORBIDDEN");
  const target = db.prepare("SELECT is_personal FROM groups WHERE id = ?").get(targetGroupId) as { is_personal: number } | undefined;
  if (!target || target.is_personal === 1) throw new Error("PERSONAL_IS_HUB");

  const existing = db
    .prepare(
      `SELECT sync_tasks, sync_habits, sync_recurring, sync_ordinary, sync_birthdays
       FROM group_sync_rules WHERE user_id = ? AND source_group_id = ? AND target_group_id = ?`,
    )
    .get(userId, sourceGroupId, targetGroupId) as Row | undefined;

  const cur: GroupSyncFlags = existing
    ? {
        tasks: !!existing.sync_tasks,
        habits: !!existing.sync_habits,
        recurring: !!existing.sync_recurring,
        ordinary: !!existing.sync_ordinary,
        birthdays: !!existing.sync_birthdays,
      }
    : { ...EMPTY_SYNC };
  const next: GroupSyncFlags = { ...cur, ...sync };

  tx(db, () => {
    if (!next.tasks && !next.habits && !next.recurring && !next.ordinary && !next.birthdays) {
      db.prepare("DELETE FROM group_sync_rules WHERE user_id = ? AND source_group_id = ? AND target_group_id = ?").run(
        userId,
        sourceGroupId,
        targetGroupId,
      );
    } else {
      db.prepare(
        `INSERT INTO group_sync_rules
         (user_id, source_group_id, target_group_id, sync_tasks, sync_habits, sync_recurring, sync_ordinary, sync_birthdays)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, source_group_id, target_group_id) DO UPDATE SET
           sync_tasks = excluded.sync_tasks,
           sync_habits = excluded.sync_habits,
           sync_recurring = excluded.sync_recurring,
           sync_ordinary = excluded.sync_ordinary,
           sync_birthdays = excluded.sync_birthdays`,
      ).run(
        userId,
        sourceGroupId,
        targetGroupId,
        next.tasks ? 1 : 0,
        next.habits ? 1 : 0,
        next.recurring ? 1 : 0,
        next.ordinary ? 1 : 0,
        next.birthdays ? 1 : 0,
      );
    }

    // Keep legacy group_members columns mirrored when source is Personal.
    const personalId = userPersonalGroupId(db, userId);
    if (sourceGroupId === personalId) {
      db.prepare(
        `UPDATE group_members
         SET sync_tasks = ?, sync_habits = ?, sync_recurring = ?, sync_ordinary = ?, sync_birthdays = ?
         WHERE group_id = ? AND user_id = ?`,
      ).run(
        next.tasks ? 1 : 0,
        next.habits ? 1 : 0,
        next.recurring ? 1 : 0,
        next.ordinary ? 1 : 0,
        next.birthdays ? 1 : 0,
        targetGroupId,
        userId,
      );
    }
  });

  return listUserGroups(db, userId).find((g) => g.id === targetGroupId)!;
}

/** Updates workspace appearance (icon, color) and optionally name (for non-personal workspaces). */
export function updateWorkspace(
  db: DB,
  groupId: number,
  userId: number,
  patch: { name?: string; icon?: string | null; color?: string | null },
): GroupSummary {
  if (!isGroupMember(db, groupId, userId)) throw new Error("FORBIDDEN");
  const g = db.prepare("SELECT is_personal FROM groups WHERE id = ?").get(groupId) as { is_personal: number } | undefined;
  if (!g) throw new Error("FORBIDDEN");
  const cols: string[] = [];
  const params: (string | number | null)[] = [];
  if (patch.name !== undefined && g.is_personal === 0) {
    cols.push("name = ?");
    params.push(patch.name);
  }
  if (patch.icon !== undefined) {
    cols.push("icon = ?");
    params.push(patch.icon);
  }
  if (patch.color !== undefined) {
    cols.push("color = ?");
    params.push(patch.color);
  }
  if (cols.length > 0) {
    db.prepare(`UPDATE groups SET ${cols.join(", ")} WHERE id = ?`).run(...params, groupId);
  }
  return listUserGroups(db, userId).find((x) => x.id === groupId)!;
}

/** Leaves a non-personal workspace. Deletes the workspace if no members remain. */
export function leaveWorkspace(db: DB, groupId: number, userId: number): number {
  const g = db.prepare("SELECT is_personal FROM groups WHERE id = ?").get(groupId) as { is_personal: number } | undefined;
  if (!g || g.is_personal === 1) throw new Error("CANNOT_LEAVE_PERSONAL");
  if (!isGroupMember(db, groupId, userId)) throw new Error("FORBIDDEN");
  const personalId = userPersonalGroupId(db, userId);
  tx(db, () => {
    db.prepare("DELETE FROM group_sync_rules WHERE user_id = ? AND (source_group_id = ? OR target_group_id = ?)").run(
      userId,
      groupId,
      groupId,
    );
    db.prepare("DELETE FROM group_members WHERE group_id = ? AND user_id = ?").run(groupId, userId);
    db.prepare("UPDATE users SET active_group_id = ? WHERE id = ? AND active_group_id = ?").run(personalId, userId, groupId);
    const remaining = (db.prepare("SELECT count(*) AS n FROM group_members WHERE group_id = ?").get(groupId) as { n: number }).n;
    if (remaining === 0) {
      db.prepare("DELETE FROM groups WHERE id = ?").run(groupId);
    }
  });
  return personalId;
}

export function isPersonalGroup(db: DB, groupId: number): boolean {
  const g = db.prepare("SELECT is_personal FROM groups WHERE id = ?").get(groupId) as { is_personal: number } | undefined;
  return g?.is_personal === 1;
}

/** Backward-compatible alias for Personal hub check. */
export const isPrivateGroup = isPersonalGroup;

/** Returns all non-personal workspace IDs that `userId` belongs to. */
export function userOtherGroupIds(db: DB, userId: number): number[] {
  return (
    db
      .prepare(
        `SELECT g.id FROM groups g JOIN group_members m ON m.group_id = g.id
         WHERE m.user_id = ? AND g.is_personal = 0 ORDER BY g.id`,
      )
      .all(userId) as { id: number }[]
  ).map((r) => r.id);
}

/** Backward-compatible alias. */
export const userSharedGroupIds = userOtherGroupIds;

/** Single-query lookup of all directional sharing rules targeting `targetGroupId`. */
export function resolveTargetSync(db: DB, targetGroupId: number): TargetSyncSources {
  const out: TargetSyncSources = { tasks: [], habits: [], recurring: [], ordinary: [], birthdays: [] };
  const rows = db
    .prepare(
      `SELECT user_id, source_group_id, sync_tasks, sync_habits, sync_recurring, sync_ordinary, sync_birthdays
       FROM group_sync_rules WHERE target_group_id = ?`,
    )
    .all(targetGroupId) as Row[];
  for (const r of rows) {
    const pair: SyncSourcePair = { userId: r.user_id, sourceGroupId: r.source_group_id };
    if (r.sync_tasks) out.tasks.push(pair);
    if (r.sync_habits) out.habits.push(pair);
    if (r.sync_recurring) out.recurring.push(pair);
    if (r.sync_ordinary) out.ordinary.push(pair);
    if (r.sync_birthdays) out.birthdays.push(pair);
  }
  return out;
}

/** Single-query helper returning group IDs whose rows of `syncColumn` are visible in `activeGroupId`. */
export function visibleGroupIdsFor(
  db: DB,
  activeGroupId: number,
  syncColumn: "sync_tasks" | "sync_habits" | "sync_recurring" | "sync_ordinary" | "sync_birthdays",
): number[] {
  if (isPersonalGroup(db, activeGroupId)) return [activeGroupId];
  const rows = db
    .prepare(`SELECT DISTINCT source_group_id FROM group_sync_rules WHERE target_group_id = ? AND ${syncColumn} = 1`)
    .all(activeGroupId) as { source_group_id: number }[];
  const out = new Set<number>([activeGroupId]);
  for (const r of rows) out.add(r.source_group_id);
  return [...out];
}

/** Builds a parameterized OR clause for user-scoped synced tasks: `(t.group_id = ? AND EXISTS (task_assignees ...))`. */
export function syncedTaskClause(pairs: SyncSourcePair[]): { sql: string; params: number[] } {
  if (pairs.length === 0) return { sql: "", params: [] };
  const parts: string[] = [];
  const params: number[] = [];
  for (const p of pairs) {
    parts.push("(t.group_id = ? AND EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = ?))");
    params.push(p.sourceGroupId, p.userId);
  }
  return { sql: ` OR ${parts.join(" OR ")}`, params };
}

/** Builds a parameterized OR clause for user-scoped synced habit logs: `(h.group_id = ? AND l.user_id = ?)`. */
export function syncedHabitLogClause(pairs: SyncSourcePair[]): { sql: string; params: number[] } {
  if (pairs.length === 0) return { sql: "", params: [] };
  const parts: string[] = [];
  const params: number[] = [];
  for (const p of pairs) {
    parts.push("(h.group_id = ? AND l.user_id = ?)");
    params.push(p.sourceGroupId, p.userId);
  }
  return { sql: ` OR ${parts.join(" OR ")}`, params };
}

/** Returns all workspace IDs that should receive SSE notifications when `sourceGroupId` changes. */
export function sseTargetGroupIds(db: DB, sourceGroupId: number): number[] {
  const targets = new Set<number>([sourceGroupId]);
  // Personal hubs of every member of sourceGroupId always see sourceGroupId.
  const personalRows = db
    .prepare(
      `SELECT DISTINCT pg.id
       FROM group_members sm
       JOIN group_members pm ON pm.user_id = sm.user_id
       JOIN groups pg ON pg.id = pm.group_id AND pg.is_personal = 1
       WHERE sm.group_id = ?`,
    )
    .all(sourceGroupId) as { id: number }[];
  for (const r of personalRows) targets.add(r.id);

  // Any target workspace with at least one active sync rule from sourceGroupId.
  const syncedRows = db
    .prepare("SELECT DISTINCT target_group_id FROM group_sync_rules WHERE source_group_id = ?")
    .all(sourceGroupId) as { target_group_id: number }[];
  for (const r of syncedRows) targets.add(r.target_group_id);

  return [...targets];
}
