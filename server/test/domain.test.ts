import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { test } from "node:test";
import { openDb, type DB } from "../src/db/db.ts";
import { getSprint, getSprintByStatus, getTask, listTasks, setAssignees } from "../src/db/repo.ts";
import { generateOccurrences, occurrenceDates } from "../src/domain/recurrence.ts";
import {
  activatePlannedSprint,
  cancelPlanning,
  setRecurringSp,
  setStep,
  sprintStats,
  startPlanning,
  trackPlanningSessionMove,
} from "../src/domain/sprint.ts";
import { addDays, localNow, nextSprintStart, weekdayIndex, weekStart } from "../src/domain/time.ts";

function setup(): { db: DB; alice: number; bob: number } {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO users (email, name) VALUES ('f@x', 'Alice'), ('b@x', 'Bob')").run();
  return { db, alice: 1, bob: 2 };
}

function addTask(db: DB, title: string, sprintId: number | null, assignees: number[], sp: number | null = null): number {
  const res = db.prepare("INSERT INTO tasks (title, sprint_id, points) VALUES (?, ?, ?)").run(title, sprintId, sp);
  const id = Number(res.lastInsertRowid);
  setAssignees(db, id, assignees);
  return id;
}

test("time helpers use Monday-based weeks", () => {
  assert.equal(weekdayIndex("2026-11-16"), 0); // Monday
  assert.equal(weekdayIndex("2026-11-15"), 6); // Sunday
  assert.equal(weekStart("2026-11-15"), "2026-11-09");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  // 21:30 UTC is 00:30 next day in Istanbul.
  assert.equal(localNow(new Date("2026-11-15T21:30:00Z")).date, "2026-11-16");
});

test("next sprint start", () => {
  assert.equal(nextSprintStart(null, "2026-11-12"), "2026-11-09"); // Thursday: current week
  assert.equal(nextSprintStart(null, "2026-11-15"), "2026-11-16"); // Sunday: next week
  assert.equal(nextSprintStart(null, "2026-11-14"), "2026-11-09"); // Saturday: current week
  assert.equal(nextSprintStart("2026-11-15", "2026-11-15"), "2026-11-16");
  assert.equal(nextSprintStart("2026-11-01", "2026-11-12"), "2026-11-09"); // missed weeks
});

test("occurrence dates per frequency", () => {
  const w = "2026-11-16";
  assert.equal(occurrenceDates({ freq: "daily", weekdaysMask: 0 }, w).length, 7);
  assert.deepEqual(occurrenceDates({ freq: "weekdays", weekdaysMask: 0 }, w), [
    "2026-11-16",
    "2026-11-17",
    "2026-11-18",
    "2026-11-19",
    "2026-11-20",
  ]);
  // Monthly rules: exact day, and clamping to the last day of shorter months (Feb 28).
  assert.deepEqual(occurrenceDates({ freq: "weekly", weekdaysMask: 0, dayOfMonth: 18 }, w), ["2026-11-18"]);
  assert.deepEqual(occurrenceDates({ freq: "weekly", weekdaysMask: 0, dayOfMonth: 31 }, "2026-02-23"), ["2026-02-28"]);
  assert.deepEqual(occurrenceDates({ freq: "weekly", weekdaysMask: 0b1000001 }, w), ["2026-11-16", "2026-11-22"]);
});

