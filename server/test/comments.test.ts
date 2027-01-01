import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";
import { migration39 } from "../src/db/migration39.ts";
import { addClient } from "../src/realtime/hub.ts";

function setup() {
  const db = openDb(":memory:");
  const cfg = loadConfig({
    DEV_LOGIN: "1",
    PUBLIC_URL: "https://agile.test",
    ALLOWED_EMAILS: "alice@test.local:Alice,bob@test.local:Bob",
  });
  seedUsers(db, cfg);
  const app = createApp(db, cfg);
  const alice = db.prepare("SELECT id, name FROM users WHERE email = ?").get("alice@test.local") as { id: number; name: string };
  const bob = db.prepare("SELECT id, name FROM users WHERE email = ?").get("bob@test.local") as { id: number; name: string };
  const sAlice = createSession(db, alice.id).id;
  const sBob = createSession(db, bob.id).id;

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

  return { db, alice, bob, sAlice, sBob, call, createToken, mcpCall };
}

test("list comments pagination and chronological order via REST and MCP", async () => {
  const { db, alice, bob, sAlice, sBob, call, createToken, mcpCall } = setup();

  // Create shared workspace so both Alice and Bob can comment on the same task.
  const sharedId = (await call("POST", "/api/groups", { name: "Shared" }, sAlice)).data.group.id as number;
  const inv = (await call("POST", `/api/groups/${sharedId}/invites`, {}, sAlice)).data.token as string;
  assert.equal((await call("POST", "/api/groups/join", { token: inv }, sBob)).status, 201);
  const shHdr = { "x-group-id": String(sharedId) };

  const task = (await call("POST", "/api/tasks", { title: "Discuss plan", assigneeIds: [alice.id, bob.id] }, sAlice, shHdr)).data;

  // Insert 5 comments with deterministic timestamps (including a tie on created_at to verify id ASC tie-break).
  const c1 = (await call("POST", `/api/tasks/${task.id}/comments`, { body: "First" }, sAlice, shHdr)).data;
  const c2 = (await call("POST", `/api/tasks/${task.id}/comments`, { body: "Second" }, sBob, shHdr)).data;
  const c3 = (await call("POST", `/api/tasks/${task.id}/comments`, { body: "Third" }, sAlice, shHdr)).data;
  const c4 = (await call("POST", `/api/tasks/${task.id}/comments`, { body: "Fourth" }, sBob, shHdr)).data;
  const c5 = (await call("POST", `/api/tasks/${task.id}/comments`, { body: "Fifth" }, sAlice, shHdr)).data;

  db.prepare("UPDATE comments SET created_at = ? WHERE id = ?").run("2026-06-01T10:00:00.000Z", c1.id);
  db.prepare("UPDATE comments SET created_at = ? WHERE id = ?").run("2026-06-01T10:01:00.000Z", c2.id);
  db.prepare("UPDATE comments SET created_at = ? WHERE id = ?").run("2026-06-01T10:01:00.000Z", c3.id);
  db.prepare("UPDATE comments SET created_at = ? WHERE id = ?").run("2026-06-01T10:02:00.000Z", c4.id);
  db.prepare("UPDATE comments SET created_at = ? WHERE id = ?").run("2026-06-01T10:03:00.000Z", c5.id);

  // REST GET page 1
  const p1 = await call("GET", `/api/tasks/${task.id}/comments?limit=2&offset=0`, undefined, sAlice, shHdr);
  assert.equal(p1.status, 200);
  assert.equal(p1.data.total, 5);
  assert.equal(p1.data.limit, 2);
  assert.equal(p1.data.offset, 0);
  assert.equal(p1.data.hasMore, true);
  assert.deepEqual(
    p1.data.items.map((x: any) => x.id),
    [c1.id, c2.id],
  );
  assert.equal(p1.data.items[0].userId, alice.id);
  assert.equal(p1.data.items[0].authorName, "Alice");
  assert.equal(p1.data.items[0].createdAt, "2026-06-01T10:00:00.000Z");
  assert.equal(p1.data.items[0].editedAt, null);
  assert.equal(p1.data.items[0].edited, false);
  assert.equal(p1.data.items[1].userId, bob.id);
  assert.equal(p1.data.items[1].authorName, "Bob");

  // REST GET page 2 & page 3
  const p2 = await call("GET", `/api/tasks/${task.id}/comments?limit=2&offset=2`, undefined, sAlice, shHdr);
  assert.equal(p2.status, 200);
  assert.equal(p2.data.hasMore, true);
  assert.deepEqual(
    p2.data.items.map((x: any) => x.id),
    [c3.id, c4.id],
  );

  const p3 = await call("GET", `/api/tasks/${task.id}/comments?limit=2&offset=4`, undefined, sAlice, shHdr);
  assert.equal(p3.status, 200);
  assert.equal(p3.data.hasMore, false);
  assert.deepEqual(
    p3.data.items.map((x: any) => x.id),
    [c5.id],
  );

  // Query param validation & clamping
  assert.equal((await call("GET", `/api/tasks/${task.id}/comments?limit=abc`, undefined, sAlice, shHdr)).status, 400);
  assert.equal((await call("GET", `/api/tasks/${task.id}/comments?limit=1.5`, undefined, sAlice, shHdr)).status, 400);
  assert.equal((await call("GET", `/api/tasks/${task.id}/comments?offset=nope`, undefined, sAlice, shHdr)).status, 400);
  const clamped = await call("GET", `/api/tasks/${task.id}/comments?limit=500&offset=-3`, undefined, sAlice, shHdr);
  assert.equal(clamped.status, 200);
  assert.equal(clamped.data.limit, 200);
  assert.equal(clamped.data.offset, 0);
  assert.equal(clamped.data.items.length, 5);

  const minClamped = await call("GET", `/api/tasks/${task.id}/comments?limit=0`, undefined, sAlice, shHdr);
  assert.equal(minClamped.status, 200);
  assert.equal(minClamped.data.limit, 1);
  assert.equal(minClamped.data.items.length, 1);

  // MCP list_comments
  const aliceToken = await createToken(sAlice, "Alice MCP");
  const m1 = await mcpCall(aliceToken, "list_comments", { taskId: task.id, limit: 3, offset: 1 });
  assert.equal(m1.isError, false);
  assert.equal(m1.data.total, 5);
  assert.equal(m1.data.limit, 3);
  assert.equal(m1.data.offset, 1);
  assert.equal(m1.data.hasMore, true);
  assert.deepEqual(
    m1.data.items.map((x: any) => ({ id: x.id, authorName: x.authorName, edited: x.edited, editedAt: x.editedAt })),
    [
      { id: c2.id, authorName: "Bob", edited: false, editedAt: null },
      { id: c3.id, authorName: "Alice", edited: false, editedAt: null },
      { id: c4.id, authorName: "Bob", edited: false, editedAt: null },
    ],
  );
});

