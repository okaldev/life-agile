import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";
import { migration36 } from "../src/db/migration36.ts";

function setup(env: Record<string, string> = {}) {
  const db = openDb(":memory:");
  const cfg = loadConfig({
    DEV_LOGIN: "1",
    ALLOWED_EMAILS: "alice@test.local:Alice,bob@test.local:Bob",
    PREMIUM_EMAILS: "alice@test.local",
    ...env,
  });
  seedUsers(db, cfg);
  const app = createApp(db, cfg);
  const s1 = createSession(db, 1).id;
  const s2 = createSession(db, 2).id;
  const call = async (method: string, path: string, body?: unknown, session = s1, extraHeaders: Record<string, string> = {}) => {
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
  return { db, cfg, app, s1, s2, call };
}

test("per-user UI feature toggles and onboarding state", async () => {
  const { call } = setup();
  const boot1 = await call("GET", "/api/bootstrap");
  assert.equal(boot1.status, 200);
  assert.equal(boot1.data.uiFeatures.focus, true);
  assert.equal(boot1.data.onboarded, false);

  const upd = await call("PUT", "/api/me/ui-prefs", { features: { focus: false, ordinary: false }, onboarded: true });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.uiFeatures.focus, false);
  assert.equal(upd.data.uiFeatures.ordinary, false);
  assert.equal(upd.data.uiFeatures.habits, true);
  assert.equal(upd.data.onboarded, true);

  const boot2 = await call("GET", "/api/bootstrap");
  assert.equal(boot2.data.uiFeatures.focus, false);
  assert.equal(boot2.data.onboarded, true);
});

test("premium AI whitelist gates LLM category suggestions while vector/local suggestions stay free", async () => {
  const { call, s1, s2 } = setup({ GEMINI_API_KEY: "test-key" });
  const b1 = await call("GET", "/api/bootstrap", undefined, s1);
  const b2 = await call("GET", "/api/bootstrap", undefined, s2);
  assert.equal(b1.data.isPremium, true);
  assert.equal(b2.data.isPremium, false);
  assert.ok(b1.data.envAccess.premiumEmails.includes("alice@test.local"));
  assert.equal(b2.data.envAccess, undefined);

  // Non-premium user gets 403 on LLM category suggestions.
  const denied = await call("POST", "/api/categories/suggest", {}, s2);
  assert.equal(denied.status, 403);
});

test("multi-tenant workspaces: permanent Personal hub, max 5 workspaces, invite + directional sync, 403 cross-tenant, leave/delete", async () => {
  const { call, s1, s2 } = setup();

  // Both users auto-get their permanent Kişisel workspace.
  const g1 = await call("GET", "/api/groups", undefined, s1);
  assert.equal(g1.data.groups.length, 1);
  assert.equal(g1.data.groups[0].isPersonal, true);
  const alicePersonalId = g1.data.groups[0].id;

  // Bob cannot access Alice's personal workspace via X-Group-Id header.
  const forbidden = await call("GET", "/api/bootstrap", undefined, s2, { "x-group-id": String(alicePersonalId) });
  assert.equal(forbidden.status, 403);

  // Alice can create up to 4 additional workspaces (total 5); the 6th is rejected (409).
  const w1 = await call("POST", "/api/groups", { name: "Bizim Ev" }, s1);
  assert.equal(w1.status, 201);
  const sharedId = w1.data.group.id;
  assert.equal((await call("POST", "/api/groups", { name: "İş" }, s1)).status, 201);
  assert.equal((await call("POST", "/api/groups", { name: "Proje B" }, s1)).status, 201);
  assert.equal((await call("POST", "/api/groups", { name: "Proje C" }, s1)).status, 201);
  const sixth = await call("POST", "/api/groups", { name: "Altıncı" }, s1);
  assert.equal(sixth.status, 409);

  // Alice generates a workspace invite; Bob previews and joins with selective sync flags.
  const inv = await call("POST", `/api/groups/${sharedId}/invites`, {}, s1);
  assert.equal(inv.status, 201);
  const preview = await call("GET", `/api/groups/invite/${inv.data.token}`, undefined, s2);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.groupName, "Bizim Ev");

  const joined = await call(
    "POST",
    "/api/groups/join",
    { token: inv.data.token, sync: { tasks: false, habits: true, recurring: false, ordinary: false, birthdays: true } },
    s2,
  );
  assert.equal(joined.status, 201);
  assert.deepEqual(joined.data.group.sync, { tasks: false, habits: true, recurring: false, ordinary: false, birthdays: true });

  // Bob updates sync flags later (default source = Bob's Personal workspace).
  const synced = await call("PATCH", `/api/groups/${sharedId}/sync`, { sync: { tasks: true } }, s2);
  assert.equal(synced.status, 200);
  assert.equal(synced.data.group.sync.tasks, true);

  // Bob cannot leave his Personal workspace, but can leave the shared workspace.
  const bobGroups = await call("GET", "/api/groups", undefined, s2);
  const bobPersonal = bobGroups.data.groups.find((g: any) => g.isPersonal).id;
  assert.equal((await call("DELETE", `/api/groups/${bobPersonal}/leave`, undefined, s2)).status, 400);
  const left = await call("DELETE", `/api/groups/${sharedId}/leave`, undefined, s2);
  assert.equal(left.status, 200);
  assert.equal(left.data.activeGroupId, bobPersonal);
});

