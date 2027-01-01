import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";
import { addClient } from "../src/realtime/hub.ts";

function setup() {
  const cfg = loadConfig({
    PUBLIC_URL: "https://agile.test",
    ALLOWED_EMAILS: "ada@test.local:Ada,ece@test.local:Ece",
    NODE_ENV: "production",
  });
  const db = openDb(":memory:");
  seedUsers(db, cfg);
  const app = createApp(db, cfg);
  const ada = db.prepare("SELECT id FROM users WHERE email = ?").get("ada@test.local") as { id: number };
  const ece = db.prepare("SELECT id FROM users WHERE email = ?").get("ece@test.local") as { id: number };
  const adaCookie = `la_session=${createSession(db, ada.id).id}`;
  const eceCookie = `la_session=${createSession(db, ece.id).id}`;

  const api = (method: string, path: string, data?: unknown, cookie = adaCookie) =>
    app.request(path, {
      method,
      headers: { cookie, "content-type": "application/json", origin: "https://agile.test" },
      body: data === undefined ? undefined : JSON.stringify(data),
    });

  const mcp = (body: unknown, token?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    return app.request("/mcp", { method: "POST", headers, body: JSON.stringify(body) });
  };

  const callTool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const res = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token);
    assert.equal(res.status, 200);
    const json = (await res.json()) as { result: { content: { text: string }[]; isError: boolean } };
    return { isError: json.result.isError, text: json.result.content[0].text, data: json.result.isError ? null : JSON.parse(json.result.content[0].text) };
  };

  return { app, db, cfg, ada, ece, adaCookie, eceCookie, api, mcp, callTool };
}

function useSharedWorkspace(db: ReturnType<typeof openDb>): void {
  // Multi-user assignments require every assigned user to be a member of the workspace.
  const gid = Number(db.prepare("INSERT INTO groups (name, kind, created_by) VALUES ('Shared', 'shared', 1)").run().lastInsertRowid);
  for (const u of db.prepare("SELECT id FROM users").all() as { id: number }[]) {
    db.prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, ?)").run(gid, u.id, u.id === 1 ? "owner" : "member");
    db.prepare("UPDATE users SET active_group_id = ? WHERE id = ?").run(gid, u.id);
  }
}

test("token CRUD stores only hash and isolates users", async () => {
  const { db, api, eceCookie } = setup();
  const created = await api("POST", "/api/me/tokens", { name: "Claude Desktop" });
  assert.equal(created.status, 201);
  const body = (await created.json()) as { item: { id: number; name: string; prefix: string }; token: string; mcpUrl: string };
  assert.ok(body.token.startsWith("la_mcp_"));
  assert.equal(body.item.prefix, body.token.slice(0, 14));
  assert.equal(body.mcpUrl, "https://agile.test/mcp");

  // Plaintext token must never be stored in SQLite.
  const row = db.prepare("SELECT token_hash FROM api_tokens WHERE id = ?").get(body.item.id) as { token_hash: string };
  assert.notEqual(row.token_hash, body.token);
  assert.equal(row.token_hash.length, 64);

  const list = await (await api("GET", "/api/me/tokens")).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "Claude Desktop");

  // Partner cannot see or revoke Ada's token.
  const eceList = await (await api("GET", "/api/me/tokens", undefined, eceCookie)).json();
  assert.equal(eceList.length, 0);
  const badDel = await api("DELETE", `/api/me/tokens/${body.item.id}`, undefined, eceCookie);
  assert.equal(badDel.status, 404);

  const del = await api("DELETE", `/api/me/tokens/${body.item.id}`);
  assert.equal(del.status, 200);
  const after = await (await api("GET", "/api/me/tokens")).json();
  assert.equal(after.length, 0);
});

