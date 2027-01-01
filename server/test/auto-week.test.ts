import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { migrate, openDb, type DB } from "../src/db/db.ts";
import { migration40 } from "../src/db/migration40.ts";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { getSprint, getSprintByStatus, getTask, listSprints, listTasks, setAssignees } from "../src/db/repo.ts";
import { createEvent } from "../src/domain/events.ts";
import {
  activatePlannedSprint,
  cancelPlanning,
  doneSpByUser,
  ensureAllWeeks,
  ensureCurrentWeek,
  enterGrooming,
  finishPlanning,
  schedulePlanning,
  setStep,
  settleDoneTask,
  startPlanning,
} from "../src/domain/sprint.ts";
import { addDays, localNow, setTimeZone, today, weekStart } from "../src/domain/time.ts";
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

test("server offline catch-up: 3-week gap creates closed intermediate weeks chronologically with chained carry, snapshots, reports, and retro", async () => {
  // Decision (M1): each skipped calendar week between the last week and the current week is created
  // and closed in chronological order so every week has sprint_members, done_sp_snapshot, report,
  // and retro support. Recurring occurrences are NOT generated for past intermediate weeks to avoid
  // retroactive missed spam.
  const { db, cfg, alice, bob, carol, wsA, wsB } = setupWorkspaces();

  // Case 1 (wsA): exact example — last active week Nov 9 2026, wake up Dec 2 2026 (week Nov 30).
  // Expect closed intermediate weeks Nov 16 and Nov 23, then active week Nov 30.
  const ruleA = Number(
    db.prepare("INSERT INTO recurring_rules (title, freq, default_sp, group_id) VALUES ('A daily', 'daily', 1, ?)").run(wsA).lastInsertRowid,
  );
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(ruleA, alice);
  const a1 = ensureCurrentWeek(db, wsA, "2026-11-10").sprint;
  db.prepare("UPDATE sprint_members SET target_sp = 10 WHERE sprint_id = ? AND user_id = ?").run(a1.id, alice);
  db.prepare("UPDATE sprint_members SET target_sp = 6 WHERE sprint_id = ? AND user_id = ?").run(a1.id, bob);

  const aOpen = addTask(db, { title: "A long open", groupId: wsA, sprintId: a1.id, assignees: [alice], sp: 3, status: "in_progress" });
  const aDone = addTask(db, { title: "A done in w1", groupId: wsA, sprintId: a1.id, assignees: [alice], sp: 4, status: "done" });
  const aCancelled = addTask(db, {
    title: "A cancelled",
    groupId: wsA,
    sprintId: a1.id,
    assignees: [bob],
    sp: 2,
    cancelledAt: "2026-11-11T10:00:00Z",
  });
  const aBacklog = addTask(db, { title: "A backlog", groupId: wsA, sprintId: null, assignees: [alice], sp: 2 });

  // Log a done calendar event in the first skipped week (Nov 18) so its done_sp_snapshot is non-zero and checked against doneSpByUser.
  createEvent(
    db,
    {
      title: "Ara hafta etkinliği",
      note: "",
      kind: "other",
      date: "2026-11-18",
      startTime: null,
      endTime: null,
      attendeeIds: [bob],
      sp: 2,
      status: "done",
      groupId: wsA,
    },
    bob,
  );

  const catchA = ensureCurrentWeek(db, wsA, "2026-12-02"); // Wed of 2026-11-30..2026-12-06
  assert.equal(catchA.started, true);
  assert.equal(catchA.rolledOver, true);
  assert.equal(catchA.sprint.startDate, "2026-11-30");
  assert.equal(catchA.sprint.endDate, "2026-12-06");
  assert.equal(catchA.sprint.status, "active");

  const sprintsA = listSprints(db, wsA);
  assert.deepEqual(
    sprintsA.map((s) => [s.startDate, s.endDate, s.status]),
    [
      ["2026-11-09", "2026-11-15", "closed"],
      ["2026-11-16", "2026-11-22", "closed"],
      ["2026-11-23", "2026-11-29", "closed"],
      ["2026-11-30", "2026-12-06", "active"],
    ],
  );
  const [sNov9, sNov16, sNov23, sNov30] = sprintsA;
  assert.equal(sNov30.id, catchA.sprint.id);

  // Open task carried chained week-to-week: carriedFromSprintId points to immediately previous week (Nov 23).
  assert.equal(getTask(db, aOpen)!.sprintId, sNov30.id);
  assert.equal(getTask(db, aOpen)!.carriedFromSprintId, sNov23.id);
  assert.equal(getTask(db, aOpen)!.status, "in_progress");
  // Done, cancelled, and backlog tasks were NOT carried.
  assert.equal(getTask(db, aDone)!.sprintId, sNov9.id);
  assert.equal(getTask(db, aCancelled)!.sprintId, sNov9.id);
  assert.equal(getTask(db, aBacklog)!.sprintId, null);

  // Every closed intermediate week has sprint_members, inherited targetSp, closedAt, and done_sp_snapshot matching doneSpByUser.
  for (const closed of [sNov9, sNov16, sNov23]) {
    assert.ok(closed.closedAt, `week ${closed.startDate} must have closedAt`);
    assert.equal(closed.members.length, 2);
    assert.equal(closed.members.find((m) => m.userId === alice)!.targetSp, 10);
    assert.equal(closed.members.find((m) => m.userId === bob)!.targetSp, 6);
    const expected = doneSpByUser(db, closed.id);
    for (const m of closed.members) {
      assert.equal(m.doneSpSnapshot, expected.get(m.userId) ?? 0);
    }
  }
  assert.equal(sNov9.members.find((m) => m.userId === alice)!.doneSpSnapshot, 4);
  assert.equal(sNov16.members.find((m) => m.userId === bob)!.doneSpSnapshot, 2);
  assert.equal(sNov23.members.find((m) => m.userId === bob)!.doneSpSnapshot, 0);

  // Recurring occurrences: NOT generated for past intermediate weeks (no retroactive missed spam), generated for current week.
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", sNov16.id, ruleA).length, 0);
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", sNov23.id, ruleA).length, 0);
  const nov30Rec = listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", sNov30.id, ruleA);
  assert.equal(nov30Rec.length, 7);
  assert.ok(nov30Rec.every((t) => t.unplannedAt === null));

  // Verify HTTP API: GET /api/sprints/:id/report returns 200 and GET/POST /api/retro/:id work on closed intermediate weeks.
  const app = createApp(db, cfg);
  const aliceSess = createSession(db, alice).id;
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: {
        cookie: `la_session=${aliceSess}`,
        "x-group-id": String(wsA),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };
  for (const mid of [sNov16, sNov23]) {
    const rep = await req("GET", `/api/sprints/${mid.id}/report`);
    assert.equal(rep.status, 200);
    assert.equal(rep.data.stats.sprint.id, mid.id);
    const retroGet = await req("GET", `/api/retro/${mid.id}`);
    assert.equal(retroGet.status, 200);
    assert.deepEqual(retroGet.data, []);
    const retroPost = await req("POST", `/api/retro/${mid.id}`, { kind: "good", text: "Ara hafta notu" });
    assert.equal(retroPost.status, 201);
    assert.equal(retroPost.data.sprintId, mid.id);
  }

  // Also test GET /api/sprints end-to-end with a 3-week gap anchored to real today() so GET /api/sprints lists all 4 weeks.
  const todayStart = weekStart(today());
  const w0Date = addDays(todayStart, -21);
  ensureCurrentWeek(db, wsB, addDays(w0Date, 1));
  ensureCurrentWeek(db, wsB, today());
  const carolSess = createSession(db, carol).id;
  const listRes = await app.request("/api/sprints", {
    headers: { cookie: `la_session=${carolSess}`, "x-group-id": String(wsB) },
  });
  assert.equal(listRes.status, 200);
  const listed = (await listRes.json()) as { sprint: { id: number; startDate: string; status: string } }[];
  assert.deepEqual(
    listed.map((x) => [x.sprint.startDate, x.sprint.status]),
    [
      [addDays(todayStart, -21), "closed"],
      [addDays(todayStart, -14), "closed"],
      [addDays(todayStart, -7), "closed"],
      [todayStart, "active"],
    ],
  );
  for (const mid of listed.slice(1, 3)) {
    const rep = await app.request(`/api/sprints/${mid.sprint.id}/report`, {
      headers: { cookie: `la_session=${carolSess}`, "x-group-id": String(wsB) },
    });
    assert.equal(rep.status, 200);
  }
});

