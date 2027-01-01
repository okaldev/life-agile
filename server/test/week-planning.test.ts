// #333: time-independent weekly planning. Decisions (Furkan, 2027-01-01 23:44): 1A, 2B, 3B, 4A, 5A.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb, type DB } from "../src/db/db.ts";
import { getSprint, getSprintByStatus, getTask, setAssignees } from "../src/db/repo.ts";
import { ensureCurrentWeek, ensureWeekForDate, PastWeekError, setStep, startPlanning } from "../src/domain/sprint.ts";
import { addDays, localNow, setTimeZone, today, weekStart } from "../src/domain/time.ts";
import { tick } from "../src/jobs/scheduler.ts";

function setup() {
  const db = openDb(":memory:");
  const cfg = loadConfig({ ALLOWED_EMAILS: "alice@x.test:Alice,bob@x.test:Bob,carol@x.test:Carol" });
  seedUsers(db, cfg);
  const createGroup = (name: string, members: number[]) => {
    const gid = Number(
      db
        .prepare("INSERT INTO groups (name, kind, is_personal, created_by) VALUES (?, 'shared', 0, ?)")
        .run(name, members[0]).lastInsertRowid,
    );
    for (const uid of members) {
      db.prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, ?)").run(gid, uid, uid === members[0] ? "owner" : "member");
    }
    return gid;
  };
  const wsA = createGroup("Ev", [1, 2]);
  const wsB = createGroup("İş", [3]);
  const app = createApp(db, cfg);
  const sessions = new Map<number, string>();
  const call = async (user: number, method: string, path: string, body?: unknown, groupId: number = wsA) => {
    if (!sessions.has(user)) sessions.set(user, createSession(db, user).id);
    const res = await app.request(path, {
      method,
      headers: {
        cookie: `la_session=${sessions.get(user)}`,
        "x-group-id": String(groupId),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data };
  };
  return { db, wsA, wsB, alice: 1, bob: 2, carol: 3, call };
}

function addTask(db: DB, title: string, groupId: number, sprintId: number | null, assignees: number[]): number {
  const id = Number(
    db.prepare("INSERT INTO tasks (title, group_id, sprint_id) VALUES (?, ?, ?)").run(title, groupId, sprintId).lastInsertRowid,
  );
  setAssignees(db, id, assignees);
  return id;
}

const sprintRows = (db: DB, gid: number, start: string) =>
  (db.prepare("SELECT id, status FROM sprints WHERE group_id = ? AND start_date = ?").all(gid, start) as { id: number; status: string }[]);

// ---------- 1A ----------

test("1A: finishing planning mid-week saves the plan and keeps the current week active", async () => {
  const { db, wsA, alice, call } = setup();
  const active = ensureCurrentWeek(db, wsA).sprint;
  const open = addTask(db, "açık iş", wsA, active.id, [alice]);
  const planned = (await call(alice, "POST", "/api/planning/start")).data;
  assert.equal(planned.startDate, addDays(weekStart(today()), 7));
  assert.equal((await call(alice, "POST", "/api/planning/step", { step: "grooming" })).status, 200);

  const fin = await call(alice, "POST", "/api/planning/finish");
  assert.equal(fin.status, 200);
  assert.equal(getSprint(db, active.id)!.status, "active", "current week must stay active");
  assert.equal(getSprint(db, active.id)!.closedAt, null);
  const after = getSprint(db, planned.id)!;
  assert.equal(after.status, "planned");
  assert.equal(after.planningStep, null);
  assert.ok(after.scheduledAt, "plan is saved");
  assert.equal(getSprintByStatus(db, "active", wsA)!.id, active.id);
  // Carried task still belongs to the running week until Monday.
  assert.equal(getTask(db, open)!.sprintId, planned.id);

  // Saving again is idempotent.
  const again = await call(alice, "POST", "/api/planning/finish");
  assert.ok(again.status === 200 || again.status === 409);
  assert.equal(getSprint(db, active.id)!.status, "active");
  assert.equal(sprintRows(db, wsA, planned.startDate).length, 1);
});

test("1A: the saved plan starts by itself at Monday 00:00 Istanbul, reusing the planned week", async () => {
  setTimeZone("Europe/Istanbul");
  const { db, wsA, alice } = setup();
  const active = ensureCurrentWeek(db, wsA, "2026-11-11").sprint; // Wed, week 2026-11-09
  const open = addTask(db, "devreden", wsA, active.id, [alice]);
  const planned = startPlanning(db, "2026-11-11", wsA);
  setStep(db, "grooming", wsA);
  const { finishPlanning } = await import("../src/domain/sprint.ts");
  finishPlanning(db, wsA, undefined, "2026-11-11");
  assert.equal(getSprint(db, active.id)!.status, "active");
  assert.equal(getSprint(db, planned.id)!.status, "planned");

  await tick(db, ":memory:", localNow(new Date("2026-11-15T20:59:00Z"))); // Sunday 23:59 TSI
  assert.equal(getSprintByStatus(db, "active", wsA)!.id, active.id);
  assert.equal(getSprint(db, planned.id)!.status, "planned");

  await tick(db, ":memory:", localNow(new Date("2026-11-15T21:00:00Z"))); // Monday 00:00 TSI
  const now = getSprintByStatus(db, "active", wsA)!;
  assert.equal(now.id, planned.id, "planned week is reused, not duplicated");
  assert.equal(now.startDate, "2026-11-16");
  assert.equal(getSprint(db, active.id)!.status, "closed");
  assert.equal(getTask(db, open)!.sprintId, planned.id);
  assert.equal(sprintRows(db, wsA, "2026-11-16").length, 1);
});

test("1A: mid-week plan and Sunday plan give the same task distribution after Monday", async () => {
  setTimeZone("Europe/Istanbul");
  const run = (planDate: string) => {
    const { db, wsA, alice, bob } = setup();
    const active = ensureCurrentWeek(db, wsA, "2026-11-09").sprint;
    const keep = addTask(db, "devredecek", wsA, active.id, [alice]);
    const toBacklog = addTask(db, "backloga", wsA, active.id, [bob]);
    const backlog = addTask(db, "backlogdan", wsA, null, [alice]);
    const planned = startPlanning(db, planDate, wsA);
    setStep(db, "grooming", wsA);
    db.prepare("UPDATE tasks SET sprint_id = NULL WHERE id = ?").run(toBacklog);
    db.prepare("UPDATE tasks SET sprint_id = ? WHERE id = ?").run(planned.id, backlog);
    return { db, wsA, active, planned, keep, toBacklog, backlog };
  };
  const mid = run("2026-11-11");
  const sun = run("2026-11-15");
  const { finishPlanning } = await import("../src/domain/sprint.ts");
  finishPlanning(mid.db, mid.wsA, undefined, "2026-11-11");
  finishPlanning(sun.db, sun.wsA, undefined, "2026-11-15");
  for (const s of [mid, sun]) ensureCurrentWeek(s.db, s.wsA, "2026-11-16");
  const dist = (s: typeof mid) =>
    [s.keep, s.toBacklog, s.backlog].map((id) => {
      const t = getTask(s.db, id)!;
      return t.sprintId === null ? "backlog" : getSprint(s.db, t.sprintId)!.startDate;
    });
  assert.deepEqual(dist(mid), dist(sun));
  assert.deepEqual(dist(mid), ["2026-11-16", "backlog", "2026-11-16"]);
});

// ---------- 3B ----------

test("3B: a task can be attached to any future week without planning; missing week is created as planned", async () => {
  const { db, wsA, alice, call } = setup();
  const active = ensureCurrentWeek(db, wsA).sprint;
  const t = addTask(db, "ileri", wsA, null, [alice]);
  const cur = weekStart(today());
  const plus3 = addDays(cur, 21);

  const res = await call(alice, "PATCH", `/api/tasks/${t}`, { weekStart: plus3 });
  assert.equal(res.status, 200);
  const rows = sprintRows(db, wsA, plus3);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "planned");
  const created = getSprint(db, rows[0].id)!;
  assert.equal(created.startDate, plus3);
  assert.equal(created.endDate, addDays(plus3, 6));
  assert.equal((db.prepare("SELECT group_id FROM sprints WHERE id = ?").get(created.id) as any).group_id, wsA);
  assert.equal(getTask(db, t)!.sprintId, created.id);
  assert.equal(getSprint(db, active.id)!.status, "active");

  // Same week again reuses it.
  const t2 = addTask(db, "ileri 2", wsA, null, [alice]);
  assert.equal((await call(alice, "PATCH", `/api/tasks/${t2}`, { weekStart: addDays(plus3, 2) })).status, 200);
  assert.equal(sprintRows(db, wsA, plus3).length, 1);
  assert.equal(getTask(db, t2)!.sprintId, created.id);

  // Back to backlog.
  assert.equal((await call(alice, "PATCH", `/api/tasks/${t}`, { sprintId: null })).status, 200);
  assert.equal(getTask(db, t)!.sprintId, null);

  // Current week by date goes to the active week.
  assert.equal((await call(alice, "PATCH", `/api/tasks/${t}`, { weekStart: addDays(cur, 3) })).status, 200);
  assert.equal(getTask(db, t)!.sprintId, active.id);

  // Create with weekStart.
  const c = await call(alice, "POST", "/api/tasks", { title: "yeni ileri", weekStart: addDays(cur, 14), assigneeIds: [alice] });
  assert.equal(c.status, 201);
  assert.equal(getSprint(db, c.data.sprintId)!.startDate, addDays(cur, 14));

  // Weeks list for selectors.
  const weeks = await call(alice, "GET", "/api/weeks");
  assert.equal(weeks.status, 200);
  assert.ok(weeks.data.some((w: any) => w.startDate === plus3 && w.id === created.id));
});

