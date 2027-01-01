import assert from "node:assert/strict";
import test from "node:test";
import type { ServerEvent } from "../../shared/types.ts";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";
import { addClient } from "../src/realtime/hub.ts";

interface ActivityRow {
  id: number;
  action: string;
  entity: string;
  entity_id: number | null;
  group_id: number | null;
  summary: string;
}

async function setup() {
  const db = openDb(":memory:");
  const cfg = loadConfig({
    DEV_LOGIN: "1",
    PUBLIC_URL: "https://agile.test",
    ALLOWED_EMAILS: "alice@test.local:Alice,bob@test.local:Bob,carol@test.local:Carol",
  });
  seedUsers(db, cfg);
  const app = createApp(db, cfg);

  const alice = db.prepare("SELECT id, name FROM users WHERE email = ?").get("alice@test.local") as { id: number; name: string };
  const bob = db.prepare("SELECT id, name FROM users WHERE email = ?").get("bob@test.local") as { id: number; name: string };
  const carol = db.prepare("SELECT id, name FROM users WHERE email = ?").get("carol@test.local") as { id: number; name: string };

  const sAlice = createSession(db, alice.id).id;
  const sBob = createSession(db, bob.id).id;
  const sCarol = createSession(db, carol.id).id;

  const call = async (
    method: string,
    path: string,
    body?: unknown,
    session = sAlice,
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

  const createToken = async (session: string, name: string): Promise<string> => {
    const res = await call("POST", "/api/me/tokens", { name }, session);
    assert.equal(res.status, 201);
    return res.data.token as string;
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

  // Alice and Bob share group S; Alice and Carol share group B.
  const groupS = (await call("POST", "/api/groups", { name: "Group S" }, sAlice)).data.group.id as number;
  const invS = (await call("POST", `/api/groups/${groupS}/invites`, {}, sAlice)).data.token as string;
  assert.equal((await call("POST", "/api/groups/join", { token: invS }, sBob)).status, 201);

  const groupB = (await call("POST", "/api/groups", { name: "Group B" }, sAlice)).data.group.id as number;
  const invB = (await call("POST", `/api/groups/${groupB}/invites`, {}, sAlice)).data.token as string;
  assert.equal((await call("POST", "/api/groups/join", { token: invB }, sCarol)).status, 201);

  // Set Alice's active group to B.
  assert.equal((await call("POST", `/api/groups/${groupB}/switch`, undefined, sAlice)).status, 200);

  const latestActivity = (taskId: number): ActivityRow | undefined =>
    db
      .prepare("SELECT id, action, entity, entity_id, group_id, summary FROM activity WHERE entity = 'task' AND entity_id = ? ORDER BY id DESC LIMIT 1")
      .get(taskId) as ActivityRow | undefined;

  return { db, alice, bob, carol, sAlice, sBob, sCarol, groupS, groupB, call, createToken, mcpCall, latestActivity };
}

function captureEvents(userId: number, groupId: number) {
  const events: ServerEvent<any>[] = [];
  const unsub = addClient({
    userId,
    groupId,
    send: (_event, data) => {
      const parsed = JSON.parse(data) as ServerEvent<any>;
      if (parsed.type !== "presence") events.push(parsed);
    },
  });
  return {
    events,
    clear: () => {
      events.length = 0;
    },
    unsub,
  };
}

test("comment add, edit, and delete (REST and MCP) scope SSE and activity to the task's group", async () => {
  const { alice, bob, carol, sAlice, groupS, groupB, call, createToken, mcpCall, latestActivity } = await setup();
  const sHdr = { "x-group-id": String(groupS) };
  const bHdr = { "x-group-id": String(groupB) };
  const aliceToken = await createToken(sAlice, "Alice MCP");

  const task = (await call("POST", "/api/tasks", { title: "Secret S task", assigneeIds: [alice.id, bob.id] }, sAlice, sHdr)).data;
  assert.equal(task.groupId, groupS);

  const bobClient = captureEvents(bob.id, groupS);
  const carolClient = captureEvents(carol.id, groupB);

  try {
    // 1. Add comment via REST while Alice's active group is B.
    bobClient.clear();
    carolClient.clear();
    const added = await call("POST", `/api/tasks/${task.id}/comments`, { body: "Initial note" }, sAlice, bHdr);
    assert.equal(added.status, 201);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));
    assert.ok(bobClient.events.some((e) => e.type === "activity" && e.data?.action === "comment" && e.data?.entityId === task.id));
    const addAct = latestActivity(task.id);
    assert.equal(addAct?.action, "comment");
    assert.equal(addAct?.group_id, groupS);

    // 2. Edit comment via REST while Alice's active group is B.
    bobClient.clear();
    carolClient.clear();
    const editedRest = await call("PATCH", `/api/comments/${added.data.id}`, { body: "Edited via REST" }, sAlice, bHdr);
    assert.equal(editedRest.status, 200);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));
    assert.ok(bobClient.events.some((e) => e.type === "activity" && e.data?.action === "comment.edit" && e.data?.entityId === task.id));
    const editRestAct = latestActivity(task.id);
    assert.equal(editRestAct?.action, "comment.edit");
    assert.equal(editRestAct?.group_id, groupS);

    // 3. Edit comment via MCP while Alice's active group is B.
    bobClient.clear();
    carolClient.clear();
    const editedMcp = await mcpCall(aliceToken, "update_task_comment", { commentId: added.data.id, body: "Edited via MCP" });
    assert.equal(editedMcp.isError, false);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));
    assert.ok(bobClient.events.some((e) => e.type === "activity" && e.data?.action === "comment.edit" && e.data?.entityId === task.id));
    const editMcpAct = latestActivity(task.id);
    assert.equal(editMcpAct?.action, "comment.edit");
    assert.equal(editMcpAct?.group_id, groupS);

    // 4. Add comment via MCP while Alice's active group is B.
    bobClient.clear();
    carolClient.clear();
    const addedMcp = await mcpCall(aliceToken, "add_task_comment", { taskId: task.id, body: "Added via MCP" });
    assert.equal(addedMcp.isError, false);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));
    assert.ok(bobClient.events.some((e) => e.type === "activity" && e.data?.action === "comment" && e.data?.entityId === task.id));
    const addMcpAct = latestActivity(task.id);
    assert.equal(addMcpAct?.action, "comment");
    assert.equal(addMcpAct?.group_id, groupS);

    // 5. Delete comment via REST while Alice's active group is B.
    bobClient.clear();
    carolClient.clear();
    const deleted = await call("DELETE", `/api/comments/${added.data.id}`, undefined, sAlice, bHdr);
    assert.equal(deleted.status, 200);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));
    assert.ok(bobClient.events.some((e) => e.type === "activity" && e.data?.action === "comment.remove" && e.data?.entityId === task.id));
    const delAct = latestActivity(task.id);
    assert.equal(delAct?.action, "comment.remove");
    assert.equal(delAct?.group_id, groupS);
  } finally {
    bobClient.unsub();
    carolClient.unsub();
  }
});

