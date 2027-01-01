// Sprint lifecycle and the planning wizard. See openwiki/sprint-flow.md.
import type { PlanningStep, SpSplit, Sprint, SprintStats, SprintStatus, WeekSummary } from "../../../shared/types.ts";
import type { DB } from "../db/db.ts";
import { nowIso, tx } from "../db/db.ts";
import { getSprint, getSprintByStatus, listUsers, mapSprint } from "../db/repo.ts";
import { visibleGroupIdsFor } from "./groups.ts";
import { generateOccurrences } from "./recurrence.ts";
import { addDays, daysBetween, nextSprintStart, today, weekStart } from "./time.ts";

export interface EnsureWeekResult {
  sprint: Sprint;
  started: boolean;
  rolledOver: boolean;
}

export interface EnsureGroupWeekResult extends EnsureWeekResult {
  groupId: number;
}

export const STEPS: PlanningStep[] = ["retro", "grooming", "estimation", "start"];

const MAX_INTERMEDIATE_WEEKS = 104;

export class PlanningError extends Error {}
export class PastWeekError extends Error {}

/**
 * Finds the planning target sprint for `groupId` without letting far-future planned weeks
 * hijack the active planning session or next-week target.
 * 1. Prefer a planned sprint with an open wizard (`planning_step IS NOT NULL`) or saved schedule (`scheduled_at IS NOT NULL`).
 * 2. Otherwise, return the planned sprint whose `start_date` is the week right after the active week.
 * Keeps strict 3-way workspace scoping from #332: number = exact group_id, null = group_id IS NULL, undefined = unscoped.
 */
export function getPlanningSprint(db: DB, groupId?: number | null, todayDate = today()): Sprint | null {
  const scopeSql =
    groupId === undefined ? "" : groupId === null ? " AND group_id IS NULL" : " AND group_id = ?";
  const params = typeof groupId === "number" ? [groupId] : [];

  const sessionRow = db
    .prepare(
      `SELECT * FROM sprints
       WHERE status = 'planned'${scopeSql} AND (planning_step IS NOT NULL OR scheduled_at IS NOT NULL)
       ORDER BY CASE WHEN planning_step IS NOT NULL THEN 0 ELSE 1 END, id DESC
       LIMIT 1`,
    )
    .get(...params) as Record<string, any> | undefined;
  if (sessionRow) return mapSprint(db, sessionRow);

  const active = getSprintByStatus(db, "active", groupId);
  const nextStart = nextSprintStart(active?.endDate ?? null, todayDate);
  const nextRow = db
    .prepare(
      `SELECT * FROM sprints
       WHERE status = 'planned'${scopeSql} AND start_date = ?
       ORDER BY id DESC
       LIMIT 1`,
    )
    .get(...params, nextStart) as Record<string, any> | undefined;
  return nextRow ? mapSprint(db, nextRow) : null;
}

/** Lists all active and planned sprint IDs belonging to a workspace (for loading future week tasks). */
export function listOpenSprintIds(db: DB, groupId: number): number[] {
  return (
    db
      .prepare("SELECT id FROM sprints WHERE group_id = ? AND status IN ('active', 'planned') ORDER BY start_date ASC, id ASC")
      .all(groupId) as { id: number }[]
  ).map((r) => r.id);
}

/** Lists the active workspace's current week and all existing future weeks, ordered by startDate. */
export function listWeeks(db: DB, groupId: number, todayDate = today()): WeekSummary[] {
  const active = ensureCurrentWeek(db, groupId, todayDate).sprint;
  const minStart = weekStart(active.startDate);
  const rows = db
    .prepare(
      `SELECT id, number, start_date, end_date, status
       FROM sprints
       WHERE group_id = ? AND (id = ? OR start_date >= ?)
       ORDER BY start_date ASC, id ASC`,
    )
    .all(groupId, active.id, minStart) as {
    id: number;
    number: number;
    start_date: string;
    end_date: string;
    status: SprintStatus;
  }[];
  return rows.map((r) => ({
    id: r.id,
    number: r.number,
    startDate: r.start_date,
    endDate: r.end_date,
    status: r.status,
  }));
}

/** Validates a strict YYYY-MM-DD calendar date for week attachment. */
export function assertWeekDate(x: unknown): string {
  if (typeof x !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(x))
    throw new PastWeekError("weekStart must be YYYY-MM-DD");
  const parsed = new Date(x + "T00:00:00Z");
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== x)
    throw new PastWeekError("weekStart must be a valid date");
  return x;
}