test("MCP auth rejects missing, invalid, and revoked tokens and stays isolated from /api", async () => {
  const { app, db, api, mcp } = setup();
  assert.equal((await mcp({ jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  assert.equal((await mcp({ jsonrpc: "2.0", id: 1, method: "ping" }, "la_mcp_wrong")).status, 401);

  const { item, token } = (await (await api("POST", "/api/me/tokens", { name: "Cursor" })).json()) as {
    item: { id: number };
    token: string;
  };

  // Bearer token works on /mcp without Origin header.
  const ok = await mcp({ jsonrpc: "2.0", id: 1, method: "ping" }, token);
  assert.equal(ok.status, 200);
  const row = db.prepare("SELECT last_used_at FROM api_tokens WHERE id = ?").get(item.id) as { last_used_at: string | null };
  assert.ok(row.last_used_at);

  // Bearer token cannot access cookie-protected /api routes.
  const apiRes = await app.request("/api/me/tokens", { headers: { authorization: `Bearer ${token}` } });
  assert.equal(apiRes.status, 401);

  // Revoked token is rejected immediately.
  await api("DELETE", `/api/me/tokens/${item.id}`);
  assert.equal((await mcp({ jsonrpc: "2.0", id: 2, method: "ping" }, token)).status, 401);
});

test("MCP protocol handshake, tools/list safe mode, and error handling", async () => {
  const { app, api, mcp } = setup();
  const { token } = (await (await api("POST", "/api/me/tokens", { name: "Antigravity" })).json()) as { token: string };

  const init = await (await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, token)).json();
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "life-agile");

  const notif = await mcp({ jsonrpc: "2.0", method: "notifications/initialized" }, token);
  assert.equal(notif.status, 202);

  const list = await (await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, token)).json();
  const names = (list.result.tools as { name: string }[]).map((t) => t.name);
  assert.equal(names.length, 49);
  assert.ok(names.includes("list_weeks"));
  // Safe mode: no delete or sprint lifecycle transition tools.
  assert.ok(!names.some((n) => n.startsWith("delete_") || n.includes("finish_planning") || n.includes("start_planning")));

  const unknownMethod = await (await mcp({ jsonrpc: "2.0", id: 3, method: "foo/bar" }, token)).json();
  assert.equal(unknownMethod.error.code, -32601);

  const unknownTool = await (
    await mcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "does_not_exist", arguments: {} } }, token)
  ).json();
  assert.equal(unknownTool.result.isError, true);

  assert.equal((await app.request("/mcp", { method: "GET", headers: { authorization: `Bearer ${token}` } })).status, 405);
  assert.equal((await app.request("/mcp", { method: "DELETE", headers: { authorization: `Bearer ${token}` } })).status, 204);
});