test("3B: attaching to a past week is rejected", async () => {
  const { db, wsA, alice, call } = setup();
  const active = ensureCurrentWeek(db, wsA).sprint;
  const t = addTask(db, "x", wsA, active.id, [alice]);
  const prev = addDays(weekStart(today()), -7);
  const res = await call(alice, "PATCH", `/api/tasks/${t}`, { weekStart: prev });
  assert.equal(res.status, 400);
  assert.equal(getTask(db, t)!.sprintId, active.id);
  assert.equal(sprintRows(db, wsA, prev).length, 0);

  // Existing closed past sprint by id is rejected too.
  const pastId = Number(
    db
      .prepare("INSERT INTO sprints (number, start_date, end_date, status, group_id) VALUES (50, ?, ?, 'closed', ?)")
      .run(prev, addDays(prev, 6), wsA).lastInsertRowid,
  );
  assert.equal((await call(alice, "PATCH", `/api/tasks/${t}`, { sprintId: pastId })).status, 400);
  assert.equal(getTask(db, t)!.sprintId, active.id);
  assert.equal((await call(alice, "POST", "/api/tasks", { title: "p", weekStart: prev, assigneeIds: [alice] })).status, 400);
});

test("3B: week binding is workspace scoped; Carol gets 403/404", async () => {
  const { db, wsA, wsB, alice, carol, call } = setup();
  ensureCurrentWeek(db, wsA);
  const activeB = ensureCurrentWeek(db, wsB).sprint;
  const tA = addTask(db, "A", wsA, null, [alice]);
  const plus2 = addDays(weekStart(today()), 14);

  assert.equal((await call(carol, "PATCH", `/api/tasks/${tA}`, { weekStart: plus2 }, wsA)).status, 403);
  assert.equal((await call(carol, "PATCH", `/api/tasks/${tA}`, { weekStart: plus2 }, wsB)).status, 404);
  assert.equal((await call(carol, "GET", "/api/weeks", undefined, wsA)).status, 403);
  assert.equal(getTask(db, tA)!.sprintId, null);
  assert.equal(sprintRows(db, wsA, plus2).length, 0);

  // Carol binds her own task in B: created week belongs to B.
  const tB = addTask(db, "B", wsB, null, [carol]);
  assert.equal((await call(carol, "PATCH", `/api/tasks/${tB}`, { weekStart: plus2 }, wsB)).status, 200);
  const bRows = sprintRows(db, wsB, plus2);
  assert.equal(bRows.length, 1);
  assert.equal(getTask(db, tB)!.sprintId, bRows[0].id);
  assert.equal(sprintRows(db, wsA, plus2).length, 0);

  // Alice cannot move her task into B's week by id.
  assert.equal((await call(alice, "PATCH", `/api/tasks/${tA}`, { sprintId: bRows[0].id }, wsA)).status, 400);
  // Alice cannot move B's task.
  assert.equal((await call(alice, "PATCH", `/api/tasks/${tB}`, { weekStart: plus2 }, wsA)).status, 404);
  assert.equal(activeB.status, "active");
});

