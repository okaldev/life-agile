// Migration 36: Move legacy is_work = 1 items into a dedicated "İş" workspace per user.
// Self-verifying inside the migration transaction: rolls back on any failed check.
import type { DatabaseSync } from "node:sqlite";
import { linkOrCreateMaster } from "../domain/masters.ts";

const SEED_CATEGORIES: [string, string][] = [
  ["Ev", "#10b981"],
  ["İş", "#3b82f6"],
  ["Sağlık", "#ef4444"],
  ["Finans", "#f59e0b"],
  ["Sosyal", "#a855f7"],
  ["Kişisel", "#06b6d4"],
];

interface SprintRow {
  id: number;
  number: number;
  start_date: string;
  end_date: string;
  status: string;
  goal: string;
  planning_step: string | null;
  groomed_at: string | null;
  scheduled_at: string | null;
  closed_at: string | null;
}

export function migration36(db: DatabaseSync): void {
  const workTasks = db
    .prepare(
      `SELECT t.id, t.sprint_id, t.category_id, t.created_by,
              (SELECT a.user_id FROM task_assignees a WHERE a.task_id = t.id ORDER BY a.user_id LIMIT 1) AS first_assignee
       FROM tasks t WHERE t.is_work = 1 ORDER BY t.id`,
    )
    .all() as { id: number; sprint_id: number | null; category_id: number | null; created_by: number | null; first_assignee: number | null }[];

  const workEpics = db
    .prepare("SELECT id, created_by FROM epics WHERE is_work = 1 ORDER BY id")
    .all() as { id: number; created_by: number | null }[];

  const workRules = db
    .prepare(
      `SELECT r.id, r.category_id, r.created_by,
              (SELECT a.user_id FROM recurring_rule_assignees a WHERE a.rule_id = r.id ORDER BY a.user_id LIMIT 1) AS first_assignee
       FROM recurring_rules r WHERE r.is_work = 1 ORDER BY r.id`,
    )
    .all() as { id: number; category_id: number | null; created_by: number | null; first_assignee: number | null }[];

  if (workTasks.length === 0 && workEpics.length === 0 && workRules.length === 0) return;

  const fallbackUser = (db.prepare("SELECT id FROM users ORDER BY id LIMIT 1").get() as { id: number } | undefined)?.id ?? null;
  if (fallbackUser == null) return;

  // Group items by owner user ID.
  const userIds = new Set<number>();
  const taskOwner = new Map<number, number>();
  for (const t of workTasks) {
    const uid = t.first_assignee ?? t.created_by ?? fallbackUser;
    taskOwner.set(t.id, uid);
    userIds.add(uid);
  }
  const epicOwner = new Map<number, number>();
  for (const e of workEpics) {
    const uid = e.created_by ?? fallbackUser;
    epicOwner.set(e.id, uid);
    userIds.add(uid);
  }
  const ruleOwner = new Map<number, number>();
  for (const r of workRules) {
    const uid = r.first_assignee ?? r.created_by ?? fallbackUser;
    ruleOwner.set(r.id, uid);
    userIds.add(uid);
  }

  // Create one "İş" workspace per affected user (if they do not already have one named "İş").
  const workGroupByUser = new Map<number, number>();
  const categoryMapByGroup = new Map<number, Map<string, number>>();

  for (const uid of userIds) {
    let existing = db
      .prepare(
        `SELECT g.id FROM groups g JOIN group_members m ON m.group_id = g.id
         WHERE m.user_id = ? AND g.is_personal = 0 AND lower(g.name) = 'iş' LIMIT 1`,
      )
      .get(uid) as { id: number } | undefined;

    let gid: number;
    if (existing) {
      gid = existing.id;
    } else {
      gid = Number(
        db.prepare("INSERT INTO groups (name, kind, is_personal, created_by) VALUES ('İş', 'shared', 0, ?)").run(uid).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO group_members (group_id, user_id, role, sync_tasks, sync_habits, sync_recurring, sync_ordinary, sync_birthdays)
         VALUES (?, ?, 'owner', 0, 0, 0, 0, 0)`,
      ).run(gid, uid);
      for (const [name, color] of SEED_CATEGORIES) {
        const masterId = linkOrCreateMaster(db, "category", name);
        db.prepare("INSERT INTO categories (name, color, group_id, master_id) VALUES (?, ?, ?, ?)").run(name, color, gid, masterId);
      }
    }
    workGroupByUser.set(uid, gid);

    const cats = db.prepare("SELECT id, name FROM categories WHERE group_id = ?").all(gid) as { id: number; name: string }[];
    const catMap = new Map<string, number>();
    for (const c of cats) catMap.set(c.name.toLowerCase(), c.id);
    categoryMapByGroup.set(gid, catMap);
  }

  const mapCategory = (oldCatId: number | null, targetGid: number): number | null => {
    if (oldCatId == null) return null;
    const old = db.prepare("SELECT name, color FROM categories WHERE id = ?").get(oldCatId) as { name: string; color: string } | undefined;
    if (!old) return null;
    const catMap = categoryMapByGroup.get(targetGid)!;
    const key = old.name.toLowerCase();
    const existingId = catMap.get(key);
    if (existingId != null) return existingId;
    const masterId = linkOrCreateMaster(db, "category", old.name);
    const createdId = Number(
      db.prepare("INSERT INTO categories (name, color, group_id, master_id) VALUES (?, ?, ?, ?)").run(old.name, old.color, targetGid, masterId)
        .lastInsertRowid,
    );
    catMap.set(key, createdId);
    return createdId;
  };

  // Move epics.
  for (const e of workEpics) {
    const gid = workGroupByUser.get(epicOwner.get(e.id)!)!;
    db.prepare("UPDATE epics SET group_id = ? WHERE id = ?").run(gid, e.id);
  }

  // Move recurring rules.
  for (const r of workRules) {
    const gid = workGroupByUser.get(ruleOwner.get(r.id)!)!;
    const newCatId = mapCategory(r.category_id, gid);
    db.prepare("UPDATE recurring_rules SET group_id = ?, category_id = ? WHERE id = ?").run(gid, newCatId, r.id);
  }

  // Move tasks and mirror sprints when needed.
  const sprintCache = new Map<string, number>(); // `${targetGid}:${oldSprintId}` -> newSprintId
  for (const t of workTasks) {
    const uid = taskOwner.get(t.id)!;
    const gid = workGroupByUser.get(uid)!;
    const newCatId = mapCategory(t.category_id, gid);
    let newSprintId: number | null = null;

    if (t.sprint_id != null) {
      const cacheKey = `${gid}:${t.sprint_id}`;
      const cached = sprintCache.get(cacheKey);
      if (cached != null) {
        newSprintId = cached;
      } else {
        const src = db
          .prepare("SELECT id, number, start_date, end_date, status, goal, planning_step, groomed_at, scheduled_at, closed_at FROM sprints WHERE id = ?")
          .get(t.sprint_id) as SprintRow | undefined;
        if (src) {
          const existingSprint = db
            .prepare("SELECT id FROM sprints WHERE group_id = ? AND start_date = ? AND status = ? LIMIT 1")
            .get(gid, src.start_date, src.status) as { id: number } | undefined;
          if (existingSprint) {
            newSprintId = existingSprint.id;
          } else {
            const nextNum =
              (db.prepare("SELECT coalesce(max(number), 0) + 1 AS n FROM sprints WHERE group_id = ?").get(gid) as { n: number }).n;
            newSprintId = Number(
              db
                .prepare(
                  `INSERT INTO sprints (number, start_date, end_date, status, goal, planning_step, groomed_at, scheduled_at, closed_at, group_id)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                  nextNum,
                  src.start_date,
                  src.end_date,
                  src.status,
                  src.goal,
                  src.planning_step,
                  src.groomed_at,
                  src.scheduled_at,
                  src.closed_at,
                  gid,
                ).lastInsertRowid,
            );
            db.prepare("INSERT OR IGNORE INTO sprint_members (sprint_id, user_id, target_sp) VALUES (?, ?, 12)").run(newSprintId, uid);
          }
          sprintCache.set(cacheKey, newSprintId);
        }
      }
    }

    db.prepare("UPDATE tasks SET group_id = ?, sprint_id = ?, category_id = ? WHERE id = ?").run(gid, newSprintId, newCatId, t.id);
  }

  const fkErrors = db.prepare("PRAGMA foreign_key_check").all();
  if (fkErrors.length > 0) throw new Error(`migration36 foreign key check failed: ${JSON.stringify(fkErrors)}`);
}
