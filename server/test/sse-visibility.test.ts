import assert from "node:assert/strict";
import test from "node:test";
import type { ServerEvent } from "../../shared/types.ts";
import { createApp } from "../src/app.ts";
import { createSession, seedUsers } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";
import { today } from "../src/domain/time.ts";
import { ensureCurrentWeek } from "../src/domain/sprint.ts";
import { tick } from "../src/jobs/scheduler.ts";
import { addClient } from "../src/realtime/hub.ts";

interface ActivityRow {
  id: number;
  action: string;
  entity: string;
  entity_id: number | null;
  group_id: number | null;
  summary: string;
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

/**
 * Topology used across tests:
 * - Users: Alice, Bob, Carol, Dave (each with their own personal hub P_Alice, P_Bob, P_Carol, P_Dave)
 * - Group S: Alice + Bob (the record's workspace)
 * - Group B: Alice + Carol (Alice's active workspace while mutating records in S; Carol is non-member of S)
 * - Group T: Bob + Dave (sync target workspace; Bob enables directional sync S -> T for tasks, habits, recurring)
 */
async function setup() {
  const db = openDb(":memory:");
  const cfg = loadConfig({
    DEV_LOGIN: "1",
    PUBLIC_URL: "https://agile.test",
    ALLOWED_EMAILS: "alice@test.local:Alice,bob@test.local:Bob,carol@test.local:Carol,dave@test.local:Dave",
  });
  seedUsers(db, cfg);
  const app = createApp(db, cfg);

  const getUser = (email: string) =>
    db.prepare("SELECT id, name FROM users WHERE email = ?").get(email) as { id: number; name: string };
  const alice = getUser("alice@test.local");
  const bob = getUser("bob@test.local");
  const carol = getUser("carol@test.local");
  const dave = getUser("dave@test.local");

  const sAlice = createSession(db, alice.id).id;
  const sBob = createSession(db, bob.id).id;
  const sCarol = createSession(db, carol.id).id;
  const sDave = createSession(db, dave.id).id;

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

  // Trigger personal hub creation for all 4 users.
  const personalOf = async (session: string): Promise<number> => {
    const res = await call("GET", "/api/groups", undefined, session);
    assert.equal(res.status, 200);
    return (res.data.groups as { id: number; isPersonal: boolean }[]).find((g) => g.isPersonal)!.id;
  };
  const pAlice = await personalOf(sAlice);
  const pBob = await personalOf(sBob);
  const pCarol = await personalOf(sCarol);
  const pDave = await personalOf(sDave);

  // S: Alice + Bob
  const groupS = (await call("POST", "/api/groups", { name: "Group S" }, sAlice)).data.group.id as number;
  const invS = (await call("POST", `/api/groups/${groupS}/invites`, {}, sAlice)).data.token as string;
  assert.equal((await call("POST", "/api/groups/join", { token: invS }, sBob)).status, 201);

  // B: Alice + Carol
  const groupB = (await call("POST", "/api/groups", { name: "Group B" }, sAlice)).data.group.id as number;
  const invB = (await call("POST", `/api/groups/${groupB}/invites`, {}, sAlice)).data.token as string;
  assert.equal((await call("POST", "/api/groups/join", { token: invB }, sCarol)).status, 201);

  // T: Bob + Dave, with Bob syncing S -> T (tasks, habits, recurring)
  const groupT = (await call("POST", "/api/groups", { name: "Group T" }, sBob)).data.group.id as number;
  const invT = (await call("POST", `/api/groups/${groupT}/invites`, {}, sBob)).data.token as string;
  assert.equal((await call("POST", "/api/groups/join", { token: invT }, sDave)).status, 201);
  assert.equal(
    (
      await call(
        "PATCH",
        `/api/groups/${groupT}/sync`,
        { sourceGroupId: groupS, sync: { tasks: true, habits: true, recurring: true } },
        sBob,
      )
    ).status,
    200,
  );

  // Alice's active workspace is B.
  assert.equal((await call("POST", `/api/groups/${groupB}/switch`, undefined, sAlice)).status, 200);

  const latestActivity = (entity: string, entityId?: number): ActivityRow | undefined =>
    entityId !== undefined
      ? (db
          .prepare("SELECT id, action, entity, entity_id, group_id, summary FROM activity WHERE entity = ? AND entity_id = ? ORDER BY id DESC LIMIT 1")
          .get(entity, entityId) as ActivityRow | undefined)
      : (db
          .prepare("SELECT id, action, entity, entity_id, group_id, summary FROM activity WHERE entity = ? ORDER BY id DESC LIMIT 1")
          .get(entity) as ActivityRow | undefined);

  const bobInS = captureEvents(bob.id, groupS);
  const carolInB = captureEvents(carol.id, groupB);
  const daveInT = captureEvents(dave.id, groupT);
  const bobInPersonal = captureEvents(bob.id, pBob);
  const aliceInPersonal = captureEvents(alice.id, pAlice);

  const allClients = [bobInS, carolInB, daveInT, bobInPersonal, aliceInPersonal];
  const clearAll = () => {
    for (const cl of allClients) cl.clear();
  };
  const cleanup = () => {
    for (const cl of allClients) cl.unsub();
  };

  return {
    db,
    alice,
    bob,
    carol,
    dave,
    sAlice,
    sBob,
    sCarol,
    sDave,
    pAlice,
    pBob,
    pCarol,
    pDave,
    groupS,
    groupB,
    groupT,
    call,
    latestActivity,
    bobInS,
    carolInB,
    daveInT,
    bobInPersonal,
    aliceInPersonal,
    clearAll,
    cleanup,
  };
}

test("task update, comment add/edit/delete, and task delete reach S, sync viewer T (M2), and personal hubs (M3) without leaking to B", async () => {
  const ctx = await setup();
  const { alice, bob, sAlice, groupS, groupB, call, latestActivity, bobInS, carolInB, daveInT, bobInPersonal, aliceInPersonal, clearAll, cleanup } = ctx;
  const bHdr = { "x-group-id": String(groupB) };

  try {
    // Create task in S assigned to Alice + Bob while Alice's active group is B.
    clearAll();
    const created = await call(
      "POST",
      "/api/tasks",
      { title: "Shared S task", groupId: groupS, assigneeIds: [alice.id, bob.id] },
      sAlice,
      bHdr,
    );
    assert.equal(created.status, 201);
    const taskId = created.data.id as number;
    assert.equal(carolInB.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal, aliceInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "task.upsert" && e.data?.id === taskId));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "create" && e.data?.entityId === taskId));
    }
    assert.equal(latestActivity("task", taskId)?.group_id, groupS);

    // Task update while Alice's active group is B.
    clearAll();
    const updated = await call("PATCH", `/api/tasks/${taskId}`, { status: "in_progress" }, sAlice, bHdr);
    assert.equal(updated.status, 200);
    assert.equal(carolInB.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal, aliceInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "task.upsert" && e.data?.id === taskId && e.data?.status === "in_progress"));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "status" && e.data?.entityId === taskId));
    }
    assert.equal(latestActivity("task", taskId)?.group_id, groupS);

    // Comment add while Alice's active group is B.
    clearAll();
    const addedComment = await call("POST", `/api/tasks/${taskId}/comments`, { body: "First comment" }, sAlice, bHdr);
    assert.equal(addedComment.status, 201);
    assert.equal(carolInB.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal, aliceInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "task.upsert" && e.data?.id === taskId));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "comment" && e.data?.entityId === taskId));
    }
    assert.equal(latestActivity("task", taskId)?.group_id, groupS);

    // Comment edit while Alice's active group is B.
    clearAll();
    const editedComment = await call("PATCH", `/api/comments/${addedComment.data.id}`, { body: "Edited comment" }, sAlice, bHdr);
    assert.equal(editedComment.status, 200);
    assert.equal(carolInB.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal, aliceInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "task.upsert" && e.data?.id === taskId));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "comment.edit" && e.data?.entityId === taskId));
    }
    assert.equal(latestActivity("task", taskId)?.group_id, groupS);

    // Comment delete while Alice's active group is B.
    clearAll();
    const deletedComment = await call("DELETE", `/api/comments/${addedComment.data.id}`, undefined, sAlice, bHdr);
    assert.equal(deletedComment.status, 200);
    assert.equal(carolInB.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal, aliceInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "task.upsert" && e.data?.id === taskId));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "comment.remove" && e.data?.entityId === taskId));
    }
    assert.equal(latestActivity("task", taskId)?.group_id, groupS);

    // Task delete while Alice's active group is B.
    clearAll();
    const deletedTask = await call("DELETE", `/api/tasks/${taskId}`, undefined, sAlice, bHdr);
    assert.equal(deletedTask.status, 200);
    assert.equal(carolInB.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal, aliceInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "task.delete" && e.data?.id === taskId));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "delete" && e.data?.entityId === taskId));
    }
    assert.equal(latestActivity("task", taskId)?.group_id, groupS);
  } finally {
    cleanup();
  }
});

