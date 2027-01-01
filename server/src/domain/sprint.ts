// Sprint lifecycle and the planning wizard. See openwiki/sprint-flow.md.
import type { PlanningStep, SpSplit, Sprint, SprintStats } from "../../../shared/types.ts";
import type { DB } from "../db/db.ts";
import { nowIso, tx } from "../db/db.ts";
import { getSprint, getSprintByStatus, listUsers, mapSprint } from "../db/repo.ts";
import { visibleGroupIdsFor } from "./groups.ts";
import { generateOccurrences } from "./recurrence.ts";
import { addDays, nextSprintStart, today, weekStart } from "./time.ts";

export interface EnsureWeekResult {
  sprint: Sprint;
  started: boolean;
  rolledOver: boolean;
}

export interface EnsureGroupWeekResult extends EnsureWeekResult {
  groupId: number;
}

export const STEPS: PlanningStep[] = ["retro", "grooming", "estimation", "start"];

export class PlanningError extends Error {}

function sprintGroupId(db: DB, sprintId: number): number | undefined {
  const r = db.prepare("SELECT group_id FROM sprints WHERE id = ?").get(sprintId) as { group_id: number | null } | undefined;
  return r?.group_id ?? undefined;
}

/**
 * SQL boolean: task group `col` matches the group of sprint `sprintRef`.
 * Legacy rows with NULL group on either side stay compatible.
 */
function matchesSprintGroup(col: string, sprintRef: number | string): string {
  const ref = typeof sprintRef === "number" ? String(Number(sprintRef)) : sprintRef;
  return "(" + col + " IS NULL OR EXISTS (SELECT 1 FROM sprints scope_sprint WHERE scope_sprint.id = " + ref +
    " AND (scope_sprint.group_id IS NULL OR scope_sprint.group_id = " + col + ")))";
}

/** Strictly lists sprints belonging to a single workspace (group_id = groupId), ordered chronologically. */
function getGroupSprintsByStatus(db: DB, status: "active" | "planned", groupId: number): Sprint[] {
  const rows = db
    .prepare("SELECT * FROM sprints WHERE status = ? AND group_id = ? ORDER BY start_date ASC, id ASC")
    .all(status, groupId) as Record<string, any>[];
  return rows.map((r) => mapSprint(db, r));
}

/** Snapshots done SP, marks unfinished recurring occurrences as missed, and closes an active sprint. */
function closeActiveSprint(db: DB, active: Sprint, now: string): void {
  const own = matchesSprintGroup("tasks.group_id", "tasks.sprint_id");
  const done = doneSpByUser(db, active.id);
  for (const m of active.members) {
    db.prepare("UPDATE sprint_members SET done_sp_snapshot = ? WHERE sprint_id = ? AND user_id = ?").run(
      done.get(m.userId) ?? 0,
      active.id,
      m.userId,
    );
  }
  db.prepare(
    `UPDATE calendar_items SET status = 'missed', updated_at = ?
     WHERE status = 'planned' AND id IN (SELECT b.item_id FROM task_blocks b WHERE b.task_id IN (
       SELECT id FROM tasks WHERE sprint_id = ? AND recurring_rule_id IS NOT NULL AND status != 'done' AND cancelled_at IS NULL
         AND ${own}))`,
  ).run(now, active.id);
  db.prepare(
    `UPDATE tasks SET missed_at = ?
     WHERE sprint_id = ? AND recurring_rule_id IS NOT NULL AND status != 'done' AND cancelled_at IS NULL AND missed_at IS NULL
       AND ${own}`,
  ).run(now, active.id);
  db.prepare("UPDATE sprints SET status = 'closed', closed_at = ? WHERE id = ?").run(now, active.id);
}

/** Carries unfinished non-recurring tasks and future-dated open recurring occurrences from `fromActive` to `targetId`. */
function carryOpenTasks(db: DB, fromActive: Sprint, targetId: number, targetStartDate: string, now: string): void {
  const from = matchesSprintGroup("tasks.group_id", "tasks.sprint_id");
  const to = matchesSprintGroup("tasks.group_id", "?");
  db.prepare(
    `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = ?, unplanned_at = NULL, updated_at = ?
     WHERE sprint_id = ? AND status != 'done' AND cancelled_at IS NULL AND recurring_rule_id IS NULL
       AND ${from} AND ${to}`,
  ).run(targetId, fromActive.id, now, fromActive.id, targetId);
  db.prepare(
    `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = ?, unplanned_at = NULL, updated_at = ?
     WHERE sprint_id = ? AND status != 'done' AND cancelled_at IS NULL AND recurring_rule_id IS NOT NULL AND occurrence_date >= ?
       AND ${from} AND ${to}`,
  ).run(targetId, fromActive.id, now, fromActive.id, targetStartDate, targetId);
}

