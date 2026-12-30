import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";

function setup(env: Record<string, string> = {}) {
  const cfg = loadConfig({ ALLOWED_EMAILS: "f@x.com:Alice,b@x.com:Bob", PUBLIC_URL: "https://agile.test", ...env });
  const db = openDb(":memory:");
  seedUsers(db, cfg);
  const app = createApp(db, cfg);
  const cookie = `la_session=${createSession(db, 1).id}`;
  return { app, db, cookie };
}

function useSharedWorkspace(db: ReturnType<typeof openDb>): void {
  // Multi-user assignments require every assigned user to be a member of the workspace.
  const gid = Number(db.prepare("INSERT INTO groups (name, kind, created_by) VALUES ('Shared', 'shared', 1)").run().lastInsertRowid);
  for (const u of db.prepare("SELECT id FROM users").all() as { id: number }[]) {
    db.prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, ?)").run(gid, u.id, u.id === 1 ? "owner" : "member");
    db.prepare("UPDATE users SET active_group_id = ? WHERE id = ?").run(gid, u.id);
  }
}

test("api requires a session", async () => {
  const { app } = setup();
  assert.equal((await app.request("/api/bootstrap")).status, 401);
  assert.equal((await app.request("/api/health")).status, 200);
  const page = await app.request("/takvim");
  assert.equal(page.status, 302);
  assert.equal(page.headers.get("location"), "/giris");
});

test("dev login is off in production", async () => {
  const { app } = setup({ NODE_ENV: "production", DEV_LOGIN: "1" });
  assert.equal((await app.request("/auth/dev?email=f@x.com")).status, 404);
});

test("production write calls need the right origin", async () => {
  const { app, cookie } = setup({ NODE_ENV: "production" });
  const req = (origin: string) =>
    app.request("/api/tasks", {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ title: "X", assigneeIds: [1] }),
    });
  assert.equal((await req("https://evil.test")).status, 403);
  assert.equal((await req("https://agile.test")).status, 201);
});

test("task validation and shared assignees", async () => {
  const { db, app, cookie } = setup();
  useSharedWorkspace(db);
  const post = (body: unknown) =>
    app.request("/api/tasks", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await post({ title: "X", sp: 7, assigneeIds: [1] })).status, 400);
  assert.equal((await post({ title: "X", assigneeIds: [9] })).status, 400);
  const res = await post({ title: "Market", sp: 3, assigneeIds: [1, 2], date: "2026-11-16", startTime: "10:00", endTime: "09:00" });
  assert.equal(res.status, 201);
  const task = await res.json();
  assert.deepEqual(task.assigneeIds, [1, 2]);
  assert.deepEqual([task.endTime, task.blocks[0].endDate], ["09:00", "2026-11-17"]); // end before start: ends the next day
  const done = await app.request(`/api/tasks/${task.id}`, {
    method: "PATCH",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ status: "done" }),
  });
  assert.ok((await done.json()).doneAt);
});

test("profile photo: upload, serve, limits, fallback to Google photo", async () => {
  const { app, db, cookie } = setup();
  db.prepare("UPDATE users SET avatar_url = 'https://g.example/p.jpg' WHERE id = 1").run();
  const put = (dataUrl: string) =>
    app.request("/api/me/avatar", { method: "PUT", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ dataUrl }) });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64");
  assert.equal((await put("data:image/gif;base64,AAAA")).status, 400);
  assert.equal((await put(`data:image/webp;base64,${Buffer.alloc(200 * 1024 + 1).toString("base64")}`)).status, 400);
  const ok = await put(`data:image/png;base64,${png}`);
  assert.equal(ok.status, 200);
  const me = (await ok.json()) as any;
  assert.match(me.avatarUrl, /^\/api\/avatars\/1\?v=/);
  const img = await app.request("/api/avatars/1", { headers: { cookie } });
  assert.equal(img.headers.get("content-type"), "image/png");
  assert.equal(Buffer.from(await img.arrayBuffer()).toString("base64"), png);
  assert.equal((await app.request("/api/avatars/1")).status, 401);
  const boot = (await (await app.request("/api/bootstrap", { headers: { cookie } })).json()) as any;
  assert.match(boot.me.avatarUrl, /^\/api\/avatars\/1/);
  const del = await app.request("/api/me/avatar", { method: "DELETE", headers: { cookie } });
  assert.equal(((await del.json()) as any).avatarUrl, "https://g.example/p.jpg");
});