test("full planning cycle: carry-over, recurring, finish, stats", () => {
  const { db, alice, bob } = setup();
  db.prepare(
    "INSERT INTO recurring_rules (title, freq, start_time, end_time, default_sp) VALUES ('Mesai', 'weekdays', '09:00', '18:00', 2)",
  ).run();
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (1, ?)").run(alice);

  // First sprint: no retro, grooming generates occurrences.
  const s1 = startPlanning(db, "2026-11-15");
  assert.equal(s1.planningStep, "grooming");
  assert.equal(s1.startDate, "2026-11-16");
  assert.equal(listTasks(db, "t.sprint_id = ?", s1.id).length, 5);
  const shared = addTask(db, "Market", s1.id, [alice, bob], 3);
  const open = addTask(db, "Vergi", s1.id, [bob], 5);
  activatePlannedSprint(db);
  assert.equal(getSprintByStatus(db, "active")!.id, s1.id);

  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(shared);
  db.prepare("UPDATE tasks SET status = 'done' WHERE recurring_rule_id = 1 AND occurrence_date = '2026-11-16'").run();
  db.prepare("UPDATE sprint_members SET target_sp = 6 WHERE user_id = ?").run(alice);

  // Second sprint: retro first, then grooming carries the open task.
  const s2 = startPlanning(db, "2026-11-22");
  assert.equal(s2.planningStep, "retro");
  assert.equal(s2.startDate, "2026-11-23");
  assert.equal(s2.members.find((m) => m.userId === alice)!.targetSp, 6);
  setStep(db, "grooming");
  assert.equal(getTask(db, open)!.sprintId, s2.id);
  assert.equal(getTask(db, open)!.carriedFromSprintId, s1.id);
  // Recurring occurrences of the old week stay in the old sprint.
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = 1", s1.id).length, 5);
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = 1", s2.id).length, 5);

  setRecurringSp(db, s2.id, 1, 1);
  assert.ok(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = 1", s2.id).every((t) => t.sp === 1));

  activatePlannedSprint(db);
  const closed = sprintStats(db, { ...getSprint(db, s1.id)!, members: [] });
  assert.equal(closed.totalDoneSp, 3 + 2);
  const s1Row = listTasks(db, "t.sprint_id = ?", s1.id);
  assert.ok(s1Row.every((t) => t.recurringRuleId !== null || t.status === "done"));
  const s1Members = db.prepare("SELECT * FROM sprint_members WHERE sprint_id = ? ORDER BY user_id").all(s1.id) as any[];
  assert.deepEqual(
    s1Members.map((m) => m.done_sp_snapshot),
    [3 + 2, 3],
  ); // shared task counts for both
  assert.equal(getSprintByStatus(db, "active")!.id, s2.id);
});

test("cancel planning restores tasks", () => {
  const { db, alice } = setup();
  const s1 = startPlanning(db, "2026-11-15");
  const t = addTask(db, "A", s1.id, [alice], 2);
  activatePlannedSprint(db);
  const backlog = addTask(db, "B", null, [alice]);
  const s2 = startPlanning(db, "2026-11-22");
  setStep(db, "grooming");
  db.prepare("UPDATE tasks SET sprint_id = ? WHERE id = ?").run(s2.id, backlog);
  trackPlanningSessionMove(db, backlog, null, s2.id);
  cancelPlanning(db);
  assert.equal(getTask(db, t)!.sprintId, s1.id);
  assert.equal(getTask(db, t)!.carriedFromSprintId, null);
  assert.equal(getTask(db, backlog)!.sprintId, null);
  assert.equal(getSprint(db, s2.id)!.planningStep, null);
});

test("generateOccurrences is idempotent", () => {
  const { db, alice } = setup();
  db.prepare("INSERT INTO recurring_rules (title, freq) VALUES ('Spor', 'daily')").run();
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (1, ?)").run(alice);
  const s = startPlanning(db, "2026-11-15");
  assert.equal(generateOccurrences(db, s.id).length, 0);
  assert.equal(listTasks(db, "t.sprint_id = ?", s.id).length, 7);
});

test("metrics: velocity, hit rate, carry-over, recurring streak", async () => {
  const { computeMetrics } = await import("../src/domain/metrics.ts");
  const { db, alice, bob } = setup();
  db.prepare("INSERT INTO recurring_rules (title, freq) VALUES ('Spor', 'daily')").run();
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (1, ?)").run(alice);
  const s1 = startPlanning(db, "2026-11-15");
  const a = addTask(db, "A", s1.id, [alice], 3);
  addTask(db, "B", s1.id, [bob], 2);
  activatePlannedSprint(db);
  db.prepare("UPDATE sprint_members SET target_sp = 3").run();
  db.prepare("UPDATE tasks SET status = 'done', started_at = '2026-11-16T08:00:00Z', done_at = '2026-11-16T10:00:00Z' WHERE id = ?").run(a);
  db.prepare("UPDATE tasks SET status = 'done' WHERE recurring_rule_id = 1 AND occurrence_date <= '2026-11-18'").run();
  const m1 = computeMetrics(db, "2026-11-19");
  assert.deepEqual(
    m1.recurring.map((r) => [r.done, r.total, r.streak]),
    [[3, 3, 3]],
  );
  assert.equal(m1.burndown.length, 7);
  assert.equal(m1.burndown[3].remaining, 5 - 3);
  assert.equal(m1.burndown[4].remaining, null);
  assert.deepEqual(m1.estimateAccuracy, [{ sp: 3, medianHours: 2, count: 1 }]);

  startPlanning(db, "2026-11-22");
  setStep(db, "grooming");
  activatePlannedSprint(db);
  const m2 = computeMetrics(db, "2026-11-23");
  assert.equal(m2.sprints.length, 2);
  assert.deepEqual(m2.hitRate.find((h) => h.userId === alice), { userId: alice, hit: 1, total: 1 });
  assert.deepEqual(m2.hitRate.find((h) => h.userId === bob), { userId: bob, hit: 0, total: 1 });
  assert.equal(m2.carryOver[0].rate, 1 / 9); // B carried; sprint 1 had A + 7 recurring + B
});

test("metrics: recurring day grid, and weekly-count occurrences without a day", async () => {
  const { computeMetrics } = await import("../src/domain/metrics.ts");
  const { db, alice } = setup();
  db.prepare("INSERT INTO recurring_rules (title, freq) VALUES ('Spor', 'daily')").run();
  db.prepare("INSERT INTO recurring_rules (title, freq, weekdays_mask, times_per_week) VALUES ('Salon', 'weekly', 0, 2)").run();
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (1, ?), (2, ?)").run(alice, alice);
  startPlanning(db, "2026-11-15");
  activatePlannedSprint(db);
  db.prepare("UPDATE tasks SET status = 'done' WHERE recurring_rule_id = 1 AND occurrence_date IN ('2026-11-16', '2026-11-18')").run();
  db.prepare("UPDATE tasks SET status = 'done' WHERE recurring_rule_id = 2 AND occurrence_date LIKE '%#1'").run();
  const m = computeMetrics(db, "2026-11-19");
  const spor = m.recurring.find((r) => r.title === "Spor")!;
  assert.equal(spor.daysFrom, "2026-07-20");
  assert.deepEqual(spor.days.slice(-4), [{ done: 1, total: 1 }, { done: 0, total: 1 }, { done: 1, total: 1 }, { done: 0, total: 0 }]);
  assert.equal(spor.firstDate, "2026-11-16");
  assert.deepEqual([spor.allDone, spor.allMissed], [2, 1]);
  const salon = m.recurring.find((r) => r.title === "Salon")!;
  assert.equal(salon.days.reduce((n, d) => n + d.total, 0), 0);
  assert.equal(salon.allDone, 1);
});

test("scheduler window and backup rotation", async () => {
  const { due, backup } = await import("../src/jobs/scheduler.ts");
  const { mkdtempSync, readdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  assert.equal(due({ date: "2026-11-15", time: "20:00", weekday: 6 }, "20:00"), true);
  assert.equal(due({ date: "2026-11-15", time: "20:29", weekday: 6 }, "20:00"), true);
  assert.equal(due({ date: "2026-11-15", time: "20:30", weekday: 6 }, "20:00"), false);
  assert.equal(due({ date: "2026-11-15", time: "19:59", weekday: 6 }, "20:00"), false);

  const dir = mkdtempSync(join(tmpdir(), "la-"));
  const db = openDb(join(dir, "agile.db"));
  mkdirSync(join(dir, "backups"));
  for (let i = 1; i <= 31; i++) writeFileSync(join(dir, "backups", `agile-2026-10-${String(i).padStart(2, "0")}.db`), "");
  backup(db, join(dir, "agile.db"), "2026-11-14");
  const files = readdirSync(join(dir, "backups")).sort();
  assert.equal(files.length, 30);
  assert.equal(files.at(-1), "agile-2026-11-14.db");
});

test("time zone from config: local to UTC is DST-safe", async () => {
  const { setTimeZone, localToUtc, localNow } = await import("../src/domain/time.ts");
  try {
    setTimeZone("Europe/Berlin");
    assert.equal(localToUtc("2026-01-15", "09:00").toISOString(), "2026-01-15T08:00:00.000Z"); // CET
    assert.equal(localToUtc("2026-07-15", "09:00").toISOString(), "2026-07-15T07:00:00.000Z"); // CEST
    assert.equal(localNow(new Date("2026-07-15T22:30:00Z")).date, "2026-07-16");
  } finally {
    setTimeZone("Europe/Istanbul");
  }
  assert.equal(localToUtc("2026-11-16", "09:00").toISOString(), "2026-11-16T06:00:00.000Z");
});

test("early planning: scheduled start keeps the old sprint running, then starts by itself", async () => {
  const { schedulePlanning, dueScheduledSprint } = await import("../src/domain/sprint.ts");
  const { tick } = await import("../src/jobs/scheduler.ts");
  const { db, alice } = setup();
  const s1 = startPlanning(db, "2026-11-12"); // Thursday: sprint 1 = 9-15 Nov
  activatePlannedSprint(db);
  const open = addTask(db, "open", s1.id, [alice], 2);
  const willFinish = addTask(db, "finished before start", s1.id, [alice], 3);

  // The plan for 16-22 Nov is made early, on Thursday 12 Nov.
  const s2 = startPlanning(db, "2026-11-12");
  assert.equal(s2.startDate, "2026-11-16");
  setStep(db, "grooming");
  assert.equal(getTask(db, open)!.sprintId, s2.id); // carried in grooming
  assert.throws(() => schedulePlanning(db, "2026-11-16")); // week already started: start now instead
  const scheduled = schedulePlanning(db, "2026-11-12");
  assert.ok(scheduled.scheduledAt);
  assert.equal(scheduled.planningStep, null);
  assert.equal(getSprintByStatus(db, "active")!.id, s1.id); // old sprint keeps running

  // Work goes on in the old week: one carried task is done, a new one is added.
  assert.equal(getTask(db, willFinish)!.carriedFromSprintId, s1.id);
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(willFinish);
  const late = addTask(db, "added after planning", s1.id, [alice], 1);

  // Reopen and schedule again: the plan stays.
  assert.equal(startPlanning(db, "2026-11-13").planningStep, "start");
  assert.equal(getSprintByStatus(db, "planned")!.scheduledAt, null);
  schedulePlanning(db, "2026-11-13");

  assert.equal(dueScheduledSprint(db, "2026-11-15"), null);
  await tick(db, ":memory:", { date: "2026-11-15", time: "23:59", weekday: 6 });
  assert.equal(getSprintByStatus(db, "active")!.id, s1.id);
  await tick(db, ":memory:", { date: "2026-11-16", time: "00:00", weekday: 0 });
  assert.equal(getSprintByStatus(db, "active")!.id, s2.id);
  assert.equal(getSprintByStatus(db, "planned"), null);
  assert.equal(getTask(db, willFinish)!.sprintId, s1.id); // done before the start: counts for sprint 1
  assert.equal(getTask(db, open)!.sprintId, s2.id);
  assert.equal(getTask(db, late)!.sprintId, s2.id); // open work carries over on a scheduled start
  const closed = db.prepare("SELECT status, done_sp_snapshot AS done FROM sprints s JOIN sprint_members m ON m.sprint_id = s.id WHERE s.id = ? AND m.user_id = ?").get(s1.id, alice) as any;
  assert.deepEqual([closed.status, closed.done], ["closed", 3]);
});

test("N times a week: undated occurrences, rule changes, cancelled and done tasks", async () => {
  const { syncFutureOccurrences } = await import("../src/domain/recurrence.ts");
  const { settleDoneTask } = await import("../src/domain/sprint.ts");
  const { db, alice } = setup();
  db.exec("INSERT INTO recurring_rules (title, freq, weekdays_mask, times_per_week) VALUES ('Spor', 'weekly', 0, 2)");
  db.exec("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (1, 1)");
  const s1 = startPlanning(db, "2026-11-12");
  activatePlannedSprint(db);
  const occ = () => db.prepare("SELECT id, date, occurrence_date FROM tasks WHERE recurring_rule_id = 1 ORDER BY occurrence_date").all() as any[];
  assert.deepEqual(occ().map((o) => [o.date, o.occurrence_date]), [
    [null, "2026-11-09#1"],
    [null, "2026-11-09#2"],
  ]);
  assert.equal(getTask(db, occ()[0].id)!.blocks.length, 0);
  // 3 times a week from mid-week: the third one is added, none removed.
  db.exec("UPDATE recurring_rules SET times_per_week = 3 WHERE id = 1");
  syncFutureOccurrences(db, 1, "2026-11-12");
  const { generateOccurrences } = await import("../src/domain/recurrence.ts");
  generateOccurrences(db, s1.id, "2026-11-12", 1);
  assert.equal(occ().length, 3);
  db.exec("UPDATE recurring_rules SET times_per_week = 1 WHERE id = 1");
  syncFutureOccurrences(db, 1, "2026-11-12");
  assert.equal(occ().length, 1);

  // Cancelled tasks do not carry; a task done during planning moves to the running sprint.
  const cancelled = addTask(db, "not needed", s1.id, [alice], 3);
  db.prepare("UPDATE tasks SET cancelled_at = '2026-11-13T10:00:00Z' WHERE id = ?").run(cancelled);
  const early = addTask(db, "done early", s1.id, [alice], 2);
  const s2 = startPlanning(db, "2026-11-14");
  setStep(db, "grooming");
  assert.equal(getTask(db, cancelled)!.sprintId, s1.id);
  assert.equal(getTask(db, early)!.sprintId, s2.id);
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(early);
  assert.equal(settleDoneTask(db, early), true);
  assert.equal(getTask(db, early)!.sprintId, s1.id);
  activatePlannedSprint(db);
  assert.equal(getTask(db, cancelled)!.missedAt, null);
  assert.equal(sprintStats(db, getSprint(db, s1.id)!).totalPlannedSp, 2 + 0); // cancelled 3 SP not counted; Spor has no SP
});

test("metrics per person: a shared task counts for each person, the total once", async () => {
  const { computeMetrics } = await import("../src/domain/metrics.ts");
  const { db, alice, bob } = setup();
  const s1 = startPlanning(db, "2026-11-15");
  const shared = addTask(db, "Ortak", s1.id, [alice, bob], 2);
  addTask(db, "Alice", s1.id, [alice], 3);
  addTask(db, "Bob", s1.id, [bob], 1);
  activatePlannedSprint(db);
  db.prepare("UPDATE tasks SET status = 'done', done_at = '2026-11-16T10:00:00Z' WHERE id = ?").run(shared);
  const total = computeMetrics(db, "2026-11-17").sprints[0];
  const a = computeMetrics(db, "2026-11-17", alice);
  const b = computeMetrics(db, "2026-11-17", bob);
  assert.deepEqual([total.totalPlannedSp, total.totalDoneSp, total.taskCount], [6, 2, 3]);
  assert.deepEqual([a.sprints[0].totalPlannedSp, a.sprints[0].totalDoneSp, a.sprints[0].taskCount], [5, 2, 2]);
  assert.deepEqual([b.sprints[0].totalPlannedSp, b.sprints[0].totalDoneSp, b.sprints[0].taskCount], [3, 2, 2]);
  assert.deepEqual(a.sprints[0].perUser.map((p) => p.userId), [alice]);
  assert.deepEqual(a.hitRate.map((h) => h.userId), [alice, null]);
  assert.equal(b.burndown[0].remaining, 3 - 2); // the shared task was done on the first day
});

test("sprintReport aggregates missed items by kind and category", async () => {
  const { sprintReport } = await import("../src/domain/metrics.ts");
  const { insertItem } = await import("../src/db/items.ts");
  const { db, alice } = setup();
  const catId = Number(db.prepare("INSERT INTO categories (name, color) VALUES ('Ev', '#10b981')").run().lastInsertRowid);
  db.prepare("INSERT INTO recurring_rules (title, freq, default_sp, category_id) VALUES ('Mesai', 'weekdays', 1, ?)").run(catId);
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (1, ?)").run(alice);
  const s1 = startPlanning(db, "2026-11-15");
  const t1 = addTask(db, "Temizlik", s1.id, [alice], 3);
  db.prepare("UPDATE tasks SET category_id = ? WHERE id = ?").run(catId, t1);
  activatePlannedSprint(db);
  // Two missed parts on the same task: task SP (3) must count once.
  const b1 = insertItem(db, "part", { date: "2026-11-16", status: "missed" });
  const b2 = insertItem(db, "part", { date: "2026-11-17", status: "missed" });
  db.prepare("INSERT INTO task_blocks (item_id, task_id) VALUES (?, ?), (?, ?)").run(b1, t1, b2, t1);
  // One missed recurring occurrence part (SP 1).
  const recTask = db.prepare("SELECT id FROM tasks WHERE recurring_rule_id = 1 AND occurrence_date = '2026-11-16'").get() as { id: number };
  db.prepare("UPDATE calendar_items SET status = 'missed' WHERE id IN (SELECT item_id FROM task_blocks WHERE task_id = ?)").run(recTask.id);
  // One missed habit log (SP 0.5).
  const hId = Number(db.prepare("INSERT INTO bad_habits (name, color, user_id, kind) VALUES ('Gitar', '#10b981', ?, 'good')").run(alice).lastInsertRowid);
  const hlItem = insertItem(db, "habit", { date: "2026-11-16", status: "missed", sp: 0.5 });
  db.prepare("INSERT INTO habit_logs (item_id, habit_id, user_id) VALUES (?, ?, ?)").run(hlItem, hId, alice);

  const report = sprintReport(db, getSprint(db, s1.id)!, alice, "2026-11-18");
  assert.equal(report.missedSummary.totalCount, 4);
  assert.equal(report.missedSummary.totalSp, 4.5);
  assert.deepEqual(report.missedSummary.byKind, [
    { kind: "task", count: 2, items: 1, sp: 3 },
    { kind: "recurring", count: 1, items: 1, sp: 1 },
    { kind: "habit", count: 1, items: 1, sp: 0.5 },
  ]);
  assert.deepEqual(report.missedSummary.byCategory, [{ categoryId: catId, count: 3, items: 2, sp: 4 }]);
});

test("spFromDuration maps hours to SP steps", async () => {
  const { spFromDuration } = await import("../../shared/sp.ts");
  assert.equal(spFromDuration(null, null), null);
  assert.equal(spFromDuration("10:00", null), null);
  assert.equal(spFromDuration("10:00", "10:10"), 0.5);
  assert.equal(spFromDuration("10:00", "10:15"), 0.5);
  assert.equal(spFromDuration("10:00", "10:30"), 1);
  assert.equal(spFromDuration("10:00", "10:45"), 1);
  assert.equal(spFromDuration("10:00", "11:00"), 2);
  assert.equal(spFromDuration("10:00", "11:30"), 2);
  assert.equal(spFromDuration("10:00", "12:00"), 3);
  assert.equal(spFromDuration("10:00", "13:00"), 4);
  assert.equal(spFromDuration("10:00", "14:00"), 5);
  assert.equal(spFromDuration("10:00", "12:00", "2026-11-16", "2026-11-18"), 5);
});
