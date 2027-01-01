import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";
import { busyHours, materializeEvents } from "../src/domain/events.ts";
import { activatePlannedSprint, startPlanning } from "../src/domain/sprint.ts";
import { today } from "../src/domain/time.ts";

function setup() {
  const cfg = loadConfig({ ALLOWED_EMAILS: "f@x.com:Alice,b@x.com:Bob", PUBLIC_URL: "https://agile.test" });
  const db = openDb(":memory:");
  seedUsers(db, cfg);
  const app = createApp(db, cfg);
  const cookie = `la_session=${createSession(db, 1).id}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { cookie, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as any };
  };
  return { db, call };
}

function useSharedWorkspace(db: ReturnType<typeof openDb>): void {
  // Multi-user assignments require every assigned user to be a member of the workspace.
  const gid = Number(db.prepare("INSERT INTO groups (name, kind, created_by) VALUES ('Shared', 'shared', 1)").run().lastInsertRowid);
  for (const u of db.prepare("SELECT id FROM users").all() as { id: number }[]) {
    db.prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, ?)").run(gid, u.id, u.id === 1 ? "owner" : "member");
    db.prepare("UPDATE users SET active_group_id = ? WHERE id = ?").run(gid, u.id);
  }
}

test("repeating events materialize once, series edit and busy hours", async () => {
  const { db, call } = setup();
  useSharedWorkspace(db);
  const r = await call("POST", "/api/calendar-events", {
    title: "Halı saha",
    kind: "meet",
    date: "2026-11-17",
    startTime: "20:00",
    endTime: "22:00",
    attendeeIds: [1],
    repeat: { freq: "weekly", weekdaysMask: 0b10 }, // Tuesday
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.length, 3); // 17, 24 Nov, 1 Dec (21 days)
  const week = await call("GET", "/api/calendar-events?from=2026-11-16&to=2026-11-22");
  assert.equal(week.data.length, 1);
  await call("GET", "/api/calendar-events?from=2026-11-16&to=2026-11-22");
  assert.equal(materializeEvents(db, "2026-11-16", "2026-11-30").length, 0);

  const guest = await call("POST", "/api/calendar-events", { title: "Misafir", kind: "guest", date: "2026-11-21", attendeeIds: [1, 2] });
  assert.equal(guest.status, 201);
  assert.equal(busyHours(db, 1, "2026-11-16", "2026-11-22"), 2 + 8);
  assert.equal(busyHours(db, 2, "2026-11-16", "2026-11-22"), 8);

  await call("PATCH", `/api/calendar-events/${week.data[0].id}`, { status: "missed" });
  assert.equal(busyHours(db, 1, "2026-11-16", "2026-11-22"), 8);
  const busy = await call("GET", "/api/busy?from=2026-11-16&to=2026-11-22");
  assert.deepEqual(busy.data, [
    { userId: 1, hours: 8 },
    { userId: 2, hours: 8 },
  ]);
});

test("event series delete removes only future planned occurrences", async () => {
  const { db, call } = setup();
  const d = today();
  const r = await call("POST", "/api/calendar-events", { title: "Kurs", date: d, attendeeIds: [1], repeat: { freq: "daily" } });
  const ruleId = r.data[0].ruleId;
  assert.ok(ruleId);
  await call("DELETE", `/api/event-rules/${ruleId}`);
  const left = db.prepare("SELECT count(*) AS n FROM calendar_events WHERE rule_id = ?").get(ruleId) as any;
  assert.equal(left.n, 0); // all were today or later and planned
  const rules = await call("GET", "/api/event-rules");
  assert.equal(rules.data.length, 0);
});

test("convert a task to recurring links it as an occurrence without duplicates", async () => {
  const { db, call } = setup();
  const s = startPlanning(db, today());
  activatePlannedSprint(db);
  const t = await call("POST", "/api/tasks", {
    title: "Ders çalış",
    sp: 2,
    sprintId: s.id,
    assigneeIds: [1],
    date: s.endDate,
    startTime: "19:00",
    endTime: "21:00",
  });
  assert.equal(t.status, 201);
  const r = await call("POST", `/api/tasks/${t.data.id}/to-recurring`, { freq: "daily" });
  assert.equal(r.status, 201);
  assert.equal(r.data.linked, true);
  assert.equal(r.data.rule.defaultSp, 2);
  const occ = db
    .prepare("SELECT id, occurrence_date FROM tasks WHERE recurring_rule_id = ? ORDER BY occurrence_date")
    .all(r.data.rule.id) as any[];
  const dates = occ.map((o) => o.occurrence_date);
  assert.equal(new Set(dates).size, dates.length);
  assert.ok(occ.some((o) => o.id === t.data.id));
  assert.equal((await call("POST", `/api/tasks/${t.data.id}/to-recurring`, { freq: "daily" })).status, 409);
});

test("task to recurring: monthly and timesPerWeek", async () => {
  const { db, call } = setup();
  const s = startPlanning(db, today());
  activatePlannedSprint(db);
  const day = Number(s.endDate.slice(8, 10));
  const t1 = await call("POST", "/api/tasks", {
    title: "Kira öde",
    sp: 1,
    sprintId: s.id,
    assigneeIds: [1],
    date: s.endDate,
  });
  const r1 = await call("POST", `/api/tasks/${t1.data.id}/to-recurring`, {
    freq: "weekly",
    weekdaysMask: 0,
    dayOfMonth: day,
    timesPerWeek: null,
  });
  assert.equal(r1.status, 201);
  assert.equal(r1.data.rule.dayOfMonth, day);
  assert.equal(r1.data.rule.timesPerWeek, null);
  assert.equal(r1.data.linked, true);

  const t2 = await call("POST", "/api/tasks", {
    title: "Spor yap",
    sp: 2,
    sprintId: s.id,
    assigneeIds: [1],
  });
  const r2 = await call("POST", `/api/tasks/${t2.data.id}/to-recurring`, {
    freq: "weekly",
    weekdaysMask: 0,
    timesPerWeek: 3,
    dayOfMonth: null,
    startTime: "09:00",
  });
  assert.equal(r2.status, 201);
  assert.equal(r2.data.rule.timesPerWeek, 3);
  assert.equal(r2.data.rule.dayOfMonth, null);
  assert.equal(r2.data.rule.startTime, null);
  assert.equal(r2.data.linked, false);
});

test("parts API: split, move, mark, compat 409", async () => {
  const { call } = setup();
  const t = await call("POST", "/api/tasks", { title: "Ödev", assigneeIds: [1], date: "2026-11-17", startTime: "10:00", endTime: "11:00" });
  assert.equal(t.data.blocks.length, 1);
  const p2 = await call("POST", `/api/tasks/${t.data.id}/blocks`, { date: "2026-11-18", startTime: "10:00", endTime: "13:00" });
  assert.equal(p2.status, 201);
  assert.equal((await call("PATCH", `/api/tasks/${t.data.id}`, { date: "2026-11-19" })).status, 409);
  await call("PATCH", `/api/blocks/${t.data.blocks[0].id}`, { status: "done" });
  const after = await call("GET", `/api/tasks/${t.data.id}`);
  assert.equal(after.data.progress, 25);
  await call("PATCH", `/api/tasks/${t.data.id}`, { progressManual: 60 });
  assert.equal((await call("GET", `/api/tasks/${t.data.id}`)).data.progress, 60);
  await call("DELETE", `/api/blocks/${p2.data.id}`);
  const one = await call("GET", `/api/tasks/${t.data.id}`);
  assert.equal(one.data.blocks.length, 1);
  assert.equal((await call("PATCH", `/api/tasks/${t.data.id}`, { date: "2026-11-20", startTime: "08:00" })).status, 200);
  assert.equal((await call("GET", `/api/tasks/${t.data.id}`)).data.blocks[0].date, "2026-11-20");
});

test("story points accept 0 and 0.5, reject 2.5", async () => {
  const { call } = setup();
  const zero = await call("POST", "/api/tasks", { title: "Z", sp: 0, assigneeIds: [1] });
  assert.equal(zero.data.sp, 0);
  const half = await call("POST", "/api/tasks", { title: "H", sp: 0.5, assigneeIds: [1] });
  assert.equal(half.data.sp, 0.5);
  assert.equal((await call("POST", "/api/tasks", { title: "X", sp: 2.5, assigneeIds: [1] })).status, 400);
  assert.equal((await call("PATCH", `/api/tasks/${half.data.id}`, { sp: 6 })).status, 400);
});

test("tasks added to the running sprint are unplanned; planning tasks are not", async () => {
  const { db, call } = setup();
  const s1 = startPlanning(db, "2026-11-11");
  const planned = await call("POST", "/api/tasks", { title: "Plan", sp: 2, sprintId: s1.id, assigneeIds: [1] });
  assert.equal(planned.data.unplannedAt, null);
  activatePlannedSprint(db);
  const cr = await call("POST", "/api/tasks", { title: "Acil", sp: 0.5, sprintId: s1.id, assigneeIds: [1] });
  assert.ok(cr.data.unplannedAt);
  const fromBacklog = await call("POST", "/api/tasks", { title: "B", sp: 1, assigneeIds: [1] });
  assert.equal(fromBacklog.data.unplannedAt, null);
  const moved = await call("PATCH", `/api/tasks/${fromBacklog.data.id}`, { sprintId: s1.id });
  assert.ok(moved.data.unplannedAt);
  const back = await call("PATCH", `/api/tasks/${fromBacklog.data.id}`, { sprintId: null });
  assert.equal(back.data.unplannedAt, null);
  const off = await call("PATCH", `/api/tasks/${cr.data.id}`, { unplanned: false });
  assert.equal(off.data.unplannedAt, null);
  await call("PATCH", `/api/tasks/${cr.data.id}`, { unplanned: true, status: "done" });
  const stats = (await call("GET", "/api/sprints")).data[0];
  assert.equal(stats.unplannedCount, 1);
  assert.equal(stats.unplannedSp, 0.5);
  assert.equal(stats.unplannedDoneSp, 0.5);
  assert.equal(stats.totalPlannedSp, 2.5);
});

test("event minutes in a range: overnight, Friday evening to Saturday night, all day, clipped", async () => {
  const { eventMinutesIn } = await import("../src/domain/events.ts");
  const ev = (date: string, endDate: string | null, startTime: string | null, endTime: string | null) => ({ date, endDate, startTime, endTime });
  assert.equal(eventMinutesIn(ev("2026-12-04", "2026-12-05", "19:00", "23:30"), "2026-11-30", "2026-12-06"), 5 * 60 + 23.5 * 60);
  assert.equal(eventMinutesIn(ev("2026-12-04", "2026-12-05", "19:00", "23:30"), "2026-12-05", "2026-12-05"), 23.5 * 60); // only Saturday
  assert.equal(eventMinutesIn(ev("2026-12-04", "2026-12-05", "21:00", "01:00"), "2026-11-30", "2026-12-06"), 4 * 60);
  assert.equal(eventMinutesIn(ev("2026-12-04", "2026-12-06", null, null), "2026-12-05", "2026-12-10"), 2 * 8 * 60);
  assert.equal(eventMinutesIn(ev("2026-12-04", null, "10:00", "12:30"), "2026-12-01", "2026-12-07"), 150);
});

test("GET /api/items lists parts, events and habit logs of a range; deletes leave no orphan items", async () => {
  const { db, call } = setup();
  const t = await call("POST", "/api/tasks", { title: "Rapor" });
  const part = await call("POST", `/api/tasks/${t.data.id}/blocks`, { date: "2026-12-02", startTime: "10:00", endTime: "11:00" });
  assert.equal(part.status, 201);
  const ev = await call("POST", "/api/calendar-events", { title: "Doktor", kind: "out", date: "2026-12-03", endDate: "2026-12-04", attendeeIds: [1] });
  assert.equal(ev.status, 201);
  const h = await call("POST", "/api/habits", { name: "Spor", color: "#10b981", kind: "good" });
  const log = await call("POST", "/api/habit-logs", { habitId: h.data.id, date: "2026-12-02", startTime: "18:00", endTime: "19:00", status: "planned" });
  assert.equal(log.status, 201);
  const items = await call("GET", "/api/items?from=2026-12-01&to=2026-12-07");
  assert.deepEqual(
    items.data.map((i: any) => i.type),
    ["part", "event", "habit"],
  );
  assert.equal(items.data[0].block.startTime, "10:00");
  assert.equal(items.data[0].taskId, t.data.id);
  assert.equal(items.data[1].event.endDate, "2026-12-04");
  assert.equal(items.data[2].log.status, "planned");
  // Overlap: the two-day event shows in a range that starts on its second day.
  assert.equal((await call("GET", "/api/items?from=2026-12-04&to=2026-12-04")).data.length, 1);
  // Edit through the old routes, then delete.
  await call("PATCH", `/api/habit-logs/${log.data.id}`, { status: "done", startTime: "18:30", endTime: "19:30" });
  const after = await call("GET", "/api/items?from=2026-12-02&to=2026-12-02");
  assert.deepEqual(
    after.data.filter((i: any) => i.type === "habit").map((i: any) => [i.log.status, i.log.startTime]),
    [["done", "18:30"]],
  );
  await call("DELETE", `/api/tasks/${t.data.id}`);
  const evId = Array.isArray(ev.data) ? ev.data[0].id : ev.data.id;
  assert.equal((await call("DELETE", `/api/calendar-events/${evId}`)).status, 200);
  await call("DELETE", `/api/habit-logs/${log.data.id}`);
  assert.equal((db.prepare("SELECT count(*) AS n FROM calendar_items").get() as any).n, 0);
});

test("SP for events and habit logs: each attendee and the log's person; split by source; busy hours skip SP events", async () => {
  const { db, call } = setup();
  useSharedWorkspace(db);
  const s1 = startPlanning(db, "2026-11-11");
  activatePlannedSprint(db);
  const day = s1.startDate;
  await call("POST", "/api/tasks", { title: "İş", sp: 3, sprintId: s1.id, assigneeIds: [1] });
  // Event with SP 2 for both people, done; event without SP for Alice (busy hours only).
  const ev = await call("POST", "/api/calendar-events", { title: "Düğün", kind: "out", date: day, startTime: "10:00", endTime: "14:00", attendeeIds: [1, 2], sp: 2 });
  assert.equal(ev.data[0].sp, 2);
  await call("PATCH", `/api/calendar-events/${ev.data[0].id}`, { status: "done" });
  await call("POST", "/api/calendar-events", { title: "Doktor", kind: "out", date: day, startTime: "16:00", endTime: "17:00", attendeeIds: [1] });
  // Habits have no default SP; each log sets its own SP (a missed log does not count as planned).
  const h = await call("POST", "/api/habits", { name: "Spor", color: "#10b981", kind: "good", sp: 1 });
  assert.equal(h.data.sp, null);
  const noSpLog = await call("POST", "/api/habit-logs", { habitId: h.data.id, userId: 2, date: day, status: "planned" });
  assert.equal(noSpLog.data.sp, null);
  await call("DELETE", `/api/habit-logs/${noSpLog.data.id}`);
  const log = await call("POST", "/api/habit-logs", { habitId: h.data.id, userId: 2, date: day, status: "planned", sp: 1 });
  assert.equal(log.data.sp, 1);
  await call("POST", "/api/habit-logs", { habitId: h.data.id, userId: 2, date: day, status: "missed", sp: 1 });
  // Out of the sprint dates: not counted.
  await call("POST", "/api/calendar-events", { title: "Sonra", kind: "out", date: s1.endDate.replace(/\d\d$/, (d) => String(Number(d) + 1).padStart(2, "0")), attendeeIds: [1], sp: 5 });

  const stats = (await call("GET", "/api/sprints")).data.find((s: any) => s.sprint.id === s1.id);
  assert.deepEqual(stats.bySource, { task: { planned: 3, done: 0 }, event: { planned: 2, done: 2 }, habit: { planned: 1, done: 0 } });
  assert.equal(stats.totalPlannedSp, 6); // the event counts once in the total
  const alice = stats.perUser.find((p: any) => p.userId === 1);
  const bob = stats.perUser.find((p: any) => p.userId === 2);
  assert.deepEqual([alice.plannedSp, alice.doneSp], [5, 2]);
  assert.deepEqual([bob.plannedSp, bob.doneSp], [3, 2]);
  assert.deepEqual(bob.bySource.habit, { planned: 1, done: 0 });
  // Busy hours: only the event without SP (1 h).
  const busy = await call("GET", `/api/busy?from=${s1.startDate}&to=${s1.endDate}`);
  assert.equal(busy.data.find((b: any) => b.userId === 1).hours, 1);
  // A log can change its SP; the habit default does not change old logs.
  const patched = await call("PATCH", `/api/habit-logs/${log.data.id}`, { sp: 0.5 });
  assert.equal(patched.data.sp, 0.5);
  await call("PATCH", `/api/habits/${h.data.id}`, { sp: 2 });
  assert.equal((await call("PATCH", `/api/habit-logs/${log.data.id}`, { note: "x" })).data.sp, 0.5);

  // Timed good-habit logs auto-assign SP from duration and update on resize unless manually overridden.
  const timed = await call("POST", "/api/habit-logs", { habitId: h.data.id, userId: 2, date: day, startTime: "10:00", endTime: "14:00" });
  assert.equal(timed.data.sp, 5);
  const resized = await call("PATCH", `/api/habit-logs/${timed.data.id}`, { startTime: "10:00", endTime: "10:30" });
  assert.equal(resized.data.sp, 1);
  // Manual override is kept on later resize.
  await call("PATCH", `/api/habit-logs/${timed.data.id}`, { sp: 3 });
  const resizedManual = await call("PATCH", `/api/habit-logs/${timed.data.id}`, { startTime: "10:00", endTime: "12:00" });
  assert.equal(resizedManual.data.sp, 3);
  // Timed bad-habit logs also auto-assign SP, excluded from real doneSp and tracked in badHabitSp.
  const bad = await call("POST", "/api/habits", { name: "Ekran", color: "#ef4444", kind: "bad" });
  const badTimed = await call("POST", "/api/habit-logs", { habitId: bad.data.id, userId: 2, date: day, startTime: "20:00", endTime: "21:30" });
  assert.equal(badTimed.data.sp, 2);
  const afterBad = (await call("GET", "/api/sprints")).data.find((s: any) => s.sprint.id === s1.id);
  assert.equal(afterBad.badHabitSp, 2);
  assert.equal(afterBad.perUser.find((p: any) => p.userId === 2).badHabitSp, 2);
  // Real done SP includes only the event (2) + good-habit timed log (3), not the bad habit (2).
  assert.equal(afterBad.totalDoneSp, 5);
  assert.equal(afterBad.bySource.habit.done, 3);
});

test("sprint report: open tasks, missed and unmarked items, habits, person filter", async () => {
  const { db, call } = setup();
  useSharedWorkspace(db);
  const s1 = startPlanning(db, "2026-11-11");
  activatePlannedSprint(db);
  const day = s1.startDate;
  const done = await call("POST", "/api/tasks", { title: "Bitti", sp: 2, sprintId: s1.id, assigneeIds: [1] });
  await call("PATCH", `/api/tasks/${done.data.id}`, { status: "done" });
  const open = await call("POST", "/api/tasks", { title: "Açık", sp: 3, sprintId: s1.id, assigneeIds: [2] });
  const part = await call("POST", `/api/tasks/${open.data.id}/blocks`, { date: day, startTime: "09:00", endTime: "10:00" });
  await call("PATCH", `/api/blocks/${part.data.id}`, { status: "missed" });
  await call("POST", `/api/tasks/${open.data.id}/blocks`, { date: day }); // planned, in the past: unmarked
  const ev = await call("POST", "/api/calendar-events", { title: "Toplantı", kind: "meet", date: day, attendeeIds: [1] });
  await call("PATCH", `/api/calendar-events/${ev.data[0].id}`, { status: "missed" });
  const h = await call("POST", "/api/habits", { name: "Spor", color: "#10b981", kind: "good" });
  await call("POST", "/api/habit-logs", { habitId: h.data.id, userId: 1, date: day, status: "done" });
  await call("POST", "/api/habit-logs", { habitId: h.data.id, userId: 2, date: day, status: "missed" });

  const r = await call("GET", `/api/sprints/${s1.id}/report`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.open, {
    count: 1,
    sp: 3,
    tasks: [{ id: open.data.id, title: "Açık", sp: 3, status: "todo", categoryId: null, assigneeIds: [2] }],
  });
  assert.deepEqual(r.data.missed.map((m: any) => m.type).sort(), ["event", "habit", "part"]);
  assert.deepEqual(r.data.missed.find((m: any) => m.type === "event").userIds, [1]);
  assert.equal(r.data.unmarked, s1.startDate < today() ? 1 : 0);
  assert.deepEqual(r.data.habits.map((x: any) => [x.name, x.done, x.missed]), [["Spor", 1, 1]]);
  assert.equal(r.data.burndown.length, 7);
  assert.equal(r.data.stats.sprint.id, s1.id);
  // Person filter: Alice has no open task and only her event is missed.
  const a = await call("GET", `/api/sprints/${s1.id}/report?userId=1`);
  assert.equal(a.data.open.count, 0);
  assert.deepEqual(a.data.missed.map((m: any) => m.type), ["event"]);
  assert.deepEqual(a.data.habits.map((x: any) => [x.done, x.missed]), [[1, 0]]);
  assert.equal((await call("GET", "/api/sprints/999/report")).status, 404);
});

test("ordinary events (Günlük iş): always zero SP, excluded from busy hours and sprint report; presets CRUD", async () => {
  const { db, call } = setup();
  const s1 = startPlanning(db, "2026-11-11");
  activatePlannedSprint(db);
  const day = s1.startDate;

  // Starter presets are seeded by migration v27.
  const presets = await call("GET", "/api/ordinary-presets");
  assert.equal(presets.status, 200);
  assert.ok(presets.data.some((p: any) => p.name === "Yemek yemek"));

  const added = await call("POST", "/api/ordinary-presets", { name: "Kahve molası" });
  assert.equal(added.status, 201);
  assert.equal(added.data.name, "Kahve molası");
  assert.equal((await call("DELETE", `/api/ordinary-presets/${added.data.id}`)).status, 200);

  // Create an ordinary event with sp: 3 (must be forced to null) and status: missed.
  const ord = await call("POST", "/api/calendar-events", {
    title: "Yemek yemek",
    ordinary: true,
    date: day,
    startTime: "12:00",
    endTime: "14:00",
    attendeeIds: [1],
    sp: 3,
    status: "done",
  });
  assert.equal(ord.status, 201);
  assert.equal(ord.data[0].ordinary, true);
  assert.equal(ord.data[0].sp, null);
  assert.equal(ord.data[0].status, "done");

  // Excluded from busy hours even though sp is null and duration is 2 hours.
  const busy = await call("GET", `/api/busy?from=${day}&to=${day}`);
  assert.equal(busy.data.find((x: any) => x.userId === 1).hours, 0);

  // Mark it missed: still excluded from sprint report missed items.
  await call("PATCH", `/api/calendar-events/${ord.data[0].id}`, { status: "missed", sp: 2 });
  const updated = await call("GET", `/api/calendar-events?from=${day}&to=${day}`);
  assert.equal(updated.data[0].sp, null);
  const report = await call("GET", `/api/sprints/${s1.id}/report`);
  assert.equal(report.data.missed.length, 0);
});

test("birthdays CRUD and bootstrap inclusion", async () => {
  const { call } = setup();
  const added = await call("POST", "/api/birthdays", { name: "Ali", month: 3, day: 14, year: 1996, note: "Pasta" });
  assert.equal(added.status, 201);
  assert.equal(added.data.length, 1);
  assert.equal(added.data[0].name, "Ali");
  assert.equal(added.data[0].year, 1996);

  const boot = await call("GET", "/api/bootstrap");
  assert.equal(boot.data.birthdays.length, 1);
  assert.equal(boot.data.birthdays[0].name, "Ali");

  const patched = await call("PATCH", `/api/birthdays/${added.data[0].id}`, { name: "Ali Veli", year: null });
  assert.equal(patched.status, 200);
  assert.equal(patched.data[0].name, "Ali Veli");
  assert.equal(patched.data[0].year, null);

  const del = await call("DELETE", `/api/birthdays/${added.data[0].id}`);
  assert.equal(del.status, 200);
  assert.equal(del.data.length, 0);
});
