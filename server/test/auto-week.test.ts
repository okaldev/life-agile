import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { migrate, openDb, type DB } from "../src/db/db.ts";
import { migration40 } from "../src/db/migration40.ts";
import { getSprint, getSprintByStatus, getTask, listSprints, listTasks, setAssignees } from "../src/db/repo.ts";
import { ensureAllWeeks, ensureCurrentWeek, schedulePlanning, setStep, startPlanning } from "../src/domain/sprint.ts";
import { localNow, setTimeZone, today, weekStart } from "../src/domain/time.ts";
import { tick } from "../src/jobs/scheduler.ts";
import { addClient } from "../src/realtime/hub.ts";

function setupWorkspaces() {
  const db = openDb(":memory:");
  const cfg = loadConfig({ ALLOWED_EMAILS: "alice@x.test:Alice,bob@x.test:Bob,carol@x.test:Carol" });
  seedUsers(db, cfg);
  const alice = 1;
  const bob = 2;
  const carol = 3;

  const createGroup = (name: string, kind: "private" | "shared", members: number[]) => {
    const gid = Number(
      db
        .prepare("INSERT INTO groups (name, kind, is_personal, created_by) VALUES (?, ?, ?, ?)")
        .run(name, kind, kind === "private" ? 1 : 0, members[0]).lastInsertRowid,
    );
    for (const uid of members) {
      db.prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, ?)").run(
        gid,
        uid,
        uid === members[0] ? "owner" : "member",
      );
    }
    return gid;
  };

  const wsA = createGroup("Ev", "shared", [alice, bob]);
  const wsB = createGroup("İş", "shared", [carol]);
  return { db, cfg, alice, bob, carol, wsA, wsB, createGroup };
}