/** Closes an overdue active sprint into an existing target sprint, carrying open tasks first. */
function closeOverdueInto(db: DB, oldActive: Sprint, target: Sprint): void {
  const now = nowIso();
  carryOpenTasks(db, oldActive, target.id, target.startDate, now);
  closeActiveSprint(db, oldActive, now);
}

/**
 * Activates a due planned sprint on automatic rollover (whether scheduled or still open in planning).
 * Preserves user grooming choices: tasks moved to backlog stay in backlog, carried tasks finished before
 * Monday settle back to the closing week, and open tasks added to the closing week after grooming carry over.
 */
function activatePlannedOnRollover(db: DB, groupId: number, active: Sprint | null, planned: Sprint): Sprint {
  const now = nowIso();
  if (!planned.groomedAt) {
    if (active) carryOpenTasks(db, active, planned.id, planned.startDate, now);
    generateOccurrences(db, planned.id);
    db.prepare("UPDATE sprints SET groomed_at = ? WHERE id = ?").run(now, planned.id);
  } else if (active) {
    const own = matchesSprintGroup("tasks.group_id", "tasks.sprint_id");
    // Carried tasks finished before Monday 00:00 settle back to the closing week.
    db.prepare(
      `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = NULL, updated_at = ?
       WHERE sprint_id = ? AND carried_from_sprint_id = ? AND status = 'done' AND recurring_rule_id IS NULL
         AND ${own} AND ${matchesSprintGroup("tasks.group_id", "?")}`,
    ).run(active.id, now, planned.id, active.id, active.id);
    // Open non-recurring tasks added to the closing week after grooming carry over too.
    carryOpenTasks(db, active, planned.id, planned.startDate, now);
  }
  if (active) closeActiveSprint(db, active, now);
  for (const u of listUsers(db, groupId)) {
    const prev = active?.members.find((m) => m.userId === u.id)?.targetSp ?? 0;
    db.prepare("INSERT OR IGNORE INTO sprint_members (sprint_id, user_id, target_sp) VALUES (?, ?, ?)").run(planned.id, u.id, prev);
  }
  db.prepare("UPDATE sprints SET status = 'active', planning_step = NULL, scheduled_at = NULL WHERE id = ?").run(planned.id);
  return getSprint(db, planned.id)!;
}

/** Creates and activates a new calendar week for `groupId`, closing `prevActive` if present. */
function createAndActivateWeek(
  db: DB,
  groupId: number,
  prevActive: Sprint | null,
  startDate: string,
  endDate: string,
): Sprint {
  const now = nowIso();
  const max = db.prepare("SELECT coalesce(max(number), 0) AS n FROM sprints WHERE group_id = ?").get(groupId) as { n: number };
  // Insert as 'planned' temporarily inside the transaction so generateOccurrences leaves unplanned_at = NULL.
  const res = db
    .prepare(
      `INSERT INTO sprints (number, start_date, end_date, status, planning_step, group_id)
       VALUES (?, ?, ?, 'planned', NULL, ?)`,
    )
    .run(max.n + 1, startDate, endDate, groupId);
  const newId = Number(res.lastInsertRowid);
  const targetSource =
    prevActive ??
    (() => {
      const last = db
        .prepare("SELECT * FROM sprints WHERE group_id = ? AND id != ? ORDER BY end_date DESC, id DESC LIMIT 1")
        .get(groupId, newId) as Record<string, any> | undefined;
      return last ? mapSprint(db, last) : null;
    })();
  for (const u of listUsers(db, groupId)) {
    const prev = targetSource?.members.find((m) => m.userId === u.id)?.targetSp ?? 0;
    db.prepare("INSERT INTO sprint_members (sprint_id, user_id, target_sp) VALUES (?, ?, ?)").run(newId, u.id, prev);
  }
  if (prevActive) {
    carryOpenTasks(db, prevActive, newId, startDate, now);
    closeActiveSprint(db, prevActive, now);
  }
  generateOccurrences(db, newId);
  db.prepare("UPDATE sprints SET status = 'active' WHERE id = ?").run(newId);
  return getSprint(db, newId)!;
}

/**
 * Reopens an existing sprint whose start_date matches today's calendar week instead of pushing
 * the active week forward. Preserves its id, goal, retro items, and tasks; extends only end_date
 * to currentEnd when end_date < todayDate so it does not immediately roll over again.
 */