test("master templates: Turkish-folded seed search and workspace-scoped custom habits", async () => {
  const { call, s1, s2 } = setup();
  const seeded = await call("GET", "/api/masters?kind=habit_good&q=yuruyus", undefined, s1);
  assert.equal(seeded.status, 200);
  assert.equal(seeded.data[0].name, "Yürüyüş");

  // Alice creates a custom habit in her personal workspace; Alice sees it, unrelated Bob does not.
  const h = await call("POST", "/api/habits", { name: "Çizim yapma", kind: "good" }, s1);
  assert.equal(h.status, 201);
  const foundOwn = await call("GET", "/api/masters?kind=habit_good&q=cizim", undefined, s1);
  assert.equal(foundOwn.status, 200);
  assert.equal(foundOwn.data[0].name, "Çizim yapma");
  const foundOther = await call("GET", "/api/masters?kind=habit_good&q=cizim", undefined, s2);
  assert.equal(foundOther.status, 200);
  assert.deepEqual(foundOther.data, []);
});

test("group data isolation across bootstrap, calendar items, and metrics", async () => {
  const { call, s1, s2 } = setup();
  const g0 = await call("GET", "/api/groups", undefined, s1);
  const privId = g0.data.groups[0].id;
  const created = await call("POST", "/api/groups", { name: "Ortak" }, s1);
  const sharedId = created.data.group.id;
  const inv = await call("POST", `/api/groups/${sharedId}/invites`, {}, s1);
  await call("POST", "/api/groups/join", { token: inv.data.token }, s2);

  // Create a task for Alice and a task ONLY for Bob inside the shared group, plus an event for Alice.
  const tAlice = await call(
    "POST",
    "/api/tasks",
    { title: "Ortak görev (Alice)", date: "2026-05-04", startTime: "10:00", endTime: "11:00", assigneeIds: [1] },
    s1,
    { "x-group-id": String(sharedId) },
  );
  assert.equal(tAlice.status, 201);
  const tBob = await call(
    "POST",
    "/api/tasks",
    { title: "Ortak görev (Bob)", date: "2026-05-04", startTime: "12:00", endTime: "13:00", assigneeIds: [2] },
    s2,
    { "x-group-id": String(sharedId) },
  );
  assert.equal(tBob.status, 201);
  const ev = await call(
    "POST",
    "/api/calendar-events",
    { title: "Ortak etkinlik", date: "2026-05-04", startTime: "14:00", endTime: "15:00", attendeeIds: [1] },
    s1,
    { "x-group-id": String(sharedId) },
  );
  assert.equal(ev.status, 201);
  const sp = await call("POST", "/api/planning/start", {}, s1, { "x-group-id": String(sharedId) });
  assert.equal(sp.status, 200);
  await call("POST", "/api/planning/finish", {}, s1, { "x-group-id": String(sharedId) });

  // Shared group sees both tasks, the event, and active sprint.
  const sharedBoot = await call("GET", "/api/bootstrap", undefined, s1, { "x-group-id": String(sharedId) });
  assert.ok(sharedBoot.data.tasks.some((x: any) => x.title === "Ortak görev (Alice)"));
  assert.ok(sharedBoot.data.tasks.some((x: any) => x.title === "Ortak görev (Bob)"));
  assert.ok(sharedBoot.data.activeSprint !== null);
  const sharedItems = await call("GET", "/api/items?from=2026-05-01&to=2026-05-10", undefined, s1, { "x-group-id": String(sharedId) });
  assert.equal(sharedItems.data.length, 3);
  const sharedMetrics = await call("GET", "/api/metrics", undefined, s1, { "x-group-id": String(sharedId) });
  assert.equal(sharedMetrics.data.sprints.length, 2); // auto-started current week (closed) + planned/finished next week (active)

  // Alice's Kişisel workspace includes shared items assigned to Alice (tagged with sharedId)
  // and excludes items assigned only to Bob, while keeping private sprints/metrics independent.
  const privBoot = await call("GET", "/api/bootstrap", undefined, s1, { "x-group-id": String(privId) });
  assert.equal(privBoot.data.tasks.length, 1);
  assert.equal(privBoot.data.tasks[0].title, "Ortak görev (Alice)");
  assert.equal(privBoot.data.tasks[0].groupId, sharedId);
  assert.ok(privBoot.data.activeSprint !== null, "Personal workspace should auto-start its own current week");
  assert.notEqual(privBoot.data.activeSprint.id, sharedBoot.data.activeSprint.id);
  assert.ok(privBoot.data.users.some((u: any) => u.id === 2), "partner should be in Personal bootstrap users for shared items");
  const privItems = await call("GET", "/api/items?from=2026-05-01&to=2026-05-10", undefined, s1, { "x-group-id": String(privId) });
  assert.equal(privItems.data.length, 2); // Alice's shared task part + Alice's shared event
  const privMetrics = await call("GET", "/api/metrics", undefined, s1, { "x-group-id": String(privId) });
  assert.equal(privMetrics.data.sprints.length, 1);
  assert.equal(privMetrics.data.sprints[0].sprint.id, privBoot.data.activeSprint.id);

  // Recurring rules: Kişisel hub includes Alice's shared rule and excludes Bob-only rules.
  await call("POST", "/api/recurring", { title: "Alice Mesai", freq: "daily", assigneeIds: [1] }, s1, { "x-group-id": String(sharedId) });
  await call("POST", "/api/recurring", { title: "Bob Mesai", freq: "daily", assigneeIds: [2] }, s2, { "x-group-id": String(sharedId) });
  const privBoot2 = await call("GET", "/api/bootstrap", undefined, s1, { "x-group-id": String(privId) });
  assert.deepEqual(
    privBoot2.data.recurringRules.map((r: any) => r.title),
    ["Alice Mesai"],
    "Personal hub should exclude partner-only recurring rules",
  );
  assert.ok(!privBoot2.data.tasks.some((t: any) => t.title === "Bob Mesai"), "Personal hub should exclude Bob's recurring task occurrences");
  // Also verify Bob's recurring task blocks do NOT appear in Alice's Personal calendar items.
  const sFrom = sharedBoot.data.activeSprint.startDate;
  const sTo = sharedBoot.data.activeSprint.endDate;
  const privItems2 = await call("GET", `/api/items?from=${sFrom}&to=${sTo}`, undefined, s1, { "x-group-id": String(privId) });
  const bobTaskIds = new Set(
    (await call("GET", "/api/bootstrap", undefined, s2, { "x-group-id": String(sharedId) })).data.tasks
      .filter((t: any) => t.title === "Bob Mesai")
      .map((t: any) => t.id),
  );
  assert.ok(bobTaskIds.size > 0, "Bob Mesai occurrences should exist in shared group");
  assert.ok(
    !privItems2.data.some((it: any) => it.type === "part" && bobTaskIds.has(it.taskId)),
    "Personal calendar items must exclude Bob's recurring task blocks",
  );
});

