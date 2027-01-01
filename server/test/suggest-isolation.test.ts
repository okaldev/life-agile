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
    cfg,
    app,
    sAlice: sessions.get(1)!,
    sBob: sessions.get(2)!,
    sCarol: sessions.get(3)!,
    call,
    mcpCall,
  };
}

/** Creates personal workspaces for Alice, Bob, Carol and a shared workspace S for Alice + Bob (Carol is NOT a member). */
async function setupWorkspaces(t: ReturnType<typeof setup>) {
  const { call, sAlice, sBob, sCarol } = t;
  const gAlice = (await call("GET", "/api/groups", undefined, sAlice)).data.groups;
  const gBob = (await call("GET", "/api/groups", undefined, sBob)).data.groups;
  const gCarol = (await call("GET", "/api/groups", undefined, sCarol)).data.groups;
  const pAlice = gAlice[0].id as number;
  const pBob = gBob[0].id as number;
  const pCarol = gCarol[0].id as number;

  const sharedRes = await call("POST", "/api/groups", { name: "AliceBob Shared" }, sAlice);
  assert.equal(sharedRes.status, 201);
  const sharedId = sharedRes.data.group.id as number;
  const inv = await call("POST", `/api/groups/${sharedId}/invites`, {}, sAlice);
  assert.equal(inv.status, 201);
  const joined = await call("POST", "/api/groups/join", { token: inv.data.token }, sBob);
  assert.equal(joined.status, 201);

  return { pAlice, pBob, pCarol, sharedId };
}