test("offline catch-up preserves intermediate planned sprints (groomed & ungroomed) and reuses existing closed sprints without duplicates", () => {
  const { db, alice, bob, carol, wsA, wsB, createGroup } = setupWorkspaces();

  // Case 1 (wsA): active Nov 9 + groomed scheduled planned Nov 16 (with early-settled done task, dropped backlog task,
  // and pre-generated recurring occurrences) + skipped Nov 23 -> wake Dec 2 (Nov 30).
  const ruleA = Number(
    db.prepare("INSERT INTO recurring_rules (title, freq, default_sp, group_id) VALUES ('A daily', 'daily', 1, ?)").run(wsA).lastInsertRowid,
  );
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(ruleA, alice);
  const a1 = ensureCurrentWeek(db, wsA, "2026-11-10").sprint;
  const aOpen = addTask(db, { title: "A carried", groupId: wsA, sprintId: a1.id, assignees: [alice], sp: 2 });
  const aDrop = addTask(db, { title: "A dropped to backlog", groupId: wsA, sprintId: a1.id, assignees: [alice], sp: 2 });
  const aDoneEarly = addTask(db, { title: "A done early", groupId: wsA, sprintId: a1.id, assignees: [alice], sp: 3 });
  const aFromBacklog = addTask(db, { title: "A groomed", groupId: wsA, sprintId: null, assignees: [bob], sp: 3 });
  const a2 = startPlanning(db, "2026-11-12", wsA); // 2026-11-16..2026-11-22
  setStep(db, "grooming", wsA);
  db.prepare("UPDATE tasks SET sprint_id = NULL, carried_from_sprint_id = NULL WHERE id = ?").run(aDrop);
  db.prepare("UPDATE tasks SET sprint_id = ? WHERE id = ?").run(a2.id, aFromBacklog);
  schedulePlanning(db, "2026-11-12", wsA);
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(aDoneEarly);

  const catchA = ensureCurrentWeek(db, wsA, "2026-12-02");
  const sprintsA = listSprints(db, wsA);
  assert.deepEqual(
    sprintsA.map((s) => [s.startDate, s.status]),
    [
      ["2026-11-09", "closed"],
      ["2026-11-16", "closed"],
      ["2026-11-23", "closed"],
      ["2026-11-30", "active"],
    ],
  );
  const [, sA2, sA3, sA4] = sprintsA;
  assert.equal(sA2.id, a2.id); // existing planned sprint preserved in chronological slot
  assert.equal(sA4.id, catchA.sprint.id);
  // Grooming choices preserved: aDrop stays in backlog; aDoneEarly settled back to a1.
  assert.equal(getTask(db, aDrop)!.sprintId, null);
  assert.equal(getTask(db, aDoneEarly)!.sprintId, a1.id);
  assert.equal(getSprint(db, a1.id)!.members.find((m) => m.userId === alice)!.doneSpSnapshot, 3);
  // Open non-recurring tasks chained through a2 -> a3 -> a4.
  assert.equal(getTask(db, aOpen)!.sprintId, sA4.id);
  assert.equal(getTask(db, aOpen)!.carriedFromSprintId, sA3.id);
  assert.equal(getTask(db, aFromBacklog)!.sprintId, sA4.id);
  assert.equal(getTask(db, aFromBacklog)!.carriedFromSprintId, sA3.id);
  // Existing recurring occurrences on groomed a2 are preserved & marked missed; skipped a3 gets 0; current a4 gets 7.
  const a2Rec = listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", a2.id, ruleA);
  assert.equal(a2Rec.length, 7);
  assert.ok(a2Rec.every((t) => t.missedAt !== null));
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", sA3.id, ruleA).length, 0);
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", sA4.id, ruleA).length, 7);

  // Case 2 (wsB): ungroomed past planned sprint (still at 'retro' step) does NOT generate retroactive recurring occurrences.
  const ruleB = Number(
    db.prepare("INSERT INTO recurring_rules (title, freq, default_sp, group_id) VALUES ('B daily', 'daily', 1, ?)").run(wsB).lastInsertRowid,
  );
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(ruleB, carol);
  const b1 = ensureCurrentWeek(db, wsB, "2026-11-10").sprint;
  const bOpen = addTask(db, { title: "B open", groupId: wsB, sprintId: b1.id, assignees: [carol], sp: 2 });
  const b2 = startPlanning(db, "2026-11-12", wsB); // stays in 'retro' (groomedAt == null)
  assert.equal(b2.groomedAt, null);

  ensureCurrentWeek(db, wsB, "2026-12-02");
  const sprintsB = listSprints(db, wsB);
  assert.deepEqual(
    sprintsB.map((s) => [s.startDate, s.status]),
    [
      ["2026-11-09", "closed"],
      ["2026-11-16", "closed"],
      ["2026-11-23", "closed"],
      ["2026-11-30", "active"],
    ],
  );
  assert.equal(sprintsB[1].id, b2.id);
  // No retroactive recurring occurrences generated for ungroomed past b2 or skipped b3; current week b4 has 7.
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", b2.id, ruleB).length, 0);
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", sprintsB[2].id, ruleB).length, 0);
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", sprintsB[3].id, ruleB).length, 7);
  assert.equal(getTask(db, bOpen)!.sprintId, sprintsB[3].id);
  assert.equal(getTask(db, bOpen)!.carriedFromSprintId, sprintsB[2].id);

  // Case 3 (wsC): existing closed intermediate sprint (Nov 16) is reused/traversed without duplicate (group_id, start_date).
  const wsC = createGroup("Kişisel C", "private", [alice]);
  const c1 = ensureCurrentWeek(db, wsC, "2026-11-10").sprint;
  const cOpen = addTask(db, { title: "C open", groupId: wsC, sprintId: c1.id, assignees: [alice], sp: 2 });
  const existingClosedId = Number(
    db
      .prepare(
        `INSERT INTO sprints (number, start_date, end_date, status, goal, closed_at, group_id)
         VALUES (2, '2026-11-16', '2026-11-22', 'closed', 'Mevcut kapalı hafta', '2026-11-22T20:00:00Z', ?)`,
      )
      .run(wsC).lastInsertRowid,
  );
  const cDoneMid = addTask(db, { title: "C done mid", groupId: wsC, sprintId: existingClosedId, assignees: [alice], sp: 5, status: "done" });

  ensureCurrentWeek(db, wsC, "2026-12-02");
  const sprintsC = listSprints(db, wsC);
  assert.deepEqual(
    sprintsC.map((s) => [s.startDate, s.status]),
    [
      ["2026-11-09", "closed"],
      ["2026-11-16", "closed"],
      ["2026-11-23", "closed"],
      ["2026-11-30", "active"],
    ],
  );
  assert.equal(sprintsC[1].id, existingClosedId);
  assert.equal(sprintsC[1].goal, "Mevcut kapalı hafta");
  assert.equal(sprintsC[1].closedAt, "2026-11-22T20:00:00Z");
  assert.equal(sprintsC[1].members.find((m) => m.userId === alice)!.doneSpSnapshot, 5);
  assert.equal(getTask(db, cDoneMid)!.sprintId, existingClosedId);
  assert.equal(getTask(db, cOpen)!.sprintId, sprintsC[3].id);
  assert.equal(getTask(db, cOpen)!.carriedFromSprintId, sprintsC[2].id);
});