test("assignee removal sends task.delete to the personal hub and sync workspace that lost visibility", async () => {
  const ctx = await setup();
  const { alice, bob, sAlice, groupS, groupB, call, bobInS, carolInB, daveInT, bobInPersonal, aliceInPersonal, clearAll, cleanup } = ctx;
  const bHdr = { "x-group-id": String(groupB) };

  try {
    const created = await call(
      "POST",
      "/api/tasks",
      { title: "Reassign me", groupId: groupS, assigneeIds: [alice.id, bob.id] },
      sAlice,
      bHdr,
    );
    assert.equal(created.status, 201);
    const taskId = created.data.id as number;

    // Remove Bob from assignees: Bob's personal hub and sync target T lose visibility,
    // while S and Alice's personal hub retain visibility and receive task.upsert.
    clearAll();
    const patched = await call("PATCH", `/api/tasks/${taskId}`, { assigneeIds: [alice.id] }, sAlice, bHdr);
    assert.equal(patched.status, 200);
    assert.equal(carolInB.events.length, 0);

    assert.equal(bobInPersonal.events.length, 1);
    assert.equal(bobInPersonal.events[0].type, "task.delete");
    assert.deepEqual(bobInPersonal.events[0].data, { id: taskId });

    assert.equal(daveInT.events.length, 1);
    assert.equal(daveInT.events[0].type, "task.delete");
    assert.deepEqual(daveInT.events[0].data, { id: taskId });

    assert.ok(bobInS.events.some((e) => e.type === "task.upsert" && e.data?.id === taskId));
    assert.ok(!bobInS.events.some((e) => e.type === "task.delete"));
    assert.ok(aliceInPersonal.events.some((e) => e.type === "task.upsert" && e.data?.id === taskId));
    assert.ok(!aliceInPersonal.events.some((e) => e.type === "task.delete"));

    // Subsequent update reaches only S and Alice's personal hub (not Bob's personal hub or T).
    clearAll();
    const later = await call("PATCH", `/api/tasks/${taskId}`, { title: "Alice only now" }, sAlice, bHdr);
    assert.equal(later.status, 200);
    assert.equal(carolInB.events.length, 0);
    assert.equal(bobInPersonal.events.length, 0);
    assert.equal(daveInT.events.length, 0);
    assert.ok(bobInS.events.some((e) => e.type === "task.upsert" && e.data?.title === "Alice only now"));
    assert.ok(aliceInPersonal.events.some((e) => e.type === "task.upsert" && e.data?.title === "Alice only now"));
  } finally {
    cleanup();
  }
});

