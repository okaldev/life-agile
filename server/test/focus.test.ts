import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blockEnd,
  breakEnd,
  breakState,
  checkAt,
  checkState,
  dayList,
  minutesLost,
  needsCheck,
  roundWorkMs,
  splitByDay,
  totals,
  type SpanLike,
} from "../src/domain/focus.ts";
import { setTimeZone } from "../src/domain/time.ts";

const MIN = 60_000;

test("focus totals: work minus lost minutes, open segment counts to now", () => {
  const now = Date.parse("2026-12-04T10:00:00Z");
  const segs: SpanLike[] = [
    { kind: "work", startedAt: "2026-12-04T08:00:00Z", endedAt: "2026-12-04T08:50:00Z", roundId: 1 },
    { kind: "interruption", startedAt: "2026-12-04T08:50:00Z", endedAt: "2026-12-04T09:05:00Z", roundId: 1 },
    { kind: "break", startedAt: "2026-12-04T09:05:00Z", endedAt: "2026-12-04T09:15:00Z", roundId: 1 },
    { kind: "work", startedAt: "2026-12-04T09:40:00Z", endedAt: null, roundId: 2 },
  ];
  const t = totals(segs, 5, now);
  assert.equal(t.workMs, (50 + 20 - 5) * MIN);
  assert.equal(t.interruptionMs, 15 * MIN);
  assert.equal(t.breakMs, 10 * MIN);
  assert.equal(totals(segs, 500, now).workMs, 0);
  assert.equal(roundWorkMs(segs, 1, now), 50 * MIN);
  assert.equal(roundWorkMs(segs, 2, now), 20 * MIN);
});

test("focus block end: planned minutes minus closed work of the round", () => {
  assert.equal(blockEnd(45, 30 * MIN, "2026-12-04T10:00:00Z"), Date.parse("2026-12-04T10:15:00Z"));
  assert.equal(blockEnd(45, 60 * MIN, "2026-12-04T10:00:00Z"), Date.parse("2026-12-04T10:00:00Z"));
  assert.equal(minutesLost(61_000), 1);
  assert.equal(minutesLost(90_000), 2);
  assert.equal(minutesLost(0), 0);
});

test("focus split by day: a session over local midnight counts on both days", () => {
  setTimeZone("Europe/Istanbul");
  const now = Date.parse("2026-12-05T12:00:00Z");
  const segs: SpanLike[] = [
    { kind: "work", startedAt: "2026-12-04T20:00:00Z", endedAt: "2026-12-04T22:30:00Z" },
    { kind: "break", startedAt: "2026-12-04T22:30:00Z", endedAt: "2026-12-04T22:40:00Z" },
  ];
  const byDay = splitByDay(segs, now);
  assert.equal(byDay.get("2026-12-04")!.workMs, 60 * MIN);
  assert.equal(byDay.get("2026-12-05")!.workMs, 90 * MIN);
  assert.equal(byDay.get("2026-12-05")!.breakMs, 10 * MIN);
  const days = dayList(byDay, "2026-12-03", "2026-12-06");
  assert.deepEqual(
    days.map((d) => [d.date, d.workMs / MIN]),
    [
      ["2026-12-03", 0],
      ["2026-12-04", 60],
      ["2026-12-05", 90],
      ["2026-12-06", 0],
    ],
  );
});

import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";
import { focusTick } from "../src/db/focus.ts";
import { computeFocusStats, workByHour } from "../src/domain/focusStats.ts";