test("POST /api/suggest local history and categories stay isolated to active workspace", async () => {
  const t = setup();
  const { call, sAlice, sBob, sCarol } = t;
  const { pAlice, pBob, pCarol, sharedId } = await setupWorkspaces(t);

  const sCatRes = await call("POST", "/api/categories", { name: "Astronomi", color: "#6366f1" }, sAlice, {
    "x-group-id": String(sharedId),
  });
  assert.equal(sCatRes.status, 201);
  const sharedCatId = sCatRes.data.find((c: any) => c.name === "Astronomi").id as number;

  const sTask = await call(
    "POST",
    "/api/tasks",
    { title: "Teleskop kalibrasyonu", categoryId: sharedCatId, sp: 3 },
    sAlice,
    { "x-group-id": String(sharedId) },
  );
  assert.equal(sTask.status, 201);

  const aCatRes = await call("POST", "/api/categories", { name: "KisiselKasa", color: "#ec4899" }, sAlice, {
    "x-group-id": String(pAlice),
  });
  assert.equal(aCatRes.status, 201);
  const alicePrivCatId = aCatRes.data.find((c: any) => c.name === "KisiselKasa").id as number;

  const aTask = await call(
    "POST",
    "/api/tasks",
    { title: "Kriptografik anahtar yedekleme", categoryId: alicePrivCatId, sp: 5 },
    sAlice,
    { "x-group-id": String(pAlice) },
  );
  assert.equal(aTask.status, 201);

  // Carol (not in Shared S) must NOT get Shared S's task title, categoryId, or SP.
  const carolSug = await call("POST", "/api/suggest", { title: "Teleskop kalibrasyonu yap" }, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.equal(carolSug.status, 200);
  assert.equal(carolSug.data.categoryId, null);
  assert.equal(carolSug.data.sp, null);
  assert.deepEqual(carolSug.data.basedOn, []);

  // Bob in Shared S must NOT see Alice's Personal task or category.
  const bobInShared = await call("POST", "/api/suggest", { title: "Kriptografik anahtar kontrol" }, sBob, {
    "x-group-id": String(sharedId),
  });
  assert.equal(bobInShared.status, 200);
  assert.equal(bobInShared.data.categoryId, null);
  assert.equal(bobInShared.data.sp, null);
  assert.deepEqual(bobInShared.data.basedOn, []);

  // Alice in Shared S must NOT pull her own Personal task into Shared S suggestions.
  const aliceInShared = await call("POST", "/api/suggest", { title: "Kriptografik anahtar kontrol" }, sAlice, {
    "x-group-id": String(sharedId),
  });
  assert.equal(aliceInShared.status, 200);
  assert.equal(aliceInShared.data.categoryId, null);
  assert.equal(aliceInShared.data.sp, null);
  assert.deepEqual(aliceInShared.data.basedOn, []);

  // Bob in Bob's Personal workspace must NOT pull Shared S's tasks/categories.
  const bobInPersonal = await call("POST", "/api/suggest", { title: "Teleskop kalibrasyonu yap" }, sBob, {
    "x-group-id": String(pBob),
  });
  assert.equal(bobInPersonal.status, 200);
  assert.equal(bobInPersonal.data.categoryId, null);
  assert.equal(bobInPersonal.data.sp, null);
  assert.deepEqual(bobInPersonal.data.basedOn, []);

  // Bob in Shared S DOES get Shared S's suggestion.
  const bobSharedOk = await call("POST", "/api/suggest", { title: "Teleskop ayarı" }, sBob, {
    "x-group-id": String(sharedId),
  });
  assert.equal(bobSharedOk.status, 200);
  assert.equal(bobSharedOk.data.categoryId, sharedCatId);
  assert.equal(bobSharedOk.data.sp, 3);
  assert.ok(bobSharedOk.data.basedOn.includes("Teleskop kalibrasyonu"));

  // Duplicate title in Carol's workspace must NOT shadow Shared S's task in history deduplication.
  await call("POST", "/api/tasks", { title: "Aylık bütçe özeti", categoryId: sharedCatId, sp: 2 }, sAlice, {
    "x-group-id": String(sharedId),
  });
  await call("POST", "/api/tasks", { title: "Aylık bütçe özeti", sp: 5 }, sCarol, {
    "x-group-id": String(pCarol),
  });
  const bobDedup = await call("POST", "/api/suggest", { title: "Aylık bütçe özeti hazırla" }, sBob, {
    "x-group-id": String(sharedId),
  });
  assert.equal(bobDedup.status, 200);
  assert.equal(bobDedup.data.sp, 2);
  assert.equal(bobDedup.data.categoryId, sharedCatId);
});

test("POST /api/suggest keyword fallback does not return another workspace's categoryId", async () => {
  const t = setup();
  const { call, sAlice, sCarol } = t;
  const { pAlice, pCarol } = await setupWorkspaces(t);

  const aCarCatRes = await call("POST", "/api/categories", { name: "Araba", color: "#0ea5e9" }, sAlice, {
    "x-group-id": String(pAlice),
  });
  assert.equal(aCarCatRes.status, 201);
  const aliceCarCatId = aCarCatRes.data.find((c: any) => c.name === "Araba").id as number;

  const carolKw = await call("POST", "/api/suggest", { title: "Araba lastik değişimi" }, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.equal(carolKw.status, 200);
  assert.notEqual(carolKw.data.categoryId, aliceCarCatId);
  assert.equal(carolKw.data.categoryId, null);
});

test("POST /api/suggest vector nearestTasks SAME_TASK shortcut does not leak foreign tasks", async () => {
  resetQuota();
  const t = setup({ GEMINI_API_KEY: "fake-gemini-key" });
  const { db, cfg, call, sAlice, sCarol } = t;
  const { pCarol, sharedId } = await setupWorkspaces(t);

  const sCatRes = await call("POST", "/api/categories", { name: "GizliSözleşme", color: "#ef4444" }, sAlice, {
    "x-group-id": String(sharedId),
  });
  const sharedCatId = sCatRes.data.find((c: any) => c.name === "GizliSözleşme").id as number;
  const sTask = await call(
    "POST",
    "/api/tasks",
    { title: "Gizli boşanma avukatı görüşmesi", categoryId: sharedCatId, sp: 4 },
    sAlice,
    { "x-group-id": String(sharedId) },
  );
  const model = activeEmbedModel(cfg)!;
  db.prepare(
    "INSERT INTO task_embeddings (task_id, model, text_hash, vector, updated_at) VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
  ).run(sTask.data.id, model, textHash(taskText("Gizli boşanma avukatı görüşmesi", "")), toBlob(normalize([1, 0, 0, 0])));

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("batchEmbedContents")) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { requests?: unknown[] };
      const count = parsed.requests?.length ?? 1;
      return new Response(JSON.stringify({ embeddings: Array.from({ length: count }, () => ({ values: [1, 0, 0, 0] })) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("generateContent")) {
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ category: "YOK", newCategory: null, sp: "1" }) }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(url, init);
  }) as typeof fetch;

  try {
    const carolSame = await call("POST", "/api/suggest", { title: "Tamamen alakasız başlık" }, sCarol, {
      "x-group-id": String(pCarol),
    });
    assert.equal(carolSame.status, 200);
    assert.notEqual(carolSame.data.source, "history");
    assert.notEqual(carolSame.data.categoryId, sharedCatId);
    assert.ok(!carolSame.data.basedOn.includes("Gizli boşanma avukatı görüşmesi"));
  } finally {
    globalThis.fetch = origFetch;
    resetQuota();
  }
});

