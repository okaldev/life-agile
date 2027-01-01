// Regression tests: suggestions and masters must follow the visibility of the active view
// (Personal hub and sync targets), while keeping Carol and forged groupId requests isolated.
import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";
import { activeEmbedModel, normalize, taskText, textHash, toBlob } from "../src/domain/embeddings.ts";
import { resetQuota } from "../src/domain/quota.ts";

function setup(env: Record<string, string> = {}) {
  const db = openDb(":memory:");
  const cfg = loadConfig({
    DEV_LOGIN: "1",
    PUBLIC_URL: "https://agile.test",
    ALLOWED_EMAILS: "alice@test.local:Alice,bob@test.local:Bob,carol@test.local:Carol",
    PREMIUM_EMAILS: "alice@test.local,carol@test.local",
    ...env,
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
    const json = (await res.json()) as { result: { content: { text: string }[]; isError: boolean } };
    return { isError: json.result.isError, text: json.result.content[0].text };
  };
  const personalOf = async (session: string) =>
    ((await call("GET", "/api/groups", undefined, session)).data.groups as { id: number; isPersonal: boolean }[]).find(
      (g) => g.isPersonal,
    )!.id;
  const workspace = async (name: string, owner: string, joiner?: string) => {
    const res = await call("POST", "/api/groups", { name }, owner);
    assert.equal(res.status, 201);
    const gid = res.data.group.id as number;
    if (joiner) {
      const inv = await call("POST", `/api/groups/${gid}/invites`, {}, owner);
      assert.equal((await call("POST", "/api/groups/join", { token: inv.data.token }, joiner)).status, 201);
    }
    return gid;
  };
  const catId = (data: any, name: string) => data.find((c: any) => c.name === name).id as number;

  return {
    db,
    cfg,
    call,
    mcpCall,
    personalOf,
    workspace,
    catId,
    sAlice: sessions.get(1)!,
    sBob: sessions.get(2)!,
    sCarol: sessions.get(3)!,
  };
}

/** Seeds S records of every master/suggestion kind, owned by Alice (or Bob when `userId` is 2). */
async function seedS(t: ReturnType<typeof setup>, S: number, userId = 1) {
  const owner = userId === 1 ? t.sAlice : t.sBob;
  const hdr = { "x-group-id": String(S) };
  const sCat = await t.call("POST", "/api/categories", { name: "Astronomi", color: "#6366f1" }, owner, hdr);
  const cat = t.catId(sCat.data, "Astronomi");
  await t.call(
    "POST",
    "/api/tasks",
    { title: "Teleskop kalibrasyonu", categoryId: cat, sp: 3, assigneeIds: [userId] },
    owner,
    hdr,
  );
  await t.call("POST", "/api/habits", { name: "Psikoterapi günlüğü", kind: "good", memberIds: [userId] }, owner, hdr);
  await t.call("POST", "/api/habits", { name: "Gece kumarı", kind: "bad", memberIds: [userId] }, owner, hdr);
  await t.call("POST", "/api/recurring", { title: "Avukat ödemesi", freq: "daily", assigneeIds: [userId] }, owner, hdr);
  await t.call("POST", "/api/ordinary-presets", { name: "İlaç saati" }, owner, hdr);
  return cat;
}

test("Personal hub suggestions and masters include S records of the requesting user only; Carol isolated", async () => {
  const t = setup();
  const { call, sAlice, sBob, sCarol } = t;
  const pAlice = await t.personalOf(sAlice);
  const pBob = await t.personalOf(sBob);
  const pCarol = await t.personalOf(sCarol);
  const S = await t.workspace("AliceBob Shared", sAlice, sBob);

  const sCat = await seedS(t, S);
  await call("POST", "/api/categories", { name: "Astronomi", color: "#6366f1" }, sAlice, {
    "x-group-id": String(pAlice),
  });
  const pCat = t.catId((await call("GET", "/api/categories", undefined, sAlice, { "x-group-id": String(pAlice) })).data, "Astronomi");
  await call("POST", "/api/tasks", { title: "Bob özel görev", sp: 5, assigneeIds: [2] }, sBob, {
    "x-group-id": String(S),
  });

  // The bootstrap Personal hub really lists Alice's S task and S master sources.
  const boot = await call("GET", "/api/bootstrap", undefined, sAlice, { "x-group-id": String(pAlice) });
  assert.ok(boot.data.tasks.some((x: any) => x.title === "Teleskop kalibrasyonu"));
  assert.ok(boot.data.habits.some((x: any) => x.name === "Psikoterapi günlüğü"));
  assert.ok(boot.data.recurringRules.some((x: any) => x.title === "Avukat ödemesi"));

  // Suggestion in the Personal hub maps the foreign S category to the equivalent active category.
  const sug = await call("POST", "/api/suggest", { title: "Teleskop kalibrasyonu yap" }, sAlice, {
    "x-group-id": String(pAlice),
  });
  assert.equal(sug.status, 200);
  assert.equal(sug.data.categoryId, pCat);
  assert.notEqual(sug.data.categoryId, sCat);
  assert.equal(sug.data.sp, 3);
  assert.ok(sug.data.basedOn.includes("Teleskop kalibrasyonu"));
  // The returned category id is valid for task creation in the active workspace.
  const created = await call("POST", "/api/tasks", { title: "Teleskop yeni", categoryId: sug.data.categoryId }, sAlice, {
    "x-group-id": String(pAlice),
  });
  assert.equal(created.status, 201);

  // All visible master kinds come back in the Personal hub.
  for (const [kind, q, name] of [
    ["habit_good", "psikoterapi", "Psikoterapi günlüğü"],
    ["habit_bad", "kumar", "Gece kumarı"],
    ["recurring", "avukat", "Avukat ödemesi"],
    ["ordinary", "İlaç", "İlaç saati"],
  ] as const) {
    const m = await call("GET", `/api/masters?kind=${kind}&q=${encodeURIComponent(q)}`, undefined, sAlice, {
      "x-group-id": String(pAlice),
    });
    assert.equal(m.status, 200);
    assert.equal(m.data[0]?.name, name, `${kind} master missing in Personal hub`);
  }

  // Bob in his Personal hub sees his assigned S task, not Alice's S task or habit.
  const bobSug = await call("POST", "/api/suggest", { title: "Bob özel görev kontrolü" }, sBob, {
    "x-group-id": String(pBob),
  });
  assert.equal(bobSug.data.sp, 5);
  assert.ok(bobSug.data.basedOn.includes("Bob özel görev"));
  const bobOwn = await call("POST", "/api/suggest", { title: "Teleskop kalibrasyonu yap" }, sBob, {
    "x-group-id": String(pBob),
  });
  assert.deepEqual(bobOwn.data.basedOn, []);
  const bobMasters = await call("GET", "/api/masters?kind=habit_good&q=psikoterapi", undefined, sBob, {
    "x-group-id": String(pBob),
  });
  assert.deepEqual(bobMasters.data, []);

  // Carol sees nothing from S, and forged groupId requests still return 403.
  const carolSug = await call("POST", "/api/suggest", { title: "Teleskop kalibrasyonu yap" }, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.deepEqual(carolSug.data.basedOn, []);
  assert.equal(carolSug.data.sp, null);
  for (const [kind, q] of [["habit_good", "psikoterapi"], ["recurring", "avukat"], ["ordinary", "İlaç"]] as const) {
    const m = await call("GET", `/api/masters?kind=${kind}&q=${encodeURIComponent(q)}`, undefined, sCarol, {
      "x-group-id": String(pCarol),
    });
    assert.deepEqual(m.data, [], `${kind} leaked to Carol`);
  }
  for (const gid of [S, pAlice, pBob]) {
    assert.equal(
      (await call("POST", "/api/suggest", { title: "Teleskop" }, sCarol, { "x-group-id": String(gid) })).status,
      403,
    );
  }
  const carolTok = (await call("POST", "/api/me/tokens", { name: "carol" }, sCarol)).data.token as string;
  const mcp = await t.mcpCall(carolTok, "suggest_task_metadata", { title: "Teleskop", groupId: S });
  assert.equal(mcp.isError, true);
  assert.match(mcp.text, /forbidden group/i);
});

test("sync target T follows S visibility across suggestions, vectors, category ideas, epics, masters, and cache", async () => {
  resetQuota();
  const t = setup({ GEMINI_API_KEY: "fake-gemini-key", PREMIUM_EMAILS: "alice@test.local,bob@test.local,carol@test.local" });
  const { db, cfg, call, sAlice, sBob, sCarol } = t;
  const pBob = await t.personalOf(sBob);
  const pCarol = await t.personalOf(sCarol);
  const S = await t.workspace("Shared S", sAlice, sBob);
  const T = await t.workspace("Target T", sAlice, sBob);

  const sCat = await seedS(t, S);
  await call("POST", "/api/categories", { name: "Astronomi", color: "#6366f1" }, sAlice, {
    "x-group-id": String(T),
  });
  const tCat = t.catId((await call("GET", "/api/categories", undefined, sAlice, { "x-group-id": String(T) })).data, "Astronomi");
  await call("POST", "/api/tasks", { title: "Astronomi teleskop kalibrasyonu", sp: 3, assigneeIds: [1] }, sAlice, {
    "x-group-id": String(S),
  });
  const sEpic = (await call("POST", "/api/epics", { title: "Astronomi İşleri" }, sAlice, { "x-group-id": String(S) })).data.id as number;
  db.prepare("UPDATE tasks SET epic_id = ? WHERE group_id = ? AND title = 'Astronomi teleskop kalibrasyonu'").run(sEpic, S);
  const tEpic = (await call("POST", "/api/epics", { title: "Astronomi İşleri" }, sAlice, { "x-group-id": String(T) })).data.id as number;
  assert.equal(
    (
      await call(
        "PATCH",
        `/api/groups/${T}/sync`,
        { sourceGroupId: S, sync: { tasks: true, habits: true, recurring: true, ordinary: true } },
        sAlice,
      )
    ).status,
    200,
  );

  const hT = { "x-group-id": String(T) };
  const local = await call("POST", "/api/suggest", { title: "Teleskop kalibrasyonu yap" }, sAlice, hT);
  assert.equal(local.data.categoryId, tCat);
  assert.notEqual(local.data.categoryId, sCat);
  assert.equal(local.data.sp, 3);
  assert.ok(local.data.basedOn.includes("Teleskop kalibrasyonu"));
  assert.equal(local.data.epicId, tEpic, "visible S task should contribute to active-workspace epic matching");
  assert.equal(
    (await call("POST", "/api/tasks", { title: "Teleskop yeni", categoryId: local.data.categoryId, epicId: local.data.epicId }, sAlice, hT)).status,
    201,
  );

  // Bob syncs his own Personal tasks into T, to test cache isolation between users in the same T.
  await call("POST", "/api/tasks", { title: "Kuş gözlemi", sp: 5 }, sBob, { "x-group-id": String(pBob) });
  assert.equal(
    (await call("PATCH", `/api/groups/${T}/sync`, { sourceGroupId: pBob, sync: { tasks: true } }, sBob)).status,
    200,
  );

  const model = activeEmbedModel(cfg)!;
  const sTaskId = (
    db.prepare("SELECT id FROM tasks WHERE title = 'Teleskop kalibrasyonu'").get() as { id: number }
  ).id;
  db.prepare(
    "INSERT INTO task_embeddings (task_id, model, text_hash, vector, updated_at) VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
  ).run(sTaskId, model, textHash(taskText("Teleskop kalibrasyonu", "")), toBlob(normalize([1, 0, 0, 0])));

  const origFetch = globalThis.fetch;
  const prompts: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("batchEmbedContents")) {
      return new Response(JSON.stringify({ embeddings: [{ values: [0.7, 0.7, 0, 0] }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("generateContent")) {
      const body = String(init?.body ?? "");
      prompts.push(body);
      const answer = body.includes('"ARRAY"')
        ? [{ name: "Gözlem", reason: "Teleskop işleri", taskTitles: ["Teleskop kalibrasyonu", "Teleskop mercek temizliği"] }]
        : { category: "Ev", newCategory: null, sp: "2" };
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(url, init);
  }) as typeof fetch;

  try {
    const aliceAi = await call("POST", "/api/suggest", { title: "Ortak öneri testi" }, sAlice, hT);
    assert.equal(aliceAi.status, 200);
    assert.equal(aliceAi.data.categoryId, t.catId((await call("GET", "/api/categories", undefined, sAlice, hT)).data, "Ev"));
    assert.ok(prompts.at(-1)!.includes("Teleskop kalibrasyonu"), "AI prompt must include the visible S task");

    // Bob in the same T must NOT reuse Alice's cache entry (userId and visibility set are in the key).
    const bobAi = await call("POST", "/api/suggest", { title: "Ortak öneri testi" }, sBob, hT);
    assert.equal(bobAi.status, 200);
    assert.equal(bobAi.data.categoryId, t.catId((await call("GET", "/api/categories", undefined, sBob, hT)).data, "Ev"));
    assert.equal(prompts.length, 2, "Bob's request should not hit Alice's cached answer");

    // Category ideas use visible tasks and map their category to T.
    for (const title of ["Teleskop mercek temizliği", "Teleskop tripod ayarı", "Gözlem defteri notu"]) {
      await call("POST", "/api/tasks", { title, categoryId: sCat, sp: 3, assigneeIds: [1] }, sAlice, {
        "x-group-id": String(S),
      });
    }
    const ideaRes = await call("POST", "/api/categories/suggest", {}, sAlice, hT);
    assert.equal(ideaRes.status, 200);
    const teles = ideaRes.data.flatMap((x: any) => x.tasks).find((x: any) => x.title === "Teleskop kalibrasyonu");
    assert.ok(teles, "visible S task missing from category ideas");
    assert.equal(teles.categoryId, tCat);
    assert.notEqual(teles.categoryId, sCat);

    // Bob's own synced task from P_Bob is visible to him in T.
    await call("POST", "/api/categories/suggest", {}, sBob, hT);
    assert.ok(prompts.at(-1)!.includes("Kuş gözlemi"), "Bob's synced task missing from category ideas prompt");
  } finally {
    globalThis.fetch = origFetch;
    resetQuota();
  }

  // All five master kinds follow T's visibility.
  for (const [kind, q, name] of [
    ["habit_good", "psikoterapi", "Psikoterapi günlüğü"],
    ["habit_bad", "kumar", "Gece kumarı"],
    ["recurring", "avukat", "Avukat ödemesi"],
    ["ordinary", "İlaç", "İlaç saati"],
    ["category", "astronomi", "Astronomi"],
  ] as const) {
    const m = await call("GET", `/api/masters?kind=${kind}&q=${encodeURIComponent(q)}`, undefined, sAlice, hT);
    assert.equal(m.status, 200);
    assert.equal(m.data[0]?.name, name, `${kind} master missing in sync target T`);
  }

  // Carol sees nothing in her hub and cannot forge groupId S or T.
  const carolSug = await call("POST", "/api/suggest", { title: "Teleskop kalibrasyonu yap" }, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.deepEqual(carolSug.data.basedOn, []);
  for (const gid of [S, T]) {
    assert.equal((await call("POST", "/api/suggest", { title: "Teleskop" }, sCarol, { "x-group-id": String(gid) })).status, 403);
  }
  const carolTok = (await call("POST", "/api/me/tokens", { name: "carol" }, sCarol)).data.token as string;
  const mcp = await t.mcpCall(carolTok, "suggest_task_metadata", { title: "Teleskop", groupId: T });
  assert.equal(mcp.isError, true);
  assert.match(mcp.text, /forbidden group/i);
});

test("sync target T does not suggest S data to Carol when she belongs only to T; forged masters requests are 403", async () => {
  const t = setup();
  const { call, sAlice, sBob, sCarol } = t;
  const pCarol = await t.personalOf(sCarol);
  const S = await t.workspace("Shared S", sAlice, sBob);
  const T = await t.workspace("Target T", sAlice, sCarol);
  await seedS(t, S);
  assert.equal(
    (await call("PATCH", "/api/groups/" + T + "/sync", { sourceGroupId: S, sync: { tasks: true, habits: true, recurring: true, ordinary: true } }, sAlice)).status,
    200,
  );
  const hT = { "x-group-id": String(T) };

  const alice = await call("POST", "/api/suggest", { title: "Teleskop kalibrasyonu yap" }, sAlice, hT);
  assert.ok(alice.data.basedOn.includes("Teleskop kalibrasyonu"));

  const carol = await call("POST", "/api/suggest", { title: "Teleskop kalibrasyonu yap" }, sCarol, hT);
  assert.equal(carol.status, 200);
  assert.deepEqual(carol.data.basedOn, []);
  assert.equal(carol.data.sp, null);

  for (const [kind, q] of [["habit_good", "psikoterapi"], ["habit_bad", "kumar"], ["recurring", "avukat"], ["ordinary", "İlaç"], ["category", "astronomi"]] as const) {
    const path = "/api/masters?kind=" + kind + "&q=" + encodeURIComponent(q);
    const m = await call("GET", path, undefined, sCarol, hT);
    assert.equal(m.status, 200);
    assert.deepEqual(m.data, [], kind + " leaked to Carol in T");
    for (const gid of [S, 999999]) {
      assert.equal((await call("GET", path, undefined, sCarol, { "x-group-id": String(gid) })).status, 403);
      assert.equal((await call("GET", path + "&groupId=" + gid, undefined, sCarol)).status, 403);
    }
  }
  for (const path of ["/api/suggest", "/api/categories/suggest"]) {
    assert.equal((await call("POST", path, { title: "Teleskop" }, sCarol, { "x-group-id": String(S) })).status, 403);
  }
  // Carol remains able to use her own Personal hub.
  assert.equal((await call("GET", "/api/masters?kind=habit_good&q=psikoterapi", undefined, sCarol, { "x-group-id": String(pCarol) })).data.length, 0);
});

test("history ignores cancelled tasks and epic suggestions follow linked epics", async () => {
  const t = setup();
  const { db, call, sAlice, sBob } = t;
  const S = await t.workspace("Shared S", sAlice, sBob);
  const pAlice = await t.personalOf(sAlice);
  const hP = { "x-group-id": String(pAlice) };
  const hS = { "x-group-id": String(S) };

  await call("POST", "/api/tasks", { title: "İptal edilen teleskop", sp: 5, assigneeIds: [1] }, sAlice, hS);
  db.prepare("UPDATE tasks SET cancelled_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE title = 'İptal edilen teleskop'").run();
  const cancelled = await call("POST", "/api/suggest", { title: "İptal edilen teleskop" }, sAlice, hP);
  assert.deepEqual(cancelled.data.basedOn, []);
  assert.equal(cancelled.data.sp, null);

  const epic = (await call("POST", "/api/epics", { title: "Astronomi İşleri" }, sAlice, hS)).data.id as number;
  await call("POST", "/api/tasks", { title: "Mercek temizliği", epicId: epic, assigneeIds: [1] }, sAlice, hS);
  await call("POST", "/api/tasks", { title: "Astronomi bahçe düzenleme", assigneeIds: [1] }, sAlice, hS);
  const linked = await call("POST", "/api/suggest", { title: "Mercek temizliği" }, sAlice, hS);
  assert.equal(linked.data.epicId, epic);
  const unlinked = await call("POST", "/api/suggest", { title: "Bahçe düzenleme" }, sAlice, hS);
  assert.equal(unlinked.data.epicId ?? null, null);
});