function setup() {
  const cfg = loadConfig({ ALLOWED_EMAILS: "f@x.com:Alice,b@x.com:Bob", PUBLIC_URL: "https://agile.test" });
  const db = openDb(":memory:");
  seedUsers(db, cfg);
  const app = createApp(db, cfg);
  const alice = `la_session=${createSession(db, 1).id}`;
  const bob = `la_session=${createSession(db, 2).id}`;
  const call = async (method: string, path: string, body?: unknown, who = alice) => {
    const r = await app.request(path, {
      method,
      headers: { cookie: who, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json()) as any };
  };
  return { db, call, bob };
}

function shiftSession(db: ReturnType<typeof openDb>, sessionId: number, minutes: number) {
  const ms = minutes * MIN;
  for (const r of db.prepare("SELECT id, started_at, ended_at FROM focus_segments WHERE session_id = ?").all(sessionId) as any[])
    db.prepare("UPDATE focus_segments SET started_at = ?, ended_at = ? WHERE id = ?").run(
      new Date(Date.parse(r.started_at) - ms).toISOString(),
      r.ended_at ? new Date(Date.parse(r.ended_at) - ms).toISOString() : null,
      r.id,
    );
  const s = db.prepare("SELECT started_at FROM focus_sessions WHERE id = ?").get(sessionId) as any;
  db.prepare("UPDATE focus_sessions SET started_at = ? WHERE id = ?").run(new Date(Date.parse(s.started_at) - ms).toISOString(), sessionId);
}

test("focus api: open session, task switch, interruption, mandatory review, results", async () => {
  const { call, bob } = setup();
  const t1 = (await call("POST", "/api/tasks", { title: "Ödev", assigneeIds: [1] })).json;
  const t2 = (await call("POST", "/api/tasks", { title: "Okuma", assigneeIds: [1] })).json;
  const start = await call("POST", "/api/focus/start", { mode: "open", taskIds: [t1.id, t2.id] });
  assert.equal(start.status, 201);
  assert.equal(start.json.phase, "work");
  assert.deepEqual(start.json.taskIds, [t1.id, t2.id]);
  assert.equal(start.json.segments[0].taskId, t1.id);
  assert.equal((await call("POST", "/api/focus/start", { mode: "open" })).status, 409);
  const boot = (await call("GET", "/api/bootstrap", undefined, bob)).json;
  assert.equal(boot.focus.length, 1);
  assert.equal(boot.focus[0].userId, 1);
  assert.equal(boot.focus[0].taskId, t1.id);

  const sw = await call("POST", "/api/focus/current/switch", { taskId: t2.id });
  assert.equal(sw.json.segments.length, 2);
  assert.equal(sw.json.segments[1].taskId, t2.id);
  assert.ok(sw.json.segments[0].endedAt);

  assert.equal((await call("POST", "/api/focus/current/interrupt", { reason: "nope" })).status, 400);
  const intr = await call("POST", "/api/focus/current/interrupt", { reason: "phone", note: "annem aradı" });
  assert.equal(intr.json.phase, "interrupted");
  assert.equal(intr.json.segments[2].kind, "interruption");
  assert.equal((await call("POST", "/api/focus/current/switch", { taskId: t1.id })).status, 409);
  const res = await call("POST", "/api/focus/current/resume", {});
  assert.equal(res.json.phase, "work");
  assert.equal(res.json.segments[3].taskId, t2.id);

  const stop = await call("POST", "/api/focus/current/stop");
  assert.equal(stop.json.phase, "review");
  assert.equal((await call("POST", "/api/focus/current/finish", { note: "" })).status, 400);
  const fin = await call("POST", "/api/focus/current/finish", {
    note: "iki konu bitti",
    results: [{ taskId: t2.id, outcome: "done" }],
  });
  assert.equal(fin.status, 200);
  assert.equal(fin.json.status, "finished");
  assert.equal(fin.json.phase, null);
  assert.deepEqual(fin.json.rounds[0].results, [{ taskId: t2.id, outcome: "done", note: null }]);
  assert.equal(fin.json.rounds[0].note, "iki konu bitti");
  assert.equal((await call("GET", "/api/focus/current")).json, null);
  assert.equal((await call("GET", "/api/bootstrap")).json.focus.length, 0);

  const range = (await call("GET", "/api/focus/range")).json;
  assert.equal(range.sessions.length, 1);
  assert.equal(range.days.length, 1);
  assert.equal((await call("DELETE", `/api/focus/sessions/${fin.json.id}`, undefined, bob)).status, 404);
  assert.equal((await call("GET", "/api/focus/range", undefined, bob)).json.sessions.length, 0);
});

test("focus api: timed block closes at its planned end, extend, overtime and lost minutes", async () => {
  const { db, call } = setup();
  const s = (await call("POST", "/api/focus/start", { mode: "timed", workMin: 30 })).json;
  assert.ok((await call("GET", "/api/bootstrap")).json.focus[0].blockEndsAt);
  shiftSession(db, s.id, 40);
  const cur = (await call("GET", "/api/focus/current")).json;
  assert.equal(cur.phase, "review");
  assert.equal(cur.workMs, 30 * MIN);

  const ext = (await call("POST", "/api/focus/current/extend", { minutes: 10 })).json;
  assert.equal(ext.phase, "work");
  assert.equal(ext.rounds[0].extraMin, 10);
  shiftSession(db, s.id, 15);
  assert.equal((await call("GET", "/api/focus/current")).json.phase, "review");

  const fin = (await call("POST", "/api/focus/current/finish", { note: "bitti", lostMin: 5, overtimeMin: 3 })).json;
  assert.equal(fin.workMs, (30 + 10 + 3 - 5) * MIN);
  assert.equal((await call("POST", "/api/focus/current/extend", { minutes: 5 })).status, 404);
  assert.equal((await call("POST", "/api/focus/start", { mode: "timed" })).status, 400);
});

test("focus api: resume can add the lost minutes to a timed block", async () => {
  const { db, call } = setup();
  const s = (await call("POST", "/api/focus/start", { mode: "timed", workMin: 25 })).json;
  await call("POST", "/api/focus/current/interrupt", { reason: "person" });
  const seg = db.prepare("SELECT id, started_at FROM focus_segments WHERE session_id = ? AND kind = 'interruption'").get(s.id) as any;
  db.prepare("UPDATE focus_segments SET started_at = ? WHERE id = ?").run(new Date(Date.parse(seg.started_at) - 12 * MIN).toISOString(), seg.id);
  const r = (await call("POST", "/api/focus/current/resume", { extend: true })).json;
  assert.equal(r.rounds[0].extraMin, 12);
  assert.ok(r.interruptionMs >= 12 * MIN);
});

test("focus api: cancel needs a reason; manual entries can be edited and deleted", async () => {
  const { call } = setup();
  await call("POST", "/api/focus/start", { mode: "open" });
  assert.equal((await call("POST", "/api/focus/current/cancel", { reason: "" })).status, 400);
  const cancelled = (await call("POST", "/api/focus/current/cancel", { reason: "misafir geldi" })).json;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cancelReason, "misafir geldi");

  assert.equal((await call("POST", "/api/focus/sessions", { date: "2099-01-01", startTime: "10:00", endTime: "11:00" })).status, 400);
  const added = await call("POST", "/api/focus/sessions", { date: "2026-12-01", startTime: "23:30", endTime: "01:00", note: "gece" });
  assert.equal(added.status, 201);
  assert.equal(added.json.workMs, 90 * MIN);
  const range = (await call("GET", "/api/focus/range?from=2026-12-01&to=2026-12-02")).json;
  assert.deepEqual(
    range.days.map((d: any) => d.workMs / MIN),
    [30, 60],
  );
  const seg = added.json.segments[0];
  const edited = (await call("PATCH", `/api/focus/segments/${seg.id}`, { date: "2026-12-01", startTime: "20:00", endTime: "21:15" })).json;
  assert.equal(edited.workMs, 75 * MIN);
  assert.equal((await call("DELETE", `/api/focus/segments/${seg.id}`)).status, 409);
  const note = (await call("PATCH", `/api/focus/rounds/${added.json.rounds[0].id}`, { note: "düzeltildi" })).json;
  assert.equal(note.rounds[0].note, "düzeltildi");
  assert.equal((await call("DELETE", `/api/focus/sessions/${added.json.id}`)).status, 200);
});