function addTask(
  db: DB,
  opts: {
    title: string;
    groupId: number;
    sprintId: number | null;
    assignees: number[];
    sp?: number | null;
    status?: "todo" | "in_progress" | "done";
    cancelledAt?: string | null;
    unplannedAt?: string | null;
  },
): number {
  const res = db
    .prepare(
      `INSERT INTO tasks (title, group_id, sprint_id, points, status, cancelled_at, unplanned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.title,
      opts.groupId,
      opts.sprintId,
      opts.sp ?? null,
      opts.status ?? "todo",
      opts.cancelledAt ?? null,
      opts.unplannedAt ?? null,
    );
  const id = Number(res.lastInsertRowid);
  setAssignees(db, id, opts.assignees);
  return id;
}

const sentKeys = (db: DB) =>
  (db.prepare("SELECT key FROM sent_notifications ORDER BY key").all() as { key: string }[]).map((r) => r.key);

test("timezone boundary in Europe/Istanbul: Sunday 23:59 stays in old week, Monday 00:00 starts new week", async () => {
  setTimeZone("Europe/Istanbul");
  const { db, wsA } = setupWorkspaces();

  const init = ensureCurrentWeek(db, wsA, "2026-11-12"); // Thursday -> 2026-11-09..2026-11-15
  assert.equal(init.started, true);
  assert.equal(init.rolledOver, false);
  assert.equal(init.sprint.startDate, "2026-11-09");
  assert.equal(init.sprint.endDate, "2026-11-15");

  // Sunday 2026-11-15 23:59 TSI = 2026-11-15T20:59:00Z -> still old week.
  const sun2359 = localNow(new Date("2026-11-15T20:59:00Z"));
  assert.deepEqual(sun2359, { date: "2026-11-15", time: "23:59", weekday: 6 });
  await tick(db, ":memory:", sun2359);
  assert.equal(getSprintByStatus(db, "active", wsA)!.id, init.sprint.id);

  // Monday 2026-11-16 00:00 TSI = 2026-11-15T21:00:00Z -> rolls over to 2026-11-16..2026-11-22.
  const mon0000 = localNow(new Date("2026-11-15T21:00:00Z"));
  assert.deepEqual(mon0000, { date: "2026-11-16", time: "00:00", weekday: 0 });
  await tick(db, ":memory:", mon0000);
  const next = getSprintByStatus(db, "active", wsA)!;
  assert.notEqual(next.id, init.sprint.id);
  assert.equal(next.startDate, "2026-11-16");
  assert.equal(next.endDate, "2026-11-22");
  assert.equal(getSprint(db, init.sprint.id)!.status, "closed");
});

test("no-planning automatic rollover: carries unfinished non-recurring, preserves backlog/done/cancelled, marks recurring missed, inherits targets", () => {
  const { db, alice, bob, wsA } = setupWorkspaces();

  // Add a daily recurring rule in wsA.
  const ruleId = Number(
    db
      .prepare("INSERT INTO recurring_rules (title, freq, default_sp, group_id) VALUES ('Spor', 'daily', 1, ?)")
      .run(wsA).lastInsertRowid,
  );
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(ruleId, alice);

  const w1 = ensureCurrentWeek(db, wsA, "2026-11-10").sprint;
  assert.equal(w1.startDate, "2026-11-09");
  // Recurring occurrences generated at week start must NOT be marked unplanned.
  const w1Rec = listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", w1.id, ruleId);
  assert.equal(w1Rec.length, 7);
  assert.ok(w1Rec.every((t) => t.unplannedAt === null));

  // Set member targets.
  db.prepare("UPDATE sprint_members SET target_sp = 12 WHERE sprint_id = ? AND user_id = ?").run(w1.id, alice);
  db.prepare("UPDATE sprint_members SET target_sp = 8 WHERE sprint_id = ? AND user_id = ?").run(w1.id, bob);

  // Tasks: open (unplanned), in_progress, done, cancelled, and backlog.
  const tOpen = addTask(db, {
    title: "Açık iş",
    groupId: wsA,
    sprintId: w1.id,
    assignees: [alice],
    sp: 3,
    status: "todo",
    unplannedAt: "2026-11-11T10:00:00Z",
  });
  const tProg = addTask(db, {
    title: "Süren iş",
    groupId: wsA,
    sprintId: w1.id,
    assignees: [bob],
    sp: 2,
    status: "in_progress",
  });
  const tDone = addTask(db, {
    title: "Biten iş",
    groupId: wsA,
    sprintId: w1.id,
    assignees: [alice, bob],
    sp: 4,
    status: "done",
  });
  const tCancelled = addTask(db, {
    title: "İptal iş",
    groupId: wsA,
    sprintId: w1.id,
    assignees: [alice],
    sp: 5,
    status: "todo",
    cancelledAt: "2026-11-12T10:00:00Z",
  });
  const tBacklog = addTask(db, {
    title: "Backlog işi",
    groupId: wsA,
    sprintId: null,
    assignees: [alice],
    sp: 2,
    status: "todo",
  });
  // Complete 1 recurring occurrence in w1; leave the other 6 unfinished.
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(w1Rec[0].id);

  // Roll over on Monday 2026-11-16 with no planned sprint.
  const roll = ensureCurrentWeek(db, wsA, "2026-11-16");
  assert.equal(roll.started, true);
  assert.equal(roll.rolledOver, true);
  const w2 = roll.sprint;
  assert.equal(w2.startDate, "2026-11-16");
  assert.equal(w2.endDate, "2026-11-22");
  assert.equal(w2.status, "active");

  // Previous sprint closed with done_sp_snapshot saved.
  const closedW1 = getSprint(db, w1.id)!;
  assert.equal(closedW1.status, "closed");
  assert.ok(closedW1.closedAt);
  assert.equal(closedW1.members.find((m) => m.userId === alice)!.doneSpSnapshot, 4 + 1);
  assert.equal(closedW1.members.find((m) => m.userId === bob)!.doneSpSnapshot, 4);

  // Target SP inherited by new week.
  assert.equal(w2.members.find((m) => m.userId === alice)!.targetSp, 12);
  assert.equal(w2.members.find((m) => m.userId === bob)!.targetSp, 8);

  // Unfinished non-recurring tasks carried over with carriedFromSprintId and cleared unplannedAt.
  assert.equal(getTask(db, tOpen)!.sprintId, w2.id);
  assert.equal(getTask(db, tOpen)!.carriedFromSprintId, w1.id);
  assert.equal(getTask(db, tOpen)!.unplannedAt, null);
  assert.equal(getTask(db, tProg)!.sprintId, w2.id);
  assert.equal(getTask(db, tProg)!.carriedFromSprintId, w1.id);
  assert.equal(getTask(db, tProg)!.status, "in_progress");

  // Done, cancelled, and backlog tasks untouched.
  assert.equal(getTask(db, tDone)!.sprintId, w1.id);
  assert.equal(getTask(db, tCancelled)!.sprintId, w1.id);
  assert.equal(getTask(db, tCancelled)!.missedAt, null);
  assert.equal(getTask(db, tBacklog)!.sprintId, null);

  // Unfinished recurring occurrences in w1 marked missed (both task.missed_at and calendar_items.status).
  assert.equal(getTask(db, w1Rec[0].id)!.missedAt, null);
  for (const r of w1Rec.slice(1)) {
    const t = getTask(db, r.id)!;
    assert.equal(t.sprintId, w1.id);
    assert.ok(t.missedAt, "unfinished recurring occurrence should have missedAt");
    assert.ok(t.blocks.every((b) => b.status === "missed"));
  }

  // New week has fresh recurring occurrences (unplannedAt = null).
  const w2Rec = listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", w2.id, ruleId);
  assert.equal(w2Rec.length, 7);
  assert.ok(w2Rec.every((t) => t.unplannedAt === null));
});

test("pre-planned sprint activation (both scheduled and open in planning) preserves grooming choices", () => {
  const { db, alice, wsA, wsB, carol } = setupWorkspaces();

  // Workspace A: scheduled planned sprint for 2026-11-16..2026-11-22.
  const a1 = ensureCurrentWeek(db, wsA, "2026-11-12").sprint;
  const aKeep = addTask(db, { title: "Keep carried", groupId: wsA, sprintId: a1.id, assignees: [alice], sp: 2 });
  const aToBacklog = addTask(db, { title: "Move to backlog", groupId: wsA, sprintId: a1.id, assignees: [alice], sp: 3 });
  const aDoneEarly = addTask(db, { title: "Done before Monday", groupId: wsA, sprintId: a1.id, assignees: [alice], sp: 4 });
  const aPlanned = startPlanning(db, "2026-11-12", wsA);
  assert.equal(aPlanned.startDate, "2026-11-16");
  setStep(db, "grooming", wsA);
  // During grooming, user moves aToBacklog to backlog.
  db.prepare("UPDATE tasks SET sprint_id = NULL, carried_from_sprint_id = NULL WHERE id = ?").run(aToBacklog);
  schedulePlanning(db, "2026-11-12", wsA);
  // Before Monday: aDoneEarly is completed, and aLate is added to active sprint a1.
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(aDoneEarly);
  const aLate = addTask(db, { title: "Added after grooming", groupId: wsA, sprintId: a1.id, assignees: [alice], sp: 1 });

  // Workspace B: planned sprint left OPEN in planning (grooming step, NOT scheduled).
  const b1 = ensureCurrentWeek(db, wsB, "2026-11-12").sprint;
  const bDrop = addTask(db, { title: "B dropped to backlog", groupId: wsB, sprintId: b1.id, assignees: [carol], sp: 2 });
  const bPlanned = startPlanning(db, "2026-11-12", wsB);
  setStep(db, "grooming", wsB);
  db.prepare("UPDATE tasks SET sprint_id = NULL, carried_from_sprint_id = NULL WHERE id = ?").run(bDrop);
  const bLate = addTask(db, { title: "B late open", groupId: wsB, sprintId: b1.id, assignees: [carol], sp: 1 });

  // Monday 00:00 arrives -> both planned sprints activate cleanly.
  const resA = ensureCurrentWeek(db, wsA, "2026-11-16");
  assert.equal(resA.started, true);
  assert.equal(resA.rolledOver, true);
  assert.equal(resA.sprint.id, aPlanned.id);
  assert.equal(resA.sprint.status, "active");
  assert.equal(resA.sprint.planningStep, null);
  assert.equal(resA.sprint.scheduledAt, null);
  assert.equal(getTask(db, aKeep)!.sprintId, aPlanned.id);
  assert.equal(getTask(db, aToBacklog)!.sprintId, null); // grooming choice preserved
  assert.equal(getTask(db, aDoneEarly)!.sprintId, a1.id); // settled back to closing week
  assert.equal(getTask(db, aLate)!.sprintId, aPlanned.id); // late open task carried over
  assert.equal(getSprint(db, a1.id)!.members.find((m) => m.userId === alice)!.doneSpSnapshot, 4);

  const resB = ensureCurrentWeek(db, wsB, "2026-11-16");
  assert.equal(resB.started, true);
  assert.equal(resB.rolledOver, true);
  assert.equal(resB.sprint.id, bPlanned.id);
  assert.equal(resB.sprint.status, "active");
  assert.equal(resB.sprint.planningStep, null);
  assert.equal(getTask(db, bDrop)!.sprintId, null); // grooming choice preserved
  assert.equal(getTask(db, bLate)!.sprintId, bPlanned.id); // late open task carried over
  assert.equal(getSprint(db, b1.id)!.status, "closed");
});

test("server offline catch-up across 1 week and multiple skipped weeks (with and without intermediate planned sprint)", () => {
  // Intent (M1): "skipped week transitions completed" means closing expired sprints and carrying
  // open work forward to the current week, NOT inserting empty "ghost" rows for fully skipped weeks.
  // Existing intermediate planned sprints are still processed chronologically.
  // This policy is isolated in transitionDueWeeks (sprint.ts); the final product decision is pending.
  const { db, alice, carol, wsA, wsB } = setupWorkspaces();

  // Case 1 (wsA): offline 3 weeks WITHOUT any planned sprint (Nov 9 -> Dec 2; Nov 16 and Nov 23 skipped).
  const ruleA = Number(
    db.prepare("INSERT INTO recurring_rules (title, freq, group_id) VALUES ('A daily', 'daily', ?)").run(wsA).lastInsertRowid,
  );
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(ruleA, alice);
  const a1 = ensureCurrentWeek(db, wsA, "2026-11-10").sprint;
  const aOpen = addTask(db, { title: "A long open", groupId: wsA, sprintId: a1.id, assignees: [alice], sp: 3 });

  const catchA = ensureCurrentWeek(db, wsA, "2026-12-02"); // Wed of 2026-11-30..2026-12-06
  assert.equal(catchA.started, true);
  assert.equal(catchA.rolledOver, true);
  assert.equal(catchA.sprint.startDate, "2026-11-30");
  assert.equal(catchA.sprint.endDate, "2026-12-06");
  assert.equal(getSprint(db, a1.id)!.status, "closed");
  assert.equal(getTask(db, aOpen)!.sprintId, catchA.sprint.id);
  assert.equal(getTask(db, aOpen)!.carriedFromSprintId, a1.id);
  // No intermediate ghost weeks (2026-11-16 or 2026-11-23) exist.
  assert.deepEqual(
    listSprints(db, wsA).map((s) => s.startDate),
    ["2026-11-09", "2026-11-30"],
  );
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", catchA.sprint.id, ruleA).length, 7);

  // Case 2 (wsB): offline 3 weeks WITH an intermediate planned sprint (b1: Nov 9, b2 planned: Nov 16, Nov 23 skipped, wake up Dec 2).
  const ruleB = Number(
    db.prepare("INSERT INTO recurring_rules (title, freq, group_id) VALUES ('B daily', 'daily', ?)").run(wsB).lastInsertRowid,
  );
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(ruleB, carol);
  const b1 = ensureCurrentWeek(db, wsB, "2026-11-10").sprint;
  const bOpen = addTask(db, { title: "B carried", groupId: wsB, sprintId: b1.id, assignees: [carol], sp: 2 });
  const bFromBacklog = addTask(db, { title: "B groomed", groupId: wsB, sprintId: null, assignees: [carol], sp: 3 });
  const b2 = startPlanning(db, "2026-11-12", wsB); // 2026-11-16..2026-11-22
  setStep(db, "grooming", wsB);
  db.prepare("UPDATE tasks SET sprint_id = ? WHERE id = ?").run(b2.id, bFromBacklog);
  schedulePlanning(db, "2026-11-12", wsB);

  const catchB = ensureCurrentWeek(db, wsB, "2026-12-02");
  assert.equal(catchB.started, true);
  assert.equal(catchB.rolledOver, true);
  assert.equal(catchB.sprint.startDate, "2026-11-30");
  assert.equal(catchB.sprint.endDate, "2026-12-06");
  // Both b1 and b2 preserved and closed cleanly in chronological order; no ghost week for 2026-11-23.
  assert.equal(getSprint(db, b1.id)!.status, "closed");
  assert.equal(getSprint(db, b2.id)!.status, "closed");
  assert.deepEqual(
    listSprints(db, wsB).map((s) => s.startDate),
    ["2026-11-09", "2026-11-16", "2026-11-30"],
  );
  // Unfinished recurring occurrences in both b1 and b2 are marked missed.
  const b2Rec = listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", b2.id, ruleB);
  assert.equal(b2Rec.length, 7);
  assert.ok(b2Rec.every((t) => t.missedAt !== null));
  // Unfinished non-recurring tasks from both b1 and b2 carry all the way to current week catchB.
  assert.equal(getTask(db, bOpen)!.sprintId, catchB.sprint.id);
  assert.equal(getTask(db, bOpen)!.carriedFromSprintId, b2.id);
  assert.equal(getTask(db, bFromBacklog)!.sprintId, catchB.sprint.id);
  assert.equal(getTask(db, bFromBacklog)!.carriedFromSprintId, b2.id);
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", catchB.sprint.id, ruleB).length, 7);
});

test("idempotency: repeated ensureCurrentWeek and tick calls create no duplicate weeks or tasks", async () => {
  const { db, alice, wsA } = setupWorkspaces();
  const ruleId = Number(
    db.prepare("INSERT INTO recurring_rules (title, freq, group_id) VALUES ('Su', 'daily', ?)").run(wsA).lastInsertRowid,
  );
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(ruleId, alice);

  const first = ensureCurrentWeek(db, wsA, "2026-11-16");
  assert.equal(first.started, true);
  const second = ensureCurrentWeek(db, wsA, "2026-11-16");
  assert.equal(second.started, false);
  assert.equal(second.rolledOver, false);
  assert.equal(second.sprint.id, first.sprint.id);

  await tick(db, ":memory:", { date: "2026-11-16", time: "00:01", weekday: 0 });
  await tick(db, ":memory:", { date: "2026-11-16", time: "00:02", weekday: 0 });
  await tick(db, ":memory:", { date: "2026-11-18", time: "12:00", weekday: 2 });

  assert.equal(listSprints(db, wsA).length, 1);
  assert.equal(listTasks(db, "t.sprint_id = ?", first.sprint.id).length, 7);
});

test("multi-workspace isolation (#320): independent rollover, group_id activity, scoped SSE, scoped push, and per-workspace Sunday reminder", async () => {
  const { db, alice, bob, carol, wsA, wsB } = setupWorkspaces();

  // Mid-week initial bootstrap (Wednesday 2026-11-11) for brand-new workspaces: NO push notification spam!
  await tick(db, ":memory:", { date: "2026-11-11", time: "10:00", weekday: 2 });
  assert.ok(getSprintByStatus(db, "active", wsA));
  assert.ok(getSprintByStatus(db, "active", wsB));
  assert.deepEqual(
    sentKeys(db).filter((k) => k.startsWith("sprint-start:")),
    [],
    "mid-week bootstrap of 0-sprint workspaces must not spam week-start pushes",
  );

  // Plan next week ONLY in wsA (not wsB).
  const aPlanned = startPlanning(db, "2026-11-13", wsA);
  setStep(db, "grooming", wsA);
  schedulePlanning(db, "2026-11-13", wsA);

  // Sunday 20:00 planning reminder: Alice & Bob belong ONLY to wsA (which IS planned) -> NO reminder.
  // Carol belongs to wsB (which is NOT planned) -> GETS reminder!
  await tick(db, ":memory:", { date: "2026-11-15", time: "20:00", weekday: 6 });
  const planPushes = sentKeys(db).filter((k) => k.startsWith("planning:2026-11-15:"));
  assert.deepEqual(planPushes, [`planning:2026-11-15:${carol}`]);

  // Attach workspace-scoped SSE clients for wsA and wsB.
  const eventsA: any[] = [];
  const eventsB: any[] = [];
  const unsubA = addClient({ userId: alice, groupId: wsA, send: (_e, d) => eventsA.push(JSON.parse(d)) });
  const unsubB = addClient({ userId: carol, groupId: wsB, send: (_e, d) => eventsB.push(JSON.parse(d)) });

  try {
    // Advance wsB manually to next week early? No, let both roll over on Monday 00:00 independently.
    await tick(db, ":memory:", { date: "2026-11-16", time: "00:00", weekday: 0 });
  } finally {
    unsubA();
    unsubB();
  }

  const activeA = getSprintByStatus(db, "active", wsA)!;
  const activeB = getSprintByStatus(db, "active", wsB)!;
  assert.equal(activeA.id, aPlanned.id); // wsA activated its scheduled sprint
  assert.equal(activeB.startDate, "2026-11-16"); // wsB auto-rolled over without planning
  assert.notEqual(activeA.id, activeB.id);

  // Activity rows are scoped with group_id.
  const actA = db
    .prepare("SELECT group_id, entity_id FROM activity WHERE entity = 'sprint' AND entity_id = ?")
    .get(activeA.id) as { group_id: number; entity_id: number };
  const actB = db
    .prepare("SELECT group_id, entity_id FROM activity WHERE entity = 'sprint' AND entity_id = ?")
    .get(activeB.id) as { group_id: number; entity_id: number };
  assert.equal(actA.group_id, wsA);
  assert.equal(actB.group_id, wsB);

  // SSE clients only received sprint.changed for their own workspace.
  const sprintEvA = eventsA.filter((e) => e.type === "sprint.changed");
  const sprintEvB = eventsB.filter((e) => e.type === "sprint.changed");
  assert.equal(sprintEvA.length, 1);
  assert.equal(sprintEvA[0].data.activeSprint.id, activeA.id);
  assert.equal(sprintEvB.length, 1);
  assert.equal(sprintEvB[0].data.activeSprint.id, activeB.id);
  assert.equal(eventsA.filter((e) => e.type === "planning.changed").length, 1);
  assert.equal(eventsB.filter((e) => e.type === "planning.changed").length, 1);

  // Push notifications went ONLY to each workspace's own members.
  const startPushes = sentKeys(db).filter((k) => k.startsWith("sprint-start:"));
  assert.ok(startPushes.includes(`sprint-start:${activeA.id}:${alice}`));
  assert.ok(startPushes.includes(`sprint-start:${activeA.id}:${bob}`));
  assert.ok(!startPushes.includes(`sprint-start:${activeA.id}:${carol}`));
  assert.ok(startPushes.includes(`sprint-start:${activeB.id}:${carol}`));
  assert.ok(!startPushes.includes(`sprint-start:${activeB.id}:${alice}`));
  assert.ok(!startPushes.includes(`sprint-start:${activeB.id}:${bob}`));
});

test("migration 40: normal path creates index and records v40; duplicates warn, stay at v39, retry, and finish once resolved", () => {
  const hasIndex = (db: DB) =>
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'sprints_group_start_date'").get();
  const schemaVersion = (db: DB) =>
    (db.prepare("SELECT version FROM schema_version").get() as { version: number }).version;

  // 1. Normal path: clean DB creates unique index and records version 40.
  const db = openDb(":memory:");
  assert.equal(hasIndex(db), true);
  assert.equal(schemaVersion(db), 40);

  // Re-running migration40 / migrate is idempotent.
  assert.equal(migration40(db), true);
  migrate(db);
  assert.equal(schemaVersion(db), 40);

  // Duplicate (group_id, start_date) is rejected by the index.
  const gid = Number(db.prepare("INSERT INTO groups (name, kind, is_personal) VALUES ('W', 'shared', 0)").run().lastInsertRowid);
  const s1Id = Number(
    db
      .prepare("INSERT INTO sprints (number, start_date, end_date, status, group_id) VALUES (1, '2026-11-16', '2026-11-22', 'active', ?)")
      .run(gid).lastInsertRowid,
  );
  assert.throws(() =>
    db
      .prepare("INSERT INTO sprints (number, start_date, end_date, status, group_id) VALUES (2, '2026-11-16', '2026-11-22', 'planned', ?)")
      .run(gid),
  );

  // 2. Duplicate path: simulate a v39 DB containing duplicate (group_id, start_date) rows.
  db.exec("DROP INDEX sprints_group_start_date");
  db.prepare("UPDATE schema_version SET version = 39").run();
  const s2Id = Number(
    db
      .prepare("INSERT INTO sprints (number, start_date, end_date, status, group_id) VALUES (2, '2026-11-16', '2026-11-22', 'closed', ?)")
      .run(gid).lastInsertRowid,
  );

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    // First boot: warns with full duplicate details, leaves version 39, preserves all rows, does not create index.
    assert.doesNotThrow(() => migrate(db));
    assert.equal(schemaVersion(db), 39);
    assert.equal(hasIndex(db), false);
    assert.equal((db.prepare("SELECT count(*) AS n FROM sprints WHERE group_id = ?").get(gid) as { n: number }).n, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(`group_id=${gid}`));
    assert.match(warnings[0], /start_date=2026-11-16/);
    assert.match(warnings[0], /count=2/);
    assert.match(warnings[0], new RegExp(`sprint_ids=\\[${s1Id},${s2Id}\\]`));

    // Second boot while duplicates still exist: retries and warns again, still at version 39.
    assert.doesNotThrow(() => migrate(db));
    assert.equal(schemaVersion(db), 39);
    assert.equal(hasIndex(db), false);
    assert.equal(warnings.length, 2);

    // Resolve duplicate manually; next boot creates the index and advances schema_version to 40 with no warning.
    db.prepare("UPDATE sprints SET start_date = '2026-11-09', end_date = '2026-11-15' WHERE id = ?").run(s2Id);
    assert.doesNotThrow(() => migrate(db));
    assert.equal(schemaVersion(db), 40);
    assert.equal(hasIndex(db), true);
    assert.equal(warnings.length, 2);

    // 3. Partial migration path: index already exists while schema_version is 39 -> advances to 40 cleanly.
    db.prepare("UPDATE schema_version SET version = 39").run();
    assert.doesNotThrow(() => migrate(db));
    assert.equal(schemaVersion(db), 40);
    assert.equal(hasIndex(db), true);
    assert.equal(warnings.length, 2);

    // 4. Legacy v40 DB missing the index: warns while duplicates exist, creates index once duplicates are gone.
    db.exec("DROP INDEX sprints_group_start_date");
    db.prepare("UPDATE sprints SET start_date = '2026-11-16', end_date = '2026-11-22' WHERE id = ?").run(s2Id);
    assert.doesNotThrow(() => migrate(db));
    assert.equal(schemaVersion(db), 40);
    assert.equal(hasIndex(db), false);
    assert.equal(warnings.length, 3);

    db.prepare("UPDATE sprints SET start_date = '2026-11-09', end_date = '2026-11-15' WHERE id = ?").run(s2Id);
    assert.doesNotThrow(() => migrate(db));
    assert.equal(schemaVersion(db), 40);
    assert.equal(hasIndex(db), true);
    assert.equal(warnings.length, 3);
  } finally {
    console.warn = origWarn;
  }
});

test("reopening closed sprint for current week preserves data, carries open work from expired sprint, scopes by group, and stays idempotent", () => {
  const { db, alice, bob, carol, wsA, wsB } = setupWorkspaces();

  const ruleId = Number(
    db.prepare("INSERT INTO recurring_rules (title, freq, default_sp, group_id) VALUES ('Yürüyüş', 'daily', 1, ?)").run(wsA)
      .lastInsertRowid,
  );
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(ruleId, alice);

  // Previous week (2026-11-09..2026-11-15) is still active and expired by 2026-11-18.
  const prev = ensureCurrentWeek(db, wsA, "2026-11-10").sprint;
  db.prepare("UPDATE sprint_members SET target_sp = 9 WHERE sprint_id = ? AND user_id = ?").run(prev.id, bob);
  const prevOpen = addTask(db, { title: "Devredecek görev", groupId: wsA, sprintId: prev.id, assignees: [alice], sp: 3 });
  const prevDone = addTask(db, { title: "Önceki biten", groupId: wsA, sprintId: prev.id, assignees: [alice], sp: 4, status: "done" });
  // Foreign-group task sitting on prev sprint (legacy cross-group bad data) must NOT be moved/closed by wsA rollover.
  const foreignTask = addTask(db, { title: "Foreign task", groupId: wsB, sprintId: prev.id, assignees: [carol], sp: 2 });

  // A closed sprint already exists for today's week (2026-11-16..2026-11-22) with goal, retro, task, and partial members.
  const closedId = Number(
    db
      .prepare(
        `INSERT INTO sprints (number, start_date, end_date, status, goal, closed_at, group_id)
         VALUES (2, '2026-11-16', '2026-11-22', 'closed', 'Haftalık hedefi koru', '2026-11-16T12:00:00Z', ?)`,
      )
      .run(wsA).lastInsertRowid,
  );
  // Only Alice is a sprint_member (with frozen done_sp_snapshot); Bob is missing.
  db.prepare("INSERT INTO sprint_members (sprint_id, user_id, target_sp, done_sp_snapshot) VALUES (?, ?, 11, 5)").run(closedId, alice);
  const existingTask = addTask(db, { title: "Mevcut görev", groupId: wsA, sprintId: closedId, assignees: [alice], sp: 2 });
  const retroId = Number(
    db
      .prepare("INSERT INTO retro_items (sprint_id, user_id, kind, text, group_id) VALUES (?, ?, 'good', 'Güzel başlangıç', ?)")
      .run(closedId, alice, wsA).lastInsertRowid,
  );
  // Pre-seed one recurring occurrence on Monday so we verify existing occurrences stay and missing 6 are generated.
  db.prepare(
    `INSERT INTO tasks (title, sprint_id, points, date, recurring_rule_id, occurrence_date, group_id)
     VALUES ('Yürüyüş', ?, 1, '2026-11-16', ?, '2026-11-16', ?)`,
  ).run(closedId, ruleId, wsA);

  const res = ensureCurrentWeek(db, wsA, "2026-11-18");
  assert.equal(res.started, true);
  assert.equal(res.rolledOver, true);
  // Reused the closed sprint instead of pushing to 2026-11-23.
  assert.equal(res.sprint.id, closedId);
  assert.equal(res.sprint.startDate, "2026-11-16");
  assert.equal(res.sprint.endDate, "2026-11-22");
  assert.equal(res.sprint.status, "active");
  assert.equal(res.sprint.closedAt, null);
  assert.equal(res.sprint.goal, "Haftalık hedefi koru");
  // Retro item and existing task preserved.
  assert.ok(db.prepare("SELECT 1 FROM retro_items WHERE id = ? AND sprint_id = ?").get(retroId, closedId));
  assert.equal(getTask(db, existingTask)!.sprintId, closedId);
  // Expired active sprint closed, open wsA task carried, done task kept, foreign-group task untouched.
  assert.equal(getSprint(db, prev.id)!.status, "closed");
  assert.equal(getTask(db, prevOpen)!.sprintId, closedId);
  assert.equal(getTask(db, prevOpen)!.carriedFromSprintId, prev.id);
  assert.equal(getTask(db, prevDone)!.sprintId, prev.id);
  assert.equal(getTask(db, foreignTask)!.sprintId, prev.id);
  // Existing member kept targetSp and cleared doneSpSnapshot; missing member Bob added with inherited targetSp.
  assert.equal(res.sprint.members.find((m) => m.userId === alice)!.targetSp, 11);
  assert.equal(res.sprint.members.find((m) => m.userId === alice)!.doneSpSnapshot, null);
  assert.equal(res.sprint.members.find((m) => m.userId === bob)!.targetSp, 9);
  // Missing recurring occurrences generated (7 total for the week, not marked unplanned).
  const recTasks = listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", closedId, ruleId);
  assert.equal(recTasks.length, 7);
  assert.ok(recTasks.every((t) => t.unplannedAt === null));
  // No future week created.
  assert.deepEqual(
    listSprints(db, wsA).map((s) => s.startDate),
    ["2026-11-09", "2026-11-16"],
  );

  // Idempotent on repeat call.
  const again = ensureCurrentWeek(db, wsA, "2026-11-18");
  assert.equal(again.started, false);
  assert.equal(again.rolledOver, false);
  assert.equal(again.sprint.id, closedId);
});

test("reopening closed sprint extends end_date only when earlier than today and picks deterministically among legacy duplicates", () => {
  const { db, wsA, wsB } = setupWorkspaces();

  // Case 1: closed sprint with end_date earlier than today (2026-11-16..2026-11-17, today is Thu 2026-11-19).
  const shortId = Number(
    db
      .prepare(
        `INSERT INTO sprints (number, start_date, end_date, status, goal, closed_at, group_id)
         VALUES (1, '2026-11-16', '2026-11-17', 'closed', 'Kısa hafta', '2026-11-17T20:00:00Z', ?)`,
      )
      .run(wsA).lastInsertRowid,
  );
  const reopened = ensureCurrentWeek(db, wsA, "2026-11-19");
  assert.equal(reopened.started, true);
  assert.equal(reopened.sprint.id, shortId);
  assert.equal(reopened.sprint.startDate, "2026-11-16");
  assert.equal(reopened.sprint.endDate, "2026-11-22");
  assert.equal(reopened.sprint.goal, "Kısa hafta");
  assert.equal(reopened.sprint.closedAt, null);
  // Does not immediately roll over on the next call.
  const stable = ensureCurrentWeek(db, wsA, "2026-11-19");
  assert.equal(stable.started, false);
  assert.equal(stable.rolledOver, false);
  assert.equal(stable.sprint.id, shortId);

  // Case 2: legacy duplicates for the same (group_id, start_date) -> deterministic choice (latest end_date, highest id).
  db.exec("DROP INDEX sprints_group_start_date");
  const dupOldId = Number(
    db
      .prepare(
        `INSERT INTO sprints (number, start_date, end_date, status, goal, closed_at, group_id)
         VALUES (1, '2026-11-16', '2026-11-22', 'closed', 'Eski kopya', '2026-11-16T10:00:00Z', ?)`,
      )
      .run(wsB).lastInsertRowid,
  );
  const dupNewId = Number(
    db
      .prepare(
        `INSERT INTO sprints (number, start_date, end_date, status, goal, closed_at, group_id)
         VALUES (2, '2026-11-16', '2026-11-22', 'closed', 'Yeni kopya', '2026-11-16T11:00:00Z', ?)`,
      )
      .run(wsB).lastInsertRowid,
  );
  const chosen = ensureCurrentWeek(db, wsB, "2026-11-18");
  assert.equal(chosen.started, true);
  assert.equal(chosen.sprint.id, dupNewId);
  assert.equal(chosen.sprint.status, "active");
  assert.equal(getSprint(db, dupOldId)!.status, "closed");
  assert.equal(listSprints(db, wsB).length, 2); // did not create a 3rd sprint for next week
});

test("routes ensure active week automatically: bootstrap, /sprints, /metrics, and /planning/start never see null activeSprint", async () => {
  const db = openDb(":memory:");
  const cfg = loadConfig({ ALLOWED_EMAILS: "alice@x.test:Alice" });
  seedUsers(db, cfg);
  const app = createApp(db, cfg);
  const s1 = createSession(db, 1).id;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: {
        cookie: `la_session=${s1}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  const boot = await call("GET", "/api/bootstrap");
  assert.equal(boot.status, 200);
  assert.ok(boot.data.activeSprint !== null);
  assert.equal(boot.data.activeSprint.startDate, weekStart(today()));

  const sprints = await call("GET", "/api/sprints");
  assert.equal(sprints.status, 200);
  assert.equal(sprints.data.length, 1);

  const metrics = await call("GET", "/api/metrics");
  assert.equal(metrics.status, 200);
  assert.equal(metrics.data.sprints.length, 1);

  // Starting planning plans NEXT week (with retro step), keeping current week active.
  const planned = await call("POST", "/api/planning/start", {});
  assert.equal(planned.status, 200);
  assert.equal(planned.data.planningStep, "retro");
  assert.ok(planned.data.startDate > boot.data.activeSprint.endDate);
});

