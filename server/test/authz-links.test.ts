import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";

// Alice is in shared workspaces A and B. Bob is only in A. Carol is only in B.
function setup() {
  const db = openDb(":memory:");
  const cfg = loadConfig({
    DEV_LOGIN: "1",
    PUBLIC_URL: "https://agile.test",
    ALLOWED_EMAILS: "alice@test.local:Alice,bob@test.local:Bob,carol@test.local:Carol",
  });
  seedUsers(db, cfg);
  const app = createApp(db, cfg);
  const users = db.prepare("SELECT id FROM users ORDER BY id").all() as { id: number }[];
  const sessions = new Map<number, string>();
  for (const u of users) sessions.set(u.id, createSession(db, u.id).id);

  const call = async (
    method: string,
    path: string,
    body?: unknown,
    session = sessions.get(1)!,
    groupId?: number,
  ) => {
    const res = await app.request(path, {
      method,
      headers: {
        cookie: `la_session=${session}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(groupId ? { "x-group-id": String(groupId) } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: res.status, data, text };
  };

  const mcpCall = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const res = await app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { result: { content: { text: string }[]; isError: boolean } };
    return { isError: json.result.isError, text: json.result.content[0].text };
  };

  return { db, s1: sessions.get(1)!, s2: sessions.get(2)!, s3: sessions.get(3)!, call, mcpCall };
}

type Ctx = ReturnType<typeof setup>;

async function join(ctx: Ctx, groupId: number, session: string) {
  const inv = await ctx.call("POST", `/api/groups/${groupId}/invites`, {}, ctx.s1);
  assert.equal(inv.status, 201);
  const joined = await ctx.call("POST", "/api/groups/join", { token: inv.data.token }, session);
  assert.ok(joined.status === 200 || joined.status === 201, `join failed: ${joined.status}`);
}

async function activeSprint(ctx: Ctx, groupId: number): Promise<number> {
  assert.equal((await ctx.call("POST", "/api/planning/start", {}, ctx.s1, groupId)).status, 200);
  const fin = await ctx.call("POST", "/api/planning/finish", {}, ctx.s1, groupId);
  assert.equal(fin.status, 200);
  return fin.data.id;
}

async function scenario() {
  const ctx = setup();
  const A = (await ctx.call("POST", "/api/groups", { name: "A" }, ctx.s1)).data.group.id as number;
  const B = (await ctx.call("POST", "/api/groups", { name: "B" }, ctx.s1)).data.group.id as number;
  await join(ctx, A, ctx.s2);
  await join(ctx, B, ctx.s3);
  const sprintA = await activeSprint(ctx, A);
  const sprintB = await activeSprint(ctx, B);
  const epicA = (await ctx.call("POST", "/api/epics", { title: "Epic A" }, ctx.s1, A)).data.id as number;
  const epicB = (await ctx.call("POST", "/api/epics", { title: "Epic B" }, ctx.s1, B)).data.id as number;
  const catA = (await ctx.call("POST", "/api/categories", { name: "CatA", color: "#123456" }, ctx.s1, A)).data.find(
    (c: any) => c.name === "CatA",
  ).id as number;
  const taskA = (await ctx.call("POST", "/api/tasks", { title: "A SECRET", sprintId: sprintA }, ctx.s1, A)).data;
  assert.equal(taskA.groupId, A);
  const taskB = (await ctx.call("POST", "/api/tasks", { title: "B task" }, ctx.s1, B)).data;
  assert.equal(taskB.groupId, B);
  return { ...ctx, A, B, sprintA, sprintB, epicA, epicB, catA, taskA, taskB };
}

const row = (db: any, sql: string, ...p: unknown[]) => db.prepare(sql).get(...p) as any;
const taskRow = (db: any, id: number) => ({ ...row(db, "SELECT * FROM tasks WHERE id = ?", id) });
const assigneesOf = (db: any, id: number) =>
  (db.prepare("SELECT user_id FROM task_assignees WHERE task_id = ? ORDER BY user_id").all(id) as { user_id: number }[]).map(
    (r) => r.user_id,
  );

test("cross-group links by a member of both workspaces are rejected (task sprint/category/epic)", async () => {
  const s = await scenario();
  const { call, db, s1, taskA, taskB } = s;

  // PATCH an A task with B refs.
  assert.equal((await call("PATCH", `/api/tasks/${taskA.id}`, { sprintId: s.sprintB }, s1, s.A)).status, 400);
  assert.equal((await call("PATCH", `/api/tasks/${taskA.id}`, { epicId: s.epicB }, s1, s.A)).status, 400);
  assert.equal((await call("PATCH", `/api/tasks/${taskA.id}`, { categoryId: s.catA }, s1, s.B)).status, 200);
  assert.equal((await call("PATCH", `/api/tasks/${taskB.id}`, { categoryId: s.catA }, s1, s.B)).status, 400);
  assert.equal((await call("PATCH", `/api/tasks/${taskB.id}`, { epicId: s.epicA }, s1, s.B)).status, 400);
  assert.equal((await call("PATCH", `/api/tasks/${taskB.id}`, { sprintId: s.sprintA }, s1, s.B)).status, 400);
  // Move to A with a B sprint.
  assert.equal((await call("PATCH", `/api/tasks/${taskB.id}`, { groupId: s.A, sprintId: s.sprintB }, s1, s.B)).status, 400);
  const b = row(db, "SELECT group_id, sprint_id, epic_id, category_id FROM tasks WHERE id = ?", taskB.id);
  assert.deepEqual({ ...b }, { group_id: s.B, sprint_id: null, epic_id: null, category_id: null });
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", taskA.id).sprint_id, s.sprintA);

  // POST a B task with A refs.
  assert.equal((await call("POST", "/api/tasks", { title: "x", sprintId: s.sprintA }, s1, s.B)).status, 400);
  assert.equal((await call("POST", "/api/tasks", { title: "x", epicId: s.epicA }, s1, s.B)).status, 400);
  assert.equal((await call("POST", "/api/tasks", { title: "x", categoryId: s.catA }, s1, s.B)).status, 400);
  // Create into B from active A with A's sprint: the existing remap drops the foreign sprint.
  const remapped = await call("POST", "/api/tasks", { title: "remap", groupId: s.B, sprintId: s.sprintA }, s1, s.A);
  assert.equal(remapped.status, 201);
  assert.equal(remapped.data.groupId, s.B);
  assert.notEqual(remapped.data.sprintId, s.sprintA);

  // Same-group links still work.
  assert.equal((await call("PATCH", `/api/tasks/${taskB.id}`, { sprintId: s.sprintB, epicId: s.epicB }, s1, s.B)).status, 200);
  assert.equal((await call("POST", "/api/tasks", { title: "ok", sprintId: s.sprintA, epicId: s.epicA, categoryId: s.catA }, s1, s.A)).status, 201);

  // MCP update_task is rejected the same way.
  const token = (await call("POST", "/api/me/tokens", { name: "a" }, s1)).data.token as string;
  const mcp = await s.mcpCall(token, "update_task", { taskId: taskA.id, sprintId: s.sprintB });
  assert.ok(mcp.isError || /invalid/.test(mcp.text), mcp.text);
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", taskA.id).sprint_id, s.sprintA);
});

test("moving a task to another workspace drops an epic from the old workspace; create into another workspace still works", async () => {
  const s = await scenario();
  assert.equal((await s.call("PATCH", `/api/tasks/${s.taskA.id}`, { epicId: s.epicA }, s.s1, s.A)).status, 200);
  const moved = await s.call("PATCH", `/api/tasks/${s.taskA.id}`, { groupId: s.B }, s.s1, s.A);
  assert.equal(moved.status, 200);
  const r = row(s.db, "SELECT group_id, epic_id, sprint_id FROM tasks WHERE id = ?", s.taskA.id);
  assert.equal(r.group_id, s.B);
  assert.equal(r.epic_id, null);

  // New-task dialog: active workspace A, target B, with A's category and epic.
  const created = await s.call("POST", "/api/tasks", { title: "to B", groupId: s.B, categoryId: s.catA, epicId: s.epicA }, s.s1, s.A);
  assert.equal(created.status, 201);
  assert.equal(created.data.groupId, s.B);
  assert.notEqual(created.data.categoryId, s.catA);
  assert.equal(created.data.epicId, null);
});

test("B-only user does not see an A task title in B sprint lists and report, even with old bad data", async () => {
  const s = await scenario();
  // Bob still sees the A task in the A sprint.
  const bob = await s.call("GET", `/api/sprints/${s.sprintA}/tasks`, undefined, s.s2, s.A);
  assert.ok(bob.text.includes("A SECRET"));
  // Simulate a cross-group link written before the fix.
  s.db.prepare("UPDATE tasks SET sprint_id = ? WHERE id = ?").run(s.sprintB, s.taskA.id);
  for (const path of [`/api/sprints/${s.sprintB}/tasks`, `/api/tasks?sprintId=${s.sprintB}`, `/api/sprints/${s.sprintB}/report`]) {
    const carol = await s.call("GET", path, undefined, s.s3, s.B);
    assert.equal(carol.status, 200, path);
    assert.ok(!carol.text.includes("A SECRET"), `${path} leaks A title to Carol`);
    const alice = await s.call("GET", path, undefined, s.s1, s.B);
    assert.ok(!alice.text.includes("A SECRET"), `${path} lists A task in B sprint`);
  }
  const carolToken = (await s.call("POST", "/api/me/tokens", { name: "c" }, s.s3)).data.token as string;
  const list = await s.mcpCall(carolToken, "list_tasks", { sprintId: s.sprintB });
  assert.ok(!list.text.includes("A SECRET"), list.text);
  const report = await s.mcpCall(carolToken, "get_sprint_report", { sprintId: s.sprintB });
  assert.ok(!report.text.includes("A SECRET"), report.text);
});

test("vision epic cards, retro links, habit log moves and recurring categories stay in one workspace", async () => {
  const s = await scenario();
  const { call, s1 } = s;
  assert.equal((await call("POST", "/api/vision/items", { kind: "epic", epicId: s.epicA }, s1, s.B)).status, 400);
  const card = await call("POST", "/api/vision/items", { kind: "epic", epicId: s.epicB }, s1, s.B);
  assert.equal(card.status, 201);
  assert.equal((await call("PATCH", `/api/vision/items/${card.data.id}`, { epicId: s.epicA }, s1, s.B)).status, 400);

  const retro = await call("POST", `/api/retro/${s.sprintB}`, { kind: "good", text: "iyi" }, s1, s.B);
  assert.equal(retro.status, 201);
  assert.equal((await call("PATCH", `/api/retro/items/${retro.data.id}`, { taskId: s.taskA.id }, s1, s.B)).status, 400);
  assert.equal((await call("PATCH", `/api/retro/items/${retro.data.id}`, { taskId: s.taskB.id }, s1, s.B)).status, 200);

  const habitA = (await call("POST", "/api/habits", { name: "Habit A", kind: "bad" }, s1, s.A)).data;
  const habitB = (await call("POST", "/api/habits", { name: "Habit B", kind: "bad" }, s1, s.B)).data;
  const log = await call("POST", "/api/habit-logs", { habitId: habitA.id, date: "2026-12-01" }, s1, s.A);
  assert.equal(log.status, 201);
  assert.equal((await call("PATCH", `/api/habit-logs/${log.data.id}`, { habitId: habitB.id }, s1, s.A)).status, 404);
  assert.equal(row(s.db, "SELECT habit_id FROM habit_logs WHERE id = ?", log.data.id).habit_id, habitA.id);

  assert.equal((await call("POST", "/api/recurring", { title: "R", freq: "daily", categoryId: s.catA }, s1, s.B)).status, 400);
  assert.equal(
    (await call("POST", `/api/tasks/${s.taskB.id}/to-recurring`, { freq: "daily", categoryId: s.catA }, s1, s.B)).status,
    400,
  );
});

test("assignees, attendees and habit members must belong to the record's shared workspace", async () => {
  const s = await scenario();
  const { call, s1 } = s;
  const carol = 3;
  const bob = 2;
  // Carol is not in A.
  assert.equal((await call("POST", "/api/tasks", { title: "x", assigneeIds: [carol] }, s1, s.A)).status, 400);
  assert.equal((await call("PATCH", `/api/tasks/${s.taskA.id}`, { assigneeIds: [1, carol] }, s1, s.A)).status, 400);
  assert.equal((await call("POST", "/api/tasks", { title: "x", assigneeIds: [bob] }, s1, s.A)).status, 201);
  // Moving B task to A keeps going, but explicit assignees must be in the target.
  assert.equal((await call("PATCH", `/api/tasks/${s.taskB.id}`, { groupId: s.A, assigneeIds: [carol] }, s1, s.B)).status, 400);

  assert.equal(
    (await call("POST", "/api/calendar-events", { title: "e", date: "2026-12-01", attendeeIds: [carol] }, s1, s.A)).status,
    400,
  );
  const ev = await call("POST", "/api/calendar-events", { title: "e", date: "2026-12-01", attendeeIds: [bob] }, s1, s.A);
  assert.equal(ev.status, 201);
  assert.equal((await call("PATCH", `/api/calendar-events/${ev.data[0].id}`, { attendeeIds: [carol] }, s1, s.A)).status, 400);
  const series = await call(
    "POST",
    "/api/calendar-events",
    { title: "s", date: "2026-12-01", attendeeIds: [bob], repeat: { freq: "daily" } },
    s1,
    s.A,
  );
  assert.equal(series.status, 201);
  const ruleId = row(s.db, "SELECT rule_id FROM calendar_events WHERE id = ?", series.data[0].id).rule_id;
  assert.equal((await call("PATCH", `/api/event-rules/${ruleId}`, { attendeeIds: [carol] }, s1, s.A)).status, 400);

  assert.equal((await call("POST", "/api/recurring", { title: "R", freq: "daily", assigneeIds: [carol] }, s1, s.A)).status, 400);
  const rec = await call("POST", "/api/recurring", { title: "R", freq: "daily", assigneeIds: [bob] }, s1, s.A);
  assert.equal(rec.status, 201);
  assert.equal((await call("PATCH", `/api/recurring/${rec.data.id}`, { assigneeIds: [carol] }, s1, s.A)).status, 400);
  assert.equal(
    (await call("POST", `/api/tasks/${s.taskA.id}/to-recurring`, { freq: "daily", assigneeIds: [carol] }, s1, s.A)).status,
    400,
  );

  assert.equal((await call("POST", "/api/habits", { name: "H", memberIds: [carol] }, s1, s.A)).status, 400);
  const habit = (await call("POST", "/api/habits", { name: "H", memberIds: [bob] }, s1, s.A)).data;
  assert.equal((await call("PUT", `/api/habits/${habit.id}/member`, { userId: carol }, s1, s.A)).status, 400);
  assert.equal((await call("POST", "/api/habit-logs", { habitId: habit.id, date: "2026-12-01", userId: carol }, s1, s.A)).status, 400);
  const log = await call("POST", "/api/habit-logs", { habitId: habit.id, date: "2026-12-01", userId: bob }, s1, s.A);
  assert.equal(log.status, 201);
  assert.equal((await call("PATCH", `/api/habit-logs/${log.data.id}`, { userId: carol }, s1, s.A)).status, 400);
});

test("to-recurring writes the rule into the task's workspace, not the caller's active workspace", async () => {
  const s = await scenario();
  const r = await s.call("POST", `/api/tasks/${s.taskB.id}/to-recurring`, { freq: "daily" }, s.s1, s.A);
  assert.equal(r.status, 201);
  assert.equal(row(s.db, "SELECT group_id FROM recurring_rules WHERE id = ?", r.data.rule.id).group_id, s.B);
});

test("vision image of a foreign workspace returns 404 like a missing image", async () => {
  const s = await scenario();
  const png =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const img = await s.call("POST", "/api/vision/images", { dataUrl: png }, s.s1, s.A);
  assert.equal(img.status, 201);
  assert.equal((await s.call("GET", img.data.url, undefined, s.s3, s.B)).status, 404);
  assert.equal((await s.call("GET", "/api/vision/images/99999", undefined, s.s3, s.B)).status, 404);
  assert.equal((await s.call("GET", img.data.url, undefined, s.s2, s.A)).status, 200);
});

test("moving a task to another workspace checks existing assignees unless assigneeIds is sent", async () => {
  const s = await scenario();
  const msg =
    "Görev taşınamadı: atanan kişilerden biri hedef çalışma alanının üyesi değil. Önce atanan kişileri değiştirin veya taşıma isteğinde hedef alanın üyelerini atayın.";
  assert.equal(
    (
      await s.call(
        "PATCH",
        `/api/tasks/${s.taskA.id}`,
        { assigneeIds: [2], epicId: s.epicA, categoryId: s.catA },
        s.s1,
        s.A,
      )
    ).status,
    200,
  );
  const before = taskRow(s.db, s.taskA.id);
  const activityBefore = row(s.db, "SELECT count(*) AS n FROM activity").n;

  // Bob (2) is only in A, so moving to B without assigneeIds fails and writes nothing.
  const denied = await s.call("PATCH", `/api/tasks/${s.taskA.id}`, { groupId: s.B }, s.s1, s.A);
  assert.equal(denied.status, 400);
  assert.equal(denied.data.error, msg);
  assert.deepEqual(taskRow(s.db, s.taskA.id), before);
  assert.deepEqual(assigneesOf(s.db, s.taskA.id), [2]);
  assert.equal(row(s.db, "SELECT count(*) AS n FROM activity").n, activityBefore);

  // Sending target members in assigneeIds makes the same move succeed.
  const moved = await s.call("PATCH", `/api/tasks/${s.taskA.id}`, { groupId: s.B, assigneeIds: [3] }, s.s1, s.A);
  assert.equal(moved.status, 200);
  assert.equal(moved.data.groupId, s.B);
  assert.deepEqual(moved.data.assigneeIds, [3]);
  assert.deepEqual(assigneesOf(s.db, s.taskA.id), [3]);

  // A task with no existing assignees also moves without assigneeIds.
  const tB2 = (await s.call("POST", "/api/tasks", { title: "no assignees", assigneeIds: [1] }, s.s1, s.A)).data;
  s.db.prepare("DELETE FROM task_assignees WHERE task_id = ?").run(tB2.id);
  assert.equal((await s.call("PATCH", `/api/tasks/${tB2.id}`, { groupId: s.B }, s.s1, s.A)).status, 200);

  // Moving into Alice's personal workspace with Bob still assigned is also rejected.
  const alicePersonal = (await s.call("GET", "/api/groups", undefined, s.s1)).data.groups.find(
    (g: any) => g.isPersonal,
  ).id as number;
  const bobTask = (await s.call("POST", "/api/tasks", { title: "Bob task", assigneeIds: [2] }, s.s1, s.A)).data;
  const toPersonal = await s.call("PATCH", `/api/tasks/${bobTask.id}`, { groupId: alicePersonal }, s.s1, s.A);
  assert.equal(toPersonal.status, 400);
  assert.equal(row(s.db, "SELECT group_id FROM tasks WHERE id = ?", bobTask.id).group_id, s.A);
  assert.deepEqual(assigneesOf(s.db, bobTask.id), [2]);
  const reassigned = await s.call("PATCH", "/api/tasks/" + bobTask.id, { groupId: alicePersonal, assigneeIds: [1] }, s.s1, s.A);
  assert.equal(reassigned.status, 200);
  assert.deepEqual(reassigned.data.assigneeIds, [1]);
});

test("moving a task with explicit epicId, categoryId or sprintId validates them against the target workspace", async () => {
  const s = await scenario();
  // B also has a category named "CatA"; an explicit catA id must still not be remapped to it.
  const catB = (await s.call("POST", "/api/categories", { name: "CatA", color: "#654321" }, s.s1, s.B)).data.find(
    (c: any) => c.name === "CatA",
  ).id as number;
  assert.notEqual(catB, s.catA);

  assert.equal(
    (await s.call("PATCH", `/api/tasks/${s.taskA.id}`, { epicId: s.epicA, categoryId: s.catA }, s.s1, s.A)).status,
    200,
  );
  const before = taskRow(s.db, s.taskA.id);

  const expectMove400 = async (extra: Record<string, unknown>, error: string) => {
    const res = await s.call("PATCH", `/api/tasks/${s.taskA.id}`, { groupId: s.B, ...extra }, s.s1, s.A);
    assert.equal(res.status, 400, JSON.stringify(extra));
    assert.equal(res.data.error, error);
    assert.deepEqual(taskRow(s.db, s.taskA.id), before);
  };

  await expectMove400({ epicId: s.epicA }, "epicId invalid");
  await expectMove400({ categoryId: s.catA }, "categoryId invalid");
  await expectMove400({ sprintId: s.sprintA }, "sprintId invalid");

  // Inaccessible ids (Carol's personal workspace) and nonexistent ids also return 400.
  const carolPersonal = (await s.call("GET", "/api/groups", undefined, s.s3)).data.groups.find(
    (g: any) => g.isPersonal,
  ).id as number;
  const epicC = (await s.call("POST", "/api/epics", { title: "Carol epic" }, s.s3, carolPersonal)).data.id as number;
  const catC = (await s.call("POST", "/api/categories", { name: "CarolCat", color: "#123456" }, s.s3, carolPersonal)).data.find(
    (c: any) => c.name === "CarolCat",
  ).id as number;
  assert.equal((await s.call("POST", "/api/planning/start", {}, s.s3, carolPersonal)).status, 200);
  const sprintC = (await s.call("POST", "/api/planning/finish", {}, s.s3, carolPersonal)).data.id as number;

  await expectMove400({ epicId: epicC }, "epicId invalid");
  await expectMove400({ categoryId: catC }, "categoryId invalid");
  await expectMove400({ sprintId: sprintC }, "sprintId invalid");
  await expectMove400({ epicId: 999999 }, "epicId invalid");
  await expectMove400({ categoryId: 999999 }, "categoryId invalid");
  await expectMove400({ sprintId: 999999 }, "sprintId invalid");

  // Explicit refs from B succeed and stay as sent.
  const ok = await s.call(
    "PATCH",
    `/api/tasks/${s.taskA.id}`,
    { groupId: s.B, epicId: s.epicB, categoryId: catB, sprintId: s.sprintB },
    s.s1,
    s.A,
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.data.groupId, s.B);
  assert.equal(ok.data.epicId, s.epicB);
  assert.equal(ok.data.categoryId, catB);
  assert.equal(ok.data.sprintId, s.sprintB);
});

test("moving a task without ref fields clears sprint and epic, maps category by name, and explicit null clears", async () => {
  const s = await scenario();
  const catSharedA = (await s.call("POST", "/api/categories", { name: "SharedCat", color: "#123456" }, s.s1, s.A)).data.find(
    (c: any) => c.name === "SharedCat",
  ).id as number;
  const catSharedB = (await s.call("POST", "/api/categories", { name: "SharedCat", color: "#654321" }, s.s1, s.B)).data.find(
    (c: any) => c.name === "SharedCat",
  ).id as number;

  const t1 = (
    await s.call(
      "POST",
      "/api/tasks",
      { title: "map cat", sprintId: s.sprintA, epicId: s.epicA, categoryId: catSharedA },
      s.s1,
      s.A,
    )
  ).data;
  const m1 = await s.call("PATCH", `/api/tasks/${t1.id}`, { groupId: s.B }, s.s1, s.A);
  assert.equal(m1.status, 200);
  assert.equal(m1.data.groupId, s.B);
  assert.equal(m1.data.sprintId, null);
  assert.equal(m1.data.epicId, null);
  assert.equal(m1.data.categoryId, catSharedB);

  // "CatA" does not exist in B here, so an unsent category clears.
  const t2 = (
    await s.call(
      "POST",
      "/api/tasks",
      { title: "clear cat", sprintId: s.sprintA, epicId: s.epicA, categoryId: s.catA },
      s.s1,
      s.A,
    )
  ).data;
  const m2 = await s.call("PATCH", `/api/tasks/${t2.id}`, { groupId: s.B }, s.s1, s.A);
  assert.equal(m2.status, 200);
  assert.equal(m2.data.sprintId, null);
  assert.equal(m2.data.epicId, null);
  assert.equal(m2.data.categoryId, null);

  // Explicit null clears even when a same-name category exists in B.
  const t3 = (
    await s.call(
      "POST",
      "/api/tasks",
      { title: "null refs", sprintId: s.sprintA, epicId: s.epicA, categoryId: catSharedA },
      s.s1,
      s.A,
    )
  ).data;
  const m3 = await s.call(
    "PATCH",
    `/api/tasks/${t3.id}`,
    { groupId: s.B, sprintId: null, epicId: null, categoryId: null },
    s.s1,
    s.A,
  );
  assert.equal(m3.status, 200);
  assert.equal(m3.data.sprintId, null);
  assert.equal(m3.data.epicId, null);
  assert.equal(m3.data.categoryId, null);
});

test("legacy cross-group tasks survive B's planning start, cancel and finish, and epic counts ignore foreign links", async () => {
  const s = await scenario();
  const { call, db, s1, A, B, sprintA, sprintB, epicB, taskA } = s;

  const ruleA = (await call("POST", "/api/recurring", { title: "A rule", freq: "daily" }, s1, A)).data.id as number;
  const ruleB = (await call("POST", "/api/recurring", { title: "B rule", freq: "daily" }, s1, B)).data.id as number;
  const recA = (await call("POST", "/api/tasks", { title: "A recurring legacy", groupId: A }, s1, A)).data;
  const legacyNull = (await call("POST", "/api/tasks", { title: "legacy NULL", groupId: A }, s1, A)).data;
  const bOpen = (await call("POST", "/api/tasks", { title: "B open", sprintId: sprintB }, s1, B)).data;
  const bRec = (await call("POST", "/api/tasks", { title: "B recurring", sprintId: sprintB }, s1, B)).data;

  // Legacy rows written before the fix: A's tasks point to B's active sprint and B's epic.
  db.prepare("UPDATE tasks SET sprint_id = ?, recurring_rule_id = ?, occurrence_date = NULL WHERE id = ?").run(
    sprintB,
    ruleA,
    recA.id,
  );
  db.prepare("UPDATE tasks SET sprint_id = ?, epic_id = ?, carried_from_sprint_id = NULL WHERE id = ?").run(
    sprintB,
    epicB,
    taskA.id,
  );
  db.prepare("UPDATE tasks SET sprint_id = ?, group_id = NULL WHERE id = ?").run(sprintB, legacyNull.id);
  assert.equal((await call("PATCH", `/api/tasks/${bOpen.id}`, { epicId: epicB }, s1, B)).status, 200);
  db.prepare("UPDATE tasks SET recurring_rule_id = ?, occurrence_date = NULL WHERE id = ?").run(ruleB, bRec.id);
  const aItem = Number(
    db.prepare("INSERT INTO calendar_items (type, date, status) VALUES ('part', '2026-12-28', 'planned')").run().lastInsertRowid,
  );
  db.prepare("INSERT INTO task_blocks (task_id, item_id) VALUES (?, ?)").run(recA.id, aItem);
  const bItem = Number(
    db.prepare("INSERT INTO calendar_items (type, date, status) VALUES ('part', '2026-12-28', 'planned')").run().lastInsertRowid,
  );
  db.prepare("INSERT INTO task_blocks (task_id, item_id) VALUES (?, ?)").run(bRec.id, bItem);

  // Epic counts ignore the legacy cross-group link but count B's own task.
  const epicsBefore = await call("GET", "/api/epics", undefined, s1, B);
  assert.equal(epicsBefore.status, 200);
  assert.equal(epicsBefore.data.find((e: any) => e.id === epicB).taskCount, 1);

  // --- Cycle 1: start, grooming, cancel ---
  assert.equal((await call("POST", "/api/planning/start", {}, s1, B)).status, 200);
  const planned1 = row(db, "SELECT id FROM sprints WHERE status = 'planned' AND group_id = ?", B).id as number;
  const foreignRestore = (await call("POST", "/api/tasks", { title: "A in planned B", groupId: A }, s1, A)).data;
  const foreignBacklog = (await call("POST", "/api/tasks", { title: "A orphan in planned B", groupId: A }, s1, A)).data;
  db.prepare("UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = ? WHERE id = ?").run(
    planned1,
    sprintA,
    foreignRestore.id,
  );
  db.prepare("UPDATE tasks SET sprint_id = ?, carried_from_sprint_id = ? WHERE id = ?").run(
    planned1,
    planned1,
    foreignBacklog.id,
  );
  db.prepare("UPDATE tasks SET carried_from_sprint_id = ? WHERE id = ?").run(planned1, taskA.id);

  assert.equal((await call("POST", "/api/planning/step", { step: "grooming" }, s1, B)).status, 200);
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", taskA.id).sprint_id, sprintB);
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", recA.id).sprint_id, sprintB);
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", bOpen.id).sprint_id, planned1);
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", legacyNull.id).sprint_id, planned1);

  assert.equal((await call("POST", "/api/planning/cancel", {}, s1, B)).status, 200);
  assert.equal(row(db, "SELECT 1 FROM sprints WHERE id = ?", planned1), undefined);
  assert.deepEqual(
    { ...row(db, "SELECT title, group_id, recurring_rule_id, sprint_id, missed_at FROM tasks WHERE id = ?", recA.id) },
    { title: "A recurring legacy", group_id: A, recurring_rule_id: ruleA, sprint_id: sprintB, missed_at: null },
  );
  assert.equal(row(db, "SELECT sprint_id, missed_at FROM tasks WHERE id = ?", taskA.id).sprint_id, sprintB);
  assert.equal(row(db, "SELECT carried_from_sprint_id FROM tasks WHERE id = ?", taskA.id).carried_from_sprint_id, null);
  assert.equal(row(db, "SELECT status FROM calendar_items WHERE id = ?", aItem).status, "planned");
  // B's own and legacy NULL tasks return to their origin sprint.
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", bOpen.id).sprint_id, sprintB);
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", legacyNull.id).sprint_id, sprintB);
  // Foreign dangling references are resolved without rewriting task content.
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", foreignRestore.id).sprint_id, sprintA);
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", foreignBacklog.id).sprint_id, null);
  assert.equal(row(db, "SELECT carried_from_sprint_id FROM tasks WHERE id = ?", foreignBacklog.id).carried_from_sprint_id, null);

  // --- Cycle 2: start, grooming, finish ---
  assert.equal((await call("POST", "/api/planning/start", {}, s1, B)).status, 200);
  const planned2 = row(db, "SELECT id FROM sprints WHERE status = 'planned' AND group_id = ?", B).id as number;
  assert.equal((await call("POST", "/api/planning/step", { step: "grooming" }, s1, B)).status, 200);
  const bLate = (await call("POST", "/api/tasks", { title: "B late", sprintId: sprintB }, s1, B)).data;
  const fin = await call("POST", "/api/planning/finish", {}, s1, B);
  assert.equal(fin.status, 200);
  assert.equal(fin.data.id, planned2);
  // Foreign A tasks stay in the closed B sprint, untouched and not marked missed.
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", taskA.id).sprint_id, sprintB);
  assert.equal(row(db, "SELECT sprint_id, missed_at FROM tasks WHERE id = ?", recA.id).sprint_id, sprintB);
  assert.equal(row(db, "SELECT missed_at FROM tasks WHERE id = ?", recA.id).missed_at, null);
  assert.equal(row(db, "SELECT status FROM calendar_items WHERE id = ?", aItem).status, "planned");
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", legacyNull.id).sprint_id, planned2);
  // B's own tasks still follow the normal finish rules.
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", bOpen.id).sprint_id, planned2);
  assert.equal(row(db, "SELECT sprint_id FROM tasks WHERE id = ?", bLate.id).sprint_id, null);
  assert.ok(row(db, "SELECT missed_at FROM tasks WHERE id = ?", bRec.id).missed_at);
  assert.equal(row(db, "SELECT status FROM calendar_items WHERE id = ?", bItem).status, "missed");
});


test("personal workspace requires members for users; legacy non-member users do not block unrelated edits", async () => {
  const s = await scenario();
  const { call, db, s1 } = s;
  const P = (await call("GET", "/api/groups", undefined, s1)).data.groups.find((g: any) => g.isPersonal).id as number;

  assert.equal((await call("POST", "/api/tasks", { title: "x", assigneeIds: [1, 2] }, s1, P)).status, 400);
  assert.equal((await call("POST", "/api/calendar-events", { title: "x", date: "2026-12-01", attendeeIds: [2] }, s1, P)).status, 400);
  assert.equal((await call("POST", "/api/recurring", { title: "x", freq: "daily", assigneeIds: [2] }, s1, P)).status, 400);
  assert.equal((await call("POST", "/api/habits", { name: "x", memberIds: [2] }, s1, P)).status, 400);

  const task = (await call("POST", "/api/tasks", { title: "legacy", assigneeIds: [1] }, s1, P)).data;
  const event = (await call("POST", "/api/calendar-events", { title: "legacy", date: "2026-12-01", attendeeIds: [1] }, s1, P)).data[0];
  const series = await call("POST", "/api/calendar-events", { title: "series", date: "2026-12-01", attendeeIds: [1], repeat: { freq: "daily" } }, s1, P);
  const eventRule = row(db, "SELECT rule_id FROM calendar_events WHERE id = ?", series.data[0].id).rule_id;
  const rec = (await call("POST", "/api/recurring", { title: "legacy", freq: "daily", assigneeIds: [1] }, s1, P)).data;
  const habit = (await call("POST", "/api/habits", { name: "legacy" }, s1, P)).data;
  const log = (await call("POST", "/api/habit-logs", { habitId: habit.id, date: "2026-12-01" }, s1, P)).data;

  // Simulate legacy data where Bob was assigned although he is not a member.
  db.prepare("INSERT INTO task_assignees (task_id, user_id) VALUES (?, 2)").run(task.id);
  db.prepare("INSERT INTO calendar_event_attendees (event_id, user_id) VALUES (?, 2)").run(event.id);
  db.prepare("INSERT INTO event_rule_attendees (rule_id, user_id) VALUES (?, 2)").run(eventRule);
  db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, 2)").run(rec.id);
  db.prepare("INSERT INTO habit_members (habit_id, user_id, target_period, target_count, joined_date) VALUES (?, 2, 'day', 0, '2026-12-01')").run(habit.id);
  db.prepare("UPDATE habit_logs SET user_id = 2 WHERE id = ?").run(log.id);

  const edited = await call("PATCH", "/api/tasks/" + task.id, { title: "edited", status: "in_progress" }, s1, P);
  assert.equal(edited.status, 200);
  assert.equal(edited.data.title, "edited");
  assert.deepEqual(assigneesOf(db, task.id), [1, 2]);
  assert.equal((await call("PATCH", "/api/calendar-events/" + event.id, { title: "edited" }, s1, P)).status, 200);
  assert.equal((await call("PATCH", "/api/event-rules/" + eventRule, { title: "edited" }, s1, P)).status, 200);
  assert.equal((await call("PATCH", "/api/recurring/" + rec.id, { title: "edited" }, s1, P)).status, 200);
  assert.equal((await call("PATCH", "/api/habits/" + habit.id, { name: "edited" }, s1, P)).status, 200);
  assert.equal((await call("PATCH", "/api/habit-logs/" + log.id, { note: "edited" }, s1, P)).status, 200);

  assert.equal((await call("PATCH", "/api/tasks/" + task.id, { assigneeIds: [1, 2] }, s1, P)).status, 400);
  assert.equal((await call("PATCH", "/api/calendar-events/" + event.id, { attendeeIds: [1, 2] }, s1, P)).status, 400);
  assert.equal((await call("PATCH", "/api/event-rules/" + eventRule, { attendeeIds: [1, 2] }, s1, P)).status, 400);
  assert.equal((await call("PATCH", "/api/recurring/" + rec.id, { assigneeIds: [1, 2] }, s1, P)).status, 400);
  assert.equal((await call("PUT", "/api/habits/" + habit.id + "/member", { userId: 2 }, s1, P)).status, 400);
  assert.equal((await call("POST", "/api/habit-logs", { habitId: habit.id, date: "2026-12-02", userId: 2 }, s1, P)).status, 400);

  assert.equal((await call("PATCH", "/api/tasks/" + task.id, { groupId: s.B }, s1, P)).status, 400);
  assert.equal(row(db, "SELECT group_id FROM tasks WHERE id = ?", task.id).group_id, P);
  assert.equal((await call("PATCH", "/api/tasks/" + task.id, { assigneeIds: [1] }, s1, P)).status, 200);
  assert.deepEqual(assigneesOf(db, task.id), [1]);
});