test("epic create, update, and delete scope to S + member personal hubs, and epic delete routes unlinked tasks by task viewers", async () => {
  const ctx = await setup();
  const { alice, bob, sAlice, groupS, groupB, call, latestActivity, bobInS, carolInB, daveInT, bobInPersonal, aliceInPersonal, clearAll, cleanup } = ctx;
  const bHdr = { "x-group-id": String(groupB) };

  try {
    // Epic create in S while active group is B.
    clearAll();
    const created = await call("POST", "/api/epics", { title: "Epic S", groupId: groupS }, sAlice, bHdr);
    assert.equal(created.status, 201);
    const epicId = created.data.id as number;
    assert.equal(carolInB.events.length, 0);
    assert.equal(daveInT.events.length, 0); // Epics are not synced into non-personal workspaces.
    for (const cl of [bobInS, bobInPersonal, aliceInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "epic.upsert" && e.data?.id === epicId));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.entity === "epic" && e.data?.entityId === epicId));
    }
    assert.equal(latestActivity("epic", epicId)?.group_id, groupS);

    // Attach a task in S assigned to Alice + Bob (so T sees the task via sync).
    const taskRes = await call(
      "POST",
      "/api/tasks",
      { title: "Epic child task", groupId: groupS, epicId, assigneeIds: [alice.id, bob.id] },
      sAlice,
      bHdr,
    );
    assert.equal(taskRes.status, 201);
    const taskId = taskRes.data.id as number;

    // Epic update while active group is B.
    clearAll();
    const updated = await call("PATCH", `/api/epics/${epicId}`, { status: "done" }, sAlice, bHdr);
    assert.equal(updated.status, 200);
    assert.equal(carolInB.events.length, 0);
    assert.equal(daveInT.events.length, 0);
    for (const cl of [bobInS, bobInPersonal, aliceInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "epic.upsert" && e.data?.id === epicId && e.data?.status === "done"));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.entity === "epic" && e.data?.entityId === epicId));
    }
    assert.equal(latestActivity("epic", epicId)?.group_id, groupS);

    // Epic delete while active group is B: epic.delete + activity go to S and member personal hubs;
    // unlinked task.upsert ALSO reaches sync viewer Dave in T.
    clearAll();
    const deleted = await call("DELETE", `/api/epics/${epicId}`, undefined, sAlice, bHdr);
    assert.equal(deleted.status, 200);
    assert.equal(carolInB.events.length, 0);
    for (const cl of [bobInS, bobInPersonal, aliceInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "epic.delete" && e.data?.id === epicId));
      assert.ok(cl.events.some((e) => e.type === "task.upsert" && e.data?.id === taskId && e.data?.epicId === null));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "delete" && e.data?.entity === "epic"));
    }
    assert.ok(daveInT.events.some((e) => e.type === "task.upsert" && e.data?.id === taskId && e.data?.epicId === null));
    assert.ok(!daveInT.events.some((e) => e.type === "epic.delete"));
    assert.equal(latestActivity("epic", epicId)?.group_id, groupS);
  } finally {
    cleanup();
  }
});