test("long outage (>104 weeks) caps at most recent 104 intermediate weeks, logs warning, preserves pre-cap planned sprint, carries directly, and finishes under 2s", () => {
  const { db, alice, bob, wsA, wsB, carol } = setupWorkspaces();

  // wsA: 120-week gap (2024-08-12 -> 2026-12-02, current week 2026-11-30) with NO planned sprints.
  const ruleA = Number(
    db.prepare("INSERT INTO recurring_rules (title, freq, default_sp, group_id) VALUES ('Daily', 'daily', 1, ?)").run(wsA).lastInsertRowid,
  );
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(ruleA, alice);
  const a1 = ensureCurrentWeek(db, wsA, "2024-08-13").sprint; // 2024-08-12..2024-08-18
  db.prepare("UPDATE sprint_members SET target_sp = 11 WHERE sprint_id = ? AND user_id = ?").run(a1.id, alice);
  db.prepare("UPDATE sprint_members SET target_sp = 7 WHERE sprint_id = ? AND user_id = ?").run(a1.id, bob);
  const aOpen = addTask(db, { title: "Long outage open task", groupId: wsA, sprintId: a1.id, assignees: [alice], sp: 3 });

  // wsB: >104-week gap WITH a user-created planned sprint older than the 104-week cap (must NOT be lost).
  const b1 = ensureCurrentWeek(db, wsB, "2024-08-13").sprint; // 2024-08-12..2024-08-18
  const bOpen = addTask(db, { title: "B open", groupId: wsB, sprintId: b1.id, assignees: [carol], sp: 2 });
  const bGroomed = addTask(db, { title: "B groomed", groupId: wsB, sprintId: null, assignees: [carol], sp: 4 });
  const bPreCapPlanned = startPlanning(db, "2024-08-15", wsB); // 2024-08-19..2024-08-25 (older than capStart 2024-12-02)
  setStep(db, "grooming", wsB);
  db.prepare("UPDATE tasks SET sprint_id = ? WHERE id = ?").run(bPreCapPlanned.id, bGroomed);
  schedulePlanning(db, "2024-08-15", wsB);

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  let elapsedMs = 0;
  try {
    const t0 = performance.now();
    const resA = ensureCurrentWeek(db, wsA, "2026-12-02");
    const resB = ensureCurrentWeek(db, wsB, "2026-12-02");
    elapsedMs = performance.now() - t0;

    assert.equal(resA.started, true);
    assert.equal(resA.rolledOver, true);
    assert.equal(resB.started, true);
    assert.equal(resB.rolledOver, true);
  } finally {
    console.warn = origWarn;
  }

  assert.ok(elapsedMs < 2000, `Expected < 2000ms for >104-week catch-up, got ${elapsedMs.toFixed(1)}ms`);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /104/);
  assert.match(warnings[1], /104/);

  const capStart = addDays("2026-11-30", -104 * 7); // 2024-12-02

  // wsA: 1 original (2024-08-12) + 104 capped intermediate weeks (capStart..2026-11-23) + 1 current (2026-11-30) = 106.
  const sprintsA = listSprints(db, wsA);
  assert.equal(sprintsA.length, 106);
  assert.equal(sprintsA[0].startDate, "2024-08-12");
  assert.equal(sprintsA[0].status, "closed");
  assert.equal(sprintsA[1].startDate, capStart);
  assert.equal(sprintsA[1].status, "closed");
  assert.equal(sprintsA[104].startDate, "2026-11-23");
  assert.equal(sprintsA[104].status, "closed");
  assert.equal(sprintsA[105].startDate, "2026-11-30");
  assert.equal(sprintsA[105].status, "active");
  // Open task carried from last real week directly into capStart, then chained to current week.
  assert.equal(getTask(db, aOpen)!.sprintId, sprintsA[105].id);
  assert.equal(getTask(db, aOpen)!.carriedFromSprintId, sprintsA[104].id);
  // No recurring occurrences in any of the 104 intermediate weeks; 7 in current week.
  const midRecCount = (
    db
      .prepare(
        `SELECT count(*) AS n FROM tasks WHERE group_id = ? AND recurring_rule_id = ? AND sprint_id NOT IN (?, ?)`,
      )
      .get(wsA, ruleA, a1.id, sprintsA[105].id) as { n: number }
  ).n;
  assert.equal(midRecCount, 0);
  assert.equal(listTasks(db, "t.sprint_id = ? AND t.recurring_rule_id = ?", sprintsA[105].id, ruleA).length, 7);

  // wsB: 1 original (2024-08-12) + 1 preserved pre-cap planned (2024-08-19) + 104 capped intermediate + 1 current = 107.
  const sprintsB = listSprints(db, wsB);
  assert.equal(sprintsB.length, 107);
  assert.equal(sprintsB[0].id, b1.id);
  assert.equal(sprintsB[1].id, bPreCapPlanned.id);
  assert.equal(sprintsB[1].startDate, "2024-08-19");
  assert.equal(sprintsB[1].status, "closed");
  assert.equal(sprintsB[2].startDate, capStart);
  assert.equal(sprintsB[106].startDate, "2026-11-30");
  assert.equal(sprintsB[106].status, "active");
  // Both original open task and pre-cap groomed task carried all the way to current week.
  assert.equal(getTask(db, bOpen)!.sprintId, sprintsB[106].id);
  assert.equal(getTask(db, bOpen)!.carriedFromSprintId, sprintsB[105].id);
  assert.equal(getTask(db, bGroomed)!.sprintId, sprintsB[106].id);
  assert.equal(getTask(db, bGroomed)!.carriedFromSprintId, sprintsB[105].id);

  // Re-running after catch-up is strictly idempotent (no duplicates, no warnings).
  const again = ensureCurrentWeek(db, wsA, "2026-12-02");
  assert.equal(again.started, false);
  assert.equal(again.rolledOver, false);
  assert.equal(listSprints(db, wsA).length, 106);
});

