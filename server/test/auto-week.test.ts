import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb, type DB } from "../src/db/db.ts";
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
  const { db, alice, carol, wsA, wsB } = setupWorkspaces();

  // Case 1 (wsA): offline 3 weeks WITHOUT any planned sprint (Nov 9 -> Dec 2).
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
  assert.equal(listSprints(db, wsA).length, 2); // no ghost intermediate weeks invented
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", catchA.sprint.id, ruleA).length, 7);

  // Case 2 (wsB): offline 3 weeks WITH an intermediate planned sprint (b1: Nov 9, b2 planned: Nov 16, wake up Dec 2).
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
  // Both b1 and b2 preserved and closed cleanly in chronological order.
  assert.equal(getSprint(db, b1.id)!.status, "closed");
  assert.equal(getSprint(db, b2.id)!.status, "closed");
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

test("migration 40 is idempotent and safely skips unique index if legacy duplicates exist", () => {
  const db = openDb(":memory:");
  // Index created on clean DB.
  const idx = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'sprints_group_start_date'")
    .get() as { name: string } | undefined;
  assert.equal(idx?.name, "sprints_group_start_date");

  // Re-running migration40 is idempotent.
  migration40(db);
  migration40(db);

  // Duplicate (group_id, start_date) is rejected by the index.
  const gid = Number(db.prepare("INSERT INTO groups (name, kind, is_personal) VALUES ('W', 'shared', 0)").run().lastInsertRowid);
  db.prepare("INSERT INTO sprints (number, start_date, end_date, status, group_id) VALUES (1, '2026-11-16', '2026-11-22', 'active', ?)").run(gid);
  assert.throws(() =>
    db
      .prepare("INSERT INTO sprints (number, start_date, end_date, status, group_id) VALUES (2, '2026-11-16', '2026-11-22', 'planned', ?)")
      .run(gid),
  );

  // If a pre-existing DB already has duplicates (index dropped), migration40 does not fail or delete rows.
  db.exec("DROP INDEX sprints_group_start_date");
  db.prepare("INSERT INTO sprints (number, start_date, end_date, status, group_id) VALUES (2, '2026-11-16', '2026-11-22', 'closed', ?)").run(gid);
  assert.doesNotThrow(() => migration40(db));
  const count = (db.prepare("SELECT count(*) AS n FROM sprints WHERE group_id = ?").get(gid) as { n: number }).n;
  assert.equal(count, 2);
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