test("calendar event create, update, attendee removal, delete, and event rules scope to S + attendee personal hubs", async () => {
  const ctx = await setup();
  const { alice, bob, sAlice, groupS, groupB, call, latestActivity, bobInS, carolInB, daveInT, bobInPersonal, aliceInPersonal, clearAll, cleanup } = ctx;
  const bHdr = { "x-group-id": String(groupB) };
  const d = today();

  try {
    // Create single event in S with Bob as sole attendee while Alice's active group is B.
    clearAll();
    const created = await call(
      "POST",
      "/api/calendar-events",
      { title: "Dentist", groupId: groupS, date: d, attendeeIds: [bob.id] },
      sAlice,
      bHdr,
    );
    assert.equal(created.status, 201);
    const eventId = created.data[0].id as number;
    assert.equal(carolInB.events.length, 0);
    assert.equal(daveInT.events.length, 0); // Events do not sync to non-personal workspaces.
    assert.equal(aliceInPersonal.events.length, 0); // Alice is not an attendee.
    for (const cl of [bobInS, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "calendarEvent.upsert" && e.data?.id === eventId));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.entity === "event" && e.data?.entityId === eventId));
    }
    assert.equal(latestActivity("event", eventId)?.group_id, groupS);

    // Update event title while Alice's active group is B.
    clearAll();
    const patched = await call("PATCH", `/api/calendar-events/${eventId}`, { title: "Dentist 2" }, sAlice, bHdr);
    assert.equal(patched.status, 200);
    assert.equal(carolInB.events.length, 0);
    assert.equal(daveInT.events.length, 0);
    assert.equal(aliceInPersonal.events.length, 0);
    for (const cl of [bobInS, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "calendarEvent.upsert" && e.data?.id === eventId && e.data?.title === "Dentist 2"));
    }

    // Change attendees from [Bob] to [Alice]: Bob's personal hub gets calendarEvent.delete, Alice's gets upsert.
    clearAll();
    const reassigned = await call("PATCH", `/api/calendar-events/${eventId}`, { attendeeIds: [alice.id] }, sAlice, bHdr);
    assert.equal(reassigned.status, 200);
    assert.equal(carolInB.events.length, 0);
    assert.equal(daveInT.events.length, 0);
    assert.equal(bobInPersonal.events.length, 1);
    assert.equal(bobInPersonal.events[0].type, "calendarEvent.delete");
    assert.deepEqual(bobInPersonal.events[0].data, { id: eventId });
    assert.ok(bobInS.events.some((e) => e.type === "calendarEvent.upsert" && e.data?.id === eventId));
    assert.ok(aliceInPersonal.events.some((e) => e.type === "calendarEvent.upsert" && e.data?.id === eventId));

    // Delete event while Alice's active group is B.
    clearAll();
    const deleted = await call("DELETE", `/api/calendar-events/${eventId}`, undefined, sAlice, bHdr);
    assert.equal(deleted.status, 200);
    assert.equal(carolInB.events.length, 0);
    assert.equal(daveInT.events.length, 0);
    assert.equal(bobInPersonal.events.length, 0);
    for (const cl of [bobInS, aliceInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "calendarEvent.delete" && e.data?.id === eventId));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "delete" && e.data?.entityId === eventId));
    }
    assert.equal(latestActivity("event", eventId)?.group_id, groupS);

    // Repeating event create, rule update, and rule delete send non-array refresh for eventRules.changed.
    clearAll();
    const series = await call(
      "POST",
      "/api/calendar-events",
      { title: "Standup", groupId: groupS, date: d, attendeeIds: [bob.id], repeat: { freq: "daily" } },
      sAlice,
      bHdr,
    );
    assert.equal(series.status, 201);
    const ruleId = series.data[0].ruleId as number;
    assert.equal(carolInB.events.length, 0);
    assert.equal(daveInT.events.length, 0);
    assert.equal(aliceInPersonal.events.length, 0);
    for (const cl of [bobInS, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "eventRules.changed" && !Array.isArray(e.data) && e.data?.refresh === true));
      assert.ok(cl.events.some((e) => e.type === "calendarEvent.upsert" && e.data?.ruleId === ruleId));
    }

    clearAll();
    const rulePatch = await call("PATCH", `/api/event-rules/${ruleId}`, { title: "Daily Standup" }, sAlice, bHdr);
    assert.equal(rulePatch.status, 200);
    assert.equal(carolInB.events.length, 0);
    assert.equal(daveInT.events.length, 0);
    for (const cl of [bobInS, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "calendarEvent.upsert" && e.data?.title === "Daily Standup"));
      assert.ok(cl.events.some((e) => e.type === "eventRules.changed" && !Array.isArray(e.data)));
    }

    clearAll();
    const ruleDel = await call("DELETE", `/api/event-rules/${ruleId}`, undefined, sAlice, bHdr);
    assert.equal(ruleDel.status, 200);
    assert.equal(carolInB.events.length, 0);
    assert.equal(daveInT.events.length, 0);
    for (const cl of [bobInS, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "calendarEvent.delete"));
      assert.ok(cl.events.some((e) => e.type === "eventRules.changed" && !Array.isArray(e.data)));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "delete" && e.data?.entity === "event"));
    }
    assert.equal(latestActivity("event")?.group_id, groupS);
  } finally {
    cleanup();
  }
});