function reopenWeek(
  db: DB,
  groupId: number,
  prevActive: Sprint | null,
  existing: Sprint,
  todayDate: string,
  currentEnd: string,
): Sprint {
  const now = nowIso();
  if (existing.endDate < todayDate) {
    db.prepare("UPDATE sprints SET end_date = ? WHERE id = ?").run(currentEnd, existing.id);
  }
  const targetSource =
    prevActive ??
    (() => {
      const last = db
        .prepare("SELECT * FROM sprints WHERE group_id = ? AND id != ? ORDER BY end_date DESC, id DESC LIMIT 1")
        .get(groupId, existing.id) as Record<string, any> | undefined;
      return last ? mapSprint(db, last) : null;
    })();
  for (const u of listUsers(db, groupId)) {
    const prev = targetSource?.members.find((m) => m.userId === u.id)?.targetSp ?? 0;
    db.prepare("INSERT OR IGNORE INTO sprint_members (sprint_id, user_id, target_sp) VALUES (?, ?, ?)").run(
      existing.id,
      u.id,
      prev,
    );
  }
  db.prepare("UPDATE sprint_members SET done_sp_snapshot = NULL WHERE sprint_id = ?").run(existing.id);
  if (prevActive) {
    carryOpenTasks(db, prevActive, existing.id, existing.startDate, now);
    closeActiveSprint(db, prevActive, now);
  }
  // Generate missing occurrences before activating so new occurrences on a closed sprint keep unplanned_at = NULL.
  generateOccurrences(db, existing.id);
  db.prepare("UPDATE sprints SET status = 'active', closed_at = NULL, planning_step = NULL, scheduled_at = NULL WHERE id = ?").run(
    existing.id,
  );
  return getSprint(db, existing.id)!;
}

/**
 * Single place that defines offline catch-up across skipped weeks.
 * Existing intermediate planned sprints are processed in chronological order.
 * Current policy (final product decision still pending): do not create empty "ghost" sprint rows
 * for fully skipped weeks. "Skipped week transitions completed" means closing expired weeks and
 * carrying open work to the current week, which the caller does next.
 * To materialize intermediate weeks instead, change this function to create, carry through and
 * close each missing week before the current week, interleaved chronologically with planned sprints.
 */
function transitionDueWeeks(db: DB, groupId: number, initialActive: Sprint | null, todayDate: string) {
  let active = initialActive;
  let closedAny = false;
  let activatedPlanned = false;
  const duePlanned = getGroupSprintsByStatus(db, "planned", groupId).filter((p) => p.startDate <= todayDate);
  for (const planned of duePlanned) {
    const freshPlanned = getSprint(db, planned.id)!;
    const freshActive = active ? getSprint(db, active.id)! : null;
    active = activatePlannedOnRollover(db, groupId, freshActive, freshPlanned);
    if (freshActive) closedAny = true;
    activatedPlanned = true;
  }
  return { active, closedAny, activatedPlanned };
}

/**
 * Ensures `groupId` has an active sprint for the current calendar week (Monday..Sunday in APP_TIMEZONE).
 * Idempotent: returns { started: false, rolledOver: false } when a current/non-overdue active sprint already exists.
 *
 * Offline catch-up across skipped weeks closes expired active sprints and transitions any existing
 * intermediate planned sprints in chronological order, carries open work forward, and opens the
 * current calendar week directly. Empty "ghost" sprint rows are intentionally NOT inserted for
 * fully skipped weeks that had no sprint row.
 */
export function ensureCurrentWeek(db: DB, groupId: number, todayDate = today()): EnsureWeekResult {
  return tx(db, () => {
    const currentStart = weekStart(todayDate);
    const currentEnd = addDays(currentStart, 6);

    const actives = getGroupSprintsByStatus(db, "active", groupId);
    const currentActive = actives.find((s) => s.endDate >= todayDate) ?? null;
    const overdueActives = actives.filter((s) => s.endDate < todayDate);

    if (currentActive && overdueActives.length === 0) {
      return { sprint: currentActive, started: false, rolledOver: false };
    }

    let closedAny = false;

    if (currentActive && overdueActives.length > 0) {
      for (const old of overdueActives) {
        closeOverdueInto(db, old, currentActive);
        closedAny = true;
      }
      return { sprint: getSprint(db, currentActive.id)!, started: false, rolledOver: closedAny };
    }

    let active: Sprint | null = null;
    if (overdueActives.length > 0) {
      for (let i = 0; i < overdueActives.length - 1; i++) {
        closeOverdueInto(db, overdueActives[i], overdueActives[i + 1]);
        closedAny = true;
      }
      active = getSprint(db, overdueActives[overdueActives.length - 1].id)!;
    }

    const transition = transitionDueWeeks(db, groupId, active, todayDate);
    active = transition.active;
    closedAny ||= transition.closedAny;
    const activatedPlanned = transition.activatedPlanned;

    if (active && active.endDate >= todayDate) {
      return { sprint: active, started: true, rolledOver: closedAny || activatedPlanned };
    }

    const freshActive = active ? getSprint(db, active.id)! : null;
    // If a sprint already exists for today's week (e.g. a closed sprint), reopen it instead of pushing to next week.
    // Deterministic ordering handles any legacy duplicate rows for the same (group_id, start_date).
    const existingRow = db
      .prepare(
        `SELECT * FROM sprints WHERE group_id = ? AND start_date = ?
         ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END, end_date DESC, id DESC
         LIMIT 1`,
      )
      .get(groupId, currentStart) as Record<string, any> | undefined;

    if (existingRow) {
      const existing = mapSprint(db, existingRow);
      const prevActive = freshActive && freshActive.id !== existing.id ? freshActive : null;
      const reopened = reopenWeek(db, groupId, prevActive, existing, todayDate, currentEnd);
      if (prevActive) closedAny = true;
      return { sprint: reopened, started: true, rolledOver: closedAny || activatedPlanned };
    }

    const created = createAndActivateWeek(db, groupId, freshActive, currentStart, currentEnd);
    if (freshActive) closedAny = true;
    return { sprint: created, started: true, rolledOver: closedAny || activatedPlanned };
  });
}