test("edit own comment via REST and MCP updates body, editedAt, task detail, history, and SSE", async () => {
  const { alice, sAlice, call, createToken, mcpCall } = setup();
  const aliceToken = await createToken(sAlice, "Alice MCP");

  const task = (await call("POST", "/api/tasks", { title: "Edit comments" }, sAlice)).data;
  const c1 = (await call("POST", `/api/tasks/${task.id}/comments`, { body: "Original REST" }, sAlice)).data;
  const c2 = (await call("POST", `/api/tasks/${task.id}/comments`, { body: "Original MCP" }, sAlice)).data;
  assert.equal(c1.editedAt, null);

  // Unchanged body does not mark comment edited
  const same = await call("PATCH", `/api/comments/${c1.id}`, { body: "Original REST" }, sAlice);
  assert.equal(same.status, 200);
  assert.equal(same.data.editedAt, null);

  // Empty body rejected with 400
  assert.equal((await call("PATCH", `/api/comments/${c1.id}`, { body: "   " }, sAlice)).status, 400);

  const events: string[] = [];
  const unsub = addClient({
    userId: alice.id,
    send: (_event, data) => {
      try {
        const parsed = JSON.parse(data) as { type?: string };
        if (parsed.type) events.push(parsed.type);
      } catch {}
    },
  });
  try {
    // REST PATCH edit
    const editedRest = await call("PATCH", `/api/comments/${c1.id}`, { body: "Updated via REST" }, sAlice);
    assert.equal(editedRest.status, 200);
    assert.equal(editedRest.data.body, "Updated via REST");
    assert.ok(typeof editedRest.data.editedAt === "string" && editedRest.data.editedAt.length > 0);
    assert.ok(events.includes("task.upsert"));

    // MCP update_task_comment edit
    const editedMcp = await mcpCall(aliceToken, "update_task_comment", { commentId: c2.id, body: "Updated via MCP" });
    assert.equal(editedMcp.isError, false);
    assert.equal(editedMcp.data.body, "Updated via MCP");
    assert.ok(typeof editedMcp.data.editedAt === "string" && editedMcp.data.editedAt.length > 0);

    // GET /api/tasks/:id detail reflects both edited comments
    const detail = await call("GET", `/api/tasks/${task.id}`, undefined, sAlice);
    assert.equal(detail.status, 200);
    assert.equal(detail.data.comments.length, 2);
    assert.equal(detail.data.comments[0].body, "Updated via REST");
    assert.ok(detail.data.comments[0].editedAt);
    assert.equal(detail.data.comments[1].body, "Updated via MCP");
    assert.ok(detail.data.comments[1].editedAt);

    // MCP list_comments shows edited: true and editedAt
    const listed = await mcpCall(aliceToken, "list_comments", { taskId: task.id });
    assert.equal(listed.isError, false);
    assert.equal(listed.data.items[0].edited, true);
    assert.equal(listed.data.items[0].editedAt, editedRest.data.editedAt);
    assert.equal(listed.data.items[1].edited, true);
    assert.equal(listed.data.items[1].editedAt, editedMcp.data.editedAt);

    // History includes comment.edit entries
    const hist = await call("GET", `/api/tasks/${task.id}/history`, undefined, sAlice);
    assert.equal(hist.status, 200);
    const editEntries = (hist.data as { field: string }[]).filter((h) => h.field === "comment.edit");
    assert.equal(editEntries.length, 2);
  } finally {
    unsub();
  }
});

