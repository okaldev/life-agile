import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";

function setup(emails = "alice@test.local:Alice,bob@test.local:Bob") {
  const db = openDb(":memory:");
  const cfg = loadConfig({
    DEV_LOGIN: "1",
    PUBLIC_URL: "https://agile.test",
    ALLOWED_EMAILS: emails,
  });
  seedUsers(db, cfg);
  const app = createApp(db, cfg);
  const users = db.prepare("SELECT id, email FROM users ORDER BY id").all() as { id: number; email: string }[];
  const sessions = new Map<number, string>();
  for (const u of users) sessions.set(u.id, createSession(db, u.id).id);

  const call = async (
    method: string,
    path: string,
    body?: unknown,
    session = sessions.get(1)!,
    extraHeaders: Record<string, string> = {},
  ) => {
    const res = await app.request(path, {
      method,
      headers: {
        cookie: `la_session=${session}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  const mcpCall = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const res = await app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { result: { content: { text: string }[]; isError: boolean } };
    return {
      isError: json.result.isError,
      text: json.result.content[0].text,
      data: json.result.isError ? null : JSON.parse(json.result.content[0].text),
    };
  };

  return {
    db,
    app,
    s1: sessions.get(1)!,
    s2: sessions.get(2)!,
    s3: sessions.get(3),
    call,
    mcpCall,
  };
}

test("cross-workspace isolation: Bob gets 404 on every ID-based route for Alice's personal records and records stay unchanged", async () => {
  const { db, s1, s2, call } = setup();

  // Trigger personal workspace creation for both users.
  const aliceGroups = (await call("GET", "/api/groups", undefined, s1)).data.groups;
  const bobGroups = (await call("GET", "/api/groups", undefined, s2)).data.groups;
  assert.notEqual(aliceGroups[0].id, bobGroups[0].id);

  // --- Create one record of every resource type in Alice's personal workspace ---
  const sprintStart = await call("POST", "/api/planning/start", {}, s1);
  assert.equal(sprintStart.status, 200);
  const sprintId = sprintStart.data.id;
  await call("POST", "/api/planning/finish", {}, s1);

  const epicRes = await call("POST", "/api/epics", { title: "Alice Epic" }, s1);
  assert.equal(epicRes.status, 201);
  const epicId = epicRes.data.id;

  const catRes = await call("POST", "/api/categories", { name: "AliceCat", color: "#123456" }, s1);
  assert.equal(catRes.status, 201);
  const catId = catRes.data.find((x: any) => x.name === "AliceCat").id;

  const taskRes = await call(
    "POST",
    "/api/tasks",
    { title: "Alice Secret Task", sp: 2, epicId, categoryId: catId, date: "2026-05-04", startTime: "10:00", endTime: "11:00" },
    s1,
  );
  assert.equal(taskRes.status, 201);
  const taskId = taskRes.data.id;
  const blockId = taskRes.data.blocks[0].id;

  const checkRes = await call("POST", `/api/tasks/${taskId}/checklist`, { text: "Alice step" }, s1);
  assert.equal(checkRes.status, 201);
  const checkId = checkRes.data.id;

  const commentRes = await call("POST", `/api/tasks/${taskId}/comments`, { body: "Alice private note" }, s1);
  assert.equal(commentRes.status, 201);
  const commentId = commentRes.data.id;

  const retroRes = await call("POST", `/api/retro/${sprintId}`, { kind: "good", text: "Alice retro" }, s1);
  assert.equal(retroRes.status, 201);
  const retroId = retroRes.data.id;

  const habitRes = await call("POST", "/api/habits", { name: "Alice Habit", kind: "good" }, s1);
  assert.equal(habitRes.status, 201);
  const habitId = habitRes.data.id;

  const logRes = await call("POST", "/api/habit-logs", { habitId, date: "2026-05-04", note: "Alice log" }, s1);
  assert.equal(logRes.status, 201);
  const logId = logRes.data.id;

  const evRes = await call("POST", "/api/calendar-events", { title: "Alice Event", date: "2026-05-04" }, s1);
  assert.equal(evRes.status, 201);
  const eventId = evRes.data[0].id;

  const evRuleRes = await call(
    "POST",
    "/api/calendar-events",
    { title: "Alice Series", date: "2026-05-04", repeat: { freq: "daily" } },
    s1,
  );
  assert.equal(evRuleRes.status, 201);
  const eventRuleId = evRuleRes.data[0].ruleId;

  const recRes = await call("POST", "/api/recurring", { title: "Alice Recurring", freq: "daily" }, s1);
  assert.equal(recRes.status, 201);
  const recurringId = recRes.data.id;

  const bdayRes = await call("POST", "/api/birthdays", { name: "Alice Mom", month: 4, day: 10 }, s1);
  assert.equal(bdayRes.status, 201);
  const birthdayId = bdayRes.data.find((x: any) => x.name === "Alice Mom").id;

  const presetRes = await call("POST", "/api/ordinary-presets", { name: "Alice Preset" }, s1);
  assert.equal(presetRes.status, 201);
  const presetId = presetRes.data.id;

  // --- Bob (non-member) gets 404 on every read/update/delete, and records stay unchanged ---

  // Task & history & reorder & to-recurring
  assert.equal((await call("GET", `/api/tasks/${taskId}`, undefined, s2)).status, 404);
  assert.equal((await call("GET", `/api/tasks/${taskId}/history`, undefined, s2)).status, 404);
  assert.equal((await call("PATCH", `/api/tasks/${taskId}`, { title: "Hacked" }, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/tasks/${taskId}`, undefined, s2)).status, 404);
  const rankBefore = (db.prepare("SELECT backlog_rank FROM tasks WHERE id = ?").get(taskId) as any).backlog_rank;
  assert.equal((await call("POST", "/api/backlog/reorder", { ids: [taskId] }, s2)).status, 404);
  assert.equal((db.prepare("SELECT title, backlog_rank FROM tasks WHERE id = ?").get(taskId) as any).title, "Alice Secret Task");
  assert.equal((db.prepare("SELECT backlog_rank FROM tasks WHERE id = ?").get(taskId) as any).backlog_rank, rankBefore);
  assert.equal((await call("POST", `/api/tasks/${taskId}/to-recurring`, { freq: "daily" }, s2)).status, 404);

  // Blocks
  assert.equal((await call("POST", `/api/tasks/${taskId}/blocks`, { date: "2026-05-05" }, s2)).status, 404);
  assert.equal((await call("PATCH", `/api/blocks/${blockId}`, { status: "done" }, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/blocks/${blockId}`, undefined, s2)).status, 404);
  assert.equal((db.prepare("SELECT status FROM v_task_blocks WHERE id = ?").get(blockId) as any).status, "planned");

  // Checklist
  assert.equal((await call("POST", `/api/tasks/${taskId}/checklist`, { text: "Injected" }, s2)).status, 404);
  assert.equal((await call("PATCH", `/api/checklist/${checkId}`, { done: true, text: "Hacked" }, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/checklist/${checkId}`, undefined, s2)).status, 404);
  const checkRow = db.prepare("SELECT text, done FROM checklist_items WHERE id = ?").get(checkId) as any;
  assert.deepEqual([checkRow.text, checkRow.done], ["Alice step", 0]);

  // Comments (non-member must get 404, not 403)
  assert.equal((await call("POST", `/api/tasks/${taskId}/comments`, { body: "Spam" }, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/comments/${commentId}`, undefined, s2)).status, 404);
  assert.ok(db.prepare("SELECT 1 FROM comments WHERE id = ?").get(commentId));

  // Sprint, sprint report, sprint tasks, sprint members
  assert.equal((await call("GET", `/api/sprints/${sprintId}/report`, undefined, s2)).status, 404);
  assert.equal((await call("GET", `/api/sprints/${sprintId}/tasks`, undefined, s2)).status, 404);
  assert.equal((await call("GET", `/api/tasks?sprintId=${sprintId}`, undefined, s2)).status, 404);
  assert.equal((await call("PATCH", `/api/sprints/${sprintId}`, { goal: "Hacked" }, s2)).status, 404);
  assert.equal((await call("PUT", `/api/sprints/${sprintId}/members/1`, { targetSp: 99 }, s2)).status, 404);
  assert.equal((db.prepare("SELECT goal FROM sprints WHERE id = ?").get(sprintId) as any).goal, "");
  assert.equal((db.prepare("SELECT target_sp FROM sprint_members WHERE sprint_id = ? AND user_id = 1").get(sprintId) as any).target_sp, 0);

  // Retro
  assert.equal((await call("GET", `/api/retro/${sprintId}`, undefined, s2)).status, 404);
  assert.equal((await call("POST", `/api/retro/${sprintId}`, { kind: "bad", text: "Injected" }, s2)).status, 404);
  assert.equal((await call("PATCH", `/api/retro/items/${retroId}`, { taskId: null }, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/retro/items/${retroId}`, undefined, s2)).status, 404);
  assert.equal((db.prepare("SELECT count(*) AS n FROM retro_items WHERE sprint_id = ?").get(sprintId) as any).n, 1);

  // Epic
  assert.equal((await call("GET", `/api/epics/${epicId}/tasks`, undefined, s2)).status, 404);
  assert.equal((await call("PATCH", `/api/epics/${epicId}`, { title: "Hacked" }, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/epics/${epicId}`, undefined, s2)).status, 404);
  assert.equal((db.prepare("SELECT title FROM epics WHERE id = ?").get(epicId) as any).title, "Alice Epic");

  // Habit & habit log
  assert.equal((await call("PATCH", `/api/habits/${habitId}`, { name: "Hacked" }, s2)).status, 404);
  assert.equal((await call("PUT", `/api/habits/${habitId}/member`, { targetCount: 10 }, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/habits/${habitId}/member?userId=1`, undefined, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/habits/${habitId}`, undefined, s2)).status, 404);
  assert.equal((await call("POST", "/api/habit-logs", { habitId, date: "2026-05-05" }, s2)).status, 404);
  assert.equal((await call("PATCH", `/api/habit-logs/${logId}`, { note: "Hacked" }, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/habit-logs/${logId}`, undefined, s2)).status, 404);
  assert.equal((db.prepare("SELECT name, archived_at FROM bad_habits WHERE id = ?").get(habitId) as any).name, "Alice Habit");
  assert.equal((db.prepare("SELECT archived_at FROM bad_habits WHERE id = ?").get(habitId) as any).archived_at, null);
  assert.equal((db.prepare("SELECT note FROM habit_logs WHERE id = ?").get(logId) as any).note, "Alice log");

  // Calendar event & event rule (including GET /event-rules scoping)
  assert.equal((await call("PATCH", `/api/calendar-events/${eventId}`, { title: "Hacked" }, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/calendar-events/${eventId}`, undefined, s2)).status, 404);
  assert.equal((db.prepare("SELECT title FROM calendar_events WHERE id = ?").get(eventId) as any).title, "Alice Event");
  const bobEventRules = await call("GET", "/api/event-rules", undefined, s2);
  assert.equal(bobEventRules.status, 200);
  assert.equal(bobEventRules.data.length, 0);
  assert.equal((await call("PATCH", `/api/event-rules/${eventRuleId}`, { title: "Hacked" }, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/event-rules/${eventRuleId}`, undefined, s2)).status, 404);
  assert.equal((db.prepare("SELECT title, active FROM event_rules WHERE id = ?").get(eventRuleId) as any).title, "Alice Series");

  // Category
  assert.equal((await call("PATCH", `/api/categories/${catId}`, { name: "Hacked", color: "#000000" }, s2)).status, 404);
  assert.equal((db.prepare("SELECT name FROM categories WHERE id = ?").get(catId) as any).name, "AliceCat");

  // Recurring rule & planning/recurring-sp
  assert.equal((await call("PATCH", `/api/recurring/${recurringId}`, { title: "Hacked" }, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/recurring/${recurringId}`, undefined, s2)).status, 404);
  await call("POST", "/api/planning/start", {}, s2);
  assert.equal((await call("POST", "/api/planning/recurring-sp", { ruleId: recurringId, sp: 5 }, s2)).status, 404);
  const recRow = db.prepare("SELECT title, active, default_sp FROM recurring_rules WHERE id = ?").get(recurringId) as any;
  assert.deepEqual([recRow.title, recRow.active, recRow.default_sp], ["Alice Recurring", 1, null]);

  // Birthday (also verify Alice's PATCH/DELETE response does not leak Bob's birthdays)
  await call("POST", "/api/birthdays", { name: "Bob Dad", month: 6, day: 15 }, s2);
  assert.equal((await call("PATCH", `/api/birthdays/${birthdayId}`, { name: "Hacked" }, s2)).status, 404);
  assert.equal((await call("DELETE", `/api/birthdays/${birthdayId}`, undefined, s2)).status, 404);
  assert.equal((db.prepare("SELECT name FROM birthdays WHERE id = ?").get(birthdayId) as any).name, "Alice Mom");

  // Ordinary preset
  assert.equal((await call("DELETE", `/api/ordinary-presets/${presetId}`, undefined, s2)).status, 404);
  assert.equal((db.prepare("SELECT archived FROM ordinary_presets WHERE id = ?").get(presetId) as any).archived, 0);

  // --- Alice still succeeds on all her own personal-workspace records ---
  assert.equal((await call("GET", `/api/tasks/${taskId}`, undefined, s1)).status, 200);
  assert.equal((await call("GET", `/api/tasks/${taskId}/history`, undefined, s1)).status, 200);
  assert.equal((await call("PATCH", `/api/tasks/${taskId}`, { title: "Alice Updated Task" }, s1)).status, 200);
  assert.equal((await call("POST", "/api/backlog/reorder", { ids: [taskId] }, s1)).status, 200);
  assert.equal((await call("PATCH", `/api/blocks/${blockId}`, { status: "done" }, s1)).status, 200);
  assert.equal((await call("PATCH", `/api/checklist/${checkId}`, { done: true }, s1)).status, 200);
  assert.equal((await call("DELETE", `/api/checklist/${checkId}`, undefined, s1)).status, 200);
  assert.equal((await call("DELETE", `/api/comments/${commentId}`, undefined, s1)).status, 200);
  assert.equal((await call("GET", `/api/sprints/${sprintId}/report`, undefined, s1)).status, 200);
  assert.equal((await call("GET", `/api/sprints/${sprintId}/tasks`, undefined, s1)).status, 200);
  assert.equal((await call("GET", `/api/tasks?sprintId=${sprintId}`, undefined, s1)).status, 200);
  assert.equal((await call("PATCH", `/api/sprints/${sprintId}`, { goal: "Alice Goal" }, s1)).status, 200);
  assert.equal((await call("PUT", `/api/sprints/${sprintId}/members/1`, { targetSp: 12 }, s1)).status, 200);
  assert.equal((await call("GET", `/api/retro/${sprintId}`, undefined, s1)).status, 200);
  assert.equal((await call("PATCH", `/api/retro/items/${retroId}`, { taskId }, s1)).status, 200);
  assert.equal((await call("DELETE", `/api/retro/items/${retroId}`, undefined, s1)).status, 200);
  assert.equal((await call("GET", `/api/epics/${epicId}/tasks`, undefined, s1)).status, 200);
  assert.equal((await call("PATCH", `/api/epics/${epicId}`, { title: "Alice Epic 2" }, s1)).status, 200);
  assert.equal((await call("PATCH", `/api/habits/${habitId}`, { name: "Alice Habit 2" }, s1)).status, 200);
  assert.equal((await call("PUT", `/api/habits/${habitId}/member`, { targetCount: 3 }, s1)).status, 200);
  assert.equal((await call("PATCH", `/api/habit-logs/${logId}`, { note: "Updated" }, s1)).status, 200);
  assert.equal((await call("DELETE", `/api/habit-logs/${logId}`, undefined, s1)).status, 200);
  assert.equal((await call("DELETE", `/api/habits/${habitId}/member`, undefined, s1)).status, 200);
  assert.equal((await call("DELETE", `/api/habits/${habitId}`, undefined, s1)).status, 200);
  assert.equal((await call("PATCH", `/api/calendar-events/${eventId}`, { title: "Alice Event 2" }, s1)).status, 200);
  assert.equal((await call("DELETE", `/api/calendar-events/${eventId}`, undefined, s1)).status, 200);
  assert.equal((await call("GET", "/api/event-rules", undefined, s1)).data.length, 1);
  assert.equal((await call("PATCH", `/api/event-rules/${eventRuleId}`, { title: "Alice Series 2" }, s1)).status, 200);
  assert.equal((await call("DELETE", `/api/event-rules/${eventRuleId}`, undefined, s1)).status, 200);
  assert.equal((await call("PATCH", `/api/categories/${catId}`, { color: "#abcdef" }, s1)).status, 200);
  assert.equal((await call("PATCH", `/api/recurring/${recurringId}`, { title: "Alice Recurring 2" }, s1)).status, 200);
  assert.equal((await call("DELETE", `/api/recurring/${recurringId}`, undefined, s1)).status, 200);
  const patchedBdays = await call("PATCH", `/api/birthdays/${birthdayId}`, { name: "Alice Mom 2" }, s1);
  assert.equal(patchedBdays.status, 200);
  assert.ok(!patchedBdays.data.some((b: any) => b.name === "Bob Dad"), "PATCH /birthdays/:id must not leak other workspaces");
  const deletedBdays = await call("DELETE", `/api/birthdays/${birthdayId}`, undefined, s1);
  assert.equal(deletedBdays.status, 200);
  assert.ok(!deletedBdays.data.some((b: any) => b.name === "Bob Dad"), "DELETE /birthdays/:id must not leak other workspaces");
  assert.equal((await call("DELETE", `/api/ordinary-presets/${presetId}`, undefined, s1)).status, 200);
  assert.equal((await call("DELETE", `/api/blocks/${blockId}`, undefined, s1)).status, 200);
  assert.equal((await call("DELETE", `/api/epics/${epicId}`, undefined, s1)).status, 200);
  assert.equal((await call("DELETE", `/api/tasks/${taskId}`, undefined, s1)).status, 200);
});

test("related IDs in payloads pointing at another workspace are rejected and moving tasks checks membership", async () => {
  const { db, s1, s2, call } = setup();
  const alicePersonalId = (await call("GET", "/api/groups", undefined, s1)).data.groups[0].id;
  const bobPersonalId = (await call("GET", "/api/groups", undefined, s2)).data.groups[0].id;

  // Alice's personal records
  const aliceSprint = (await call("POST", "/api/planning/start", {}, s1)).data;
  await call("POST", "/api/planning/finish", {}, s1);
  const aliceEpic = (await call("POST", "/api/epics", { title: "Alice Epic" }, s1)).data;
  const aliceCats = (await call("GET", "/api/categories", undefined, s1)).data;
  const aliceCatId = aliceCats[0].id;
  const aliceTask = (await call("POST", "/api/tasks", { title: "Secret Payroll", date: "2026-05-04" }, s1)).data;
  const aliceBlockId = aliceTask.blocks[0].id;
  const aliceHabit = (await call("POST", "/api/habits", { name: "Alice Habit", kind: "good" }, s1)).data;

  // Bob's own records
  const bobSprint = (await call("POST", "/api/planning/start", {}, s2)).data;
  await call("POST", "/api/planning/finish", {}, s2);
  const bobTask = (await call("POST", "/api/tasks", { title: "Bob Task" }, s2)).data;
  const bobRetro = (await call("POST", `/api/retro/${bobSprint.id}`, { kind: "try", text: "Bob action" }, s2)).data;
  const bobHabit = (await call("POST", "/api/habits", { name: "Bob Habit", kind: "good" }, s2)).data;
  const bobLog = (await call("POST", "/api/habit-logs", { habitId: bobHabit.id, date: "2026-05-04" }, s2)).data;
  const bobRule = (await call("POST", "/api/recurring", { title: "Bob Rule", freq: "daily" }, s2)).data;
  const bobVision = (await call("POST", "/api/vision/items", { kind: "note", title: "Bob Note" }, s2)).data;

  // Task create & update referencing Alice's epicId / categoryId / sprintId -> 400
  assert.equal((await call("POST", "/api/tasks", { title: "X", epicId: aliceEpic.id }, s2)).status, 400);
  assert.equal((await call("POST", "/api/tasks", { title: "X", categoryId: aliceCatId }, s2)).status, 400);
  assert.equal((await call("POST", "/api/tasks", { title: "X", sprintId: aliceSprint.id }, s2)).status, 400);
  assert.equal((await call("PATCH", `/api/tasks/${bobTask.id}`, { epicId: aliceEpic.id }, s2)).status, 400);
  assert.equal((await call("PATCH", `/api/tasks/${bobTask.id}`, { categoryId: aliceCatId }, s2)).status, 400);
  assert.equal((await call("PATCH", `/api/tasks/${bobTask.id}`, { sprintId: aliceSprint.id }, s2)).status, 400);

  // Recurring & to-recurring referencing Alice's categoryId -> 400
  assert.equal((await call("POST", "/api/recurring", { title: "X", freq: "daily", categoryId: aliceCatId }, s2)).status, 400);
  assert.equal((await call("PATCH", `/api/recurring/${bobRule.id}`, { categoryId: aliceCatId }, s2)).status, 400);
  assert.equal((await call("POST", `/api/tasks/${bobTask.id}/to-recurring`, { freq: "daily", categoryId: aliceCatId }, s2)).status, 400);

  // Retro item link referencing Alice's taskId -> 400
  assert.equal((await call("PATCH", `/api/retro/items/${bobRetro.id}`, { taskId: aliceTask.id }, s2)).status, 400);

  // Habit log update referencing Alice's habitId -> 404
  assert.equal((await call("PATCH", `/api/habit-logs/${bobLog.id}`, { habitId: aliceHabit.id }, s2)).status, 404);

  // Vision items referencing Alice's epicId -> 400
  assert.equal((await call("POST", "/api/vision/items", { kind: "epic", epicId: aliceEpic.id }, s2)).status, 400);
  assert.equal((await call("PATCH", `/api/vision/items/${bobVision.id}`, { epicId: aliceEpic.id }, s2)).status, 400);

  // Focus referencing Alice's task/block/habit -> 400 and must NOT leak task title to Bob's activity
  assert.equal((await call("POST", "/api/focus/start", { mode: "open", taskIds: [aliceTask.id] }, s2)).status, 400);
  assert.equal((await call("POST", "/api/focus/start", { mode: "open", activeTaskId: aliceTask.id }, s2)).status, 400);
  assert.equal((await call("POST", "/api/focus/start", { mode: "open", blockId: aliceBlockId }, s2)).status, 400);
  assert.equal(
    (await call("POST", "/api/focus/sessions", { date: "2026-05-04", startTime: "09:00", endTime: "10:00", taskId: aliceTask.id }, s2)).status,
    400,
  );
  assert.equal((await call("POST", "/api/focus/activities", { category: "hobby", name: "X", habitId: aliceHabit.id }, s2)).status, 400);
  const bobActivity = (await call("GET", "/api/activity", undefined, s2)).data as { summary: string }[];
  assert.ok(!bobActivity.some((a) => a.summary.includes("Secret Payroll")), "Alice's task title must not leak into Bob's activity");

  // Moving tasks: Bob cannot move his task into Alice's personal group (403) nor Alice's task into his (404)
  assert.equal((await call("PATCH", `/api/tasks/${bobTask.id}`, { groupId: alicePersonalId }, s2)).status, 403);
  assert.equal((db.prepare("SELECT group_id FROM tasks WHERE id = ?").get(bobTask.id) as any).group_id, bobPersonalId);
  assert.equal((await call("PATCH", `/api/tasks/${aliceTask.id}`, { groupId: bobPersonalId }, s2)).status, 404);
  assert.equal((db.prepare("SELECT group_id FROM tasks WHERE id = ?").get(aliceTask.id) as any).group_id, alicePersonalId);
});

test("shared workspace and Personal hub access work for both members", async () => {
  const { s1, s2, call } = setup();
  const alicePersonalId = (await call("GET", "/api/groups", undefined, s1)).data.groups[0].id;
  const bobPersonalId = (await call("GET", "/api/groups", undefined, s2)).data.groups[0].id;

  const sharedId = (await call("POST", "/api/groups", { name: "Ortak" }, s1)).data.group.id;
  const inv = (await call("POST", `/api/groups/${sharedId}/invites`, {}, s1)).data.token;
  await call("POST", "/api/groups/join", { token: inv }, s2);

  const shHdr = { "x-group-id": String(sharedId) };
  const bobPrivHdr = { "x-group-id": String(bobPersonalId) };
  const alicePrivHdr = { "x-group-id": String(alicePersonalId) };

  const sprint = (await call("POST", "/api/planning/start", {}, s1, shHdr)).data;
  await call("POST", "/api/planning/finish", {}, s1, shHdr);
  const epic = (await call("POST", "/api/epics", { title: "Shared Epic" }, s1, shHdr)).data;
  const task = (await call("POST", "/api/tasks", { title: "Shared Task", assigneeIds: [1, 2], date: "2026-05-04" }, s1, shHdr)).data;
  const blockId = task.blocks[0].id;
  const check = (await call("POST", `/api/tasks/${task.id}/checklist`, { text: "Item 1" }, s1, shHdr)).data;
  const retro = (await call("POST", `/api/retro/${sprint.id}`, { kind: "good", text: "Great week" }, s1, shHdr)).data;
  const habit = (await call("POST", "/api/habits", { name: "Shared Habit", kind: "good" }, s1, shHdr)).data;
  const log = (await call("POST", "/api/habit-logs", { habitId: habit.id, date: "2026-05-04" }, s1, shHdr)).data;
  const ev = (await call("POST", "/api/calendar-events", { title: "Shared Event", date: "2026-05-04", attendeeIds: [1, 2] }, s1, shHdr)).data[0];
  const rec = (await call("POST", "/api/recurring", { title: "Shared Rec", freq: "daily", assigneeIds: [1, 2] }, s1, shHdr)).data;
  const bday = (await call("POST", "/api/birthdays", { name: "Shared Bday", month: 8, day: 20 }, s1, shHdr)).data[0];
  const preset = (await call("POST", "/api/ordinary-presets", { name: "Shared Preset" }, s1, shHdr)).data;

  // Bob can read/update shared items even while his active header is his Personal hub.
  assert.equal((await call("GET", `/api/tasks/${task.id}`, undefined, s2, bobPrivHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/tasks/${task.id}`, { status: "in_progress" }, s2, bobPrivHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/blocks/${blockId}`, { status: "done" }, s2, bobPrivHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/checklist/${check.id}`, { done: true }, s2, bobPrivHdr)).status, 200);
  assert.equal((await call("POST", `/api/tasks/${task.id}/comments`, { body: "On it" }, s2, bobPrivHdr)).status, 201);
  assert.equal((await call("GET", `/api/sprints/${sprint.id}/report`, undefined, s2, shHdr)).status, 200);
  assert.equal((await call("GET", `/api/sprints/${sprint.id}/tasks`, undefined, s2, shHdr)).status, 200);
  assert.equal((await call("GET", `/api/retro/${sprint.id}`, undefined, s2, shHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/retro/items/${retro.id}`, { taskId: task.id }, s2, shHdr)).status, 200);
  assert.equal((await call("GET", `/api/epics/${epic.id}/tasks`, undefined, s2, shHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/epics/${epic.id}`, { status: "done" }, s2, shHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/habits/${habit.id}`, { color: "#112233" }, s2, shHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/habit-logs/${log.id}`, { note: "Nice" }, s2, shHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/calendar-events/${ev.id}`, { status: "done" }, s2, bobPrivHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/recurring/${rec.id}`, { defaultSp: 1 }, s2, shHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/birthdays/${bday.id}`, { note: "Cake" }, s2, shHdr)).status, 200);
  assert.equal((await call("DELETE", `/api/ordinary-presets/${preset.id}`, undefined, s2, shHdr)).status, 200);

  // Alice can also move a task from her personal workspace into the shared workspace.
  const personalTask = (await call("POST", "/api/tasks", { title: "Move Me" }, s1, alicePrivHdr)).data;
  const moved = await call("PATCH", `/api/tasks/${personalTask.id}`, { groupId: sharedId }, s1, alicePrivHdr);
  assert.equal(moved.status, 200);
  assert.equal(moved.data.groupId, sharedId);
});

test("synced records via group_sync_rules respect sync flags, privacy filters, and non-transitivity", async () => {
  const { s1, s2, s3, call } = setup("alice@test.local:Alice,bob@test.local:Bob,carol@test.local:Carol");
  assert.ok(s3);
  const alicePersonalId = (await call("GET", "/api/groups", undefined, s1)).data.groups[0].id;

  // Shared workspace S (Alice + Bob) and separate workspace W_AC (Alice + Carol).
  const sharedId = (await call("POST", "/api/groups", { name: "Alice-Bob" }, s1)).data.group.id;
  const invBob = (await call("POST", `/api/groups/${sharedId}/invites`, {}, s1)).data.token;
  await call("POST", "/api/groups/join", { token: invBob }, s2);

  const acId = (await call("POST", "/api/groups", { name: "Alice-Carol" }, s1)).data.group.id;
  const invCarol = (await call("POST", `/api/groups/${acId}/invites`, {}, s1)).data.token;
  await call("POST", "/api/groups/join", { token: invCarol }, s3);

  const privHdr = { "x-group-id": String(alicePersonalId) };
  const acHdr = { "x-group-id": String(acId) };
  const shHdr = { "x-group-id": String(sharedId) };

  // Alice creates records in AlicePersonal.
  const privTask = (await call("POST", "/api/tasks", { title: "Alice Personal Synced", assigneeIds: [1], date: "2026-05-04" }, s1, privHdr)).data;
  const privHabit = (await call("POST", "/api/habits", { name: "Alice Personal Habit", kind: "good" }, s1, privHdr)).data;
  const privLog = (await call("POST", "/api/habit-logs", { habitId: privHabit.id, date: "2026-05-04" }, s1, privHdr)).data;
  const privRec = (await call("POST", "/api/recurring", { title: "Alice Personal Rec", freq: "daily", assigneeIds: [1] }, s1, privHdr)).data;
  const privBday = (await call("POST", "/api/birthdays", { name: "Alice Synced Bday", month: 3, day: 5 }, s1, privHdr)).data[0];
  const privPreset = (await call("POST", "/api/ordinary-presets", { name: "Alice Synced Preset" }, s1, privHdr)).data;

  // Before sync: Bob gets 404 on all of Alice's personal records.
  assert.equal((await call("GET", `/api/tasks/${privTask.id}`, undefined, s2, shHdr)).status, 404);
  assert.equal((await call("PATCH", `/api/habits/${privHabit.id}`, { color: "#00ff00" }, s2, shHdr)).status, 404);
  assert.equal((await call("PATCH", `/api/habit-logs/${privLog.id}`, { note: "x" }, s2, shHdr)).status, 404);
  assert.equal((await call("PATCH", `/api/recurring/${privRec.id}`, { defaultSp: 1 }, s2, shHdr)).status, 404);
  assert.equal((await call("PATCH", `/api/birthdays/${privBday.id}`, { note: "x" }, s2, shHdr)).status, 404);
  assert.equal((await call("DELETE", `/api/ordinary-presets/${privPreset.id}`, undefined, s2, shHdr)).status, 404);

  // Alice enables directional sync AlicePersonal -> Shared for all 5 entity types.
  const syncRes = await call(
    "PATCH",
    `/api/groups/${sharedId}/sync`,
    { sourceGroupId: alicePersonalId, sync: { tasks: true, habits: true, recurring: true, ordinary: true, birthdays: true } },
    s1,
  );
  assert.equal(syncRes.status, 200);

  // Now Bob (member of Shared) can access and update the synced records.
  assert.equal((await call("GET", `/api/tasks/${privTask.id}`, undefined, s2, shHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/tasks/${privTask.id}`, { status: "in_progress" }, s2, shHdr)).status, 200);
  assert.equal((await call("POST", `/api/tasks/${privTask.id}/comments`, { body: "Saw it in shared" }, s2, shHdr)).status, 201);
  assert.equal((await call("PATCH", `/api/habits/${privHabit.id}`, { color: "#00ff00" }, s2, shHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/habit-logs/${privLog.id}`, { note: "Synced edit" }, s2, shHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/recurring/${privRec.id}`, { defaultSp: 1 }, s2, shHdr)).status, 200);
  assert.equal((await call("PATCH", `/api/birthdays/${privBday.id}`, { note: "Synced bday" }, s2, shHdr)).status, 200);
  assert.equal((await call("DELETE", `/api/ordinary-presets/${privPreset.id}`, undefined, s2, shHdr)).status, 200);

  // Privacy filter on synced workspace W_AC -> Shared:
  // Alice syncs W_AC -> Shared, so Bob sees ONLY Alice's items in W_AC, NOT Carol-only items!
  const aliceAcTask = (await call("POST", "/api/tasks", { title: "Alice in AC", assigneeIds: [1] }, s1, acHdr)).data;
  const carolAcTask = (await call("POST", "/api/tasks", { title: "Carol Private in AC", assigneeIds: [3] }, s3, acHdr)).data;
  const carolAcHabit = (await call("POST", "/api/habits", { name: "Carol Habit", kind: "good", memberIds: [3] }, s3, acHdr)).data;
  const carolAcLog = (await call("POST", "/api/habit-logs", { habitId: carolAcHabit.id, userId: 3, date: "2026-05-04" }, s3, acHdr)).data;
  const carolAcRec = (await call("POST", "/api/recurring", { title: "Carol Rec", freq: "daily", assigneeIds: [3] }, s3, acHdr)).data;

  await call(
    "PATCH",
    `/api/groups/${sharedId}/sync`,
    { sourceGroupId: acId, sync: { tasks: true, habits: true, recurring: true } },
    s1,
  );

  // Alice's task in W_AC is visible to Bob via sync; Carol-only records remain 404 for Bob.
  assert.equal((await call("GET", `/api/tasks/${aliceAcTask.id}`, undefined, s2, shHdr)).status, 200);
  assert.equal((await call("GET", `/api/tasks/${carolAcTask.id}`, undefined, s2, shHdr)).status, 404);
  assert.equal((await call("PATCH", `/api/tasks/${carolAcTask.id}`, { title: "Hacked" }, s2, shHdr)).status, 404);
  assert.equal((await call("PATCH", `/api/habits/${carolAcHabit.id}`, { name: "Hacked" }, s2, shHdr)).status, 404);
  assert.equal((await call("PATCH", `/api/habit-logs/${carolAcLog.id}`, { note: "Hacked" }, s2, shHdr)).status, 404);
  assert.equal((await call("PATCH", `/api/recurring/${carolAcRec.id}`, { title: "Hacked" }, s2, shHdr)).status, 404);

  // Non-transitivity: turn off AlicePersonal -> Shared and turn on AlicePersonal -> W_AC.
  // Even though W_AC -> Shared is still on, Bob must NOT get transitive access to AlicePersonal!
  await call(
    "PATCH",
    `/api/groups/${sharedId}/sync`,
    { sourceGroupId: alicePersonalId, sync: { tasks: false, habits: false, recurring: false, ordinary: false, birthdays: false } },
    s1,
  );
  await call(
    "PATCH",
    `/api/groups/${acId}/sync`,
    { sourceGroupId: alicePersonalId, sync: { tasks: true } },
    s1,
  );
  assert.equal((await call("GET", `/api/tasks/${privTask.id}`, undefined, s2, shHdr)).status, 404);
  // Carol (member of W_AC) DOES have access via AlicePersonal -> W_AC!
  assert.equal((await call("GET", `/api/tasks/${privTask.id}`, undefined, s3, acHdr)).status, 200);
});