/** Ensures the current calendar week is active for every active workspace (ordered by group id). */
export function ensureAllWeeks(db: DB, todayDate = today()): EnsureGroupWeekResult[] {
  const groups = db
    .prepare(
      `SELECT g.id FROM groups g
       WHERE EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id)
          OR EXISTS (SELECT 1 FROM sprints s WHERE s.group_id = g.id)
       ORDER BY g.id`,
    )
    .all() as { id: number }[];
  return groups.map((g) => ({
    groupId: g.id,
    ...ensureCurrentWeek(db, g.id, todayDate),
  }));
}

/** Starts a planning session, or returns the open one. A scheduled plan opens again for editing (start step). */
export function startPlanning(db: DB, todayDate = today(), groupId?: number): Sprint {
  if (groupId != null) ensureCurrentWeek(db, groupId, todayDate);
  const open = getSprintByStatus(db, "planned", groupId);
  if (open && !open.planningStep) {
    db.prepare("UPDATE sprints SET planning_step = 'start', scheduled_at = NULL WHERE id = ?").run(open.id);
    return getSprint(db, open.id)!;
  }
  if (open) return open;
  const active = getSprintByStatus(db, "active", groupId);
  return tx(db, () => {
    const start = nextSprintStart(active?.endDate ?? null, todayDate);
    const max = groupId
      ? (db.prepare("SELECT coalesce(max(number), 0) AS n FROM sprints WHERE group_id = ?").get(groupId) as { n: number })
      : (db.prepare("SELECT coalesce(max(number), 0) AS n FROM sprints").get() as { n: number });
    const res = db
      .prepare(
        `INSERT INTO sprints (number, start_date, end_date, status, planning_step, group_id)
         VALUES (?, ?, ?, 'planned', ?, ?)`,
      )
      .run(max.n + 1, start, addDays(start, 6), active ? "retro" : "grooming", groupId ?? null);
    const id = Number(res.lastInsertRowid);
    for (const u of listUsers(db, groupId)) {
      const prev = active?.members.find((m) => m.userId === u.id)?.targetSp ?? 0;
      db.prepare("INSERT INTO sprint_members (sprint_id, user_id, target_sp) VALUES (?, ?, ?)").run(id, u.id, prev);
    }
    if (!active) enterGrooming(db, id, groupId);
    return getSprint(db, id)!;
  });
}

/**
 * First entry into grooming: carry unfinished non-recurring tasks of the active sprint
 * and generate recurring occurrences for the new week.
 */
export function enterGrooming(db: DB, plannedId: number, groupId?: number): void {
  const planned = getSprint(db, plannedId);
  if (!planned || planned.groomedAt) return;
  const gid = groupId ?? sprintGroupId(db, plannedId);
  const active = getSprintByStatus(db, "active", gid);
  tx(db, () => {
    if (active) {
      const from = matchesSprintGroup("tasks.group_id", "tasks.sprint_id");
      const to = matchesSprintGroup("tasks.group_id", "?");
      db.prepare(
        `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = ?, unplanned_at = NULL, updated_at = ?
         WHERE sprint_id = ? AND status != 'done' AND cancelled_at IS NULL AND recurring_rule_id IS NULL
           AND ${from} AND ${to}`,
      ).run(plannedId, active.id, nowIso(), active.id, plannedId);
      // Open recurring occurrences dated in the new week belong to the new sprint.
      // carried_from_sprint_id lets cancelPlanning move them back; they do not count as carry-over.
      db.prepare(
        `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = ?, unplanned_at = NULL, updated_at = ?
         WHERE sprint_id = ? AND status != 'done' AND cancelled_at IS NULL AND recurring_rule_id IS NOT NULL AND occurrence_date >= ?
           AND ${from} AND ${to}`,
      ).run(plannedId, active.id, nowIso(), active.id, planned.startDate, plannedId);
    }
    generateOccurrences(db, plannedId);
    db.prepare("UPDATE sprints SET groomed_at = ? WHERE id = ?").run(nowIso(), plannedId);
  });
}