/**
 * Resolves a YYYY-MM-DD date to the workspace's week sprint, creating a future planned week if missing.
 * - Past week (before current week's Monday): throws PastWeekError (nothing created).
 * - Current week: returns the active week.
 * - Future week: reuses any existing row for `(groupId, monday)` or creates a new `'planned'` week.
 */
export function ensureWeekForDate(
  db: DB,
  groupId: number | null,
  rawDate: string,
  todayDate = today(),
): { sprint: Sprint; created: boolean } {
  assertWeekDate(rawDate);
  const monday = weekStart(rawDate);
  if (monday > addDays(weekStart(todayDate), 52 * 7))
    throw new PastWeekError("cannot attach task more than 52 weeks ahead");
  return tx(db, () => {
    const active =
      groupId != null ? ensureCurrentWeek(db, groupId, todayDate).sprint : getSprintByStatus(db, "active", groupId);
    const currentMonday = active ? weekStart(active.startDate) : weekStart(todayDate);
    if (monday < currentMonday) throw new PastWeekError("cannot attach task to a past week");
    if (monday === currentMonday && active) return { sprint: active, created: false };

    const existing =
      groupId != null
        ? findGroupSprintByStartDate(db, groupId, monday)
        : (() => {
            const row = db
              .prepare(
                `SELECT * FROM sprints WHERE group_id IS NULL AND start_date = ?
                 ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END, end_date DESC, id DESC
                 LIMIT 1`,
              )
              .get(monday) as Record<string, any> | undefined;
            return row ? mapSprint(db, row) : null;
          })();
    if (existing) return { sprint: existing, created: false };

    const max =
      groupId != null
        ? (db.prepare("SELECT coalesce(max(number), 0) AS n FROM sprints WHERE group_id = ?").get(groupId) as { n: number })
        : (db.prepare("SELECT coalesce(max(number), 0) AS n FROM sprints WHERE group_id IS NULL").get() as { n: number });
    const res = db
      .prepare(
        `INSERT INTO sprints (number, start_date, end_date, status, planning_step, group_id)
         VALUES (?, ?, ?, 'planned', NULL, ?)`,
      )
      .run(max.n + 1, monday, addDays(monday, 6), groupId);
    const id = Number(res.lastInsertRowid);
    for (const u of listUsers(db, groupId ?? undefined)) {
      const prev = active?.members.find((m) => m.userId === u.id)?.targetSp ?? 0;
      db.prepare("INSERT OR IGNORE INTO sprint_members (sprint_id, user_id, target_sp) VALUES (?, ?, ?)").run(id, u.id, prev);
    }
    return { sprint: getSprint(db, id)!, created: true };
  });
}

/** Clears tracked moves for a planning session. */
export function clearPlanningSessionMoves(db: DB, sprintId: number): void {
  db.prepare("DELETE FROM planning_session_moves WHERE sprint_id = ?").run(sprintId);
}

/**
 * Tracks a task's sprint change relative to any open planning session (`planning_step IS NOT NULL`).
 * Moving a task into an open session records its previous sprint; moving it elsewhere removes the entry.
 */
export function trackPlanningSessionMove(
  db: DB,
  taskId: number,
  prevSprintId: number | null,
  nextSprintId: number | null,
): void {
  if (prevSprintId === nextSprintId) return;
  if (prevSprintId != null) {
    db.prepare("DELETE FROM planning_session_moves WHERE sprint_id = ? AND task_id = ?").run(prevSprintId, taskId);
  }
  if (nextSprintId != null) {
    const open = db
      .prepare("SELECT 1 FROM sprints WHERE id = ? AND status = 'planned' AND planning_step IS NOT NULL")
      .get(nextSprintId);
    if (open) {
      db.prepare(
        "INSERT OR REPLACE INTO planning_session_moves (sprint_id, task_id, from_sprint_id) VALUES (?, ?, ?)",
      ).run(nextSprintId, taskId, prevSprintId);
    }
  }
}

function sprintGroupId(db: DB, sprintId: number): number | undefined {
  const r = db.prepare("SELECT group_id FROM sprints WHERE id = ?").get(sprintId) as { group_id: number | null } | undefined;
  return r?.group_id ?? undefined;
}