test("task create, update, checklist, blocks, backlog reorder, and delete scope SSE and activity to the task's group", async () => {
  const { alice, bob, carol, sAlice, groupS, groupB, call, latestActivity } = await setup();
  const bHdr = { "x-group-id": String(groupB) };

  const bobClient = captureEvents(bob.id, groupS);
  const carolClient = captureEvents(carol.id, groupB);

  try {
    // 1. Task create targeting S while active group is B.
    bobClient.clear();
    carolClient.clear();
    const created = await call("POST", "/api/tasks", { title: "Cross-group task", groupId: groupS, assigneeIds: [alice.id, bob.id] }, sAlice, bHdr);
    assert.equal(created.status, 201);
    const task = created.data;
    assert.equal(task.groupId, groupS);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));
    assert.ok(bobClient.events.some((e) => e.type === "activity" && e.data?.action === "create" && e.data?.entityId === task.id));
    assert.equal(latestActivity(task.id)?.group_id, groupS);

    // 2. Task update while active group is B.
    bobClient.clear();
    carolClient.clear();
    const updated = await call("PATCH", `/api/tasks/${task.id}`, { status: "in_progress" }, sAlice, bHdr);
    assert.equal(updated.status, 200);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id && e.data?.status === "in_progress"));
    assert.ok(bobClient.events.some((e) => e.type === "activity" && e.data?.action === "status" && e.data?.entityId === task.id));
    assert.equal(latestActivity(task.id)?.group_id, groupS);

    // 3. Checklist add, update, and delete while active group is B.
    bobClient.clear();
    carolClient.clear();
    const item = await call("POST", `/api/tasks/${task.id}/checklist`, { text: "Check step" }, sAlice, bHdr);
    assert.equal(item.status, 201);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));

    bobClient.clear();
    carolClient.clear();
    const itemPatch = await call("PATCH", `/api/checklist/${item.data.id}`, { done: true }, sAlice, bHdr);
    assert.equal(itemPatch.status, 200);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));

    bobClient.clear();
    carolClient.clear();
    const itemDel = await call("DELETE", `/api/checklist/${item.data.id}`, undefined, sAlice, bHdr);
    assert.equal(itemDel.status, 200);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));

    // 4. Calendar blocks add (including split activity), update (mark activity), and delete while active group is B.
    bobClient.clear();
    carolClient.clear();
    const block1 = await call("POST", `/api/tasks/${task.id}/blocks`, { date: "2026-06-10" }, sAlice, bHdr);
    assert.equal(block1.status, 201);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));

    bobClient.clear();
    carolClient.clear();
    const block2 = await call("POST", `/api/tasks/${task.id}/blocks`, { date: "2026-06-11" }, sAlice, bHdr);
    assert.equal(block2.status, 201);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));
    assert.ok(bobClient.events.some((e) => e.type === "activity" && e.data?.action === "split" && e.data?.entityId === task.id));
    assert.equal(latestActivity(task.id)?.group_id, groupS);

    bobClient.clear();
    carolClient.clear();
    const blockPatch = await call("PATCH", `/api/blocks/${block1.data.id}`, { status: "done" }, sAlice, bHdr);
    assert.equal(blockPatch.status, 200);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));
    assert.ok(bobClient.events.some((e) => e.type === "activity" && e.data?.action === "mark" && e.data?.entityId === task.id));
    assert.equal(latestActivity(task.id)?.group_id, groupS);

    bobClient.clear();
    carolClient.clear();
    const blockDel = await call("DELETE", `/api/blocks/${block2.data.id}`, undefined, sAlice, bHdr);
    assert.equal(blockDel.status, 200);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));

    // 5. Backlog reorder while active group is B.
    const task2 = (await call("POST", "/api/tasks", { title: "Second S task", groupId: groupS, assigneeIds: [alice.id] }, sAlice, bHdr)).data;
    bobClient.clear();
    carolClient.clear();
    const reorder = await call("POST", "/api/backlog/reorder", { ids: [task2.id, task.id] }, sAlice, bHdr);
    assert.equal(reorder.status, 200);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));
    assert.ok(bobClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task2.id));

    // 6. Task delete while active group is B uses the task's group S.
    bobClient.clear();
    carolClient.clear();
    const del = await call("DELETE", `/api/tasks/${task.id}`, undefined, sAlice, bHdr);
    assert.equal(del.status, 200);
    assert.equal(carolClient.events.length, 0);
    assert.ok(bobClient.events.some((e) => e.type === "task.delete" && e.data?.id === task.id));
    assert.ok(bobClient.events.some((e) => e.type === "activity" && e.data?.action === "delete" && e.data?.entityId === task.id));
    assert.equal(latestActivity(task.id)?.group_id, groupS);
  } finally {
    bobClient.unsub();
    carolClient.unsub();
  }
});