test("3B: a future planned week does not hijack the planning session or bootstrap", async () => {
  const { db, wsA, alice, call } = setup();
  ensureCurrentWeek(db, wsA);
  const t = addTask(db, "ileri", wsA, null, [alice]);
  const plus3 = addDays(weekStart(today()), 21);
  assert.equal((await call(alice, "PATCH", `/api/tasks/${t}`, { weekStart: plus3 })).status, 200);
  const far = sprintRows(db, wsA, plus3)[0].id;

  const boot = await call(alice, "GET", "/api/bootstrap");
  assert.equal(boot.status, 200);
  assert.notEqual(boot.data.plannedSprint?.id ?? null, far, "plannedSprint is the planning target (next week), not a far week");
  assert.ok(boot.data.tasks.some((x: any) => x.id === t), "tasks of future weeks are loaded");

  const started = await call(alice, "POST", "/api/planning/start");
  assert.equal(started.status, 200);
  assert.equal(started.data.startDate, addDays(weekStart(today()), 7));
  assert.ok(started.data.planningStep);
  assert.equal(getSprint(db, far)!.status, "planned");
  assert.equal(getTask(db, t)!.sprintId, far);
});

// ---------- 4A ----------

test("4A: cancelling planning reverts only the wizard's moves and keeps the week and outside attachments", async () => {
  const { db, wsA, alice, call } = setup();
  const active = ensureCurrentWeek(db, wsA).sprint;
  const next = addDays(weekStart(today()), 7);
  const outside = addTask(db, "dışarıdan", wsA, null, [alice]);
  assert.equal((await call(alice, "PATCH", `/api/tasks/${outside}`, { weekStart: next })).status, 200);
  const nextId = sprintRows(db, wsA, next)[0].id;
  assert.equal(getTask(db, outside)!.sprintId, nextId);

  const carried = addTask(db, "devreden", wsA, active.id, [alice]);
  const fromBacklog = addTask(db, "sihirbazla", wsA, null, [alice]);

  const started = await call(alice, "POST", "/api/planning/start");
  assert.equal(started.data.id, nextId, "planning reuses the existing next week");
  assert.equal((await call(alice, "POST", "/api/planning/step", { step: "grooming" })).status, 200);
  assert.equal(getTask(db, carried)!.sprintId, nextId);
  assert.equal((await call(alice, "PATCH", `/api/tasks/${fromBacklog}`, { sprintId: nextId })).status, 200);

  assert.equal((await call(alice, "POST", "/api/planning/cancel")).status, 200);
  const week = getSprint(db, nextId);
  assert.ok(week, "week record stays");
  assert.equal(week!.status, "planned");
  assert.equal(week!.planningStep, null);
  assert.equal(getTask(db, outside)!.sprintId, nextId, "outside attachment stays");
  assert.equal(getTask(db, carried)!.sprintId, active.id, "carried task returns to the running week");
  assert.equal(getTask(db, fromBacklog)!.sprintId, null, "wizard move from backlog returns to backlog");
  assert.equal(getSprint(db, active.id)!.status, "active");

  // Planning can start again on the same week.
  const again = await call(alice, "POST", "/api/planning/start");
  assert.equal(again.status, 200);
  assert.equal(again.data.id, nextId);
});