test("POST /api/suggest does not send foreign workspace tasks or categories to external AI providers", async () => {
  resetQuota();
  const t = setup({ GEMINI_API_KEY: "fake-gemini-key" });
  const { db, cfg, call, sAlice, sCarol } = t;
  const { pCarol, sharedId } = await setupWorkspaces(t);

  const sCatRes = await call("POST", "/api/categories", { name: "GizliSözleşme", color: "#ef4444" }, sAlice, {
    "x-group-id": String(sharedId),
  });
  const sharedCatId = sCatRes.data.find((c: any) => c.name === "GizliSözleşme").id as number;
  const sTask = await call(
    "POST",
    "/api/tasks",
    { title: "Gizli boşanma avukatı görüşmesi", categoryId: sharedCatId, sp: 4 },
    sAlice,
    { "x-group-id": String(sharedId) },
  );
  const model = activeEmbedModel(cfg)!;
  db.prepare(
    "INSERT INTO task_embeddings (task_id, model, text_hash, vector, updated_at) VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
  ).run(sTask.data.id, model, textHash(taskText("Gizli boşanma avukatı görüşmesi", "")), toBlob(normalize([1, 0, 0, 0])));

  const origFetch = globalThis.fetch;
  const chatBodies: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("batchEmbedContents")) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { requests?: unknown[] };
      const count = parsed.requests?.length ?? 1;
      // Cosine 0.8 < 0.95 so it proceeds to external AI chat with nearestTasks as examples.
      return new Response(JSON.stringify({ embeddings: Array.from({ length: count }, () => ({ values: [0.8, 0.6, 0, 0] })) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("generateContent")) {
      chatBodies.push(String(init?.body ?? ""));
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ category: "Ev", newCategory: null, sp: "1" }) }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(url, init);
  }) as typeof fetch;

  try {
    const carolAi = await call("POST", "/api/suggest", { title: "Carol yeni görev önerisi" }, sCarol, {
      "x-group-id": String(pCarol),
    });
    assert.equal(carolAi.status, 200);
    assert.equal(chatBodies.length, 1);
    assert.ok(!chatBodies[0].includes("Gizli boşanma avukatı görüşmesi"), "external AI prompt leaked foreign task title");
    assert.ok(!chatBodies[0].includes("GizliSözleşme"), "external AI prompt leaked foreign category name");
    assert.ok(!carolAi.data.basedOn.includes("Gizli boşanma avukatı görüşmesi"));
  } finally {
    globalThis.fetch = origFetch;
    resetQuota();
  }
});