test("multi-group catch-up independence and single event/push emission in scheduler across multi-week gap", async () => {
  const { db, alice, bob, carol, wsA, wsB, createGroup } = setupWorkspaces();
  const hubA = createGroup("Alice hub", "private", [alice]);
  const hubC = createGroup("Carol hub", "private", [carol]);
  const wsFresh = createGroup("Yeni Alan", "shared", [bob]); // zero sprint history

  // wsA has a 3-week gap (Nov 9 -> Dec 2); wsB has a 1-week gap (Nov 23 -> Dec 2); hubs have 1-week gap; wsFresh has 0 history.
  const a1 = ensureCurrentWeek(db, wsA, "2026-11-10").sprint;
  ensureCurrentWeek(db, wsB, "2026-11-24");
  ensureCurrentWeek(db, hubA, "2026-11-24");
  ensureCurrentWeek(db, hubC, "2026-11-24");
  // Cross-group bad data sitting on wsA's sprint must NOT be touched (#319).
  const foreignTask = addTask(db, { title: "Foreign task", groupId: wsB, sprintId: a1.id, assignees: [carol], sp: 2 });

  const evWsA: any[] = [];
  const evHubA: any[] = [];
  const evWsB: any[] = [];
  const evHubC: any[] = [];
  const unsubs = [
    addClient({ userId: bob, groupId: wsA, send: (_e, d) => evWsA.push(JSON.parse(d)) }),
    addClient({ userId: alice, groupId: hubA, send: (_e, d) => evHubA.push(JSON.parse(d)) }),
    addClient({ userId: carol, groupId: wsB, send: (_e, d) => evWsB.push(JSON.parse(d)) }),
    addClient({ userId: carol, groupId: hubC, send: (_e, d) => evHubC.push(JSON.parse(d)) }),
  ];

  try {
    await tick(db, ":memory:", { date: "2026-12-02", time: "10:00", weekday: 2 });
  } finally {
    for (const u of unsubs) u();
  }

  // Independent sprint histories per workspace.
  assert.deepEqual(
    listSprints(db, wsA).map((s) => [s.startDate, s.status]),
    [
      ["2026-11-09", "closed"],
      ["2026-11-16", "closed"],
      ["2026-11-23", "closed"],
      ["2026-11-30", "active"],
    ],
  );
  assert.deepEqual(
    listSprints(db, wsB).map((s) => [s.startDate, s.status]),
    [
      ["2026-11-23", "closed"],
      ["2026-11-30", "active"],
    ],
  );
  // Brand-new workspace with no history gets ONLY the current week (no intermediate weeks).
  assert.deepEqual(
    listSprints(db, wsFresh).map((s) => [s.startDate, s.status]),
    [["2026-11-30", "active"]],
  );
  // Cross-group task untouched (#319).
  assert.equal(getTask(db, foreignTask)!.sprintId, a1.id);

  const activeA = getSprintByStatus(db, "active", wsA)!;
  const activeB = getSprintByStatus(db, "active", wsB)!;

  // Scheduler emits ONLY ONE sprint.changed, ONE planning.changed, and ONE activity per workspace (NOT per intermediate week).
  assert.equal(evWsA.filter((e) => e.type === "sprint.changed").length, 1);
  assert.equal(evWsA.filter((e) => e.type === "planning.changed").length, 1);
  assert.equal(evWsA.filter((e) => e.type === "activity").length, 1);
  assert.equal(evWsA.find((e) => e.type === "sprint.changed").data.activeSprint.id, activeA.id);
  // Personal hub of Alice receives wsA's single event set + hubA's own single event set (never per intermediate week).
  assert.equal(evHubA.filter((e) => e.type === "sprint.changed" && e.data.activeSprint?.id === activeA.id).length, 1);
  assert.equal(evHubA.filter((e) => e.type === "activity" && e.data.entityId === activeA.id).length, 1);
  // wsB and Carol's hub never receive wsA events.
  assert.equal(evWsB.filter((e) => e.type === "sprint.changed").length, 1);
  assert.equal(evWsB.find((e) => e.type === "sprint.changed").data.activeSprint.id, activeB.id);
  assert.ok(!evHubC.some((e) => e.type === "sprint.changed" && e.data.activeSprint?.id === activeA.id));

  // Activity table has ONLY ONE row for wsA (for activeA, none for intermediate weeks).
  const actsA = (
    db
      .prepare("SELECT entity_id FROM activity WHERE entity = 'sprint' AND group_id = ?")
      .all(wsA) as { entity_id: number }[]
  ).map((r) => r.entity_id);
  assert.deepEqual(actsA, [activeA.id]);

  // Push notifications sent ONLY ONCE per member of wsA (for activeA, never for closed intermediate weeks).
  const keys = sentKeys(db).filter((k) => k.startsWith("sprint-start:"));
  assert.ok(keys.includes(`sprint-start:${activeA.id}:${alice}`));
  assert.ok(keys.includes(`sprint-start:${activeA.id}:${bob}`));
  for (const closed of listSprints(db, wsA).filter((s) => s.status === "closed")) {
    assert.ok(!keys.some((k) => k.startsWith(`sprint-start:${closed.id}:`)));
  }

  // Re-running tick creates no duplicates and emits nothing more.
  const countBefore = listSprints(db, wsA).length;
  await tick(db, ":memory:", { date: "2026-12-02", time: "10:01", weekday: 2 });
  assert.equal(listSprints(db, wsA).length, countBefore);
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

  // 1. Normal path: clean DB creates unique index and records latest version.
  const db = openDb(":memory:");
  assert.equal(hasIndex(db), true);
  assert.equal(schemaVersion(db), MIGRATIONS.length);

  // Re-running migration40 / migrate is idempotent.
  assert.equal(migration40(db), true);
  migrate(db);
  assert.equal(schemaVersion(db), MIGRATIONS.length);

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

    // Resolve duplicate manually; next boot creates the index and advances schema_version with no warning.
    db.prepare("UPDATE sprints SET start_date = '2026-11-09', end_date = '2026-11-15' WHERE id = ?").run(s2Id);
    assert.doesNotThrow(() => migrate(db));
    assert.equal(schemaVersion(db), MIGRATIONS.length);
    assert.equal(hasIndex(db), true);
    assert.equal(warnings.length, 2);

    // 3. Partial migration path: index already exists while schema_version is 39 -> advances cleanly.
    db.prepare("UPDATE schema_version SET version = 39").run();
    assert.doesNotThrow(() => migrate(db));
    assert.equal(schemaVersion(db), MIGRATIONS.length);
    assert.equal(hasIndex(db), true);
    assert.equal(warnings.length, 2);

    // 4. Legacy v40+ DB missing the index: warns while duplicates exist, creates index once duplicates are gone.
    db.exec("DROP INDEX sprints_group_start_date");
    db.prepare("UPDATE sprints SET start_date = '2026-11-16', end_date = '2026-11-22' WHERE id = ?").run(s2Id);
    assert.doesNotThrow(() => migrate(db));
    assert.equal(schemaVersion(db), MIGRATIONS.length);
    assert.equal(hasIndex(db), false);
    assert.equal(warnings.length, 3);

    db.prepare("UPDATE sprints SET start_date = '2026-11-09', end_date = '2026-11-15' WHERE id = ?").run(s2Id);
    assert.doesNotThrow(() => migrate(db));
    assert.equal(schemaVersion(db), MIGRATIONS.length);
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


test("H1: scheduled legacy NULL-group sprint closes only the previous NULL-group active sprint", async () => {
  const { db, alice, wsA } = setupWorkspaces();
  const insert = (start: string, end: string, status: string, scheduled: string | null = null) =>
    Number(
      db
        .prepare("INSERT INTO sprints (number, start_date, end_date, status, scheduled_at, group_id) VALUES (1, ?, ?, ?, ?, NULL)")
        .run(start, end, status, scheduled)
        .lastInsertRowid,
    );
  const legacyOld = insert("2026-11-02", "2026-11-08", "active");
  const legacyNew = insert("2026-11-09", "2026-11-15", "planned", "2026-11-08T10:00:00Z");
  const shared = ensureCurrentWeek(db, wsA, "2026-11-10").sprint; // newer id than the legacy active sprint
  const sharedTask = addTask(db, { title: "S task", groupId: wsA, sprintId: shared.id, assignees: [alice] });
  const legacyTask = addTask(db, { title: "legacy task", groupId: wsA, sprintId: legacyOld, assignees: [] });
  db.prepare("UPDATE tasks SET group_id = NULL WHERE id = ?").run(legacyTask);

  await tick(db, ":memory:", { date: "2026-11-10", time: "12:00", weekday: 1 });

  // (a) Workspace S keeps its active week and its task.
  assert.equal(getSprint(db, shared.id)!.status, "active");
  assert.equal(getTask(db, sharedTask)!.sprintId, shared.id);
  // (b) The previous legacy sprint closes; only the newly started legacy sprint is active.
  assert.equal(getSprint(db, legacyOld)!.status, "closed");
  assert.equal(getSprint(db, legacyNew)!.status, "active");
  assert.deepEqual(
    (db.prepare("SELECT id FROM sprints WHERE group_id IS NULL AND status = 'active'").all() as { id: number }[]).map((r) => r.id),
    [legacyNew],
  );
  assert.equal(getTask(db, legacyTask)!.sprintId, legacyNew);
});

test("H1: activatePlannedSprint without a workspace uses the planned sprint's own workspace", () => {
  const { db, wsA } = setupWorkspaces();
  const legacyOld = Number(
    db.prepare("INSERT INTO sprints (number, start_date, end_date, status) VALUES (1, '2026-11-02', '2026-11-08', 'active')").run().lastInsertRowid,
  );
  const shared = ensureCurrentWeek(db, wsA, "2026-11-10").sprint;
  const legacyNew = Number(
    db.prepare("INSERT INTO sprints (number, start_date, end_date, status) VALUES (2, '2026-11-09', '2026-11-15', 'planned')").run().lastInsertRowid,
  );
  assert.equal(activatePlannedSprint(db).id, legacyNew);
  assert.equal(getSprint(db, shared.id)!.status, "active");
  assert.equal(getSprint(db, legacyOld)!.status, "closed");
});

test("reopening a closed week does not pull back tasks previously carried out of it", () => {
  const { db, alice, wsA, wsB, carol } = setupWorkspaces();
  const week = ensureCurrentWeek(db, wsA, "2026-11-10").sprint;
  const later = Number(
    db
      .prepare("INSERT INTO sprints (number, start_date, end_date, status, group_id) VALUES (2, '2026-11-16', '2026-11-22', 'planned', ?)")
      .run(wsA)
      .lastInsertRowid,
  );
  const carried = addTask(db, { title: "carried", groupId: wsA, sprintId: later, assignees: [alice] });
  db.prepare("UPDATE tasks SET carried_from_sprint_id = ? WHERE id = ?").run(week.id, carried);
  const movedToBacklog = addTask(db, { title: "backlog", groupId: wsA, sprintId: null, assignees: [alice] });
  db.prepare("UPDATE tasks SET carried_from_sprint_id = ? WHERE id = ?").run(week.id, movedToBacklog);
  db.prepare("UPDATE sprints SET status = 'closed', closed_at = ? WHERE id = ?").run("2026-11-11T10:00:00Z", week.id);
  const other = ensureCurrentWeek(db, wsB, "2026-11-10").sprint;
  const otherTask = addTask(db, { title: "other", groupId: wsB, sprintId: other.id, assignees: [carol] });

  const reopened = ensureCurrentWeek(db, wsA, "2026-11-12").sprint;
  assert.equal(reopened.id, week.id);
  assert.equal(reopened.status, "active");
  assert.equal(getTask(db, carried)!.sprintId, later);
  assert.equal(getTask(db, movedToBacklog)!.sprintId, null);
  assert.equal(getTask(db, otherTask)!.sprintId, other.id);
});

test("outage over 104 weeks carries every open task directly into the first created intermediate week", () => {
  const { db, alice, wsA, wsB, carol } = setupWorkspaces();
  const first = ensureCurrentWeek(db, wsA, "2024-08-13").sprint;
  const open = [
    addTask(db, { title: "todo", groupId: wsA, sprintId: first.id, assignees: [alice], status: "todo" }),
    addTask(db, { title: "in progress", groupId: wsA, sprintId: first.id, assignees: [alice], status: "in_progress" }),
    addTask(db, { title: "another todo", groupId: wsA, sprintId: first.id, assignees: [], status: "todo" }),
  ];
  const backlog = addTask(db, { title: "backlog", groupId: wsA, sprintId: null, assignees: [alice] });
  const done = addTask(db, { title: "done", groupId: wsA, sprintId: first.id, assignees: [alice], status: "done" });
  const cancelled = addTask(db, { title: "cancelled", groupId: wsA, sprintId: first.id, assignees: [alice], cancelledAt: "2024-08-14T10:00:00Z" });
  const other = ensureCurrentWeek(db, wsB, "2026-11-30").sprint;
  const foreign = addTask(db, { title: "foreign", groupId: wsB, sprintId: first.id, assignees: [carol] });

  db.exec(`CREATE TEMP TABLE carry_trace (task_id INTEGER, old_sprint INTEGER, new_sprint INTEGER, carried_from INTEGER);
    CREATE TEMP TRIGGER trace_carry AFTER UPDATE OF sprint_id ON tasks
    WHEN OLD.sprint_id IS NOT NEW.sprint_id
    BEGIN
      INSERT INTO carry_trace VALUES (NEW.id, OLD.sprint_id, NEW.sprint_id, NEW.carried_from_sprint_id);
    END;`);

  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    ensureCurrentWeek(db, wsA, "2026-12-02");
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
  const weeks = listSprints(db, wsA).sort((a, b) => a.startDate.localeCompare(b.startDate));
  assert.equal(weeks.length, 106);
  const firstCreated = weeks[1];
  assert.equal(firstCreated.startDate, addDays("2026-11-30", -104 * 7));

  for (const id of open) {
    const trace = db.prepare("SELECT old_sprint, new_sprint, carried_from FROM carry_trace WHERE task_id = ? ORDER BY rowid").all(id) as {
      old_sprint: number; new_sprint: number; carried_from: number;
    }[];
    assert.deepEqual(
      { ...trace[0] },
      { old_sprint: first.id, new_sprint: firstCreated.id, carried_from: first.id },
    );
    assert.equal(trace.length, 105);
    assert.equal(getTask(db, id)!.sprintId, weeks[105].id);
  }
  assert.equal(getTask(db, open[1])!.status, "in_progress");
  assert.equal(getTask(db, backlog)!.sprintId, null);
  assert.equal(getTask(db, done)!.sprintId, first.id);
  assert.equal(getTask(db, cancelled)!.sprintId, first.id);
  assert.equal(getTask(db, foreign)!.sprintId, first.id);
  assert.equal(getSprint(db, other.id)!.status, "active");
});

test("concurrent catch-up and reruns reuse existing weeks without violating the unique week index", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { spawn } = await import("node:child_process");
  const { DatabaseSync } = await import("node:sqlite");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "la-week-race-"));
  const dbPath = path.join(dir, "test.db");
  let db: DB | null = null;
  try {
    db = openDb(dbPath);
    const groups = [1, 2].map((n) =>
      Number(db!.prepare("INSERT INTO groups (name, kind, is_personal) VALUES (?, 'shared', 0)").run("G" + n).lastInsertRowid),
    );
    const initial = groups.map((g) => ensureCurrentWeek(db!, g, "2026-11-10").sprint);
    const tasks = groups.map((g, i) => addTask(db!, { title: "open " + g, groupId: g, sprintId: initial[i].id, assignees: [] }));
    const closed = Number(
      db.prepare("INSERT INTO sprints (number, start_date, end_date, status, closed_at, group_id) VALUES (2, '2026-11-16', '2026-11-22', 'closed', '2026-11-22T20:00:00Z', ?)").run(groups[0]).lastInsertRowid,
    );
    const planned = Number(
      db.prepare("INSERT INTO sprints (number, start_date, end_date, status, groomed_at, group_id) VALUES (3, '2026-11-23', '2026-11-29', 'planned', '2026-11-15T10:00:00Z', ?)").run(groups[0]).lastInsertRowid,
    );

    const moduleUrl = new URL("../src/domain/sprint.ts", import.meta.url).href;
    const dbUrl = new URL("../src/db/db.ts", import.meta.url).href;
    const gate = path.join(dir, "go");
    const children = [0, 1, 2].map(() => {
      const ready = path.join(dir, "ready-" + Math.random().toString(36).slice(2));
      const code = `
        import fs from "node:fs";
        const { openDb } = await import(process.env.DB_URL);
        const { ensureAllWeeks } = await import(process.env.SPRINT_URL);
        const db = openDb(process.env.TEST_DB);
        fs.writeFileSync(process.env.READY, "1");
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(process.env.GATE)) Atomics.wait(wait, 0, 0, 5);
        const results = ensureAllWeeks(db, "2026-12-02");
        console.log(JSON.stringify(results.map((r) => r.started)));
        db.close();
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
        env: { ...process.env, DB_URL: dbUrl, SPRINT_URL: moduleUrl, TEST_DB: dbPath, READY: ready, GATE: gate },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (c) => { out += c; });
      child.stderr.on("data", (c) => { err += c; });
      const done = new Promise<boolean[]>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (status) => {
          if (status !== 0) reject(new Error("child failed: " + err + out));
          else resolve(JSON.parse(out.trim().split(String.fromCharCode(10)).pop()!));
        });
      });
      return { child, ready, done };
    });
    try {
      const deadline = Date.now() + 15000;
      while (!children.every((c) => fs.existsSync(c.ready))) {
        if (Date.now() > deadline) throw new Error("children did not become ready");
        await new Promise((r) => setTimeout(r, 10));
      }
      fs.writeFileSync(gate, "1");
      const results = await Promise.all(children.map((c) => c.done));
      // Each workspace starts the new week in exactly one of the competing processes.
      assert.equal(results.flat().filter(Boolean).length, 2);
    } finally {
      for (const c of children) if (c.child.exitCode === null) c.child.kill();
    }

    const state = () => JSON.stringify({
      sprints: db!.prepare("SELECT * FROM sprints ORDER BY id").all(),
      tasks: db!.prepare("SELECT id, sprint_id, carried_from_sprint_id FROM tasks ORDER BY id").all(),
    });
    const before = state();
    for (let i = 0; i < 2; i++) {
      assert.ok(ensureAllWeeks(db, "2026-12-02").every((r) => !r.started));
    }
    assert.equal(state(), before);

    for (const [i, g] of groups.entries()) {
      const rows = db.prepare("SELECT id, start_date, status FROM sprints WHERE group_id = ? ORDER BY start_date").all(g) as {
        id: number; start_date: string; status: string;
      }[];
      assert.deepEqual(rows.map((r) => r.start_date), ["2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30"]);
      assert.deepEqual(rows.map((r) => r.status), ["closed", "closed", "closed", "active"]);
      assert.equal(getTask(db, tasks[i])!.sprintId, rows[3].id);
      assert.equal(getTask(db, tasks[i])!.carriedFromSprintId, rows[2].id);
      if (i === 0) {
        assert.equal(rows[1].id, closed);
        assert.equal(rows[2].id, planned);
      }
    }
    assert.deepEqual(
      db.prepare("SELECT group_id, start_date FROM sprints WHERE group_id IS NOT NULL GROUP BY group_id, start_date HAVING count(*) > 1").all(),
      [],
    );

    // The unique index is still enforced, and another connection cannot write while BEGIN IMMEDIATE holds the lock.
    assert.throws(
      () => db!.prepare("INSERT INTO sprints (number, start_date, end_date, status, group_id) VALUES (99, '2026-11-16', '2026-11-22', 'closed', ?)").run(groups[0]),
      /UNIQUE constraint failed/,
    );
    const locker = new DatabaseSync(dbPath);
    try {
      locker.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");
      db.exec("PRAGMA busy_timeout = 0;");
      const locked = state();
      assert.throws(() => ensureCurrentWeek(db!, groups[0], "2026-12-09"), /locked|busy/i);
      assert.equal(state(), locked);
      locker.exec("ROLLBACK");
    } finally {
      locker.close();
    }
    assert.equal(ensureCurrentWeek(db, groups[0], "2026-12-09").sprint.startDate, "2026-12-07");
  } finally {
    if (db) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setupPlanningHttp() {
  const ctx = setupWorkspaces();
  const app = createApp(ctx.db, ctx.cfg);
  const sid = createSession(ctx.db, ctx.alice).id;
  const call = async (method: string, path: string, body?: unknown, groupId = ctx.wsA) => {
    const res = await app.request(path, {
      method,
      headers: {
        cookie: `la_session=${sid}`,
        "x-group-id": String(groupId),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };
  return { ...ctx, app, call };
}

test("planning HTTP routes isolate workspace S from a newer NULL-group planned sprint (S has its own planned sprint)", async () => {
  const currentStart = weekStart(today());
  const nextStart = addDays(currentStart, 7);
  const nextEnd = addDays(nextStart, 6);

  const initCase = () => {
    const ctx = setupPlanningHttp();
    const { db, wsA, alice } = ctx;
    const activeS = ensureCurrentWeek(db, wsA).sprint;
    const taskS = addTask(db, { title: "S open task", groupId: wsA, sprintId: activeS.id, assignees: [alice], sp: 2 });
    const plannedS = startPlanning(db, today(), wsA);
    assert.equal(plannedS.startDate, nextStart);
    assert.equal(plannedS.planningStep, "retro");
    // Insert a newer NULL-group planned sprint (higher id than plannedS).
    const plannedNullId = Number(
      db
        .prepare(
          `INSERT INTO sprints (number, start_date, end_date, status, goal, planning_step, group_id)
           VALUES (99, ?, ?, 'planned', 'legacy plan', 'retro', NULL)`,
        )
        .run(nextStart, nextEnd).lastInsertRowid,
    );
    assert.ok(plannedNullId > plannedS.id);
    const snapNull = () => ({ ...getSprint(db, plannedNullId)! });
    return { ...ctx, activeS, taskS, plannedS, plannedNullId, nullBefore: snapNull(), snapNull };
  };

  // POST /api/planning/step affects only S's planned sprint.
  {
    const { db, call, activeS, taskS, plannedS, snapNull, nullBefore } = initCase();
    const res = await call("POST", "/api/planning/step", { step: "grooming" });
    assert.equal(res.status, 200);
    assert.equal(res.data.id, plannedS.id);
    assert.equal(res.data.planningStep, "grooming");
    assert.ok(res.data.groomedAt);
    assert.equal(getTask(db, taskS)!.sprintId, plannedS.id);
    assert.equal(getSprint(db, activeS.id)!.status, "active");
    assert.deepEqual(snapNull(), nullBefore);
  }

  // POST /api/planning/schedule schedules only S's planned sprint.
  {
    const { db, call, activeS, plannedS, snapNull, nullBefore } = initCase();
    const res = await call("POST", "/api/planning/schedule", {});
    assert.equal(res.status, 200);
    assert.equal(res.data.id, plannedS.id);
    assert.equal(res.data.planningStep, null);
    assert.ok(res.data.scheduledAt);
    assert.equal(getSprint(db, activeS.id)!.status, "active");
    assert.deepEqual(snapNull(), nullBefore);
  }

  // POST /api/planning/cancel ends only S's planning session (keeps week row) and restores carried tasks to S's active sprint.
  {
    const { db, call, activeS, taskS, plannedS, snapNull, nullBefore } = initCase();
    assert.equal((await call("POST", "/api/planning/step", { step: "grooming" })).status, 200);
    assert.equal(getTask(db, taskS)!.sprintId, plannedS.id);
    const res = await call("POST", "/api/planning/cancel", {});
    assert.equal(res.status, 200);
    const after = getSprint(db, plannedS.id)!;
    assert.equal(after.status, "planned");
    assert.equal(after.planningStep, null);
    assert.equal(after.scheduledAt, null);
    assert.equal(getSprint(db, activeS.id)!.status, "active");
    assert.equal(getTask(db, taskS)!.sprintId, activeS.id);
    assert.deepEqual(snapNull(), nullBefore);
  }

  // POST /api/planning/finish saves only S's planned sprint without closing S's active sprint.
  {
    const { db, call, activeS, plannedS, snapNull, nullBefore } = initCase();
    const res = await call("POST", "/api/planning/finish", {});
    assert.equal(res.status, 200);
    assert.equal(res.data.id, plannedS.id);
    assert.equal(res.data.status, "planned");
    assert.equal(res.data.planningStep, null);
    assert.ok(res.data.scheduledAt);
    assert.equal(getSprint(db, activeS.id)!.status, "active");
    assert.deepEqual(snapNull(), nullBefore);
  }
});

test("planning HTTP routes do not touch a newer NULL-group planned sprint or close S's active sprint when S has no planned sprint", async () => {
  const { db, wsA, call } = setupPlanningHttp();
  const currentStart = weekStart(today());
  const nextStart = addDays(currentStart, 7);
  const nextEnd = addDays(nextStart, 6);

  const activeS = ensureCurrentWeek(db, wsA).sprint;
  const plannedNullId = Number(
    db
      .prepare(
        `INSERT INTO sprints (number, start_date, end_date, status, goal, planning_step, group_id)
         VALUES (99, ?, ?, 'planned', 'legacy plan', 'retro', NULL)`,
      )
      .run(nextStart, nextEnd).lastInsertRowid,
  );
  assert.ok(plannedNullId > activeS.id);
  const nullBefore = { ...getSprint(db, plannedNullId)! };

  const stepRes = await call("POST", "/api/planning/step", { step: "grooming" });
  assert.equal(stepRes.status, 409);
  assert.equal(getSprint(db, activeS.id)!.status, "active");
  assert.deepEqual(getSprint(db, plannedNullId), nullBefore);

  const schedRes = await call("POST", "/api/planning/schedule", {});
  assert.equal(schedRes.status, 409);
  assert.equal(getSprint(db, activeS.id)!.status, "active");
  assert.deepEqual(getSprint(db, plannedNullId), nullBefore);

  const finRes = await call("POST", "/api/planning/finish", {});
  assert.equal(finRes.status, 409);
  assert.equal(getSprint(db, activeS.id)!.status, "active");
  assert.deepEqual(getSprint(db, plannedNullId), nullBefore);

  const cancelRes = await call("POST", "/api/planning/cancel", {});
  assert.equal(cancelRes.status, 200);
  assert.equal(getSprint(db, activeS.id)!.status, "active");
  assert.deepEqual(getSprint(db, plannedNullId), nullBefore);

  // Starting planning in S creates a new planned sprint for S and leaves the NULL planned sprint untouched.
  const startRes = await call("POST", "/api/planning/start", {});
  assert.equal(startRes.status, 200);
  assert.notEqual(startRes.data.id, plannedNullId);
  assert.equal(
    (db.prepare("SELECT group_id FROM sprints WHERE id = ?").get(startRes.data.id) as { group_id: number | null }).group_id,
    wsA,
  );
  assert.deepEqual(getSprint(db, plannedNullId), nullBefore);
});

test("POST /api/planning/start succeeds (no UNIQUE 500) when S has no active sprint and a NULL-group active sprint exists", async () => {
  const currentStart = weekStart(today());
  const currentEnd = addDays(currentStart, 6);
  const oldStart = addDays(currentStart, -14);
  const oldEnd = addDays(currentStart, -8);

  // Case 1: S has no active sprint (only a closed current week), and a newer NULL active sprint exists for an older week.
  // Before the fix, getSprintByStatus("active", wsA) returned the NULL active sprint, nextSprintStart computed
  // currentStart, and INSERT failed with UNIQUE (group_id, start_date) -> HTTP 500.
  {
    const { db, wsA, call } = setupPlanningHttp();
    const closedS = Number(
      db
        .prepare(
          `INSERT INTO sprints (number, start_date, end_date, status, closed_at, group_id)
           VALUES (1, ?, ?, 'closed', '2026-12-28T10:00:00Z', ?)`,
        )
        .run(currentStart, currentEnd, wsA).lastInsertRowid,
    );
    const nullActive = Number(
      db
        .prepare(
          `INSERT INTO sprints (number, start_date, end_date, status, group_id)
           VALUES (1, ?, ?, 'active', NULL)`,
        )
        .run(oldStart, oldEnd).lastInsertRowid,
    );
    assert.ok(nullActive > closedS);

    const res = await call("POST", "/api/planning/start", {});
    assert.equal(res.status, 200);
    assert.equal(res.data.startDate, addDays(currentStart, 7));
    assert.equal(getSprint(db, closedS)!.status, "active");
    assert.equal(getSprint(db, nullActive)!.status, "active");
  }

  // Deterministic non-Sunday Thursday check via startPlanning (always exercises the Mon-Sat UNIQUE collision path).
  {
    const { db, wsA } = setupWorkspaces();
    const closedS = Number(
      db
        .prepare(
          `INSERT INTO sprints (number, start_date, end_date, status, closed_at, group_id)
           VALUES (1, '2026-11-09', '2026-11-15', 'closed', '2026-11-10T10:00:00Z', ?)`,
        )
        .run(wsA).lastInsertRowid,
    );
    const nullActive = Number(
      db
        .prepare(
          `INSERT INTO sprints (number, start_date, end_date, status, group_id)
           VALUES (1, '2026-10-26', '2026-11-01', 'active', NULL)`,
        )
        .run().lastInsertRowid,
    );
    assert.ok(nullActive > closedS);

    const planned = startPlanning(db, "2026-11-12", wsA);
    assert.equal(planned.startDate, "2026-11-16");
    assert.equal(getSprint(db, closedS)!.status, "active");
    assert.equal(getSprint(db, nullActive)!.status, "active");
  }

  // Case 2: S has no sprints at all and a NULL active sprint exists.
  {
    const { db, wsA, call } = setupPlanningHttp();
    const nullActive = Number(
      db
        .prepare(
          `INSERT INTO sprints (number, start_date, end_date, status, group_id)
           VALUES (1, ?, ?, 'active', NULL)`,
        )
        .run(oldStart, oldEnd).lastInsertRowid,
    );

    const res = await call("POST", "/api/planning/start", {});
    assert.equal(res.status, 200);
    assert.equal(res.data.startDate, addDays(currentStart, 7));
    assert.equal(getSprintByStatus(db, "active", wsA)!.startDate, currentStart);
    assert.equal(getSprint(db, nullActive)!.status, "active");
  }
});

test("getSprintByStatus scoping, settleDoneTask, enterGrooming, and cancelPlanning do not cross NULL and workspace groups", () => {
  const { db, alice, carol, wsA, wsB } = setupWorkspaces();
  const activeA = ensureCurrentWeek(db, wsA, "2026-11-10").sprint;
  const plannedA = startPlanning(db, "2026-11-10", wsA);
  const activeB = ensureCurrentWeek(db, wsB, "2026-11-10").sprint;

  const activeNull = Number(
    db
      .prepare("INSERT INTO sprints (number, start_date, end_date, status, group_id) VALUES (1, '2026-11-09', '2026-11-15', 'active', NULL)")
      .run().lastInsertRowid,
  );
  const plannedNull = Number(
    db
      .prepare("INSERT INTO sprints (number, start_date, end_date, status, planning_step, group_id) VALUES (2, '2026-11-16', '2026-11-22', 'planned', 'retro', NULL)")
      .run().lastInsertRowid,
  );

  // 3-way getSprintByStatus: number = exact workspace, null = NULL-only, undefined = unscoped latest.
  assert.equal(getSprintByStatus(db, "active", wsA)!.id, activeA.id);
  assert.equal(getSprintByStatus(db, "planned", wsA)!.id, plannedA.id);
  assert.equal(getSprintByStatus(db, "planned", wsB), null);
  assert.equal(getSprintByStatus(db, "active", null)!.id, activeNull);
  assert.equal(getSprintByStatus(db, "planned", null)!.id, plannedNull);
  assert.equal(getSprintByStatus(db, "planned")!.id, plannedNull);

  // settleDoneTask: NULL-group task in wsA planned sprint settles into wsA active sprint (not newer activeB/activeNull).
  const nullTaskInA = Number(
    db.prepare("INSERT INTO tasks (title, group_id, sprint_id, status) VALUES ('legacy in A', NULL, ?, 'done')").run(plannedA.id).lastInsertRowid,
  );
  assert.equal(settleDoneTask(db, nullTaskInA), true);
  assert.equal(getTask(db, nullTaskInA)!.sprintId, activeA.id);

  // settleDoneTask: NULL-group task in NULL planned sprint settles into NULL active sprint, never into a workspace active sprint.
  const nullTaskInNull = Number(
    db.prepare("INSERT INTO tasks (title, group_id, sprint_id, status) VALUES ('legacy in null', NULL, ?, 'done')").run(plannedNull).lastInsertRowid,
  );
  assert.equal(settleDoneTask(db, nullTaskInNull), true);
  assert.equal(getTask(db, nullTaskInNull)!.sprintId, activeNull);

  // settleDoneTask: when no NULL active sprint exists, a NULL-group task in a NULL planned sprint must NOT move into wsA/wsB.
  db.prepare("UPDATE sprints SET status = 'closed' WHERE id = ?").run(activeNull);
  const nullTaskNoActive = Number(
    db.prepare("INSERT INTO tasks (title, group_id, sprint_id, status) VALUES ('orphan legacy', NULL, ?, 'done')").run(plannedNull).lastInsertRowid,
  );
  assert.equal(settleDoneTask(db, nullTaskNoActive), false);
  assert.equal(getTask(db, nullTaskNoActive)!.sprintId, plannedNull);

  // settleDoneTask: foreign workspace task in another workspace's planned sprint does not settle.
  const foreignInA = addTask(db, { title: "B in A", groupId: wsB, sprintId: plannedA.id, assignees: [carol], status: "done" });
  assert.equal(settleDoneTask(db, foreignInA), false);
  assert.equal(getTask(db, foreignInA)!.sprintId, plannedA.id);

  // enterGrooming on a NULL-group planned sprint (with groupId omitted) must NOT pull tasks from wsA/wsB active sprints.
  const taskA = addTask(db, { title: "A open", groupId: wsA, sprintId: activeA.id, assignees: [alice] });
  const taskB = addTask(db, { title: "B open", groupId: wsB, sprintId: activeB.id, assignees: [carol] });
  enterGrooming(db, plannedNull);
  assert.equal(getTask(db, taskA)!.sprintId, activeA.id);
  assert.equal(getTask(db, taskB)!.sprintId, activeB.id);

  // cancelPlanning(db, wsA) restores wsA's carried task to activeA even when a newer NULL active sprint exists.
  db.prepare("UPDATE sprints SET status = 'active' WHERE id = ?").run(activeNull);
  setStep(db, "grooming", wsA);
  assert.equal(getTask(db, taskA)!.sprintId, plannedA.id);
  cancelPlanning(db, wsA);
  assert.equal(getSprint(db, plannedA.id)!.status, "planned");
  assert.equal(getSprint(db, plannedA.id)!.planningStep, null);
  assert.equal(getTask(db, taskA)!.sprintId, activeA.id);
  assert.equal(getSprint(db, plannedNull)!.status, "planned");
  assert.equal(getSprint(db, plannedNull)!.planningStep, "retro");

  // cancelPlanning(db) selecting NULL planned sprint restores NULL carried tasks to activeNull, not wsA/wsB.
  const nullCarried = Number(
    db
      .prepare("INSERT INTO tasks (title, group_id, sprint_id, carried_from_sprint_id) VALUES ('null carried', NULL, ?, ?)")
      .run(plannedNull, activeNull).lastInsertRowid,
  );
  cancelPlanning(db);
  assert.equal(getSprint(db, plannedNull)!.status, "planned");
  assert.equal(getSprint(db, plannedNull)!.planningStep, null);
  assert.equal(getTask(db, nullCarried)!.sprintId, activeNull);
  assert.equal(getSprint(db, activeA.id)!.status, "active");
  assert.equal(getSprint(db, activeB.id)!.status, "active");
});

test("applyRule on recurring rules (including NULL-group rules) selects only the workspace sprint, never a newer NULL sprint", async () => {
  const { db, wsA, alice, call } = setupPlanningHttp();
  const currentStart = weekStart(today());
  const currentEnd = addDays(currentStart, 6);
  const activeS = ensureCurrentWeek(db, wsA).sprint;
  const activeNull = Number(
    db
      .prepare("INSERT INTO sprints (number, start_date, end_date, status, group_id) VALUES (1, ?, ?, 'active', NULL)")
      .run(currentStart, currentEnd).lastInsertRowid,
  );
  assert.ok(activeNull > activeS.id);

  // Legacy NULL-group recurring rule edited from workspace S.
  const nullRuleId = Number(
    db
      .prepare("INSERT INTO recurring_rules (title, freq, weekdays_mask, active, group_id) VALUES ('Legacy Daily', 'daily', 0, 1, NULL)")
      .run().lastInsertRowid,
  );
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(nullRuleId, alice);

  const patchNull = await call("PATCH", `/api/recurring/${nullRuleId}`, { title: "Legacy Daily Updated" });
  assert.equal(patchNull.status, 200);
  const nullRuleTasks = listTasks(db, "t.recurring_rule_id = ?", nullRuleId);
  assert.ok(nullRuleTasks.length > 0);
  assert.ok(nullRuleTasks.every((t) => t.sprintId === activeS.id));
  assert.equal(listTasks(db, "t.sprint_id = ?", activeNull).length, 0);

  // Workspace-S recurring rule created via POST /api/recurring.
  const createRes = await call("POST", "/api/recurring", { title: "S Daily", freq: "daily", assigneeIds: [alice] });
  assert.equal(createRes.status, 201);
  const sRuleTasks = listTasks(db, "t.recurring_rule_id = ?", createRes.data.id);
  assert.ok(sRuleTasks.length > 0);
  assert.ok(sRuleTasks.every((t) => t.sprintId === activeS.id));
  assert.equal(listTasks(db, "t.sprint_id = ?", activeNull).length, 0);
});