test("habit and habit log create/delete reach S, sync viewer T (M2), and user personal hub (M3) without leaking to B or unrelated hubs", async () => {
  const ctx = await setup();
  const { bob, sAlice, groupS, groupB, call, latestActivity, bobInS, carolInB, daveInT, bobInPersonal, aliceInPersonal, clearAll, cleanup } = ctx;
  const bHdr = { "x-group-id": String(groupB) };
  const d = today();

  try {
    // Create habit in S with Bob as member while Alice's active group is B.
    clearAll();
    const habitRes = await call(
      "POST",
      "/api/habits",
      { name: "Walk", kind: "good", groupId: groupS, memberIds: [bob.id] },
      sAlice,
      bHdr,
    );
    assert.equal(habitRes.status, 201);
    const habitId = habitRes.data.id as number;
    assert.equal(carolInB.events.length, 0);
    assert.equal(aliceInPersonal.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "habit.changed" && !Array.isArray(e.data) && e.data?.refresh === true));
    }

    // Create habit log for Bob in S while Alice's active group is B.
    clearAll();
    const logRes = await call(
      "POST",
      "/api/habit-logs",
      { habitId, userId: bob.id, date: d, status: "done" },
      sAlice,
      bHdr,
    );
    assert.equal(logRes.status, 201);
    const logId = logRes.data.id as number;
    assert.equal(carolInB.events.length, 0);
    assert.equal(aliceInPersonal.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "habitLog.upsert" && e.data?.id === logId));
      assert.ok(cl.events.some((e) => e.type === "habit.changed" && !Array.isArray(e.data)));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "create" && e.data?.entityId === logId));
    }
    assert.equal(latestActivity("habitLog", logId)?.group_id, groupS);

    // Delete habit log while Alice's active group is B.
    clearAll();
    const delRes = await call("DELETE", `/api/habit-logs/${logId}`, undefined, sAlice, bHdr);
    assert.equal(delRes.status, 200);
    assert.equal(carolInB.events.length, 0);
    assert.equal(aliceInPersonal.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "habitLog.delete" && e.data?.id === logId));
      assert.ok(cl.events.some((e) => e.type === "habit.changed" && !Array.isArray(e.data)));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "delete" && e.data?.entityId === logId));
    }
    assert.equal(latestActivity("habitLog", logId)?.group_id, groupS);
  } finally {
    cleanup();
  }
});