function sprintGroupIdOrNull(db: DB, sprintId: number): number | null {
  const r = db.prepare("SELECT group_id FROM sprints WHERE id = ?").get(sprintId) as { group_id: number | null } | undefined;
  return r?.group_id ?? null;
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
  db.prepare("UPDATE sprints SET status = 'closed', closed_at = coalesce(closed_at, ?) WHERE id = ?").run(now, active.id);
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
 * For ungroomed planned sprints that are already fully past, skips recurring occurrence generation to avoid
 * retroactive missed spam while preserving any occurrences that already exist.
 */
function activatePlannedOnRollover(
  db: DB,
  groupId: number,
  active: Sprint | null,
  planned: Sprint,
  todayDate: string,
  users = listUsers(db, groupId),
  targetSource: Sprint | null = active,
): Sprint {
  const now = nowIso();
  if (!planned.groomedAt) {
    if (active) carryOpenTasks(db, active, planned.id, planned.startDate, now);
    if (planned.endDate >= todayDate) generateOccurrences(db, planned.id);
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
  const memSrc = active ?? targetSource;
  for (const u of users) {
    const prev = memSrc?.members.find((m) => m.userId === u.id)?.targetSp ?? 0;
    db.prepare("INSERT OR IGNORE INTO sprint_members (sprint_id, user_id, target_sp) VALUES (?, ?, ?)").run(planned.id, u.id, prev);
  }
  db.prepare("UPDATE sprints SET status = 'active', planning_step = NULL, scheduled_at = NULL WHERE id = ?").run(planned.id);
  clearPlanningSessionMoves(db, planned.id);
  return getSprint(db, planned.id)!;
}

/** Finds an existing sprint for `(groupId, startDate)` deterministically (handles legacy duplicates). */
function findGroupSprintByStartDate(db: DB, groupId: number, startDate: string): Sprint | null {
  const row = db
    .prepare(
      `SELECT * FROM sprints WHERE group_id = ? AND start_date = ?
       ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END, end_date DESC, id DESC
       LIMIT 1`,
    )
    .get(groupId, startDate) as Record<string, any> | undefined;
  return row ? mapSprint(db, row) : null;
}

/**
 * Creates a past intermediate week for `groupId`, seeds sprint_members, carries open work from
 * `prevActive`, and closes `prevActive`. Does NOT generate recurring occurrences to avoid
 * retroactive missed spam; the caller closes this sprint when advancing to the next week.
 */
function createIntermediateWeek(
  db: DB,
  groupId: number,
  prevActive: Sprint | null,
  targetSource: Sprint | null,
  users: { id: number }[],
  number: number,
  startDate: string,
  endDate: string,
  now: string,
): Sprint {
  const res = db
    .prepare(
      `INSERT INTO sprints (number, start_date, end_date, status, planning_step, group_id)
       VALUES (?, ?, ?, 'active', NULL, ?)`,
    )
    .run(number, startDate, endDate, groupId);
  const newId = Number(res.lastInsertRowid);
  const memSrc = prevActive ?? targetSource;
  const insMember = db.prepare("INSERT INTO sprint_members (sprint_id, user_id, target_sp) VALUES (?, ?, ?)");
  for (const u of users) {
    const prev = memSrc?.members.find((m) => m.userId === u.id)?.targetSp ?? 0;
    insMember.run(newId, u.id, prev);
  }
  if (prevActive) {
    carryOpenTasks(db, prevActive, newId, startDate, now);
    closeActiveSprint(db, prevActive, now);
  }
  return getSprint(db, newId)!;
}

/**
 * Reuses an existing past closed sprint during catch-up without creating a duplicate row.
 * Ensures sprint_members exist, carries open work from `prevActive` into it, and closes `prevActive`.
 */
function traverseExistingClosedWeek(
  db: DB,
  prevActive: Sprint | null,
  targetSource: Sprint | null,
  users: { id: number }[],
  existing: Sprint,
  now: string,
): Sprint {
  const memSrc = prevActive ?? targetSource;
  const insMember = db.prepare("INSERT OR IGNORE INTO sprint_members (sprint_id, user_id, target_sp) VALUES (?, ?, ?)");
  for (const u of users) {
    const prev = memSrc?.members.find((m) => m.userId === u.id)?.targetSp ?? 0;
    insMember.run(existing.id, u.id, prev);
  }
  if (prevActive && prevActive.id !== existing.id) {
    carryOpenTasks(db, prevActive, existing.id, existing.startDate, now);
    closeActiveSprint(db, prevActive, now);
  }
  return getSprint(db, existing.id)!;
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
 * Tasks previously carried out of this week stay where they are (or in the later week they moved
 * to); reopening deliberately does not pull them back, preserving later user choices.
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
 *
 * For each fully skipped calendar week between the last week and today's week, creates (or reuses)
 * that week's sprint row in chronological order, chains open non-recurring work week to week, and
 * closes each intermediate week with sprint_members and done_sp_snapshot.
 *
 * Existing intermediate planned sprints are preserved in chronological order with their grooming
 * choices. Existing closed sprints are reused without duplicate (group_id, start_date) rows.
 * Brand-new workspaces with no sprint history skip intermediate weeks and get only the current week.
 *
 * Intentional invariants:
 * - When there is no active sprint, `lastClosed` is used only to find skipped gap dates and inherit
 *   `target_sp`; open tasks still sitting in an already-closed week are NOT carried over.
 * - Reused closed or planned weeks keep their original `number`, while newly created weeks receive
 *   `max(number) + 1`; as a result, sprint numbers may not follow chronological `start_date` order
 *   when existing weeks are reused.
 *
 * Recurring occurrences are NOT generated for past intermediate weeks (including already-past
 * ungroomed planned sprints) to avoid retroactive missed spam; existing occurrences stay, and the
 * current week generates recurring occurrences as usual.
 *
 * Long outages are capped at MAX_INTERMEDIATE_WEEKS (104) intermediate weeks: user-created planned
 * sprints older than the cap are processed first so they are not lost, a warning is logged, and
 * open work carries directly from the last real week into the first created week in the cap window.
 */
function transitionDueWeeks(db: DB, groupId: number, initialActive: Sprint | null, todayDate: string) {
  const currentStart = weekStart(todayDate);
  const capStart = addDays(currentStart, -MAX_INTERMEDIATE_WEEKS * 7);
  const users = listUsers(db, groupId);
  let active = initialActive;
  let closedAny = false;
  let activatedPlanned = false;

  const duePlanned = getGroupSprintsByStatus(db, "planned", groupId).filter((p) => p.startDate <= todayDate);
  const pastPlanned = duePlanned.filter((p) => p.startDate < currentStart);
  const currentPlanned = duePlanned.filter((p) => p.startDate >= currentStart);

  // Look up the latest closed sprint before currentStart when no active sprint exists.
  // Workspaces with zero sprint history have no anchor and simply open the current week.
  const lastClosedRow = !active
    ? (db
        .prepare(
          "SELECT * FROM sprints WHERE group_id = ? AND status = 'closed' AND start_date < ? ORDER BY end_date DESC, start_date DESC, id DESC LIMIT 1",
        )
        .get(groupId, currentStart) as Record<string, any> | undefined)
    : undefined;
  const lastClosed = lastClosedRow ? mapSprint(db, lastClosedRow) : null;
  let targetSource: Sprint | null = active ?? lastClosed;

  // 1. Process any user-created planned sprints older than the 104-week cap first so they are never lost.
  const preCapPlanned = pastPlanned.filter((p) => weekStart(p.startDate) < capStart);
  for (const planned of preCapPlanned) {
    const freshPlanned = getSprint(db, planned.id)!;
    const freshActive = active ? getSprint(db, active.id)! : null;
    active = activatePlannedOnRollover(db, groupId, freshActive, freshPlanned, todayDate, users, targetSource);
    targetSource = active;
    if (freshActive) closedAny = true;
    activatedPlanned = true;
  }

  // 2. Compute the first fully skipped calendar week before currentStart.
  const inWindowPlanned = pastPlanned.filter((p) => weekStart(p.startDate) >= capStart);
  let firstGapStart: string | null = null;
  if (active) {
    firstGapStart = addDays(weekStart(active.endDate), 7);
  } else if (lastClosed) {
    firstGapStart = addDays(weekStart(lastClosed.endDate), 7);
    if (inWindowPlanned.length > 0) {
      const earliestPlannedWeek = weekStart(inWindowPlanned[0].startDate);
      if (earliestPlannedWeek < firstGapStart) firstGapStart = earliestPlannedWeek;
    }
  } else if (inWindowPlanned.length > 0) {
    firstGapStart = weekStart(inWindowPlanned[0].startDate);
  }

  // 3. Enforce the 104-week cap for long outages.
  let loopStart = firstGapStart;
  if (loopStart && loopStart < currentStart) {
    const totalGapWeeks = Math.round(daysBetween(loopStart, currentStart) / 7);
    if (totalGapWeeks > MAX_INTERMEDIATE_WEEKS) {
      const omittedWeeks = totalGapWeeks - MAX_INTERMEDIATE_WEEKS;
      console.warn(
        `[sprint] workspace ${groupId}: ${totalGapWeeks} skipped weeks (${loopStart}..${addDays(currentStart, -1)}) exceeds cap of ${MAX_INTERMEDIATE_WEEKS}; omitting ${omittedWeeks} oldest weeks and carrying open work directly to ${capStart}`,
      );
      loopStart = capStart;
    }
  }

  // Process any in-window planned sprint that somehow predates loopStart (e.g. legacy out-of-order data).
  for (const planned of inWindowPlanned) {
    if (loopStart && weekStart(planned.startDate) >= loopStart) continue;
    const freshPlanned = getSprint(db, planned.id)!;
    const freshActive = active ? getSprint(db, active.id)! : null;
    active = activatePlannedOnRollover(db, groupId, freshActive, freshPlanned, todayDate, users, targetSource);
    targetSource = active;
    if (freshActive) closedAny = true;
    activatedPlanned = true;
  }

  // 4. Materialize or reuse each intermediate week chronologically in [loopStart, currentStart).
  if (loopStart && loopStart < currentStart) {
    const plannedByWeek = new Map<string, Sprint[]>();
    for (const p of inWindowPlanned) {
      const wk = weekStart(p.startDate);
      if (wk < loopStart) continue;
      const list = plannedByWeek.get(wk);
      if (list) list.push(p);
      else plannedByWeek.set(wk, [p]);
    }

    let nextNumber =
      (db.prepare("SELECT coalesce(max(number), 0) AS n FROM sprints WHERE group_id = ?").get(groupId) as { n: number }).n + 1;
    const now = nowIso();

    for (let wStart = loopStart; wStart < currentStart; wStart = addDays(wStart, 7)) {
      const weekPlanned = plannedByWeek.get(wStart);
      if (weekPlanned && weekPlanned.length > 0) {
        for (const planned of weekPlanned) {
          const freshPlanned = getSprint(db, planned.id)!;
          const prev = active;
          active = activatePlannedOnRollover(db, groupId, prev, freshPlanned, todayDate, users, targetSource);
          targetSource = active;
          if (prev) closedAny = true;
          activatedPlanned = true;
        }
        continue;
      }

      // Skip weeks already covered by an active multi-week sprint.
      if (active && wStart <= active.endDate) continue;

      const existing = findGroupSprintByStartDate(db, groupId, wStart);
      if (existing) {
        if (active && active.id !== existing.id) closedAny = true;
        active = traverseExistingClosedWeek(db, active, targetSource, users, existing, now);
        targetSource = active;
        continue;
      }

      if (active) closedAny = true;
      active = createIntermediateWeek(db, groupId, active, targetSource, users, nextNumber++, wStart, addDays(wStart, 6), now);
      targetSource = active;
    }
  }

  // 5. Activate any due planned sprint for the current week (start_date in [currentStart, todayDate]).
  for (const planned of currentPlanned) {
    const freshPlanned = getSprint(db, planned.id)!;
    const freshActive = active ? getSprint(db, active.id)! : null;
    active = activatePlannedOnRollover(db, groupId, freshActive, freshPlanned, todayDate, users, targetSource);
    if (freshActive) closedAny = true;
    activatedPlanned = true;
  }

  return { active, closedAny, activatedPlanned };
}

/**
 * Ensures `groupId` has an active sprint for the current calendar week (Monday..Sunday in APP_TIMEZONE).
 * Idempotent: returns { started: false, rolledOver: false } when a current/non-overdue active sprint already exists.
 *
 * Offline catch-up across skipped weeks creates and closes each intermediate calendar week in
 * chronological order (capped at 104 weeks), preserving existing planned and closed sprints,
 * chaining open non-recurring work week to week, and opening the current calendar week with
 * recurring occurrences.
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
    const existing = findGroupSprintByStartDate(db, groupId, currentStart);

    if (existing) {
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
export function startPlanning(db: DB, todayDate = today(), groupId?: number | null): Sprint {
  if (groupId != null) ensureCurrentWeek(db, groupId, todayDate);
  const open = getPlanningSprint(db, groupId, todayDate);
  const active = getSprintByStatus(db, "active", groupId);
  if (open && open.planningStep) return open;
  if (open && open.scheduledAt) {
    db.prepare("UPDATE sprints SET planning_step = 'start', scheduled_at = NULL WHERE id = ?").run(open.id);
    return getSprint(db, open.id)!;
  }
  if (open) {
    return tx(db, () => {
      db.prepare("UPDATE sprints SET planning_step = ?, scheduled_at = NULL WHERE id = ?").run(
        active ? "retro" : "grooming",
        open.id,
      );
      for (const u of listUsers(db, groupId ?? undefined)) {
        const prev = active?.members.find((m) => m.userId === u.id)?.targetSp ?? 0;
        db.prepare("INSERT OR IGNORE INTO sprint_members (sprint_id, user_id, target_sp) VALUES (?, ?, ?)").run(
          open.id,
          u.id,
          prev,
        );
      }
      if (!active) enterGrooming(db, open.id, groupId ?? null);
      return getSprint(db, open.id)!;
    });
  }
  return tx(db, () => {
    const start = nextSprintStart(active?.endDate ?? null, todayDate);
    const max =
      groupId != null
        ? (db.prepare("SELECT coalesce(max(number), 0) AS n FROM sprints WHERE group_id = ?").get(groupId) as { n: number })
        : groupId === null
          ? (db.prepare("SELECT coalesce(max(number), 0) AS n FROM sprints WHERE group_id IS NULL").get() as { n: number })
          : (db.prepare("SELECT coalesce(max(number), 0) AS n FROM sprints").get() as { n: number });
    const res = db
      .prepare(
        `INSERT INTO sprints (number, start_date, end_date, status, planning_step, group_id)
         VALUES (?, ?, ?, 'planned', ?, ?)`,
      )
      .run(max.n + 1, start, addDays(start, 6), active ? "retro" : "grooming", groupId ?? null);
    const id = Number(res.lastInsertRowid);
    for (const u of listUsers(db, groupId ?? undefined)) {
      const prev = active?.members.find((m) => m.userId === u.id)?.targetSp ?? 0;
      db.prepare("INSERT INTO sprint_members (sprint_id, user_id, target_sp) VALUES (?, ?, ?)").run(id, u.id, prev);
    }
    if (!active) enterGrooming(db, id, groupId ?? null);
    return getSprint(db, id)!;
  });
}

/**
 * First entry into grooming: carry unfinished non-recurring tasks of the active sprint
 * and generate recurring occurrences for the new week.
 * Always scopes the active sprint to the planned sprint's exact workspace (or NULL for legacy sprints).
 */
export function enterGrooming(db: DB, plannedId: number, _groupId?: number | null): void {
  const planned = getSprint(db, plannedId);
  if (!planned || planned.groomedAt) return;
  const gid = sprintGroupIdOrNull(db, plannedId);
  const active = getSprintByStatus(db, "active", gid);
  tx(db, () => {
    if (active) {
      const from = matchesSprintGroup("tasks.group_id", "tasks.sprint_id");
      const to = matchesSprintGroup("tasks.group_id", "?");
      const carryIds = [
        ...(db
          .prepare(
            `SELECT id FROM tasks
             WHERE sprint_id = ? AND status != 'done' AND cancelled_at IS NULL AND recurring_rule_id IS NULL
               AND ${from} AND ${to}`,
          )
          .all(active.id, plannedId) as { id: number }[]),
        ...(db
          .prepare(
            `SELECT id FROM tasks
             WHERE sprint_id = ? AND status != 'done' AND cancelled_at IS NULL AND recurring_rule_id IS NOT NULL AND occurrence_date >= ?
               AND ${from} AND ${to}`,
          )
          .all(active.id, planned.startDate, plannedId) as { id: number }[]),
      ];
      const recMove = db.prepare(
        "INSERT OR IGNORE INTO planning_session_moves (sprint_id, task_id, from_sprint_id) VALUES (?, ?, ?)",
      );
      for (const r of carryIds) recMove.run(plannedId, r.id, active.id);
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

export function setStep(db: DB, step: PlanningStep, groupId?: number | null): Sprint {
  const planned = getPlanningSprint(db, groupId);
  if (!planned || (!planned.planningStep && !planned.scheduledAt)) throw new PlanningError("no planning session");
  if (!STEPS.includes(step)) throw new PlanningError("bad step");
  tx(db, () => {
    if (step !== "retro") enterGrooming(db, planned.id, groupId);
    db.prepare("UPDATE sprints SET planning_step = ? WHERE id = ?").run(step, planned.id);
  });
  return getSprint(db, planned.id)!;
}

/**
 * Cancels an open or saved planning session without deleting the week record.
 * Reverts only tasks moved during the planning session (and tasks carried from the active week),
 * leaving outside week attachments and generated recurring occurrences intact.
 */
export function cancelPlanning(db: DB, groupId?: number | null): void {
  const planned = getPlanningSprint(db, groupId);
  if (!planned || (!planned.planningStep && !planned.scheduledAt)) return;
  const plannedGroup = sprintGroupIdOrNull(db, planned.id);
  const active = getSprintByStatus(db, "active", plannedGroup);
  tx(db, () => {
    const now = nowIso();
    const own = matchesSprintGroup("tasks.group_id", "tasks.sprint_id");
    const moves = db
      .prepare("SELECT task_id, from_sprint_id FROM planning_session_moves WHERE sprint_id = ?")
      .all(planned.id) as { task_id: number; from_sprint_id: number | null }[];
    for (const m of moves) {
      if (m.from_sprint_id != null) {
        const exists = db.prepare("SELECT 1 FROM sprints WHERE id = ?").get(m.from_sprint_id);
        if (exists) {
          db.prepare(
            `UPDATE tasks SET sprint_id = ?,
               carried_from_sprint_id = CASE WHEN carried_from_sprint_id = ? THEN NULL ELSE carried_from_sprint_id END,
               updated_at = ?
             WHERE id = ? AND sprint_id = ? AND ${own}`,
          ).run(m.from_sprint_id, m.from_sprint_id, now, m.task_id, planned.id);
          continue;
        }
      }
      db.prepare(
        `UPDATE tasks SET sprint_id = NULL, carried_from_sprint_id = NULL,
           backlog_rank = (SELECT coalesce(max(backlog_rank), 0) + 1 FROM tasks WHERE sprint_id IS NULL),
           updated_at = ?
         WHERE id = ? AND sprint_id = ? AND ${own}`,
      ).run(now, m.task_id, planned.id);
    }
    if (active) {
      db.prepare(
        `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = NULL, updated_at = ?
         WHERE sprint_id = ? AND carried_from_sprint_id = ? AND ${own}`,
      ).run(active.id, now, planned.id, active.id);
    }
    clearPlanningSessionMoves(db, planned.id);
    db.prepare("UPDATE sprints SET planning_step = NULL, scheduled_at = NULL, groomed_at = NULL WHERE id = ?").run(planned.id);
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
export function schedulePlanning(db: DB, todayDate = today(), groupId?: number | null): Sprint {
  const planned = getPlanningSprint(db, groupId, todayDate);
  if (!planned || (!planned.planningStep && !planned.scheduledAt)) throw new PlanningError("no planning session");
  if (planned.startDate <= todayDate) throw new PlanningError("the sprint week has started: start it now");
  tx(db, () => {
    enterGrooming(db, planned.id, groupId);
    db.prepare("UPDATE sprints SET planning_step = NULL, scheduled_at = coalesce(scheduled_at, ?) WHERE id = ?").run(
      nowIso(),
      planned.id,
    );
  });
  return getSprint(db, planned.id)!;
}

/** The scheduled sprint whose start date has come, or null. */
export function dueScheduledSprint(db: DB, todayDate = today(), groupId?: number | null): Sprint | null {
  const planned = getPlanningSprint(db, groupId, todayDate);
  return planned && planned.scheduledAt && !planned.planningStep && planned.startDate <= todayDate ? planned : null;
}

/**
 * A non-recurring task of the planned sprint that is finished before that sprint starts is work of
 * the running week: it moves to the active sprint (and so leaves the grooming lists). Returns true when moved.
 * Never crosses groups: a grouped task settles only inside its own workspace, and a NULL-group task
 * settles only into the active sprint of its planned sprint's exact workspace (or NULL).
 */
export function settleDoneTask(db: DB, taskId: number): boolean {
  const task = db
    .prepare("SELECT sprint_id, group_id, status, recurring_rule_id FROM tasks WHERE id = ?")
    .get(taskId) as
    | { sprint_id: number | null; group_id: number | null; status: string; recurring_rule_id: number | null }
    | undefined;
  if (!task || task.sprint_id == null || task.status !== "done" || task.recurring_rule_id !== null) return false;
  const planned = db
    .prepare("SELECT id, status, group_id FROM sprints WHERE id = ?")
    .get(task.sprint_id) as { id: number; status: string; group_id: number | null } | undefined;
  if (!planned || planned.status !== "planned") return false;
  if (task.group_id !== null && task.group_id !== planned.group_id) return false;
  const active = getSprintByStatus(db, "active", planned.group_id);
  if (!active) return false;
  const moved =
    db
      .prepare(
        `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = NULL, unplanned_at = NULL
         WHERE id = ? AND sprint_id = ? AND status = 'done' AND recurring_rule_id IS NULL`,
      )
      .run(active.id, taskId, planned.id).changes > 0;
  if (moved) {
    db.prepare("DELETE FROM planning_session_moves WHERE sprint_id = ? AND task_id = ?").run(planned.id, taskId);
  }
  return moved;
}

/**
 * Saves the planning session without closing the current active week or activating the planned week.
 * The saved plan starts automatically on its Monday 00:00 via ensureCurrentWeek/scheduler.
 * Idempotent when called again on an already saved plan.
 */
export function finishPlanning(
  db: DB,
  groupId?: number | null,
  exactSprintId?: number,
  todayDate = today(),
): Sprint {
  return tx(db, () => {
    let planned: Sprint | null;
    if (exactSprintId != null) {
      const scopeSql =
        groupId === undefined ? "" : groupId === null ? " AND group_id IS NULL" : " AND group_id = ?";
      const params = typeof groupId === "number" ? [exactSprintId, groupId] : [exactSprintId];
      const row = db
        .prepare(`SELECT * FROM sprints WHERE id = ? AND status = 'planned'${scopeSql}`)
        .get(...params) as Record<string, any> | undefined;
      planned = row ? mapSprint(db, row) : null;
    } else {
      planned = getPlanningSprint(db, groupId, todayDate);
    }
    if (!planned || (!planned.planningStep && !planned.scheduledAt)) {
      throw new PlanningError("no planning session");
    }
    enterGrooming(db, planned.id, groupId);
    db.prepare("UPDATE sprints SET planning_step = NULL, scheduled_at = coalesce(scheduled_at, ?) WHERE id = ?").run(
      nowIso(),
      planned.id,
    );
    return getSprint(db, planned.id)!;
  });
}

/**
 * Internal activation of a planned sprint (closes the active sprint and activates the planned one).
 * Used by the scheduler for legacy NULL-group due scheduled sprints.
 * Passing null scopes the transition strictly to legacy sprints without a workspace.
 */
export function activatePlannedSprint(db: DB, groupId?: number | null, exactSprintId?: number): Sprint {
  return tx(db, () => activatePlannedSprintTx(db, groupId, exactSprintId));
}

function activatePlannedSprintTx(db: DB, groupId?: number | null, exactSprintId?: number): Sprint {
  let planned: Sprint | null;
  if (groupId === null && exactSprintId != null) {
    const row = db
      .prepare("SELECT * FROM sprints WHERE id = ? AND status = 'planned' AND group_id IS NULL")
      .get(exactSprintId) as Record<string, any> | undefined;
    planned = row ? mapSprint(db, row) : null;
  } else if (exactSprintId != null) {
    const scopeSql = groupId === undefined ? "" : " AND group_id = ?";
    const params = typeof groupId === "number" ? [exactSprintId, groupId] : [exactSprintId];
    const row = db
      .prepare(`SELECT * FROM sprints WHERE id = ? AND status = 'planned'${scopeSql}`)
      .get(...params) as Record<string, any> | undefined;
    planned = row ? mapSprint(db, row) : null;
  } else {
    planned = getPlanningSprint(db, groupId) ?? getSprintByStatus(db, "planned", groupId);
  }
  if (!planned) throw new PlanningError("no planning session");
  const target = planned;
  const plannedGroup = sprintGroupIdOrNull(db, target.id);
  // Without an explicit workspace, the planned sprint's own workspace (including NULL) decides
  // which active sprint is closed.
  const gid = groupId !== undefined ? groupId : plannedGroup;
  const active = getSprintByStatus(db, "active", gid);
  tx(db, () => {
    enterGrooming(db, target.id, gid);
    if (gid === null) {
      // Older legacy duplicates must not remain active alongside the newly started sprint.
      const older = db
        .prepare("SELECT * FROM sprints WHERE status = 'active' AND group_id IS NULL AND id != ?")
        .all(active?.id ?? -1) as Record<string, any>[];
      for (const row of older) closeOverdueInto(db, mapSprint(db, row), target);
    }
    if (active) {
      const own = matchesSprintGroup("tasks.group_id", "tasks.sprint_id");
      // Carried tasks finished before the start belong to the old sprint (planned early, done in the old week).
      db.prepare(
        `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = NULL, updated_at = ?
         WHERE sprint_id = ? AND carried_from_sprint_id = ? AND status = 'done' AND recurring_rule_id IS NULL
           AND ${own} AND ${matchesSprintGroup("tasks.group_id", "?")}`,
      ).run(active.id, nowIso(), target.id, active.id, active.id);
      // A scheduled plan: open tasks added to the old sprint after grooming carry over too.
      if (target.scheduledAt)
        db.prepare(
          `UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = ?, unplanned_at = NULL, updated_at = ?
           WHERE sprint_id = ? AND status != 'done' AND cancelled_at IS NULL AND recurring_rule_id IS NULL
             AND ${own} AND ${matchesSprintGroup("tasks.group_id", "?")}`,
        ).run(target.id, active.id, nowIso(), active.id, target.id);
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
    db.prepare("UPDATE sprints SET status = 'active', planning_step = NULL, scheduled_at = NULL WHERE id = ?").run(target.id);
    clearPlanningSessionMoves(db, target.id);
  });
  return getSprint(db, target.id)!;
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