test("editing another user's comment returns 403 and inaccessible workspace returns 404 (REST and MCP)", async () => {
  const { db, alice, bob, sAlice, sBob, call, createToken, mcpCall } = setup();
  const aliceToken = await createToken(sAlice, "Alice MCP");
  const bobToken = await createToken(sBob, "Bob MCP");

  // 1. Shared workspace: Bob tries to edit Alice's comment -> 403 "own comments only"
  const sharedId = (await call("POST", "/api/groups", { name: "Team" }, sAlice)).data.group.id as number;
  const inv = (await call("POST", `/api/groups/${sharedId}/invites`, {}, sAlice)).data.token as string;
  assert.equal((await call("POST", "/api/groups/join", { token: inv }, sBob)).status, 201);
  const shHdr = { "x-group-id": String(sharedId) };

  const sharedTask = (await call("POST", "/api/tasks", { title: "Shared Task", assigneeIds: [alice.id, bob.id] }, sAlice, shHdr)).data;
  const aliceSharedComment = (await call("POST", `/api/tasks/${sharedTask.id}/comments`, { body: "Alice said hi" }, sAlice, shHdr)).data;

  const bobEditRest = await call("PATCH", `/api/comments/${aliceSharedComment.id}`, { body: "Bob hijack" }, sBob, shHdr);
  assert.equal(bobEditRest.status, 403);
  assert.equal(bobEditRest.data.error, "own comments only");

  const bobEditMcp = await mcpCall(bobToken, "update_task_comment", { commentId: aliceSharedComment.id, body: "Bob MCP hijack" });
  assert.equal(bobEditMcp.isError, true);
  assert.match(bobEditMcp.text, /own comments only/i);

  // Comment stayed intact
  const unchanged = db.prepare("SELECT body, edited_at FROM comments WHERE id = ?").get(aliceSharedComment.id) as {
    body: string;
    edited_at: string | null;
  };
  assert.equal(unchanged.body, "Alice said hi");
  assert.equal(unchanged.edited_at, null);

  // 2. Private workspace: Bob cannot access Alice's personal task/comment -> 404 on list and edit
  const aliceGroups = (await call("GET", "/api/groups", undefined, sAlice)).data.groups as { id: number; isPersonal: boolean }[];
  const alicePersonalId = aliceGroups.find((g) => g.isPersonal)!.id;
  const privHdr = { "x-group-id": String(alicePersonalId) };

  const privTask = (await call("POST", "/api/tasks", { title: "Private Task" }, sAlice, privHdr)).data;
  const privComment = (await call("POST", `/api/tasks/${privTask.id}/comments`, { body: "Secret note" }, sAlice, privHdr)).data;

  assert.equal((await call("GET", `/api/tasks/${privTask.id}/comments`, undefined, sBob)).status, 404);
  assert.equal((await call("PATCH", `/api/comments/${privComment.id}`, { body: "Intrusion" }, sBob)).status, 404);

  const bobListMcp = await mcpCall(bobToken, "list_comments", { taskId: privTask.id });
  assert.equal(bobListMcp.isError, true);
  assert.match(bobListMcp.text, /not found/i);

  const bobPrivEditMcp = await mcpCall(bobToken, "update_task_comment", { commentId: privComment.id, body: "Intrusion" });
  assert.equal(bobPrivEditMcp.isError, true);
  assert.match(bobPrivEditMcp.text, /not found/i);

  // Alice still accesses her own private comment via MCP
  const aliceListMcp = await mcpCall(aliceToken, "list_comments", { taskId: privTask.id });
  assert.equal(aliceListMcp.isError, false);
  assert.equal(aliceListMcp.data.items.length, 1);
  assert.equal(aliceListMcp.data.items[0].body, "Secret note");
});