test("silent master linking prevents duplicate categories, habits, and presets", async () => {
  const { call, s1 } = setup();
  const c1 = await call("POST", "/api/categories", { name: "Finans", color: "#8b5cf6" }, s1);
  assert.equal(c1.status, 201);
  const c2 = await call("POST", "/api/categories", { name: "  finans  ", color: "#f59e0b" }, s1);
  assert.equal(c2.status, 201);
  const finansRows = c2.data.filter((c: any) => c.name.toLowerCase() === "finans");
  assert.equal(finansRows.length, 1);

  // PATCH /categories/:id stays scoped to active group (no cross-group leak).
  const patched = await call("PATCH", `/api/categories/${finansRows[0].id}`, { color: "#10b981" }, s1);
  assert.equal(patched.status, 200);
  assert.equal(patched.data.filter((c: any) => c.name.toLowerCase() === "finans").length, 1);

  // Duplicate habit names in the same group link to the same habit via master_id.
  const h1 = await call("POST", "/api/habits", { name: "Kitap okuma", kind: "good" }, s1);
  const h2 = await call("POST", "/api/habits", { name: "kitap okuma", kind: "good" }, s1);
  assert.equal(h1.data.id, h2.data.id);

  // Duplicate ordinary presets link to the same preset via master_id.
  const p1 = await call("POST", "/api/ordinary-presets", { name: "Kahve molası" }, s1);
  const p2 = await call("POST", "/api/ordinary-presets", { name: "kahve molasi" }, s1);
  assert.equal(p1.data.id, p2.data.id);
});