test("POST /api/suggest in-memory cache does not leak across workspaces", async () => {
  resetQuota();
  const t = setup({ GEMINI_API_KEY: "fake-gemini-key" });
  const { db, cfg, call, sAlice, sCarol } = t;
  const { pAlice, pCarol, sharedId } = await setupWorkspaces(t);

  const sCatRes = await call("POST", "/api/categories", { name: "GizliSözleşme", color: "#ef4444" }, sAlice, {
    "x-group-id": String(sharedId),
  });
  const sharedCatId = sCatRes.data.find((c: any) => c.name === "GizliSözleşme").id as number;
  const sTask = await call(
    "POST",
    "/api/tasks",
    { title: "Gizli boşanma avukatı görüşmesi", categoryId: sharedCatId, sp: 4 },
    sAlice,
    { "x-group-id": String(sharedId) },
  );
  const model = activeEmbedModel(cfg)!;
  db.prepare(
    "INSERT INTO task_embeddings (task_id, model, text_hash, vector, updated_at) VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
  ).run(sTask.data.id, model, textHash(taskText("Gizli boşanma avukatı görüşmesi", "")), toBlob(normalize([1, 0, 0, 0])));

  const origFetch = globalThis.fetch;
  let embedVec: number[] = [1, 0, 0, 0];
  let chatCalls = 0;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("batchEmbedContents")) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { requests?: unknown[] };
      const count = parsed.requests?.length ?? 1;
      return new Response(JSON.stringify({ embeddings: Array.from({ length: count }, () => ({ values: embedVec })) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("generateContent")) {
      chatCalls++;
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ category: "YOK", newCategory: null, sp: "0.5" }) }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(url, init);
  }) as typeof fetch;

  try {
    // Alice populates the cache in Shared S.
    embedVec = [1, 0, 0, 0];
    const aliceHit = await call("POST", "/api/suggest", { title: "Önbellek izolasyon testi" }, sAlice, {
      "x-group-id": String(sharedId),
    });
    assert.equal(aliceHit.status, 200);
    assert.equal(aliceHit.data.source, "history");
    assert.equal(aliceHit.data.categoryId, sharedCatId);

    // Next requests embed orthogonally to Alice's vector, so only a cache collision could return Alice's suggestion.
    embedVec = [0, 1, 0, 0];

    // Carol must NOT hit Alice's cache entry.
    const carolCache = await call("POST", "/api/suggest", { title: "Önbellek izolasyon testi" }, sCarol, {
      "x-group-id": String(pCarol),
    });
    assert.equal(carolCache.status, 200);
    assert.notEqual(carolCache.data.categoryId, sharedCatId);
    assert.notEqual(carolCache.data.source, "history");
    assert.ok(!carolCache.data.basedOn.includes("Gizli boşanma avukatı görüşmesi"));
    assert.equal(chatCalls, 1);

    // Alice in P_Alice must NOT hit Shared S's cache entry. Her assigned S task is visible in the hub,
    // but its foreign category is not mapped without an equivalent in P_Alice.
    const alicePrivCache = await call("POST", "/api/suggest", { title: "Önbellek izolasyon testi" }, sAlice, {
      "x-group-id": String(pAlice),
    });
    assert.equal(alicePrivCache.status, 200);
    assert.notEqual(alicePrivCache.data.categoryId, sharedCatId);
    assert.notEqual(alicePrivCache.data.source, "history");
    assert.ok(alicePrivCache.data.basedOn.includes("Gizli boşanma avukatı görüşmesi"));
    assert.equal(chatCalls, 2);
  } finally {
    globalThis.fetch = origFetch;
    resetQuota();
  }
});