test("focus check and break planners", () => {
  const start = "2026-12-04T08:00:00.000Z";
  assert.equal(checkAt(start, start, 120), Date.parse("2026-12-04T10:00:00Z"));
  assert.equal(checkAt(start, null, 90), Date.parse("2026-12-04T09:30:00Z"));
  assert.equal(checkAt(start, "2026-12-04T10:05:00.000Z", 120), Date.parse("2026-12-04T11:05:00Z"));
  const at = Date.parse("2026-12-04T10:00:00Z");
  assert.equal(checkState(at, at - 1), "none");
  assert.equal(checkState(at, at + 14 * MIN), "ask");
  assert.equal(checkState(at, at + 15 * MIN), "stop");
  const end = breakEnd(start, 10);
  assert.equal(end, Date.parse("2026-12-04T08:10:00Z"));
  assert.equal(breakState(end, end - 1), "running");
  assert.equal(breakState(end, end + 29 * MIN), "over");
  assert.equal(breakState(end, end + 30 * MIN), "stop");
  assert.ok(needsCheck("open", "work"));
  assert.ok(needsCheck("timed", "interrupted"));
  assert.ok(!needsCheck("timed", "work"));
  assert.ok(!needsCheck("open", "break"));
});

function shiftAll(db: ReturnType<typeof openDb>, sessionId: number, minutes: number) {
  shiftSession(db, sessionId, minutes);
  const ms = minutes * MIN;
  const r = db.prepare("SELECT last_confirmed_at FROM focus_sessions WHERE id = ?").get(sessionId) as any;
  if (r.last_confirmed_at)
    db.prepare("UPDATE focus_sessions SET last_confirmed_at = ? WHERE id = ?").run(new Date(Date.parse(r.last_confirmed_at) - ms).toISOString(), sessionId);
}