test("directional cross-workspace sync matrix: selective visibility, user privacy, and no transitivity", async () => {
  const { call, s1, s2 } = setup();
  const personalId = (await call("GET", "/api/groups", undefined, s1)).data.groups[0].id;
  const wsA = (await call("POST", "/api/groups", { name: "Workspace A" }, s1)).data.group.id;
  const wsB = (await call("POST", "/api/groups", { name: "Workspace B" }, s1)).data.group.id;
  const wsC = (await call("POST", "/api/groups", { name: "Workspace C" }, s1)).data.group.id;

  // Bob joins Workspace A and Workspace B.
  const invA = (await call("POST", `/api/groups/${wsA}/invites`, {}, s1)).data.token;
  await call("POST", "/api/groups/join", { token: invA }, s2);
  const invB = (await call("POST", `/api/groups/${wsB}/invites`, {}, s1)).data.token;
  await call("POST", "/api/groups/join", { token: invB }, s2);

  // Tasks: 1 in Personal (Alice), 1 in A (Alice), 1 in A (Bob only), 1 in C (Alice).
  await call("POST", "/api/tasks", { title: "Personal task", assigneeIds: [1] }, s1, { "x-group-id": String(personalId) });
  await call("POST", "/api/tasks", { title: "A task (Alice)", assigneeIds: [1] }, s1, { "x-group-id": String(wsA) });
  await call("POST", "/api/tasks", { title: "A task (Bob)", assigneeIds: [2] }, s2, { "x-group-id": String(wsA) });
  await call("POST", "/api/tasks", { title: "C task (Alice)", assigneeIds: [1] }, s1, { "x-group-id": String(wsC) });

  // Alice enables Personal -> A and A -> B (tasks only). C has no incoming sync.
  assert.equal((await call("PATCH", `/api/groups/${wsA}/sync`, { sourceGroupId: personalId, sync: { tasks: true } }, s1)).status, 200);
  assert.equal((await call("PATCH", `/api/groups/${wsB}/sync`, { sourceGroupId: wsA, sync: { tasks: true } }, s1)).status, 200);

  // Workspace B sees Alice's task from A, does NOT see Bob's task from A (privacy), and does NOT see Personal task (no transitivity).
  const bootB = await call("GET", "/api/bootstrap", undefined, s2, { "x-group-id": String(wsB) });
  const titlesB = bootB.data.tasks.map((t: any) => t.title);
  assert.ok(titlesB.includes("A task (Alice)"));
  assert.ok(!titlesB.includes("A task (Bob)"));
  assert.ok(!titlesB.includes("Personal task"));

  // Workspace C sees only its own task.
  const bootC = await call("GET", "/api/bootstrap", undefined, s1, { "x-group-id": String(wsC) });
  assert.deepEqual(bootC.data.tasks.map((t: any) => t.title), ["C task (Alice)"]);

  // Personal hub sees all of Alice's tasks across Personal, A, and C (and excludes Bob's task in A).
  const bootPersonal = await call("GET", "/api/bootstrap", undefined, s1, { "x-group-id": String(personalId) });
  const titlesP = bootPersonal.data.tasks.map((t: any) => t.title);
  assert.ok(titlesP.includes("Personal task"));
  assert.ok(titlesP.includes("A task (Alice)"));
  assert.ok(titlesP.includes("C task (Alice)"));
  assert.ok(!titlesP.includes("A task (Bob)"));
});