export function setStep(db: DB, step: PlanningStep, groupId?: number): Sprint {
  const planned = getSprintByStatus(db, "planned", groupId);
  if (!planned) throw new PlanningError("no planning session");
  if (!STEPS.includes(step)) throw new PlanningError("bad step");
  tx(db, () => {
    if (step !== "retro") enterGrooming(db, planned.id, groupId);
    db.prepare("UPDATE sprints SET planning_step = ? WHERE id = ?").run(step, planned.id);
  });
  return getSprint(db, planned.id)!;
}

/** Cancels planning and puts tasks back where they came from. */
export function cancelPlanning(db: DB, groupId?: number): void {
  const planned = getSprintByStatus(db, "planned", groupId);
  if (!planned) return;
  const active = getSprintByStatus(db, "active", groupId);
  tx(db, () => {
    const own = matchesSprintGroup("tasks.group_id", "tasks.sprint_id");
    if (active) {
      db.prepare(
        `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = NULL, updated_at = ?
         WHERE sprint_id = ? AND carried_from_sprint_id = ? AND ${own}`,
      ).run(active.id, nowIso(), planned.id, active.id);
    }
    db.prepare(
      `DELETE FROM tasks WHERE sprint_id = ? AND recurring_rule_id IS NOT NULL AND status = 'todo' AND ${own}`,
    ).run(planned.id);
    db.prepare(
      `UPDATE tasks SET sprint_id = NULL,
         backlog_rank = (SELECT coalesce(max(backlog_rank), 0) + 1 FROM tasks WHERE sprint_id IS NULL), updated_at = ?
       WHERE sprint_id = ? AND ${own}`,
    ).run(nowIso(), planned.id);
    // The planned sprint is deleted below. Foreign tasks cannot keep a reference to it (strict FK),
    // so detach only those references: restore their own source sprint or put them in their backlog.
    db.prepare(
      `UPDATE tasks SET sprint_id = CASE
         WHEN carried_from_sprint_id IS NOT NULL AND carried_from_sprint_id != ?
           AND EXISTS (SELECT 1 FROM sprints src WHERE src.id = tasks.carried_from_sprint_id
                       AND (src.group_id IS NULL OR src.group_id = tasks.group_id))
           THEN carried_from_sprint_id
         ELSE NULL
       END
       WHERE sprint_id = ?`,
    ).run(planned.id, planned.id);
    db.prepare("UPDATE tasks SET carried_from_sprint_id = NULL WHERE carried_from_sprint_id = ?").run(planned.id);
    db.prepare("DELETE FROM retro_items WHERE sprint_id = ?").run(planned.id);
    db.prepare("DELETE FROM sprints WHERE id = ?").run(planned.id);
  });
}

/** Done SP per person: tasks of the sprint plus events and habit logs in its dates (openwiki/data-model.md "SP rules"). */
export function doneSpByUser(db: DB, sprintId: number): Map<number, number> {
  const rows = db
    .prepare(
      `SELECT a.user_id, sum(t.points) AS sp FROM tasks t JOIN task_assignees a ON a.task_id = t.id
       WHERE t.sprint_id = ? AND ${matchesSprintGroup("t.group_id", "?")} AND t.status = 'done' GROUP BY a.user_id`,
    )
    .all(sprintId, sprintId) as { user_id: number; sp: number | null }[];
  const done = new Map(rows.map((r) => [r.user_id, r.sp ?? 0]));
  const s = db.prepare("SELECT start_date, end_date, group_id FROM sprints WHERE id = ?").get(sprintId) as { start_date: string; end_date: string; group_id: number | null };
  for (const r of itemSpByUser(db, s.start_date, s.end_date, s.group_id ?? undefined)) done.set(r.user_id, (done.get(r.user_id) ?? 0) + r.done);
  return done;
}

/**
 * SP of events and good-habit logs that start in [from, to], per person and source. An event counts for each attendee;
 * a good-habit log for its person. Bad-habit logs are excluded from real planned/done SP.
 */
export function itemSpByUser(
  db: DB,
  from: string,
  to: string,
  groupId?: number,
): { user_id: number; source: "event" | "habit"; planned: number; done: number }[] {
  const sums = `sum(CASE WHEN i.status != 'missed' THEN i.sp ELSE 0 END) AS planned, sum(CASE WHEN i.status = 'done' THEN i.sp ELSE 0 END) AS done`;
  const evFilter = groupId ? ` AND (i.group_id = ${Number(groupId)} OR i.group_id IS NULL)` : "";
  const habitGids = groupId ? visibleGroupIdsFor(db, groupId, "sync_habits") : null;
  const habitFilter = habitGids ? ` AND (h.group_id IN (${habitGids.join(",")}) OR h.group_id IS NULL)` : "";
  return db
    .prepare(
      `SELECT a.user_id, 'event' AS source, ${sums}
       FROM v_calendar_events i JOIN calendar_event_attendees a ON a.event_id = i.id
       WHERE i.sp IS NOT NULL AND i.date >= ? AND i.date <= ?${evFilter} GROUP BY a.user_id
       UNION ALL
       SELECT i.user_id, 'habit' AS source, ${sums}
       FROM v_habit_logs i JOIN bad_habits h ON h.id = i.habit_id
       WHERE h.kind = 'good' AND i.sp IS NOT NULL AND i.date >= ? AND i.date <= ?${habitFilter} GROUP BY i.user_id`,
    )
    .all(from, to, from, to) as { user_id: number; source: "event" | "habit"; planned: number; done: number }[];
}