test("migration 39 is idempotent and preserves existing comments", async () => {
  const { db, alice, sAlice, call } = setup();
  const task = (await call("POST", "/api/tasks", { title: "Survives migration" }, sAlice)).data;
  const c = (await call("POST", `/api/tasks/${task.id}/comments`, { body: "Keep me" }, sAlice)).data;

  // Running migration39 repeatedly on an already-migrated DB must not throw or lose data.
  assert.doesNotThrow(() => migration39(db));
  assert.doesNotThrow(() => migration39(db));

  const cols = db.prepare("PRAGMA table_info(comments)").all() as { name: string }[];
  assert.equal(cols.filter((col) => col.name === "edited_at").length, 1);

  const row = db.prepare("SELECT id, task_id, user_id, body, edited_at FROM comments WHERE id = ?").get(c.id) as {
    id: number;
    task_id: number;
    user_id: number;
    body: string;
    edited_at: string | null;
  };
  assert.equal(row.id, c.id);
  assert.equal(row.task_id, task.id);
  assert.equal(row.user_id, alice.id);
  assert.equal(row.body, "Keep me");
  assert.equal(row.edited_at, null);
});

test("migration 39 upgrades a pre-39 database without losing comments and is safe to rerun", async () => {
  const { db, sAlice, call } = setup();
  const task = (await call("POST", "/api/tasks", { title: "Legacy" }, sAlice)).data;
  const c = (await call("POST", `/api/tasks/${task.id}/comments`, { body: "Legacy comment" }, sAlice)).data;
  // Simulate a database created before migration 39.
  db.exec("ALTER TABLE comments DROP COLUMN edited_at");
  db.prepare("UPDATE schema_version SET version = 38").run();
  const { migrate } = await import("../src/db/db.ts");
  migrate(db);
  migrate(db);
  migration39(db);
  const cols = db.prepare("PRAGMA table_info(comments)").all() as { name: string }[];
  assert.equal(cols.filter((col) => col.name === "edited_at").length, 1);
  const { MIGRATIONS } = await import("../src/db/migrations.ts");
  assert.equal((db.prepare("SELECT version FROM schema_version").get() as { version: number }).version, MIGRATIONS.length);
  const row = db.prepare("SELECT body, edited_at FROM comments WHERE id = ?").get(c.id) as { body: string; edited_at: string | null };
  assert.equal(row.body, "Legacy comment");
  assert.equal(row.edited_at, null);
  const listed = await call("GET", `/api/tasks/${task.id}/comments`, undefined, sAlice);
  assert.equal(listed.status, 200);
  assert.equal(listed.data.items[0].edited, false);
});