test("MCP tools execute end-to-end across all 5 modules and broadcast SSE", async () => {
  const { db, ada, api, callTool } = setup();
  const { token } = (await (await api("POST", "/api/me/tokens", { name: "Test" })).json()) as { token: string };

  const events: string[] = [];
  const unsub = addClient({
    userId: ada.id,
    send: (_event, data) => {
      try {
        const parsed = JSON.parse(data) as { type?: string };
        if (parsed.type) events.push(parsed.type);
      } catch {}
    },
  });
  try {
    // Overview & categories
    const ov = await callTool(token, "get_overview");
    assert.equal(ov.isError, false);
    assert.equal(ov.data.me.email, "ada@test.local");

    const cat = await callTool(token, "create_category", { name: "Hobi", color: "#22c55e" });
    assert.equal(cat.isError, false);
    assert.ok(cat.data.some((c: { name: string }) => c.name === "Hobi"));

    // Epic + Task + Block + Checklist + Comment
    const epic = await callTool(token, "create_epic", { title: "Ev Yenileme" });
    assert.equal(epic.isError, false);
    const epicUpd = await callTool(token, "update_epic", { epicId: epic.data.id, description: "Mutfak ve salon" });
    assert.equal(epicUpd.isError, false);

    const task = await callTool(token, "create_task", {
      title: "Boyacı ara",
      epicId: epic.data.id,
      sp: 2,
      priority: 2,
    });
    assert.equal(task.isError, false);
    assert.deepEqual(task.data.assigneeIds, [ada.id]);
    assert.ok(events.includes("task.upsert"));

    const upd = await callTool(token, "update_task", { taskId: task.data.id, status: "in_progress" });
    assert.equal(upd.isError, false);
    assert.equal(upd.data.status, "in_progress");

    const blk = await callTool(token, "add_task_block", { taskId: task.data.id, date: "2026-12-18", startTime: "10:00", endTime: "11:00" });
    assert.equal(blk.isError, false);
    const blockId = blk.data.id;
    const blkDone = await callTool(token, "update_task_block", { blockId, status: "done" });
    assert.equal(blkDone.isError, false);

    const chk = await callTool(token, "add_checklist_item", { taskId: task.data.id, text: "Fiyat sor" });
    assert.equal(chk.isError, false);
    const chkDone = await callTool(token, "update_checklist_item", { itemId: chk.data.id, done: true });
    assert.equal(chkDone.isError, false);

    const cmt = await callTool(token, "add_task_comment", { taskId: task.data.id, body: "Arandı" });
    assert.equal(cmt.isError, false);

    const detail = await callTool(token, "get_task", { taskId: task.data.id, includeHistory: true });
    assert.equal(detail.isError, false);
    assert.equal(detail.data.checklist.length, 1);
    assert.equal(detail.data.comments.length, 1);
    assert.ok(detail.data.history.length > 0);

    // Calendar event + availability + get_today
    const ev = await callTool(token, "create_calendar_event", {
      title: "Dişçi",
      date: "2026-12-18",
      startTime: "14:00",
      endTime: "15:00",
      kind: "out",
    });
    assert.equal(ev.isError, false);
    const evId = ev.data[0].id;
    const evDone = await callTool(token, "update_calendar_event", { eventId: evId, status: "done" });
    assert.equal(evDone.isError, false);

    const av = await callTool(token, "set_availability", { date: "2026-12-18", kind: "half", note: "Öğleden sonra izin" });
    assert.equal(av.isError, false);

    const day = await callTool(token, "get_today", { date: "2026-12-18" });
    assert.equal(day.isError, false);
    assert.ok(day.data.items.length >= 2);
    assert.equal(day.data.availability.length, 1);

    // Habits
    const habitRes = await api("POST", "/api/habits", { name: "Su iç", kind: "good" });
    const habit = (await habitRes.json()) as { id: number };
    const log = await callTool(token, "log_habit", { habitId: habit.id, date: "2026-12-18", status: "done" });
    assert.equal(log.isError, false);
    const logUpd = await callTool(token, "update_habit_log", { logId: log.data.id, note: "2L" });
    assert.equal(logUpd.isError, false);
    const hStats = await callTool(token, "get_habit_stats");
    assert.equal(hStats.isError, false);

    // Recurring rule
    const rule = await callTool(token, "create_recurring_rule", { title: "Çiçek sula", freq: "weekly", weekdaysMask: 1 });
    assert.equal(rule.isError, false);
    const rules = await callTool(token, "list_recurring_rules");
    assert.equal(rules.isError, false);
    assert.equal(rules.data.length, 1);

    // Sprints & metrics
    const sprints = await callTool(token, "list_sprints");
    assert.equal(sprints.isError, false);
    const metrics = await callTool(token, "get_metrics");
    assert.equal(metrics.isError, false);

    // Activity feed recorded MCP writes
    const actCount = (db.prepare("SELECT count(*) AS n FROM activity").get() as { n: number }).n;
    assert.ok(actCount > 0);
  } finally {
    unsub();
  }
});