/** Opportunity-cost SP of bad-habit logs per person in [from, to]. */
function badHabitSpByUser(db: DB, from: string, to: string, groupId?: number): Map<number, number> {
  const habitGids = groupId ? visibleGroupIdsFor(db, groupId, "sync_habits") : null;
  const habitFilter = habitGids ? ` AND (h.group_id IN (${habitGids.join(",")}) OR h.group_id IS NULL)` : "";
  const rows = db
    .prepare(
      `SELECT i.user_id, coalesce(sum(i.sp), 0) AS sp
       FROM v_habit_logs i JOIN bad_habits h ON h.id = i.habit_id
       WHERE h.kind = 'bad' AND i.sp IS NOT NULL AND i.status = 'done' AND i.date >= ? AND i.date <= ?${habitFilter}
       GROUP BY i.user_id`,
    )
    .all(from, to) as { user_id: number; sp: number }[];
  return new Map(rows.map((r) => [r.user_id, r.sp]));
}

/** Sprint-wide SP of events, good-habit logs, and bad-habit lost SP (an event counts once). With userId: only that person's items. */
function itemSpTotals(
  db: DB,
  from: string,
  to: string,
  userId: number | null | undefined,
  groupId?: number,
): Pick<SpSplit, "event" | "habit"> & { badHabitSp: number } {
  const sums = `coalesce(sum(CASE WHEN i.status != 'missed' THEN i.sp ELSE 0 END), 0) AS planned,
    coalesce(sum(CASE WHEN i.status = 'done' THEN i.sp ELSE 0 END), 0) AS done`;
  const u = userId ? Number(userId) : null;
  const evFilter = groupId ? ` AND (i.group_id = ${Number(groupId)} OR i.group_id IS NULL)` : "";
  const habitGids = groupId ? visibleGroupIdsFor(db, groupId, "sync_habits") : null;
  const habitFilter = habitGids ? ` AND (h.group_id IN (${habitGids.join(",")}) OR h.group_id IS NULL)` : "";
  const event = db
    .prepare(
      `SELECT ${sums} FROM v_calendar_events i WHERE i.sp IS NOT NULL AND i.date >= ? AND i.date <= ?${evFilter}${
        u ? ` AND EXISTS (SELECT 1 FROM calendar_event_attendees a WHERE a.event_id = i.id AND a.user_id = ${u})` : ""
      }`,
    )
    .get(from, to) as { planned: number; done: number };
  const habit = db
    .prepare(
      `SELECT ${sums} FROM v_habit_logs i JOIN bad_habits h ON h.id = i.habit_id
       WHERE h.kind = 'good' AND i.sp IS NOT NULL AND i.date >= ? AND i.date <= ?${habitFilter}${u ? ` AND i.user_id = ${u}` : ""}`,
    )
    .get(from, to) as { planned: number; done: number };
  const bad = db
    .prepare(
      `SELECT coalesce(sum(i.sp), 0) AS sp FROM v_habit_logs i JOIN bad_habits h ON h.id = i.habit_id
       WHERE h.kind = 'bad' AND i.sp IS NOT NULL AND i.status = 'done' AND i.date >= ? AND i.date <= ?${habitFilter}${u ? ` AND i.user_id = ${u}` : ""}`,
    )
    .get(from, to) as { sp: number };
  return { event: { ...event }, habit: { ...habit }, badHabitSp: bad.sp };
}

/**
 * Ends the wizard without starting: the planned sprint starts by itself at 00:00 of its start date
 * (scheduler, openwiki/sprint-flow.md). Until then the active sprint keeps running.
 */
export function schedulePlanning(db: DB, todayDate = today(), groupId?: number): Sprint {
  const planned = getSprintByStatus(db, "planned", groupId);
  if (!planned) throw new PlanningError("no planning session");
  if (planned.startDate <= todayDate) throw new PlanningError("the sprint week has started: start it now");
  tx(db, () => {
    enterGrooming(db, planned.id, groupId);
    db.prepare("UPDATE sprints SET planning_step = NULL, scheduled_at = ? WHERE id = ?").run(nowIso(), planned.id);
  });
  return getSprint(db, planned.id)!;
}