test("recurring rule create, update, delete, and to-recurring reach S, sync viewer T (M2), and assignee personal hub (M3)", async () => {
  const ctx = await setup();
  const { bob, sAlice, groupS, groupB, call, latestActivity, bobInS, carolInB, daveInT, bobInPersonal, aliceInPersonal, clearAll, cleanup } = ctx;
  const sHdr = { "x-group-id": String(groupS) };
  const bHdr = { "x-group-id": String(groupB) };

  try {
    // Ensure group S has an active sprint so recurring rules materialize occurrences.
    assert.equal((await call("POST", "/api/planning/start", {}, sAlice, sHdr)).status, 200);
    assert.equal((await call("POST", "/api/planning/finish", {}, sAlice, sHdr)).status, 200);

    // Create recurring rule in S assigned to Bob while Alice's active group is B.
    clearAll();
    const recRes = await call(
      "POST",
      "/api/recurring",
      { title: "Morning run", freq: "daily", groupId: groupS, assigneeIds: [bob.id] },
      sAlice,
      bHdr,
    );
    assert.equal(recRes.status, 201);
    const ruleId = recRes.data.id as number;
    assert.equal(carolInB.events.length, 0);
    assert.equal(aliceInPersonal.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "recurring.changed" && !Array.isArray(e.data) && e.data?.refresh === true));
      assert.ok(cl.events.some((e) => e.type === "task.upsert" && e.data?.recurringRuleId === ruleId));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "create" && e.data?.entityId === ruleId));
    }
    assert.equal(latestActivity("recurring", ruleId)?.group_id, groupS);

    // Update recurring rule while Alice's active group is B.
    clearAll();
    const updRes = await call("PATCH", `/api/recurring/${ruleId}`, { title: "Evening run" }, sAlice, bHdr);
    assert.equal(updRes.status, 200);
    assert.equal(carolInB.events.length, 0);
    assert.equal(aliceInPersonal.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "task.upsert" && e.data?.recurringRuleId === ruleId && e.data?.title === "Evening run"));
      assert.ok(cl.events.some((e) => e.type === "recurring.changed" && !Array.isArray(e.data)));
    }

    // Delete recurring rule while Alice's active group is B: removed occurrences send task.delete to viewers computed before removal.
    clearAll();
    const delRes = await call("DELETE", `/api/recurring/${ruleId}`, undefined, sAlice, bHdr);
    assert.equal(delRes.status, 200);
    assert.equal(carolInB.events.length, 0);
    assert.equal(aliceInPersonal.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "task.delete"));
      assert.ok(cl.events.some((e) => e.type === "recurring.changed" && !Array.isArray(e.data)));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "delete" && e.data?.entityId === ruleId));
    }
    assert.equal(latestActivity("recurring", ruleId)?.group_id, groupS);

    // Convert a task in S to recurring while Alice's active group is B.
    const baseTask = (await call("POST", "/api/tasks", { title: "Water plants", groupId: groupS, assigneeIds: [bob.id] }, sAlice, bHdr)).data;
    clearAll();
    const convRes = await call("POST", `/api/tasks/${baseTask.id}/to-recurring`, { freq: "daily" }, sAlice, bHdr);
    assert.equal(convRes.status, 201);
    const convRuleId = convRes.data.rule.id as number;
    assert.equal(carolInB.events.length, 0);
    assert.equal(aliceInPersonal.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "task.upsert" && e.data?.recurringRuleId === convRuleId));
      assert.ok(cl.events.some((e) => e.type === "recurring.changed" && !Array.isArray(e.data)));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "create" && e.data?.entityId === convRuleId));
    }
    assert.equal(latestActivity("recurring", convRuleId)?.group_id, groupS);
  } finally {
    cleanup();
  }
});

test("focus.changed scopes to the focused user's workspaces and scheduled sprint start scopes to group + personal hubs", async () => {
  const ctx = await setup();
  const { db, alice, sAlice, groupS, call, bobInS, carolInB, daveInT, bobInPersonal, aliceInPersonal, clearAll, cleanup } = ctx;
  const sHdr = { "x-group-id": String(groupS) };

  try {
    // Alice belongs to P_Alice, S, and B — NOT T or P_Bob.
    clearAll();
    const started = await call("POST", "/api/focus/start", { mode: "open" }, sAlice, sHdr);
    assert.equal(started.status, 201);
    for (const cl of [bobInS, carolInB, aliceInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "focus.changed" && e.data?.userId === alice.id));
    }
    assert.ok(!daveInT.events.some((e) => e.type === "focus.changed"));
    assert.ok(!bobInPersonal.events.some((e) => e.type === "focus.changed"));

    // Scheduled sprint in S starts via scheduler tick: notifies S + S members' personal hubs, not B or T.
    const planned = (await call("POST", "/api/planning/start", {}, sAlice, sHdr)).data;
    db.prepare("UPDATE sprints SET planning_step = NULL, scheduled_at = ? WHERE id = ?").run(new Date().toISOString(), planned.id);
    // Every workspace now starts its own week automatically. Give the other workspaces
    // that target week in advance so the tick only starts the planned week in S.
    const groups = db.prepare("SELECT id FROM groups WHERE id != ? ORDER BY id").all(groupS) as { id: number }[];
    for (const g of groups) ensureCurrentWeek(db, g.id, planned.startDate);
    clearAll();
    await tick(db, ":memory:", { date: planned.startDate, time: "00:05", weekday: 0 });
    assert.equal((db.prepare("SELECT status FROM sprints WHERE id = ?").get(planned.id) as { status: string }).status, "active");
    for (const cl of [bobInS, bobInPersonal, aliceInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "sprint.changed" && e.data.activeSprint?.id === planned.id));
      assert.ok(cl.events.some((e) => e.type === "planning.changed"));
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data.entity === "sprint" && e.data.entityId === planned.id));
    }
    assert.equal(carolInB.events.length, 0);
    assert.equal(daveInT.events.length, 0);
  } finally {
    cleanup();
  }
});