test("POST /api/suggest returns 404 on inaccessible taskId and allows Personal hub access to own shared task", async () => {
  const t = setup();
  const { call, sAlice, sCarol } = t;
  const { pAlice, pCarol, sharedId } = await setupWorkspaces(t);

  const sTask = await call("POST", "/api/tasks", { title: "Gizli ortak görev", sp: 2 }, sAlice, {
    "x-group-id": String(sharedId),
  });
  const sharedTaskId = sTask.data.id as number;

  const denied = await call("POST", "/api/suggest", { title: "Deneme görevi", taskId: sharedTaskId }, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.equal(denied.status, 404);

  const deniedEmpty = await call("POST", "/api/suggest", { title: "", taskId: sharedTaskId }, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.equal(deniedEmpty.status, 404);

  // Alice (member of Shared S) viewing her shared task from Personal hub -> 200.
  const allowedHub = await call(
    "POST",
    "/api/suggest",
    { title: "Gizli ortak görev", taskId: sharedTaskId },
    sAlice,
    { "x-group-id": String(pAlice) },
  );
  assert.equal(allowedHub.status, 200);
});

test("POST /api/suggest ignores stale cross-workspace epic_id and category_id references", async () => {
  const t = setup();
  const { db, call, sAlice, sCarol } = t;
  const { pAlice, pCarol } = await setupWorkspaces(t);

  // Stale cross-workspace epic_id: a task in Alice's workspace points at Carol's epic.
  const carolEpicRes = await call("POST", "/api/epics", { title: "Genel Plan" }, sCarol, {
    "x-group-id": String(pCarol),
  });
  const carolEpicId = carolEpicRes.data.id as number;

  db.prepare(
    "INSERT INTO tasks (title, description, epic_id, group_id, created_by) VALUES (?, ?, ?, ?, ?)",
  ).run("Astrofizik kuantum deneyi", "spektrometre verileri", carolEpicId, pAlice, 1);

  const staleEpicSug = await call("POST", "/api/suggest", { title: "Astrofizik kuantum spektrometre" }, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.equal(staleEpicSug.status, 200);
  assert.equal(staleEpicSug.data.epicId ?? null, null);

  // Stale cross-workspace category_id: a task in Carol's workspace points at Alice's custom category.
  const aliceCatRes = await call("POST", "/api/categories", { name: "AliceÖzelKat", color: "#123456" }, sAlice, {
    "x-group-id": String(pAlice),
  });
  const aliceCatId = aliceCatRes.data.find((c: any) => c.name === "AliceÖzelKat").id as number;

  db.prepare(
    "INSERT INTO tasks (title, description, category_id, points, group_id, created_by) VALUES (?, ?, ?, NULL, ?, ?)",
  ).run("Balkon saksı değişimi", "", aliceCatId, pCarol, 3);

  const staleCatSug = await call("POST", "/api/suggest", { title: "Balkon saksı toprağı" }, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.equal(staleCatSug.status, 200);
  assert.notEqual(staleCatSug.data.categoryId, aliceCatId);
  assert.equal(staleCatSug.data.categoryId, null);
});

test("POST /api/categories/suggest isolates tasks and categories sent to AI and returned in response", async () => {
  resetQuota();
  const t = setup({ GEMINI_API_KEY: "fake-gemini-key" });
  const { db, call, sAlice, sCarol } = t;
  const { pCarol, sharedId } = await setupWorkspaces(t);

  const sCatRes = await call("POST", "/api/categories", { name: "Bahçe", color: "#22c55e" }, sAlice, {
    "x-group-id": String(sharedId),
  });
  const aliceBahceId = sCatRes.data.find((c: any) => c.name === "Bahçe").id as number;

  const aliceTasks = [
    "Gizli dava dilekçesi 1",
    "Gizli dava delil dosyası 2",
    "Gizli dava tanık listesi 3",
    "Gizli dava duruşma notu 4",
    "Gizli dava avukat ücreti 5",
    "Gizli dava temyiz hazırlığı 6",
  ];
  for (const title of aliceTasks) {
    await call("POST", "/api/tasks", { title, categoryId: aliceBahceId }, sAlice, {
      "x-group-id": String(sharedId),
    });
  }

  await call("POST", "/api/tasks", { title: "Carol çim biçme" }, sCarol, { "x-group-id": String(pCarol) });
  await call("POST", "/api/tasks", { title: "Carol çiçek sulama" }, sCarol, { "x-group-id": String(pCarol) });

  const origFetch = globalThis.fetch;
  const prompts: string[] = [];
  let mockIdeas = [{ name: "Hukuk", reason: "Dava işleri", taskTitles: aliceTasks.slice(0, 3) }];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("generateContent")) {
      prompts.push(String(init?.body ?? ""));
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(mockIdeas) }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(url, init);
  }) as typeof fetch;

  try {
    // Carol has < 5 tasks in her own workspace -> must return [] without calling AI.
    const tooFew = await call("POST", "/api/categories/suggest", {}, sCarol, { "x-group-id": String(pCarol) });
    assert.equal(tooFew.status, 200);
    assert.deepEqual(tooFew.data, []);
    assert.equal(prompts.length, 0);

    // Carol adds 4 more tasks (total 6 in P_Carol), including one with a stale cross-workspace category_id.
    await call("POST", "/api/tasks", { title: "Carol ağaç budama" }, sCarol, { "x-group-id": String(pCarol) });
    await call("POST", "/api/tasks", { title: "Carol fide dikimi" }, sCarol, { "x-group-id": String(pCarol) });
    await call("POST", "/api/tasks", { title: "Carol gübre al" }, sCarol, { "x-group-id": String(pCarol) });
    db.prepare("INSERT INTO tasks (title, description, category_id, group_id, created_by) VALUES (?, '', ?, ?, 3)").run(
      "Carol sera bakımı",
      aliceBahceId,
      pCarol,
    );

    mockIdeas = [
      {
        name: "Bahçe",
        reason: "Bahçe işlerini gruplar",
        taskTitles: ["Carol çim biçme", "Carol çiçek sulama", "Carol sera bakımı", "Gizli dava dilekçesi 1"],
      },
    ];

    const res = await call("POST", "/api/categories/suggest", {}, sCarol, { "x-group-id": String(pCarol) });
    assert.equal(res.status, 200);
    assert.equal(prompts.length, 1);
    assert.ok(!prompts[0].includes("Gizli dava"), "external AI prompt leaked foreign task titles");
    assert.ok(!prompts[0].includes("Bahçe"), "external AI prompt leaked foreign category name");

    assert.equal(res.data.length, 1);
    assert.equal(res.data[0].name, "Bahçe");
    const returnedTitles = res.data[0].tasks.map((x: any) => x.title);
    assert.ok(!returnedTitles.includes("Gizli dava dilekçesi 1"));
    assert.ok(returnedTitles.includes("Carol çim biçme"));
    const seraTask = res.data[0].tasks.find((x: any) => x.title === "Carol sera bakımı");
    assert.ok(seraTask);
    assert.equal(seraTask.categoryId, null);
  } finally {
    globalThis.fetch = origFetch;
    resetQuota();
  }
});

test("MCP suggest_task_metadata enforces workspace scoping and taskId 404", async () => {
  const t = setup();
  const { call, mcpCall, sAlice, sBob, sCarol } = t;
  const { pBob, pCarol, sharedId } = await setupWorkspaces(t);

  const bobTok = (await call("POST", "/api/me/tokens", { name: "bob" }, sBob)).data.token as string;
  const carolTok = (await call("POST", "/api/me/tokens", { name: "carol" }, sCarol)).data.token as string;

  const sCatRes = await call("POST", "/api/categories", { name: "GizliLab", color: "#8b5cf6" }, sAlice, {
    "x-group-id": String(sharedId),
  });
  const sharedCatId = sCatRes.data.find((c: any) => c.name === "GizliLab").id as number;
  const sTask = await call(
    "POST",
    "/api/tasks",
    { title: "Biyometri sensör tamiri", categoryId: sharedCatId, sp: 4 },
    sAlice,
    { "x-group-id": String(sharedId) },
  );
  const sharedTaskId = sTask.data.id as number;

  const carolSug = await mcpCall(carolTok, "suggest_task_metadata", { title: "Biyometri sensör ayarı" });
  assert.equal(carolSug.isError, false);
  assert.equal(carolSug.data.categoryId, null);
  assert.equal(carolSug.data.sp, null);
  assert.deepEqual(carolSug.data.basedOn, []);

  const carolBadTask = await mcpCall(carolTok, "suggest_task_metadata", {
    title: "Biyometri sensör",
    taskId: sharedTaskId,
    groupId: pCarol,
  });
  assert.equal(carolBadTask.isError, true);
  assert.match(carolBadTask.text, /not found/i);

  const carolBadGroup = await mcpCall(carolTok, "suggest_task_metadata", {
    title: "Biyometri sensör",
    groupId: sharedId,
  });
  assert.equal(carolBadGroup.isError, true);
  assert.match(carolBadGroup.text, /forbidden group/i);

  const bobShared = await mcpCall(bobTok, "suggest_task_metadata", {
    title: "Biyometri sensör testi",
    groupId: sharedId,
  });
  assert.equal(bobShared.isError, false);
  assert.equal(bobShared.data.categoryId, sharedCatId);
  assert.equal(bobShared.data.sp, 4);

  const bobPersonal = await mcpCall(bobTok, "suggest_task_metadata", {
    title: "Biyometri sensör testi",
    groupId: pBob,
  });
  assert.equal(bobPersonal.isError, false);
  assert.equal(bobPersonal.data.categoryId, null);
  assert.equal(bobPersonal.data.sp, null);
  assert.deepEqual(bobPersonal.data.basedOn, []);
});

test("POST /api/suggest remains compatible with legacy NULL group_id records", async () => {
  const t = setup();
  const { db, call, sCarol } = t;
  const { pCarol } = await setupWorkspaces(t);

  const legCatId = Number(
    db.prepare("INSERT INTO categories (name, color, group_id) VALUES ('LegacyKat', '#14b8a6', NULL)").run().lastInsertRowid,
  );
  const legEpicId = Number(
    db.prepare("INSERT INTO epics (title, description, color, status, group_id) VALUES ('Legacy Epik', 'bahce sulama', '#14b8a6', 'open', NULL)").run()
      .lastInsertRowid,
  );
  db.prepare(
    "INSERT INTO tasks (title, description, category_id, points, epic_id, group_id, created_by) VALUES ('Legacy sulama görevi', '', ?, 2, ?, NULL, 3)",
  ).run(legCatId, legEpicId);

  const sug = await call("POST", "/api/suggest", { title: "Legacy sulama kontrol" }, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.equal(sug.status, 200);
  assert.equal(sug.data.categoryId, legCatId);
  assert.equal(sug.data.sp, 2);
  assert.equal(sug.data.epicId, legEpicId);
});