test("focus api: rhythm with breaks, mandatory answers, plan edit, activities", async () => {
  const { db, call } = setup();
  const t1 = (await call("POST", "/api/tasks", { title: "Ödev", assigneeIds: [1] })).json;
  assert.equal((await call("POST", "/api/focus/start", { mode: "timed", rounds: [] })).status, 400);
  const start = await call("POST", "/api/focus/start", {
    mode: "timed",
    rounds: [
      { workMin: 50, breakMin: 10 },
      { workMin: 50, breakMin: 30 },
      { workMin: 40, breakMin: null },
    ],
    taskIds: [t1.id],
  });
  assert.equal(start.status, 201);
  assert.equal(start.json.rounds.length, 3);
  const sid = start.json.id;
  let live = (await call("GET", "/api/bootstrap")).json.focus[0];
  assert.equal(live.roundIdx, 0);
  assert.equal(live.roundCount, 3);
  assert.equal(live.checkAt, null);

  shiftAll(db, sid, 51);
  const tick = focusTick(db);
  assert.ok(tick.changed.has(1));
  assert.equal(tick.pushes[0].payload.title, "Blok bitti");
  assert.equal((await call("POST", "/api/focus/current/break", {})).status, 400);
  const brk = await call("POST", "/api/focus/current/break", { note: "iki soru", results: [{ taskId: t1.id, outcome: "progress" }] });
  assert.equal(brk.status, 200);
  assert.equal(brk.json.phase, "break");
  assert.equal(brk.json.rounds[0].note, "iki soru");
  live = (await call("GET", "/api/bootstrap")).json.focus[0];
  assert.ok(live.breakEndsAt);
  assert.equal(Date.parse(live.breakEndsAt) - Date.parse(live.phaseStartedAt), 10 * MIN);

  assert.equal((await call("POST", "/api/focus/current/next", {})).status, 400);
  const act = await call("POST", "/api/focus/activities", { category: "hobby", name: "Ahşap" });
  assert.equal(act.status, 201);
  assert.equal((await call("POST", "/api/focus/current/next", { breakCategory: "move", breakActivityId: act.json.id })).status, 400);
  const next = await call("POST", "/api/focus/current/next", { breakCategory: "hobby", breakActivityId: act.json.id, note: "zımparaladım" });
  assert.equal(next.json.phase, "work");
  const breakSeg = next.json.segments.find((x: any) => x.kind === "break");
  assert.equal(breakSeg.breakCategory, "hobby");
  assert.equal(breakSeg.breakActivityId, act.json.id);
  assert.equal(next.json.segments.at(-1).roundId, next.json.rounds[1].id);
  assert.equal(next.json.segments.at(-1).taskId, t1.id);
  const acts = (await call("GET", "/api/focus/activities")).json;
  assert.ok(acts[0].lastUsedAt);
  assert.deepEqual((await call("DELETE", `/api/focus/activities/${act.json.id}`)).json, { ok: true, archived: true });

  const plan = await call("PUT", "/api/focus/current/plan", { breakMin: 15, rounds: [{ workMin: 25, breakMin: 5 }, { workMin: 25 }] });
  assert.equal(plan.status, 200);
  assert.deepEqual(
    plan.json.rounds.map((r: any) => [r.idx, r.workMin, r.breakMin]),
    [
      [0, 50, 10],
      [1, 50, 15],
      [2, 25, 5],
      [3, 25, null],
    ],
  );

  await call("POST", "/api/focus/current/stop");
  const fin = await call("POST", "/api/focus/current/finish", { note: "yeter" });
  assert.equal(fin.json.status, "finished");
  assert.equal(fin.json.rounds.length, 2);
  const plans = (await call("GET", "/api/focus/recent-plans")).json;
  assert.deepEqual(plans[0], [
    { workMin: 50, breakMin: 10 },
    { workMin: 50, breakMin: null },
  ]);
});