test("legacy NULL group_id tasks keep the previous behavior: events go to the caller's active group", async () => {
  const ctx = await setup();
  const { alice, bob, sAlice, groupS, groupB, db, call, latestActivity, bobInS, carolInB, daveInT, bobInPersonal, clearAll, cleanup } = ctx;
  const bHdr = { "x-group-id": String(groupB) };
  try {
    const task = (await call("POST", "/api/tasks", { title: "Legacy", groupId: groupS, assigneeIds: [alice.id, bob.id] }, sAlice, bHdr)).data;
    db.prepare("UPDATE tasks SET group_id = NULL WHERE id = ?").run(task.id);

    clearAll();
    const added = await call("POST", `/api/tasks/${task.id}/comments`, { body: "legacy comment" }, sAlice, bHdr);
    assert.equal(added.status, 201);
    assert.ok(carolInB.events.some((e) => e.type === "task.upsert" && e.data?.id === task.id));
    assert.ok(carolInB.events.some((e) => e.type === "activity" && e.data?.action === "comment"));
    assert.equal(latestActivity("task", task.id)?.group_id, groupB);
    assert.equal(bobInS.events.length, 0);
    assert.equal(daveInT.events.length, 0);
    assert.equal(bobInPersonal.events.length, 0);

    clearAll();
    const edited = await call("PATCH", `/api/comments/${added.data.id}`, { body: "legacy edited" }, sAlice, bHdr);
    assert.equal(edited.status, 200);
    assert.ok(carolInB.events.some((e) => e.type === "activity" && e.data?.action === "comment.edit"));
    assert.equal(bobInS.events.length, 0);

    clearAll();
    const del = await call("DELETE", `/api/tasks/${task.id}`, undefined, sAlice, bHdr);
    assert.equal(del.status, 200);
    assert.ok(carolInB.events.some((e) => e.type === "task.delete" && e.data?.id === task.id));
    assert.equal(bobInS.events.length, 0);
  } finally {
    cleanup();
  }
});

test("planning recurring-sp routes task.upsert and recurring.changed by task/rule viewers", async () => {
  const ctx = await setup();
  const { bob, sAlice, groupS, call, bobInS, carolInB, daveInT, bobInPersonal, clearAll, cleanup } = ctx;
  const sHdr = { "x-group-id": String(groupS) };
  try {
    assert.equal((await call("POST", "/api/planning/start", {}, sAlice, sHdr)).status, 200);
    const rec = await call("POST", "/api/recurring", { title: "Plan rule", freq: "daily", groupId: groupS, assigneeIds: [bob.id] }, sAlice, sHdr);
    assert.equal(rec.status, 201);
    const ruleId = rec.data.id as number;
    await call("POST", "/api/planning/step", { step: "grooming" }, sAlice, sHdr);

    clearAll();
    const res = await call("POST", "/api/planning/recurring-sp", { ruleId, sp: 1 }, sAlice, sHdr);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(carolInB.events.length, 0);
    for (const cl of [bobInS, daveInT, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "recurring.changed"), "recurring.changed missing");
    }
    const ups = bobInS.events.filter((e) => e.type === "task.upsert");
    if (ups.length) {
      for (const cl of [daveInT, bobInPersonal]) assert.ok(cl.events.some((e) => e.type === "task.upsert"));
    }
    console.log("recurring-sp task.upsert count in S:", ups.length);
  } finally {
    cleanup();
  }
});

test("recipient lookup uses a constant number of queries regardless of record count", async () => {
  const { openDb } = await import("../src/db/db.ts");
  const { taskViewerGroupsBatch, eventViewerGroupsBatch, taskViewerGroups } = await import("../src/domain/visibility.ts");
  const db = openDb(":memory:");
  let prepares = 0;
  const orig = db.prepare.bind(db);
  (db as any).prepare = (sql: string) => {
    prepares++;
    return orig(sql);
  };
  const tasks = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, groupId: 1 + (i % 3), assigneeIds: [1, 2] }));
  prepares = 0;
  const m = taskViewerGroupsBatch(db, tasks);
  assert.equal(m.size, 50);
  assert.ok(prepares <= 2, `batch used ${prepares} prepares`);
  prepares = 0;
  for (const t of tasks) taskViewerGroups(db, t);
  assert.equal(prepares, 100);
  prepares = 0;
  eventViewerGroupsBatch(db, tasks.map((t) => ({ id: t.id, groupId: t.groupId, attendeeIds: t.assigneeIds })));
  assert.ok(prepares <= 2, `event batch used ${prepares} prepares`);
});