test("moving a task between workspaces sends minimal task.delete to old group and full task.upsert to new group; legacy null group_id falls back to caller's group", async () => {
  const { db, alice, bob, carol, sAlice, groupS, groupB, call, latestActivity } = await setup();
  const sHdr = { "x-group-id": String(groupS) };
  const bHdr = { "x-group-id": String(groupB) };

  const task = (await call("POST", "/api/tasks", { title: "Portable task", assigneeIds: [alice.id] }, sAlice, sHdr)).data;
  const legacyTask = (await call("POST", "/api/tasks", { title: "Legacy task", assigneeIds: [alice.id] }, sAlice, sHdr)).data;
  db.prepare("UPDATE tasks SET group_id = NULL WHERE id = ?").run(legacyTask.id);

  const bobClient = captureEvents(bob.id, groupS);
  const carolClient = captureEvents(carol.id, groupB);

  try {
    // Move task from S to B: S receives only task.delete { id }, B receives task.upsert with new title.
    bobClient.clear();
    carolClient.clear();
    const moved = await call("PATCH", `/api/tasks/${task.id}`, { groupId: groupB, title: "Moved to B" }, sAlice, sHdr);
    assert.equal(moved.status, 200);
    assert.equal(moved.data.groupId, groupB);

    assert.equal(bobClient.events.length, 1);
    assert.equal(bobClient.events[0].type, "task.delete");
    assert.deepEqual(bobClient.events[0].data, { id: task.id });

    assert.ok(carolClient.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id && e.data?.title === "Moved to B"));

    // Legacy task with group_id NULL falls back to caller's active group (B).
    bobClient.clear();
    carolClient.clear();
    const legacyUpdated = await call("PATCH", `/api/tasks/${legacyTask.id}`, { status: "in_progress" }, sAlice, bHdr);
    assert.equal(legacyUpdated.status, 200);
    assert.equal(bobClient.events.length, 0);
    assert.ok(carolClient.events.some((e) => e.type === "task.upsert" && e.data?.id === legacyTask.id));
    assert.ok(carolClient.events.some((e) => e.type === "activity" && e.data?.action === "status" && e.data?.entityId === legacyTask.id));
    assert.equal(latestActivity(legacyTask.id)?.group_id, groupB);
  } finally {
    bobClient.unsub();
    carolClient.unsub();
  }
});