test("focus api: break overrun stops the session at the break end", async () => {
  const { db, call } = setup();
  const s = (await call("POST", "/api/focus/start", { mode: "open", breakMin: 10 })).json;
  await call("POST", "/api/focus/current/stop");
  assert.equal((await call("POST", "/api/focus/current/break", { note: "okudum" })).json.phase, "break");
  shiftAll(db, s.id, 15);
  assert.equal(focusTick(db).pushes.find((p) => p.key.startsWith("focus-break"))?.payload.title, "Ara bitti");
  shiftAll(db, s.id, 30);
  const t = focusTick(db);
  assert.ok(t.changed.has(1));
  const row = db.prepare("SELECT status, stop_resolved FROM focus_sessions WHERE id = ?").get(s.id) as any;
  assert.equal(row.status, "auto_stopped");
  assert.equal(row.stop_resolved, 1);
  const out = (await call("GET", "/api/focus/range")).json.sessions[0];
  const br = out.segments.find((x: any) => x.kind === "break");
  assert.equal(Date.parse(br.endedAt) - Date.parse(br.startedAt), 10 * MIN);
  assert.equal((await call("GET", "/api/focus/stopped")).json, null);
});

test("focus api: open session check, auto stop and resolve, reminders", async () => {
  const { db, call } = setup();
  const s = (await call("POST", "/api/focus/start", { mode: "open", expectedMin: 60 })).json;
  const rem = await call("POST", "/api/focus/current/reminders", { minutes: 5, note: "fırını kapat" });
  assert.equal(rem.status, 201);
  assert.equal(rem.json.reminders.length, 1);
  let live = (await call("GET", "/api/bootstrap")).json.focus[0];
  assert.equal(Date.parse(live.checkAt) - Date.parse(live.startedAt), 60 * MIN);
  assert.equal(live.nextReminderAt, rem.json.reminders[0].remindAt);
  db.prepare("UPDATE focus_reminders SET remind_at = ?").run(new Date(Date.now() - 1000).toISOString());
  shiftAll(db, s.id, 61);
  const t = focusTick(db);
  assert.ok(t.pushes.some((p) => p.payload.title === "Hâlâ çalışıyor musun?"));
  assert.ok(t.pushes.some((p) => p.payload.body === "fırını kapat"));
  assert.equal((await call("GET", "/api/bootstrap")).json.focus[0].nextReminderAt, null);

  const conf = await call("POST", "/api/focus/current/confirm");
  assert.equal(conf.status, 200);
  live = (await call("GET", "/api/bootstrap")).json.focus[0];
  assert.ok(Date.parse(live.checkAt) - Date.now() > 59 * MIN);

  shiftAll(db, s.id, 80);
  focusTick(db);
  assert.equal((await call("GET", "/api/focus/current")).json, null);
  const stopped = (await call("GET", "/api/focus/stopped")).json;
  assert.equal(stopped.session.id, s.id);
  assert.equal(stopped.session.status, "auto_stopped");
  const before = stopped.session.workMs;
  const want = new Date(Date.parse(stopped.session.endedAt) + 30 * MIN).toISOString();
  const res = await call("POST", `/api/focus/sessions/${s.id}/resolve`, { endedAt: want, note: "kapatmayı unuttum" });
  assert.equal(res.status, 200);
  assert.equal(res.json.workMs - before, 30 * MIN);
  assert.equal((await call("GET", "/api/focus/stopped")).json, null);
});

function seg(id: number, roundId: number, kind: "work" | "break" | "interruption", start: string, end: string, extra: Record<string, unknown> = {}) {
  return { id, roundId, kind, startedAt: start, endedAt: end, taskId: null, reason: null, breakCategory: null, breakActivityId: null, note: null, ...extra } as any;
}