test("task history records field changes, parts and checklist; new tasks get low priority", async () => {
  const { db, app, cookie } = setup();
  useSharedWorkspace(db);
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await app.request(path, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return (await r.json()) as any;
  };
  const t = await call("POST", "/api/tasks", { title: "Ödev", assigneeIds: [1] });
  assert.equal(t.priority, 1);
  await call("PATCH", `/api/tasks/${t.id}`, { sp: 3, status: "in_progress", assigneeIds: [1, 2], description: "uzun metin" });
  const part = await call("POST", `/api/tasks/${t.id}/blocks`, { date: "2026-11-20", startTime: "10:00", endTime: "11:00" });
  await call("PATCH", `/api/blocks/${part.id}`, { status: "done" });
  const item = await call("POST", `/api/tasks/${t.id}/checklist`, { text: "kaynak bul" });
  await call("PATCH", `/api/checklist/${item.id}`, { done: true });
  const h = await call("GET", `/api/tasks/${t.id}/history`);
  const fields = h.map((e: any) => e.field);
  for (const f of ["created", "sp", "status", "assigneeIds", "description", "part.add", "part.status", "checklist.add", "checklist.done"])
    assert.ok(fields.includes(f), `missing ${f}`);
  const sp = h.find((e: any) => e.field === "sp");
  assert.deepEqual([sp.oldValue, sp.newValue, sp.userId], [null, 3, 1]);
  assert.equal(h.find((e: any) => e.field === "description").newValue, null); // text itself is not stored
  assert.ok(h[0].id > h[h.length - 1].id); // newest first
});

test("multi-day events and task parts: end date, no times, overlap listing, limits", async () => {
  const { db, app, cookie } = setup();
  useSharedWorkspace(db);
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await app.request(path, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: (await r.json()) as any };
  };
  const ev = await call("POST", "/api/calendar-events", { title: "Tatil", kind: "out", date: "2026-11-27", endDate: "2026-11-30", startTime: "10:00", attendeeIds: [1, 2] });
  assert.equal(ev.status, 201);
  const listed = (await call("GET", "/api/calendar-events?from=2026-11-30&to=2026-12-06")).data;
  assert.deepEqual(listed.map((e: any) => [e.title, e.date, e.endDate, e.startTime]), [["Tatil", "2026-11-27", "2026-11-30", "10:00"]]);
  // Friday evening to Saturday night keeps both times; an end before the start on one day ends the next day.
  const weekend = (await call("POST", "/api/calendar-events", { title: "Kamp", date: "2026-12-04", endDate: "2026-12-05", startTime: "19:00", endTime: "23:30", attendeeIds: [1] })).data[0];
  assert.deepEqual([weekend.date, weekend.endDate, weekend.startTime, weekend.endTime], ["2026-12-04", "2026-12-05", "19:00", "23:30"]);
  const night = (await call("POST", "/api/calendar-events", { title: "Konser", date: "2026-12-04", startTime: "21:00", endTime: "01:00", attendeeIds: [1] })).data[0];
  assert.deepEqual([night.endDate, night.endTime], ["2026-12-05", "01:00"]);
  const allDay = (await call("POST", "/api/calendar-events", { title: "Bayram", date: "2026-12-07", endDate: "2026-12-08", attendeeIds: [1] })).data[0];
  assert.deepEqual([allDay.endDate, allDay.startTime], ["2026-12-08", null]);
  assert.equal((await call("POST", "/api/calendar-events", { title: "Çok uzun", date: "2026-01-01", endDate: "2026-03-01", attendeeIds: [1] })).status, 400);

  const t = (await call("POST", "/api/tasks", { title: "Proje", assigneeIds: [1], date: "2026-11-23", endDate: "2026-11-26" })).data;
  assert.deepEqual([t.blocks[0].date, t.blocks[0].endDate, t.blocks[0].startTime], ["2026-11-23", "2026-11-26", null]);
  // Moving the part keeps its length; a start time keeps the days (from that day+time to the last day).
  await call("PATCH", `/api/blocks/${t.blocks[0].id}`, { date: "2026-11-25" });
  const after = (await call("GET", `/api/tasks/${t.id}`)).data;
  assert.deepEqual([after.blocks[0].date, after.blocks[0].endDate], ["2026-11-25", "2026-11-28"]);
  await call("PATCH", `/api/blocks/${t.blocks[0].id}`, { startTime: "09:00", endTime: "17:00" });
  const timed = (await call("GET", `/api/tasks/${t.id}`)).data.blocks[0];
  assert.deepEqual([timed.date, timed.endDate, timed.startTime, timed.endTime], ["2026-11-25", "2026-11-28", "09:00", "17:00"]);
  // Back to one day with times; an end before the start ends the next day.
  await call("PATCH", `/api/blocks/${t.blocks[0].id}`, { endDate: null, startTime: "22:00", endTime: "01:00" });
  const late = (await call("GET", `/api/tasks/${t.id}`)).data.blocks[0];
  assert.deepEqual([late.date, late.endDate, late.endTime], ["2026-11-25", "2026-11-26", "01:00"]);
  const cal = (await call("GET", "/api/calendar?from=2026-11-24&to=2026-11-30")).data;
  assert.ok(cal.some((x: any) => x.id === t.id));
});

