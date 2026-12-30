import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";

// 1x1 transparent PNG
const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function setup() {
  const db = openDb(":memory:");
  const cfg = loadConfig({ DEV_LOGIN: "1", ALLOWED_EMAILS: "a@test.local:Alice,b@test.local:Bob" });
  seedUsers(db, cfg);
  const app = createApp(db, cfg);
  const s1 = createSession(db, 1).id;
  const s2 = createSession(db, 2).id;
  const call = async (method: string, path: string, body?: unknown, session = s1) => {
    const res = await app.request(path, {
      method,
      headers: {
        cookie: `la_session=${session}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const ct = res.headers.get("content-type") ?? "";
    const data = ct.includes("application/json") ? await res.json().catch(() => null) : await res.arrayBuffer();
    return { status: res.status, data };
  };
  return { db, call, s1, s2 };
}

test("vision board: note, photo, and epic CRUD with epic linking and cleanup", async () => {
  const { db, call } = setup();

  // Create an epic to link on the canvas.
  const ep = await call("POST", "/api/epics", { title: "Yeni Ev", color: "#10b981" });
  assert.equal(ep.status, 201);
  const epicId = ep.data.id;

  // Create a note linked to the epic.
  const note = await call("POST", "/api/vision/items", {
    kind: "note",
    x: 100,
    y: 50,
    title: "Balkon bahçesi",
    body: "Fesleğen ve domates",
    color: "emerald",
    epicId,
  });
  assert.equal(note.status, 201);
  assert.equal(note.data.kind, "note");
  assert.equal(note.data.epicId, epicId);

  // Move and resize the note.
  const moved = await call("PATCH", `/api/vision/items/${note.data.id}`, { x: 220, y: 140, w: 300, h: 200 });
  assert.equal(moved.status, 200);
  assert.equal(moved.data.x, 220);
  assert.equal(moved.data.w, 300);

  // Upload a valid photo and place it on the canvas.
  const img = await call("POST", "/api/vision/images", { dataUrl: TINY_PNG, width: 1, height: 1 });
  assert.equal(img.status, 201);
  const fetched = await call("GET", img.data.url);
  assert.equal(fetched.status, 200);

  const photo = await call("POST", "/api/vision/items", { kind: "image", imageId: img.data.id, title: "İlham", epicId });
  assert.equal(photo.status, 201);
  assert.equal(photo.data.imageUrl, img.data.url);

  // Place the epic card itself.
  const epCard = await call("POST", "/api/vision/items", { kind: "epic", epicId, x: 500, y: 100 });
  assert.equal(epCard.status, 201);

  const list = await call("GET", "/api/vision");
  assert.equal(list.status, 200);
  assert.equal(list.data.length, 3);

  // Deleting the photo card cleans up its unreferenced image blob.
  const del = await call("DELETE", `/api/vision/items/${photo.data.id}`);
  assert.equal(del.status, 200);
  const leftBlob = db.prepare("SELECT id FROM vision_images WHERE id = ?").get(img.data.id);
  assert.equal(leftBlob, undefined);
});

test("vision board: image validation and cross-tenant isolation", async () => {
  const { call, s1, s2 } = setup();

  // Reject invalid MIME.
  const badMime = await call("POST", "/api/vision/images", { dataUrl: "data:text/plain;base64,SGVsbG8=" }, s1);
  assert.equal(badMime.status, 400);

  // Reject > 1.5 MB.
  const huge = "data:image/png;base64," + Buffer.alloc(1_600_000).toString("base64");
  const tooBig = await call("POST", "/api/vision/images", { dataUrl: huge }, s1);
  assert.equal(tooBig.status, 400);

  // Alice's image and item are not accessible to Bob (separate private groups).
  const img = await call("POST", "/api/vision/images", { dataUrl: TINY_PNG }, s1);
  assert.equal(img.status, 201);
  const note = await call("POST", "/api/vision/items", { kind: "note", title: "Alice özel" }, s1);
  assert.equal(note.status, 201);

  assert.equal((await call("GET", img.data.url, undefined, s2)).status, 404);
  assert.equal((await call("PATCH", `/api/vision/items/${note.data.id}`, { title: "hack" }, s2)).status, 404);
  const bobList = await call("GET", "/api/vision", undefined, s2);
  assert.equal(bobList.data.length, 0);
});
