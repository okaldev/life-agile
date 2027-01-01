import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";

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

test("GET /api/masters isolates custom names across users and workspaces while keeping predefined seeds", async () => {
  const t = setup();
  const { call, sAlice, sBob, sCarol } = t;
  const { pBob, pCarol, sharedId } = await setupWorkspaces(t);

  // Predefined seed templates stay globally available.
  const seedGood = await call("GET", "/api/masters?kind=habit_good&q=yuruyus", undefined, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.equal(seedGood.status, 200);
  assert.equal(seedGood.data[0].name, "Yürüyüş");

  // Alice creates custom items of all 5 kinds in Shared S.
  assert.equal(
    (await call("POST", "/api/habits", { name: "Psikoterapi günlüğü", kind: "good" }, sAlice, { "x-group-id": String(sharedId) })).status,
    201,
  );
  assert.equal(
    (await call("POST", "/api/habits", { name: "Gece kumarı", kind: "bad" }, sAlice, { "x-group-id": String(sharedId) })).status,
    201,
  );
  assert.equal(
    (await call("POST", "/api/recurring", { title: "Avukat ödemesi", freq: "daily" }, sAlice, { "x-group-id": String(sharedId) })).status,
    201,
  );
  assert.equal(
    (await call("POST", "/api/categories", { name: "Gizli Boşanma", color: "#ef4444" }, sAlice, { "x-group-id": String(sharedId) })).status,
    201,
  );
  assert.equal(
    (await call("POST", "/api/ordinary-presets", { name: "İlaç saati" }, sAlice, { "x-group-id": String(sharedId) })).status,
    201,
  );

  // Carol (not in Shared S) must NOT see ANY of Alice's custom names across all 5 kinds.
  for (const [kind, q] of [
    ["habit_good", "psikoterapi"],
    ["habit_bad", "kumar"],
    ["recurring", "avukat"],
    ["category", "bosanma"],
    ["ordinary", "ilac"],
  ] as const) {
    const res = await call("GET", `/api/masters?kind=${kind}&q=${encodeURIComponent(q)}`, undefined, sCarol, {
      "x-group-id": String(pCarol),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, [], `custom ${kind} leaked to Carol for query ${q}`);
  }

  // Bob in Shared S sees Shared S's custom habit; Bob in Bob's Personal workspace does NOT.
  const bobShared = await call("GET", "/api/masters?kind=habit_good&q=psikoterapi", undefined, sBob, {
    "x-group-id": String(sharedId),
  });
  assert.equal(bobShared.status, 200);
  assert.equal(bobShared.data[0]?.name, "Psikoterapi günlüğü");

  const bobPersonal = await call("GET", "/api/masters?kind=habit_good&q=psikoterapi", undefined, sBob, {
    "x-group-id": String(pBob),
  });
  assert.equal(bobPersonal.status, 200);
  assert.deepEqual(bobPersonal.data, []);
});

test("GET /api/masters does not leak cross-user usageCount on predefined seeds", async () => {
  const t = setup();
  const { call, sAlice, sCarol } = t;
  const { pAlice, pCarol, sharedId } = await setupWorkspaces(t);

  const sigBefore = await call("GET", "/api/masters?kind=habit_bad&q=sigara", undefined, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.equal(sigBefore.status, 200);
  const countBefore = sigBefore.data[0].usageCount as number;

  assert.equal(
    (await call("POST", "/api/habits", { name: "Sigara", kind: "bad" }, sAlice, { "x-group-id": String(pAlice) })).status,
    201,
  );
  assert.equal(
    (await call("POST", "/api/habits", { name: "Sigara", kind: "bad" }, sAlice, { "x-group-id": String(sharedId) })).status,
    201,
  );

  const sigAfter = await call("GET", "/api/masters?kind=habit_bad&q=sigara", undefined, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.equal(sigAfter.status, 200);
  assert.equal(sigAfter.data[0].usageCount, countBefore);
});

test("GET /api/masters does not leak another user's spelling/capitalization or usageCount for same normalized custom name", async () => {
  const t = setup();
  const { call, sAlice, sCarol } = t;
  const { pAlice, pCarol } = await setupWorkspaces(t);

  // Alice creates "pIlAtEs" first (master_templates stores Alice's spelling for normalized "pilates").
  assert.equal(
    (await call("POST", "/api/habits", { name: "pIlAtEs", kind: "good" }, sAlice, { "x-group-id": String(pAlice) })).status,
    201,
  );
  // Carol creates "Pilates" in her own workspace.
  assert.equal(
    (await call("POST", "/api/habits", { name: "Pilates", kind: "good" }, sCarol, { "x-group-id": String(pCarol) })).status,
    201,
  );

  const carolPilates = await call("GET", "/api/masters?kind=habit_good&q=pilates", undefined, sCarol, {
    "x-group-id": String(pCarol),
  });
  assert.equal(carolPilates.status, 200);
  assert.equal(carolPilates.data.length, 1);
  assert.equal(carolPilates.data[0].name, "Pilates");
  assert.equal(carolPilates.data[0].usageCount, 1);
});