test("epics: create, link tasks, counts, task list, delete keeps the tasks", async () => {
  const { app, cookie } = setup();
  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  assert.equal((await call("POST", "/api/epics", { title: " " })).status, 400);
  const epic = await (await call("POST", "/api/epics", { title: "Ev taşıma", color: "#ff0000" })).json();
  assert.equal(epic.status, "open");
  assert.equal((await call("POST", "/api/tasks", { title: "X", assigneeIds: [1], epicId: 999 })).status, 400);
  const a = await (await call("POST", "/api/tasks", { title: "Kutu al", sp: 2, assigneeIds: [1], epicId: epic.id })).json();
  const b = await (await call("POST", "/api/tasks", { title: "Nakliye", sp: 3, assigneeIds: [1] })).json();
  assert.equal(a.epicId, epic.id);
  await call("PATCH", `/api/tasks/${b.id}`, { epicId: epic.id, status: "done" });
  const [sum] = await (await call("GET", "/api/epics")).json();
  assert.deepEqual([sum.taskCount, sum.doneCount, sum.totalSp, sum.doneSp], [2, 1, 5, 3]);
  const tasks = await (await call("GET", `/api/epics/${epic.id}/tasks`)).json();
  assert.deepEqual(tasks.map((t: { id: number }) => t.id), [a.id, b.id]);
  const boot = await (await call("GET", "/api/bootstrap")).json();
  assert.equal(boot.epics.length, 1);
  assert.equal((await call("PATCH", `/api/epics/${epic.id}`, { status: "done" })).status, 200);
  assert.equal((await call("DELETE", `/api/epics/${epic.id}`)).status, 200);
  const after = await (await call("GET", `/api/tasks/${a.id}`)).json();
  assert.equal(after.epicId, null);
});

test("bad habits: create, log on the calendar, stats, archive", async () => {
  const { db, app, cookie } = setup();
  useSharedWorkspace(db);
  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  assert.equal((await call("POST", "/api/habits", { name: "" })).status, 400);
  const h = await (await call("POST", "/api/habits", { name: "Sigara" })).json();
  assert.equal(h.userId, undefined); // shared habit
  assert.equal((await call("POST", "/api/habit-logs", { habitId: h.id, date: "2026-11-16", userId: 99 })).status, 400);
  const bobs = await (await call("POST", "/api/habit-logs", { habitId: h.id, date: "2026-11-18", userId: 2 })).json();
  assert.equal(bobs.userId, 2);
  const mine = await (await call("PATCH", `/api/habit-logs/${bobs.id}`, { userId: 1 })).json();
  assert.equal(mine.userId, 1);
  await call("DELETE", `/api/habit-logs/${bobs.id}`);
  assert.equal((await call("POST", "/api/habit-logs", { habitId: h.id })).status, 400);
  const log = await (await call("POST", "/api/habit-logs", { habitId: h.id, date: "2026-11-16", startTime: "23:00", endTime: "01:00" })).json();
  assert.deepEqual([log.date, log.endDate, log.startTime, log.endTime], ["2026-11-16", "2026-11-17", "23:00", "01:00"]); // overnight span
  const moved = await (await call("PATCH", `/api/habit-logs/${log.id}`, { date: "2026-11-17", endDate: null, startTime: "21:00", endTime: "21:30" })).json();
  assert.deepEqual([moved.date, moved.endDate, moved.startTime, moved.endTime], ["2026-11-17", null, "21:00", "21:30"]);
  const list = await (await call("GET", "/api/habit-logs?from=2026-11-16&to=2026-11-22")).json();
  assert.equal(list.length, 1);
  const m = await (await call("GET", "/api/metrics")).json();
  assert.equal(m.habits.length, 1);
  assert.equal(m.habits[0].weekly.length, 8);
  // A habit with logs is archived, not deleted; it leaves the stats but stays in bootstrap.
  assert.equal((await (await call("DELETE", `/api/habits/${h.id}`)).json()).archived, true);
  assert.equal((await (await call("GET", "/api/metrics")).json()).habits.length, 0);
  assert.equal((await (await call("GET", "/api/bootstrap")).json()).habits[0].archived, true);
  assert.equal((await call("POST", "/api/habit-logs", { habitId: h.id, date: "2026-11-18" })).status, 400);
  assert.equal((await call("DELETE", `/api/habit-logs/${log.id}`)).status, 200);
});