/** The scheduled sprint whose start date has come, or null. */
export function dueScheduledSprint(db: DB, todayDate = today(), groupId?: number): Sprint | null {
  const planned = getSprintByStatus(db, "planned", groupId);
  return planned && planned.scheduledAt && !planned.planningStep && planned.startDate <= todayDate ? planned : null;
}

/**
 * A non-recurring task of the planned sprint that is finished before that sprint starts is work of
 * the running week: it moves to the active sprint (and so leaves the grooming lists). Returns true when moved.
 */
export function settleDoneTask(db: DB, taskId: number): boolean {
  const row = db.prepare("SELECT group_id FROM tasks WHERE id = ?").get(taskId) as { group_id: number | null } | undefined;
  const gid = row?.group_id ?? undefined;
  const planned = getSprintByStatus(db, "planned", gid);
  const active = getSprintByStatus(db, "active", gid);
  if (!planned || !active) return false;
  return (
    db
      .prepare(
        `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = NULL, unplanned_at = NULL
         WHERE id = ? AND sprint_id = ? AND status = 'done' AND recurring_rule_id IS NULL`,
      )
      .run(active.id, taskId, planned.id).changes > 0
  );
}

/** Closes the active sprint and activates the planned one. */
export function finishPlanning(db: DB, groupId?: number): Sprint {
  const planned = getSprintByStatus(db, "planned", groupId);
  if (!planned) throw new PlanningError("no planning session");
  const gid = groupId ?? sprintGroupId(db, planned.id);
  const active = getSprintByStatus(db, "active", gid);
  tx(db, () => {
    enterGrooming(db, planned.id, gid);
    if (active) {
      const own = matchesSprintGroup("tasks.group_id", "tasks.sprint_id");
      // Carried tasks finished before the start belong to the old sprint (planned early, done in the old week).
      db.prepare(
        `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = NULL, updated_at = ?
         WHERE sprint_id = ? AND carried_from_sprint_id = ? AND status = 'done' AND recurring_rule_id IS NULL
           AND ${own} AND ${matchesSprintGroup("tasks.group_id", "?")}`,
      ).run(active.id, nowIso(), planned.id, active.id, active.id);
      // A scheduled plan: open tasks added to the old sprint after grooming carry over too.
      if (planned.scheduledAt)
        db.prepare(
          `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = ?, unplanned_at = NULL, updated_at = ?
           WHERE sprint_id = ? AND status != 'done' AND cancelled_at IS NULL AND recurring_rule_id IS NULL
             AND ${own} AND ${matchesSprintGroup("tasks.group_id", "?")}`,
        ).run(planned.id, active.id, nowIso(), active.id, planned.id);
      const done = doneSpByUser(db, active.id);
      for (const m of active.members)
        db.prepare("UPDATE sprint_members SET done_sp_snapshot = ? WHERE sprint_id = ? AND user_id = ?").run(
          done.get(m.userId) ?? 0,
          active.id,
          m.userId,
        );
      // Recurring occurrences that were not done count as missed (openwiki/calendar.md).
      const now = nowIso();
      db.prepare(
        `UPDATE calendar_items SET status = 'missed', updated_at = ?
         WHERE status = 'planned' AND id IN (SELECT b.item_id FROM task_blocks b WHERE b.task_id IN (
           SELECT id FROM tasks WHERE sprint_id = ? AND recurring_rule_id IS NOT NULL AND status != 'done' AND cancelled_at IS NULL
             AND ${own}))`,
      ).run(now, active.id);
      db.prepare(
        `UPDATE tasks SET missed_at = ?
         WHERE sprint_id = ? AND recurring_rule_id IS NOT NULL AND status != 'done' AND cancelled_at IS NULL AND missed_at IS NULL
           AND ${own}`,
      ).run(now, active.id);
      // Tasks created after grooming and still open go back to the backlog.
      db.prepare(
        `UPDATE tasks SET sprint_id = NULL,
           backlog_rank = (SELECT coalesce(max(backlog_rank), 0) + 1 FROM tasks WHERE sprint_id IS NULL), updated_at = ?
         WHERE sprint_id = ? AND status != 'done' AND cancelled_at IS NULL AND recurring_rule_id IS NULL AND ${own}`,
      ).run(nowIso(), active.id);
      db.prepare("UPDATE sprints SET status = 'closed', closed_at = ? WHERE id = ?").run(nowIso(), active.id);
    }
    db.prepare("UPDATE sprints SET status = 'active', planning_step = NULL, scheduled_at = NULL WHERE id = ?").run(planned.id);
  });
  return getSprint(db, planned.id)!;
}