test("MCP OAuth 2.1 discovery, DCR, PKCE authorize, token exchange, and revocation", async () => {
  const { app, adaCookie, api, callTool, mcp } = setup();

  // 401 on /mcp advertises RFC 9728 resource_metadata
  const unauth = await mcp({ jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get("www-authenticate") ?? "", /resource_metadata="https:\/\/agile\.test\/\.well-known\/oauth-protected-resource"/);

  // Discovery endpoints
  const prm = await (await app.request("/.well-known/oauth-protected-resource")).json();
  assert.equal(prm.resource, "https://agile.test/mcp");
  assert.deepEqual(prm.authorization_servers, ["https://agile.test"]);

  const asMeta = await (await app.request("/.well-known/oauth-authorization-server")).json();
  assert.equal(asMeta.authorization_endpoint, "https://agile.test/oauth/authorize");
  assert.equal(asMeta.token_endpoint, "https://agile.test/oauth/token");
  assert.equal(asMeta.registration_endpoint, "https://agile.test/oauth/register");
  assert.deepEqual(asMeta.code_challenge_methods_supported, ["S256"]);

  // Dynamic Client Registration (DCR)
  const regRes = await app.request("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Gemini",
      redirect_uris: ["https://gemini.google.com/oauth/callback"],
    }),
  });
  assert.equal(regRes.status, 201);
  const reg = (await regRes.json()) as { client_id: string };
  assert.ok(reg.client_id.startsWith("la_cli_"));

  const verifier = "test-pkce-code-verifier-string-with-sufficient-entropy-123456";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authQs = new URLSearchParams({
    response_type: "code",
    client_id: reg.client_id,
    redirect_uri: "https://gemini.google.com/oauth/callback",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz123",
    scope: "mcp",
  }).toString();

  // Signed-out user is redirected to /giris?next=...
  const anonAuth = await app.request(`/oauth/authorize?${authQs}`);
  assert.equal(anonAuth.status, 302);
  assert.match(anonAuth.headers.get("location") ?? "", /^\/giris\?next=/);

  // Signed-in user sees the Turkish consent page and gets a CSRF cookie
  const consentRes = await app.request(`/oauth/authorize?${authQs}`, { headers: { cookie: adaCookie } });
  assert.equal(consentRes.status, 200);
  const html = await consentRes.text();
  assert.match(html, /Gemini/);
  const csrfMatch = /name="csrf" value="([^"]+)"/.exec(html);
  assert.ok(csrfMatch);
  const csrfCookie = consentRes.headers
    .getSetCookie()
    .map((h) => h.split(";")[0])
    .find((kv) => kv.startsWith("la_oauth_csrf="))!;
  assert.ok(csrfCookie);

  // Approve consent
  const approveRes = await app.request("/oauth/authorize", {
    method: "POST",
    headers: {
      cookie: `${adaCookie}; ${csrfCookie}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      csrf: csrfMatch[1],
      client_id: reg.client_id,
      redirect_uri: "https://gemini.google.com/oauth/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "xyz123",
      scope: "mcp",
      decision: "allow",
    }).toString(),
  });
  assert.equal(approveRes.status, 302);
  const redirectBack = new URL(approveRes.headers.get("location")!);
  assert.equal(redirectBack.origin + redirectBack.pathname, "https://gemini.google.com/oauth/callback");
  assert.equal(redirectBack.searchParams.get("state"), "xyz123");
  const code = redirectBack.searchParams.get("code")!;
  assert.ok(code);

  // Wrong PKCE verifier is rejected
  const badPkce = await app.request("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://gemini.google.com/oauth/callback",
      client_id: reg.client_id,
      code_verifier: "wrong-verifier",
    }).toString(),
  });
  assert.equal(badPkce.status, 400);

  // Valid PKCE exchange returns Bearer access_token
  const tokRes = await app.request("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://gemini.google.com/oauth/callback",
      client_id: reg.client_id,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(tokRes.status, 200);
  const tok = (await tokRes.json()) as { access_token: string; token_type: string };
  assert.equal(tok.token_type, "Bearer");
  assert.ok(tok.access_token.startsWith("la_mcp_"));

  // Replaying the same authorization code fails
  const replay = await app.request("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://gemini.google.com/oauth/callback",
      client_id: reg.client_id,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(replay.status, 400);

  // Issued OAuth token works on /mcp and appears in Settings token list
  const ov = await callTool(tok.access_token, "get_overview");
  assert.equal(ov.isError, false);
  assert.equal(ov.data.me.email, "ada@test.local");

  const tokens = (await (await api("GET", "/api/me/tokens")).json()) as { id: number; name: string }[];
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].name, "Gemini (OAuth)");

  // Revoking from Settings cuts off the OAuth MCP connection
  await api("DELETE", `/api/me/tokens/${tokens[0].id}`);
  assert.equal((await mcp({ jsonrpc: "2.0", id: 2, method: "ping" }, tok.access_token)).status, 401);
});

test("MCP read tools default to the authenticated user and support userId/allUsers", async () => {
  const { db, ada, ece, api, callTool } = setup();
  useSharedWorkspace(db);
  const { token } = (await (await api("POST", "/api/me/tokens", { name: "Gemini" })).json()) as { token: string };

  const d = "2026-12-19";
  // Create one task for Ada, one for Ece, and one shared task (in backlog, scheduled on date d).
  await callTool(token, "create_task", { title: "Ada görevi", assigneeIds: [ada.id], date: d });
  await callTool(token, "create_task", { title: "Ece görevi", assigneeIds: [ece.id], date: d });
  await callTool(token, "create_task", { title: "Ortak görev", assigneeIds: [ada.id, ece.id], date: d });
  await callTool(token, "create_calendar_event", { title: "Ece etkinliği", date: d, attendeeIds: [ece.id] });
  await callTool(token, "set_availability", { date: d, kind: "off", userId: ece.id });

  // Default get_today only returns Ada's own + shared items (excludes Ece's private task, event, availability).
  const myDay = await callTool(token, "get_today", { date: d });
  assert.equal(myDay.isError, false);
  assert.equal(myDay.data.filteredUserId, ada.id);
  assert.equal(myDay.data.items.length, 2);
  assert.equal(myDay.data.availability.length, 0);

  // Explicit userId returns Ece's items (Ece task + shared task + Ece event) and Ece's availability.
  const eceDay = await callTool(token, "get_today", { date: d, userId: ece.id });
  assert.equal(eceDay.isError, false);
  assert.equal(eceDay.data.filteredUserId, ece.id);
  assert.equal(eceDay.data.items.length, 3);
  assert.equal(eceDay.data.availability.length, 1);

  // allUsers: true returns everyone's items.
  const allDay = await callTool(token, "get_today", { date: d, allUsers: true });
  assert.equal(allDay.isError, false);
  assert.equal(allDay.data.filteredUserId, null);
  assert.equal(allDay.data.items.length, 4);

  // list_tasks defaults to Ada, supports assigneeId and allUsers.
  const myTasks = await callTool(token, "list_tasks", { scope: "backlog" });
  assert.equal(myTasks.data.length, 2);
  const eceTasks = await callTool(token, "list_tasks", { scope: "backlog", assigneeId: ece.id });
  assert.equal(eceTasks.data.length, 2);
  const allTasks = await callTool(token, "list_tasks", { scope: "backlog", allUsers: true });
  assert.equal(allTasks.data.length, 3);
});

test("MCP supports multi-workspace groupId, vision board, birthdays, habits CRUD, ordinary events, focus, and suggest", async () => {
  const { api, eceCookie, callTool } = setup();
  const { token } = (await (await api("POST", "/api/me/tokens", { name: "MultiWS" })).json()) as { token: string };

  // Create a second workspace for Ada via HTTP API
  const wsRes = await api("POST", "/api/groups", { name: "İş" });
  assert.equal(wsRes.status, 201);
  const { group: workGroup } = (await wsRes.json()) as { group: { id: number; name: string } };

  // Also create a workspace only Ece belongs to (to verify 403 isolation)
  const eceWsRes = await api("POST", "/api/groups", { name: "Ece Özel" }, eceCookie);
  assert.equal(eceWsRes.status, 201);
  const { group: eceGroup } = (await eceWsRes.json()) as { group: { id: number } };

  // list_workspaces returns Ada's workspaces
  const wsList = await callTool(token, "list_workspaces");
  assert.equal(wsList.isError, false);
  const personalGroup = (wsList.data.groups as { id: number; isPersonal: boolean }[]).find((g) => g.isPersonal)!;
  assert.ok(personalGroup);
  assert.ok(wsList.data.groups.some((g: { id: number }) => g.id === workGroup.id));

  // Forbidden groupId returns tool error
  const forbidden = await callTool(token, "get_overview", { groupId: eceGroup.id });
  assert.equal(forbidden.isError, true);
  assert.match(forbidden.text, /forbidden group/i);

  // Create task in workGroup and verify isolation via groupId
  const workTask = await callTool(token, "create_task", { title: "Q4 sunumu", groupId: workGroup.id });
  assert.equal(workTask.isError, false);
  assert.equal(workTask.data.groupId, workGroup.id);

  const workOverview = await callTool(token, "get_overview", { groupId: workGroup.id });
  assert.equal(workOverview.isError, false);
  assert.equal(workOverview.data.activeGroupId, workGroup.id);
  assert.ok(Array.isArray(workOverview.data.groups));

  // Move task to personalGroup with update_task(groupId)
  const moved = await callTool(token, "update_task", { taskId: workTask.data.id, groupId: personalGroup.id });
  assert.equal(moved.isError, false);
  assert.equal(moved.data.groupId, personalGroup.id);

  // Vision Board: create note, list, update
  const vNote = await callTool(token, "create_vision_item", {
    kind: "note",
    title: "2027 Hedefleri",
    body: "Daha fazla koşu",
    groupId: personalGroup.id,
  });
  assert.equal(vNote.isError, false);
  const vUpd = await callTool(token, "update_vision_item", {
    itemId: vNote.data.id,
    body: "Haftada 3 gün koşu",
    groupId: personalGroup.id,
  });
  assert.equal(vUpd.isError, false);
  assert.equal(vUpd.data.body, "Haftada 3 gün koşu");
  const vList = await callTool(token, "list_vision_items", { groupId: personalGroup.id });
  assert.equal(vList.isError, false);
  assert.equal(vList.data.length, 1);

  // Birthdays: create, update, list
  const bday = await callTool(token, "create_birthday", {
    name: "Deniz",
    month: 5,
    day: 14,
    year: 1995,
    groupId: personalGroup.id,
  });
  assert.equal(bday.isError, false);
  const bdayId = bday.data[0].id;
  const bdayUpd = await callTool(token, "update_birthday", { birthdayId: bdayId, note: "Pasta al" });
  assert.equal(bdayUpd.isError, false);
  const bdays = await callTool(token, "list_birthdays", { groupId: personalGroup.id });
  assert.equal(bdays.isError, false);
  assert.equal(bdays.data[0].note, "Pasta al");

  // Ordinary presets & ordinary calendar event
  const presets = await callTool(token, "list_ordinary_presets", { groupId: personalGroup.id });
  assert.equal(presets.isError, false);
  assert.ok(presets.data.length > 0);
  const ordEv = await callTool(token, "create_calendar_event", {
    title: "Yemek hazırlamak",
    date: "2026-12-20",
    ordinary: true,
    status: "done",
    groupId: personalGroup.id,
  });
  assert.equal(ordEv.isError, false);
  assert.equal(ordEv.data[0].ordinary, true);
  assert.equal(ordEv.data[0].status, "done");

  // Habits CRUD & member target
  const habit = await callTool(token, "create_habit", {
    name: "Kitap oku",
    kind: "good",
    targetPeriod: "week",
    targetCount: 5,
    targetUnit: "count",
    groupId: personalGroup.id,
  });
  assert.equal(habit.isError, false);
  const habitUpd = await callTool(token, "update_habit", { habitId: habit.data.id, color: "#10b981" });
  assert.equal(habitUpd.isError, false);
  const habitMem = await callTool(token, "set_habit_member", {
    habitId: habit.data.id,
    targetPeriod: "week",
    targetCount: 6,
    targetUnit: "count",
  });
  assert.equal(habitMem.isError, false);

  // Focus read-only tools
  const focusCur = await callTool(token, "get_focus_current");
  assert.equal(focusCur.isError, false);
  assert.equal(focusCur.data, null);
  const focusStats = await callTool(token, "get_focus_stats");
  assert.equal(focusStats.isError, false);
  const focusRange = await callTool(token, "list_focus_range", { from: "2026-12-01", to: "2026-12-20" });
  assert.equal(focusRange.isError, false);
  assert.ok(Array.isArray(focusRange.data.days));

  // Suggest metadata
  const sug = await callTool(token, "suggest_task_metadata", { title: "Q4 sunumu", groupId: personalGroup.id });
  assert.equal(sug.isError, false);
  assert.ok("source" in sug.data);

  // Weeks list and future week attachment via weekStart
  const { addDays, today, weekStart } = await import("../src/domain/time.ts");
  const plus2 = addDays(weekStart(today()), 14);
  const futureTask = await callTool(token, "create_task", {
    title: "Gelecek hafta işi",
    weekStart: plus2,
    groupId: personalGroup.id,
  });
  assert.equal(futureTask.isError, false);
  assert.ok(futureTask.data.sprintId != null);
  const weeksRes = await callTool(token, "list_weeks", { groupId: personalGroup.id });
  assert.equal(weeksRes.isError, false);
  assert.ok(weeksRes.data.some((w: { id: number; startDate: string }) => w.id === futureTask.data.sprintId && w.startDate === plus2));
});