test("suggest: local suggestion without a Gemini key", async () => {
  const { app, cookie } = setup();
  const post = (path: string, body: unknown) =>
    app.request(path, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
  const cats = (await (await app.request("/api/categories", { headers: { cookie } })).json()) as { id: number; name: string }[];
  const evId = cats.find((c) => c.name === "Ev")!.id;
  const created = await post("/api/tasks", { title: "Market alışverişi", categoryId: evId, sp: 2, assigneeIds: [1] });
  assert.equal(created.status, 201);
  const task = (await created.json()) as { id: number };
  const s = await (await post("/api/suggest", { title: "Haftalık market" })).json();
  assert.deepEqual(s, { categoryId: evId, newCategory: null, sp: 2, source: "local", basedOn: ["Market alışverişi"] });
  // An existing task is not its own example.
  const own = await (await post("/api/suggest", { title: "Market alışverişi", taskId: task.id })).json();
  assert.equal(own.basedOn.length, 0);
  assert.equal((await post("/api/categories/suggest", {})).status, 409); // needs a Gemini key
  assert.equal((await (await post("/api/suggest", { title: "" })).json()).source, "none");
});

test("planned habits: only good habits, stats count only done logs, 404 is not cached", async () => {
  const { app, cookie } = setup();
  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const good = await (await call("POST", "/api/habits", { name: "Spor", kind: "good" })).json();
  const bad = await (await call("POST", "/api/habits", { name: "Sigara" })).json();
  const { today } = await import("../src/domain/time.ts");
  const d = today();

  assert.equal((await call("POST", "/api/habit-logs", { habitId: bad.id, date: d, status: "planned" })).status, 400);
  const plan = await (await call("POST", "/api/habit-logs", { habitId: good.id, date: d, startTime: "18:00", endTime: "19:00", status: "planned" })).json();
  assert.equal(plan.status, "planned");

  const stats = async () => ((await (await call("GET", "/api/habit-stats?userId=1")).json()) as any[]).find((s) => s.habitId === good.id);
  assert.equal((await stats()).thisWeek, 0); // planned does not count
  assert.equal((await call("PATCH", `/api/habit-logs/${plan.id}`, { status: "done" })).status, 200);
  assert.equal((await stats()).thisWeek, 1);
  assert.equal((await stats()).loggedToday, true);

  const missing = await app.request("/_astro/missing.css");
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("cache-control"), "no-store");
});

test("comments: only the author deletes, delete is in history and activity", async () => {
  const { app, db, cookie } = setup();
  const bob = `la_session=${createSession(db, 2).id}`;
  const call = async (method: string, path: string, body?: unknown, who = cookie, extra: Record<string, string> = {}) =>
    app.request(path, {
      method,
      headers: { cookie: who, "content-type": "application/json", ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  // Put Alice and Bob in a shared workspace so Bob has workspace access and hits the author-only 403 check.
  const ws = (await (await call("POST", "/api/groups", { name: "Ortak" })).json()) as { group: { id: number } };
  const inv = (await (await call("POST", `/api/groups/${ws.group.id}/invites`, {})).json()) as { token: string };
  await call("POST", "/api/groups/join", { token: inv.token }, bob);
  const hdr = { "x-group-id": String(ws.group.id) };
  const t = (await (await call("POST", "/api/tasks", { title: "Ödev", assigneeIds: [1] }, cookie, hdr)).json()) as any;
  const cm = (await (await call("POST", `/api/tasks/${t.id}/comments`, { body: "not" }, cookie, hdr)).json()) as any;
  assert.equal((await call("DELETE", `/api/comments/${cm.id}`, undefined, bob, hdr)).status, 403);
  assert.equal((await call("DELETE", `/api/comments/${cm.id}`, undefined, cookie, hdr)).status, 200);
  assert.equal((await call("DELETE", `/api/comments/${cm.id}`, undefined, cookie, hdr)).status, 404);
  const detail = (await (await call("GET", `/api/tasks/${t.id}`, undefined, cookie, hdr)).json()) as any;
  assert.equal(detail.comments.length, 0);
  const h = (await (await call("GET", `/api/tasks/${t.id}/history`, undefined, cookie, hdr)).json()) as any[];
  assert.equal(h[0].field, "comment.remove");
  const act = db.prepare("SELECT action FROM activity ORDER BY id DESC LIMIT 1").get() as any;
  assert.equal(act.action, "comment.remove");
});