// ---------- 5A ----------

test("5A: the active week's retro can be written without planning", async () => {
  const { db, wsA, wsB, alice, carol, call } = setup();
  const active = ensureCurrentWeek(db, wsA).sprint;
  const add = await call(alice, "POST", `/api/retro/${active.id}`, { kind: "good", text: "planlama yok" });
  assert.equal(add.status, 201);
  const list = await call(alice, "GET", `/api/retro/${active.id}`);
  assert.equal(list.status, 200);
  assert.ok(list.data.some((i: any) => i.text === "planlama yok"));
  assert.equal(getSprintByStatus(db, "planned", wsA), null);
  assert.ok([403, 404].includes((await call(carol, "GET", `/api/retro/${active.id}`, undefined, wsB)).status));
  assert.ok([403, 404].includes((await call(carol, "POST", `/api/retro/${active.id}`, { kind: "bad", text: "x" }, wsA)).status));
});

test("4A: cancelling a saved plan still reverts only the wizard's moves", async () => {
  const { db, wsA, alice, call } = setup();
  const active = ensureCurrentWeek(db, wsA).sprint;
  const next = addDays(weekStart(today()), 7);
  const outside = addTask(db, "dışarıdan", wsA, null, [alice]);
  assert.equal((await call(alice, "PATCH", `/api/tasks/${outside}`, { weekStart: next })).status, 200);
  const nextId = sprintRows(db, wsA, next)[0].id;
  const carried = addTask(db, "devreden", wsA, active.id, [alice]);
  const fromBacklog = addTask(db, "sihirbazla", wsA, null, [alice]);
  assert.equal((await call(alice, "POST", "/api/planning/start")).data.id, nextId);
  assert.equal((await call(alice, "POST", "/api/planning/step", { step: "grooming" })).status, 200);
  assert.equal((await call(alice, "PATCH", `/api/tasks/${fromBacklog}`, { sprintId: nextId })).status, 200);
  assert.equal((await call(alice, "POST", "/api/planning/finish")).status, 200);

  assert.equal((await call(alice, "POST", "/api/planning/cancel")).status, 200);
  assert.equal(getSprint(db, nextId)!.status, "planned");
  assert.equal(getTask(db, outside)!.sprintId, nextId, "outside attachment stays");
  assert.equal(getTask(db, carried)!.sprintId, active.id, "carried task returns to the running week");
  assert.equal(getTask(db, fromBacklog)!.sprintId, null, "wizard move from backlog returns to backlog");
});