test("week-start events reach the workspace and members' personal hubs only", async () => {
  const { db, alice, bob, carol, wsA, wsB, createGroup } = setupWorkspaces();
  const hubA = createGroup("Alice hub", "private", [alice]);
  const hubC = createGroup("Carol hub", "private", [carol]);
  db.prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, 'member')").run(wsB, bob);
  for (const g of [wsA, wsB, hubA, hubC]) ensureCurrentWeek(db, g, "2026-11-10");

  const received: Record<string, any[]> = { wsA: [], hubA: [], hubC: [] };
  const unsubs = [
    addClient({ userId: bob, groupId: wsA, send: (_e, d) => received.wsA.push(JSON.parse(d)) }),
    addClient({ userId: alice, groupId: hubA, send: (_e, d) => received.hubA.push(JSON.parse(d)) }),
    addClient({ userId: carol, groupId: hubC, send: (_e, d) => received.hubC.push(JSON.parse(d)) }),
  ];
  try {
    await tick(db, ":memory:", { date: "2026-11-16", time: "00:00", weekday: 0 });
  } finally {
    for (const u of unsubs) u();
  }

  const a = getSprintByStatus(db, "active", wsA)!.id;
  const b = getSprintByStatus(db, "active", wsB)!.id;
  for (const key of ["wsA", "hubA"]) {
    assert.ok(received[key].some((e) => e.type === "sprint.changed" && e.data.activeSprint?.id === a), key);
    assert.ok(received[key].some((e) => e.type === "activity" && e.data.entity === "sprint" && e.data.entityId === a), key);
  }
  const count = (key: string, type: string) => received[key].filter((e) => e.type === type).length;
  assert.equal(count("wsA", "planning.changed"), 1);
  assert.equal(count("wsA", "sprint.changed"), 1);
  assert.equal(count("hubA", "planning.changed"), 2); // own hub + wsA
  assert.equal(count("hubC", "planning.changed"), 2); // own hub + wsB
  assert.ok(!received.hubC.some((e) => e.type === "sprint.changed" && e.data.activeSprint?.id === a));
  assert.ok(!received.hubC.some((e) => e.type === "activity" && e.data.entityId === a));
  assert.ok(received.hubC.some((e) => e.type === "activity" && e.data.entityId === b));
});