test("focus stats: hours, plan adherence, break kinds and the next block", () => {
  setTimeZone("Europe/Istanbul");
  const now = Date.parse("2026-12-05T12:00:00Z");
  const session: any = {
    id: 1,
    userId: 1,
    mode: "timed",
    status: "finished",
    phase: null,
    startedAt: "2026-12-04T06:00:00.000Z",
    endedAt: "2026-12-04T08:00:00.000Z",
    cancelReason: null,
    workMs: 0,
    rounds: [
      { id: 10, idx: 0, workMin: 50, breakMin: 10, extraMin: 0, lostMin: 0, note: null, results: [] },
      { id: 11, idx: 1, workMin: 50, breakMin: null, extraMin: 0, lostMin: 5, note: null, results: [] },
    ],
    segments: [
      seg(1, 10, "work", "2026-12-04T06:00:00.000Z", "2026-12-04T06:50:00.000Z", { taskId: 7 }),
      seg(2, 10, "break", "2026-12-04T06:50:00.000Z", "2026-12-04T07:05:00.000Z", { breakCategory: "screen", breakActivityId: 3 }),
      seg(3, 11, "work", "2026-12-04T07:05:00.000Z", "2026-12-04T07:30:00.000Z", { taskId: 7 }),
      seg(4, 11, "interruption", "2026-12-04T07:30:00.000Z", "2026-12-04T07:40:00.000Z", { reason: "phone" }),
      seg(5, 11, "work", "2026-12-04T07:40:00.000Z", "2026-12-04T08:00:00.000Z", { taskId: 7 }),
    ],
  };
  const hours = workByHour([session], now);
  assert.equal(hours[9], 50 * MIN);
  assert.equal(hours[10], 45 * MIN);
  assert.equal(hours.reduce((a, b) => a + b, 0), 95 * MIN);
  const days = [{ date: "2026-12-04", workMs: 90 * MIN, breakMs: 15 * MIN, interruptionMs: 10 * MIN }];
  const st = computeFocusStats([session], days, { from: "2026-12-04", to: "2026-12-04", firstDate: "2026-12-04", now });
  assert.deepEqual(st.plan, { rounds: 2, onPlan: 1, plannedMs: 100 * MIN, workMs: 90 * MIN });
  assert.deepEqual(st.breaks, { count: 1, overrun: 1, planned: 1, avgMs: 15 * MIN, avgPlannedMs: 10 * MIN });
  assert.equal(st.breakKinds[0].category, "screen");
  assert.equal(st.breakKinds[0].nextAvgWorkMs, 40 * MIN);
  assert.equal(st.breakKinds[0].nextAvgInterruptions, 1);
  assert.deepEqual(st.interruptions, [{ reason: "phone", count: 1, ms: 10 * MIN }]);
  assert.deepEqual(st.tasks, [{ taskId: 7, ms: 95 * MIN }]);
  assert.equal(st.byWeekday[4], 90 * MIN);
});

test("focus api: stats are private until shared; sprint report shows hours", async () => {
  const { db, call, bob } = setup();
  await call("POST", "/api/focus/sessions", { date: "2026-12-01", startTime: "09:00", endTime: "10:30" });
  const mine = await call("GET", "/api/focus/stats?from=2026-12-01&to=2026-12-01");
  assert.equal(mine.status, 200);
  assert.equal(mine.json.totals.workMs, 90 * MIN);
  assert.equal(mine.json.firstDate, "2026-12-01");
  assert.equal((await call("GET", "/api/focus/stats?userId=1", undefined, bob)).status, 403);
  assert.deepEqual((await call("PATCH", "/api/focus/prefs", { shareStats: true })).json, { shareStats: true, checkMin: 120 });
  assert.deepEqual((await call("GET", "/api/focus/sharing", undefined, bob)).json, [1]);
  assert.equal((await call("GET", "/api/focus/stats?userId=1&from=2026-12-01&to=2026-12-01", undefined, bob)).json.totals.workMs, 90 * MIN);
  const sprintId = Number(
    db.prepare("INSERT INTO sprints (number, start_date, end_date, status) VALUES (1, '2026-11-30', '2026-12-06', 'active')").run().lastInsertRowid,
  );
  const users = (await call("GET", `/api/sprints/${sprintId}/report`, undefined, bob)).json.focus.users;
  assert.equal(users.find((u: any) => u.userId === 1).workMs, 90 * MIN);
  assert.equal(users.find((u: any) => u.userId === 2).workMs, 0);
  await call("PATCH", "/api/focus/prefs", { shareStats: false });
  const hidden = (await call("GET", `/api/sprints/${sprintId}/report`, undefined, bob)).json.focus.users;
  assert.equal(hidden.find((u: any) => u.userId === 1).workMs, null);
});