test("migration36 moves legacy is_work items into a dedicated İş workspace", async () => {
  const { db, call, s1 } = setup();
  const personalId = (await call("GET", "/api/groups", undefined, s1)).data.groups[0].id;
  await call("POST", "/api/planning/start", {}, s1, { "x-group-id": String(personalId) });
  const fin = await call("POST", "/api/planning/finish", {}, s1, { "x-group-id": String(personalId) });
  const activeSprintId = fin.data.id;

  const customCat = await call("POST", "/api/categories", { name: "Müşteri Özel", color: "#ec4899" }, s1, {
    "x-group-id": String(personalId),
  });
  const customCatId = customCat.data.find((c: any) => c.name === "Müşteri Özel").id;

  const epic = await call("POST", "/api/epics", { title: "Müşteri Projesi" }, s1, { "x-group-id": String(personalId) });
  const workTask = await call(
    "POST",
    "/api/tasks",
    { title: "API Raporu", sprintId: activeSprintId, epicId: epic.data.id, categoryId: customCatId },
    s1,
    { "x-group-id": String(personalId) },
  );
  const normalTask = await call("POST", "/api/tasks", { title: "Market" }, s1, { "x-group-id": String(personalId) });

  // Simulate legacy is_work = 1 rows from v34.
  db.prepare("UPDATE epics SET is_work = 1 WHERE id = ?").run(epic.data.id);
  db.prepare("UPDATE tasks SET is_work = 1 WHERE id = ?").run(workTask.data.id);

  migration36(db);

  const groups = (await call("GET", "/api/groups", undefined, s1)).data.groups;
  const workWs = groups.find((g: any) => g.name === "İş" && !g.isPersonal);
  assert.ok(workWs, "İş workspace should be created");

  const movedTask = db.prepare("SELECT group_id, sprint_id, category_id FROM tasks WHERE id = ?").get(workTask.data.id) as {
    group_id: number;
    sprint_id: number;
    category_id: number | null;
  };
  assert.equal(movedTask.group_id, workWs.id);
  assert.notEqual(movedTask.sprint_id, activeSprintId);
  assert.ok(movedTask.category_id != null, "custom category should be preserved in İş workspace");
  const movedCat = db.prepare("SELECT name, group_id FROM categories WHERE id = ?").get(movedTask.category_id) as {
    name: string;
    group_id: number;
  };
  assert.equal(movedCat.name, "Müşteri Özel");
  assert.equal(movedCat.group_id, workWs.id);

  const stayedTask = db.prepare("SELECT group_id FROM tasks WHERE id = ?").get(normalTask.data.id) as { group_id: number };
  assert.equal(stayedTask.group_id, personalId);

  const movedEpic = db.prepare("SELECT group_id FROM epics WHERE id = ?").get(epic.data.id) as { group_id: number };
  assert.equal(movedEpic.group_id, workWs.id);
});