test("legacy NULL-group sprint start notifies only its explicit members, never everyone", async () => {
  for (const withMember of [true, false]) {
    const { db, alice, carol, wsA, wsB, createGroup } = setupWorkspaces();
    const hubA = createGroup("Alice hub", "private", [alice]);
    for (const g of [wsA, wsB, hubA]) ensureCurrentWeek(db, g, "2026-11-10");
    const legacy = Number(
      db
        .prepare(
          `INSERT INTO sprints (number, start_date, end_date, status, goal, scheduled_at, group_id)
           VALUES (1, '2026-11-10', '2026-11-16', 'planned', 'legacy goal', '2026-11-09T10:00:00Z', NULL)`,
        )
        .run().lastInsertRowid,
    );
    if (withMember) db.prepare("INSERT INTO sprint_members (sprint_id, user_id, target_sp) VALUES (?, ?, 0)").run(legacy, alice);

    const ev: Record<string, any[]> = { wsA: [], wsB: [], hubA: [] };
    const unsubs = [
      addClient({ userId: alice, groupId: wsA, send: (_e, d) => ev.wsA.push(JSON.parse(d)) }),
      addClient({ userId: carol, groupId: wsB, send: (_e, d) => ev.wsB.push(JSON.parse(d)) }),
      addClient({ userId: alice, groupId: hubA, send: (_e, d) => ev.hubA.push(JSON.parse(d)) }),
    ];
    try {
      await tick(db, ":memory:", { date: "2026-11-10", time: "12:00", weekday: 1 });
    } finally {
      for (const u of unsubs) u();
    }
    assert.equal(getSprint(db, legacy)!.status, "active");
    const relevant = (list: any[]) => list.filter((e) => ["sprint.changed", "planning.changed", "activity"].includes(e.type));
    assert.deepEqual(relevant(ev.wsA), []);
    assert.deepEqual(relevant(ev.wsB), []);
    assert.deepEqual(
      relevant(ev.hubA).map((e) => e.type),
      withMember ? ["sprint.changed", "planning.changed", "activity"] : [],
    );
    assert.deepEqual(
      sentKeys(db).filter((k) => k.startsWith("sprint-start:")),
      withMember ? [`sprint-start:${legacy}:${alice}`] : [],
    );
  }
});