test("vision, retro, planning sprints, categories, birthdays, presets, users, and availability never reach non-members", async () => {
  const ctx = await setup();
  const { sAlice, groupS, groupB, call, bobInS, carolInB, daveInT, bobInPersonal, aliceInPersonal, clearAll, cleanup } = ctx;
  const sHdr = { "x-group-id": String(groupS) };
  const outsiders = [carolInB, daveInT];
  const noLeak = (label: string) => {
    for (const cl of outsiders) assert.equal(cl.events.length, 0, label + " leaked: " + JSON.stringify(cl.events));
  };
  try {
    clearAll();
    const vis = await call("POST", "/api/vision/items", { kind: "note", title: "Secret vision" }, sAlice, sHdr);
    assert.equal(vis.status, 201, JSON.stringify(vis.data));
    assert.ok(bobInS.events.some((e) => e.type === "vision.upsert"));
    noLeak("vision create");
    clearAll();
    assert.equal((await call("PATCH", "/api/vision/items/" + vis.data.id, { title: "Secret vision 2" }, sAlice, sHdr)).status, 200);
    assert.ok(bobInS.events.some((e) => e.type === "vision.upsert"));
    noLeak("vision update");
    clearAll();
    assert.equal((await call("DELETE", "/api/vision/items/" + vis.data.id, undefined, sAlice, sHdr)).status, 200);
    assert.ok(bobInS.events.some((e) => e.type === "vision.delete"));
    noLeak("vision delete");

    clearAll();
    assert.equal((await call("POST", "/api/planning/start", {}, sAlice, sHdr)).status, 200);
    assert.ok(bobInS.events.some((e) => e.type === "sprint.changed" || e.type === "planning.changed"));
    noLeak("planning start");

    const sprint = (await call("GET", "/api/bootstrap", undefined, sAlice, sHdr)).data;
    const sprintId = sprint?.plannedSprint?.id ?? sprint?.activeSprint?.id;
    assert.ok(sprintId, "no sprint");
    clearAll();
    const retro = await call("POST", "/api/retro/" + sprintId, { kind: "good", text: "Secret retro" }, sAlice, sHdr);
    assert.equal(retro.status, 201, JSON.stringify(retro.data));
    assert.ok(bobInS.events.some((e) => e.type === "retro.upsert"));
    noLeak("retro create");
    clearAll();
    assert.equal((await call("DELETE", "/api/retro/items/" + retro.data.id, undefined, sAlice, sHdr)).status, 200);
    assert.ok(bobInS.events.some((e) => e.type === "retro.delete"));
    noLeak("retro delete");

    clearAll();
    const cat = await call("POST", "/api/categories", { name: "Secret cat" }, sAlice, sHdr);
    assert.equal(cat.status, 201, JSON.stringify(cat.data));
    assert.ok(bobInS.events.some((e) => e.type === "category.changed" && e.data?.refresh === true));
    noLeak("category");

    clearAll();
    const bd = await call("POST", "/api/birthdays", { name: "Secret birthday", month: 1, day: 2 }, sAlice, sHdr);
    assert.equal(bd.status, 201, JSON.stringify(bd.data));
    assert.ok(bobInS.events.some((e) => e.type === "birthdays.changed"));
    noLeak("birthday");

    clearAll();
    const preset = await call("POST", "/api/ordinary-presets", { name: "Secret preset" }, sAlice, sHdr);
    assert.equal(preset.status, 201, JSON.stringify(preset.data));
    assert.ok(bobInS.events.some((e) => e.type === "ordinaryPresets.changed"));
    noLeak("preset");
    void bobInPersonal;
    void aliceInPersonal;
    void groupB;
  } finally {
    cleanup();
  }
});

test("focus.start activity with a task title is routed by the task's viewers", async () => {
  const ctx = await setup();
  const { bob, sAlice, groupS, groupB, call, latestActivity, bobInS, carolInB, daveInT, bobInPersonal, clearAll, cleanup } = ctx;
  const bHdr = { "x-group-id": String(groupB) };
  try {
    const task = (await call("POST", "/api/tasks", { title: "Focus secret", groupId: groupS, assigneeIds: [bob.id] }, sAlice, bHdr)).data;
    clearAll();
    const res = await call("POST", "/api/focus/start", { taskIds: [task.id] }, sAlice, bHdr);
    assert.ok(res.status === 200 || res.status === 201, JSON.stringify(res.data));
    assert.equal(carolInB.events.filter((e) => e.type === "activity").length, 0, "CAROL " + JSON.stringify(carolInB.events) + " STATUS " + res.status);
    for (const cl of [bobInS, daveInT, bobInPersonal]) {
      assert.ok(cl.events.some((e) => e.type === "activity" && e.data?.action === "focus.start"), "focus activity missing");
    }
    assert.equal(latestActivity("focus")?.group_id, groupS);
  } finally {
    cleanup();
  }
});