test("legacy records with group_id IS NULL remain accessible", async () => {
  const { db, s2, call } = setup();
  const sprintId = Number(
    db.prepare("INSERT INTO sprints (number, start_date, end_date, status, group_id) VALUES (1, '2026-05-04', '2026-05-10', 'active', NULL)").run().lastInsertRowid,
  );
  const taskId = Number(
    db.prepare("INSERT INTO tasks (title, status, group_id, sprint_id) VALUES ('Legacy Task', 'todo', NULL, ?)").run(sprintId).lastInsertRowid,
  );
  assert.equal((await call("GET", `/api/tasks/${taskId}`, undefined, s2)).status, 200);
  assert.equal((await call("GET", `/api/sprints/${sprintId}/tasks`, undefined, s2)).status, 200);
});

test("MCP tools enforce the same cross-workspace authorization for Bob vs Alice", async () => {
  const { db, s1, s2, call, mcpCall } = setup();

  const aliceToken = (await call("POST", "/api/me/tokens", { name: "Alice MCP" }, s1)).data.token as string;
  const bobToken = (await call("POST", "/api/me/tokens", { name: "Bob MCP" }, s2)).data.token as string;

  const aliceTask = (await call("POST", "/api/tasks", { title: "Alice MCP Secret" }, s1)).data;
  const aliceSprint = (await call("POST", "/api/planning/start", {}, s1)).data;
  await call("POST", "/api/planning/finish", {}, s1);
  const aliceEpic = (await call("POST", "/api/epics", { title: "Alice MCP Epic" }, s1)).data;

  // Bob's MCP calls on Alice's personal records fail with not found and leave them unchanged.
  const bobGet = await mcpCall(bobToken, "get_task", { taskId: aliceTask.id });
  assert.equal(bobGet.isError, true);
  assert.match(bobGet.text, /not found/i);

  const bobUpd = await mcpCall(bobToken, "update_task", { taskId: aliceTask.id, title: "MCP Hacked" });
  assert.equal(bobUpd.isError, true);
  assert.match(bobUpd.text, /not found/i);

  const bobComment = await mcpCall(bobToken, "add_task_comment", { taskId: aliceTask.id, body: "MCP Spam" });
  assert.equal(bobComment.isError, true);
  assert.match(bobComment.text, /not found/i);

  const bobSprintReport = await mcpCall(bobToken, "get_sprint_report", { sprintId: aliceSprint.id });
  assert.equal(bobSprintReport.isError, true);
  assert.match(bobSprintReport.text, /not found/i);

  const bobEpicUpd = await mcpCall(bobToken, "update_epic", { epicId: aliceEpic.id, title: "Hacked" });
  assert.equal(bobEpicUpd.isError, true);
  assert.match(bobEpicUpd.text, /not found/i);

  // Alice's task and comments are unchanged.
  assert.equal((db.prepare("SELECT title FROM tasks WHERE id = ?").get(aliceTask.id) as any).title, "Alice MCP Secret");
  assert.equal((db.prepare("SELECT count(*) AS n FROM comments WHERE task_id = ?").get(aliceTask.id) as any).n, 0);

  // Alice's own MCP calls succeed.
  const aliceGet = await mcpCall(aliceToken, "get_task", { taskId: aliceTask.id });
  assert.equal(aliceGet.isError, false);
  assert.equal(aliceGet.data.title, "Alice MCP Secret");

  const aliceUpd = await mcpCall(aliceToken, "update_task", { taskId: aliceTask.id, status: "in_progress" });
  assert.equal(aliceUpd.isError, false);
  assert.equal(aliceUpd.data.status, "in_progress");

  const aliceComment = await mcpCall(aliceToken, "add_task_comment", { taskId: aliceTask.id, body: "Own comment" });
  assert.equal(aliceComment.isError, false);
});