/** Sets SP for all occurrences of a rule in a sprint and stores it as the rule default. */
export function setRecurringSp(db: DB, sprintId: number, ruleId: number, sp: number | null): number[] {
  return tx(db, () => {
    const rows = db
      .prepare("SELECT id FROM tasks WHERE sprint_id = ? AND recurring_rule_id = ?")
      .all(sprintId, ruleId) as { id: number }[];
    db.prepare("UPDATE tasks SET points = ?, updated_at = ? WHERE sprint_id = ? AND recurring_rule_id = ?").run(
      sp,
      nowIso(),
      sprintId,
      ruleId,
    );
    db.prepare("UPDATE recurring_rules SET default_sp = ? WHERE id = ?").run(sp, ruleId);
    return rows.map((r) => r.id);
  });
}

/** SQL condition: the task (id column `col`) has this person as an assignee. Empty without a person. */
export function assignedTo(col: string, userId: number | null | undefined): string {
  return userId ? ` AND EXISTS (SELECT 1 FROM task_assignees x WHERE x.task_id = ${col} AND x.user_id = ${Number(userId)})` : "";
}

/** Sprint numbers. With userId: only that person's tasks (a shared task counts for each of its people). */
export function sprintStats(db: DB, sprint: Sprint, userId?: number | null): SprintStats {
  const tasks = db
    .prepare(
      `SELECT id, points AS sp, status, carried_from_sprint_id, recurring_rule_id, unplanned_at FROM tasks
       WHERE sprint_id = ? AND ${matchesSprintGroup("group_id", "?")} AND cancelled_at IS NULL${assignedTo("tasks.id", userId)}`,
    )
    .all(sprint.id, sprint.id) as {
    id: number;
    sp: number | null;
    status: string;
    carried_from_sprint_id: number | null;
    recurring_rule_id: number | null;
    unplanned_at: string | null;
  }[];
  const per = db
    .prepare(
      `SELECT a.user_id,
         sum(coalesce(t.points, 0)) AS planned,
         sum(CASE WHEN t.status = 'done' THEN coalesce(t.points, 0) ELSE 0 END) AS done
       FROM tasks t JOIN task_assignees a ON a.task_id = t.id
       WHERE t.sprint_id = ? AND ${matchesSprintGroup("t.group_id", "?")} AND t.cancelled_at IS NULL GROUP BY a.user_id`,
    )
    .all(sprint.id, sprint.id) as { user_id: number; planned: number; done: number }[];
  const gid = sprintGroupId(db, sprint.id);
  const perMap = new Map(per.map((p) => [p.user_id, p]));
  const items = itemSpByUser(db, sprint.startDate, sprint.endDate, gid);
  const badByUser = badHabitSpByUser(db, sprint.startDate, sprint.endDate, gid);
  const itemOf = (uid: number, source: "event" | "habit") => {
    const r = items.find((x) => x.user_id === uid && x.source === source);
    return { planned: r?.planned ?? 0, done: r?.done ?? 0 };
  };
  const unplanned = tasks.filter((t) => t.unplanned_at !== null);
  const taskSplit = {
    planned: tasks.reduce((s, t) => s + (t.sp ?? 0), 0),
    done: tasks.filter((t) => t.status === "done").reduce((s, t) => s + (t.sp ?? 0), 0),
  };
  const totals = itemSpTotals(db, sprint.startDate, sprint.endDate, userId, gid);
  const bySource: SpSplit = { task: taskSplit, event: totals.event, habit: totals.habit };
  const sum = (x: SpSplit, k: "planned" | "done") => x.task[k] + x.event[k] + x.habit[k];
  return {
    sprint,
    totalPlannedSp: sum(bySource, "planned"),
    totalDoneSp: sum(bySource, "done"),
    badHabitSp: totals.badHabitSp,
    perUser: sprint.members.filter((m) => !userId || m.userId === userId).map((m) => {
      const split: SpSplit = {
        task: { planned: perMap.get(m.userId)?.planned ?? 0, done: perMap.get(m.userId)?.done ?? 0 },
        event: itemOf(m.userId, "event"),
        habit: itemOf(m.userId, "habit"),
      };
      return {
        userId: m.userId,
        plannedSp: sum(split, "planned"),
        // A closed sprint keeps the done SP it had at close.
        doneSp: m.doneSpSnapshot ?? sum(split, "done"),
        badHabitSp: badByUser.get(m.userId) ?? 0,
        targetSp: m.targetSp,
        bySource: split,
      };
    }),
    bySource,
    taskCount: tasks.length,
    doneCount: tasks.filter((t) => t.status === "done").length,
    carriedInCount: tasks.filter((t) => t.carried_from_sprint_id !== null && t.recurring_rule_id === null).length,
    unplannedCount: unplanned.length,
    unplannedSp: unplanned.reduce((s, t) => s + (t.sp ?? 0), 0),
    unplannedDoneSp: unplanned.filter((t) => t.status === "done").reduce((s, t) => s + (t.sp ?? 0), 0),
  };
}