// ---------- weekStart validation ----------

test("weekStart validation: POST and PATCH reject malformed and impossible dates without creating weeks", async () => {
  const { db, wsA, alice, call } = setup();
  ensureCurrentWeek(db, wsA);
  const t = addTask(db, "x", wsA, null, [alice]);
  const year = Number(today().slice(0, 4)) + 1;
  const bad: unknown[] = [
    "2027-13-01", "2027-00-10", "2027-01-32", "2027-01-00", "2027-02-29", "2027-02-30",
    "2027-04-31", year + "-02-30", "2027-1-04", "20270104", " 2027-01-04", "2027-01-04T00:00:00Z", "", 20270104,
  ];
  const before = db.prepare("SELECT count(*) AS c FROM sprints").get();
  for (const value of bad) {
    const p = await call(alice, "PATCH", "/api/tasks/" + t, { weekStart: value });
    assert.equal(p.status, 400, "PATCH " + JSON.stringify(value));
    const c = await call(alice, "POST", "/api/tasks", { title: "bad", weekStart: value, assigneeIds: [alice] });
    assert.equal(c.status, 400, "POST " + JSON.stringify(value));
  }
  assert.deepEqual(db.prepare("SELECT count(*) AS c FROM sprints").get(), before);
  assert.equal(getTask(db, t)!.sprintId, null);
  assert.throws(() => ensureWeekForDate(db, wsA, "2027-02-30"), PastWeekError);
  const leap = ensureWeekForDate(db, null, "2028-02-29", "2028-02-28");
  assert.equal(leap.sprint.startDate, "2028-02-28");
});

test("weekStart validation: up to 52 weeks ahead is allowed, 53rd week is rejected", async () => {
  const { db, wsA, alice, call } = setup();
  ensureCurrentWeek(db, wsA);
  const cur = weekStart(today());
  const t1 = addTask(db, "52", wsA, null, [alice]);
  const t2 = addTask(db, "53", wsA, null, [alice]);
  assert.equal((await call(alice, "PATCH", "/api/tasks/" + t1, { weekStart: addDays(cur, 52 * 7) })).status, 200);
  assert.equal((await call(alice, "POST", "/api/tasks", { title: "52 sun", weekStart: addDays(cur, 52 * 7 + 6), assigneeIds: [alice] })).status, 201);
  const far = addDays(cur, 53 * 7);
  assert.equal((await call(alice, "PATCH", "/api/tasks/" + t2, { weekStart: far })).status, 400);
  assert.equal((await call(alice, "POST", "/api/tasks", { title: "53", weekStart: far, assigneeIds: [alice] })).status, 400);
  assert.equal(getTask(db, t2)!.sprintId, null);
  assert.equal(sprintRows(db, wsA, far).length, 0);
});

test("planning_session_moves survive saving and are cleared only by cancel or Monday rollover", async () => {
  const { db, wsA, alice, call } = setup();
  ensureCurrentWeek(db, wsA);
  const moves = (id: number) =>
    (db.prepare("SELECT count(*) AS c FROM planning_session_moves WHERE sprint_id = ?").get(id) as { c: number }).c;
  const t = addTask(db, "x", wsA, null, [alice]);
  const p1 = (await call(alice, "POST", "/api/planning/start")).data;
  await call(alice, "POST", "/api/planning/step", { step: "grooming" });
  assert.equal((await call(alice, "PATCH", "/api/tasks/" + t, { sprintId: p1.id })).status, 200);
  assert.equal(moves(p1.id), 1);
  assert.equal((await call(alice, "POST", "/api/planning/finish")).status, 200);
  assert.equal(moves(p1.id), 1);
  assert.equal((await call(alice, "POST", "/api/planning/schedule")).status, 200);
  assert.equal(moves(p1.id), 1);
  assert.equal((await call(alice, "POST", "/api/planning/cancel")).status, 200);
  assert.equal(moves(p1.id), 0);
  const p2 = (await call(alice, "POST", "/api/planning/start")).data;
  await call(alice, "POST", "/api/planning/step", { step: "grooming" });
  assert.equal((await call(alice, "PATCH", "/api/tasks/" + t, { sprintId: p2.id })).status, 200);
  assert.equal((await call(alice, "POST", "/api/planning/finish")).status, 200);
  assert.equal(moves(p2.id), 1);
  ensureCurrentWeek(db, wsA, p2.startDate);
  assert.equal(moves(p2.id), 0);
  assert.equal(getTask(db, t)!.sprintId, p2.id);
});
