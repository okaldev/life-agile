import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { migrate, openDb } from "../src/db/db.ts";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { getTask, setAssignees } from "../src/db/repo.ts";
import { addBlock, computeProgress, setBlockStatus } from "../src/domain/blocks.ts";
import { activatePlannedSprint, cancelPlanning, setStep, startPlanning } from "../src/domain/sprint.ts";

/** A database in the v1 schema, like production before this change. */
function v1Db(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (1);");
  db.exec(MIGRATIONS[0] as string);
  return db;
}

test("migration 2 keeps every task and creates one part per dated task", () => {
  const db = v1Db();
  db.exec(`
    INSERT INTO users (email, name) VALUES ('f@x', 'Alice');
    INSERT INTO sprints (number, start_date, end_date, status) VALUES (1, '2026-11-16', '2026-11-22', 'active');
    INSERT INTO tasks (title, sprint_id, status, date, start_time, end_time) VALUES
      ('timed', 1, 'todo', '2026-11-16', '09:00', '18:00'),
      ('all day', 1, 'in_progress', '2026-11-17', NULL, NULL),
      ('done', 1, 'done', '2026-11-18', '10:00', NULL),
      ('undated', NULL, 'todo', NULL, NULL, NULL);
  `);
  const before = db.prepare("SELECT * FROM tasks ORDER BY id").all();
  migrate(db);
  assert.equal((db.prepare("SELECT version FROM schema_version").get() as any).version, MIGRATIONS.length);
  const after = db.prepare("SELECT id, title, sprint_id, status, date, start_time, end_time FROM tasks ORDER BY id").all();
  assert.deepEqual(
    after.map((r) => ({ ...r })),
    before.map((r: any) => ({
      id: r.id,
      title: r.title,
      sprint_id: r.sprint_id,
      status: r.status,
      date: r.date,
      start_time: r.start_time,
      end_time: r.end_time,
    })),
  );
  const blocks = db.prepare("SELECT task_id, date, start_time, end_time, status FROM v_task_blocks ORDER BY task_id").all() as any[];
  assert.deepEqual(
    blocks.map((b) => ({ ...b })),
    [
      { task_id: 1, date: "2026-11-16", start_time: "09:00", end_time: "18:00", status: "planned" },
      { task_id: 2, date: "2026-11-17", start_time: null, end_time: null, status: "planned" },
      { task_id: 3, date: "2026-11-18", start_time: "10:00", end_time: null, status: "done" },
    ],
  );
  // Running migrate again changes nothing.
  migrate(db);
  assert.equal((db.prepare("SELECT count(*) AS n FROM task_blocks").get() as any).n, 3);
});

test("progress rules", () => {
  const base = { status: "todo", progressManual: null, blocks: [], checklistTotal: 0, checklistDone: 0 };
  assert.equal(computeProgress(base), 0);
  assert.equal(computeProgress({ ...base, status: "done" }), 100);
  assert.equal(computeProgress({ ...base, checklistTotal: 4, checklistDone: 1 }), 25);
  const blocks = [
    { startTime: "09:00", endTime: "10:00", status: "done" as const },
    { startTime: "14:00", endTime: "17:00", status: "planned" as const },
  ];
  assert.equal(computeProgress({ ...base, blocks }), 25);
  assert.equal(computeProgress({ ...base, blocks, progressManual: 80 }), 80);
  // A checklist wins over the parts.
  assert.equal(computeProgress({ ...base, blocks, checklistTotal: 2, checklistDone: 2 }), 100);
});

test("single part follows the task; split task tracks progress", () => {
  const db = openDb(":memory:");
  db.exec("INSERT INTO users (email, name) VALUES ('f@x', 'Alice')");
  const mk = (title: string) => {
    const id = Number(db.prepare("INSERT INTO tasks (title) VALUES (?)").run(title).lastInsertRowid);
    setAssignees(db, id, [1]);
    return id;
  };
  const one = mk("one");
  const b1 = addBlock(db, one, { date: "2026-11-16", startTime: "09:00", endTime: "10:00" });
  assert.equal(getTask(db, one)!.date, "2026-11-16");
  setBlockStatus(db, b1.id, "missed");
  assert.ok(getTask(db, one)!.missedAt);
  assert.equal(getTask(db, one)!.status, "todo");
  setBlockStatus(db, b1.id, "done");
  assert.equal(getTask(db, one)!.status, "done");
  assert.equal(getTask(db, one)!.missedAt, null);
  setBlockStatus(db, b1.id, "planned");
  assert.equal(getTask(db, one)!.status, "todo");

  const split = mk("homework");
  const p1 = addBlock(db, split, { date: "2026-11-18", startTime: "10:00", endTime: "11:00" });
  addBlock(db, split, { date: "2026-11-17", startTime: "20:00", endTime: "23:00" });
  const t = getTask(db, split)!;
  assert.equal(t.blocks.length, 2);
  assert.equal(t.date, "2026-11-17"); // cache = earliest part
  setBlockStatus(db, p1.id, "done");
  const t2 = getTask(db, split)!;
  assert.equal(t2.status, "in_progress");
  assert.equal(t2.progress, 25);
});

test("sprint close marks unfinished recurring occurrences missed", () => {
  const db = openDb(":memory:");
  db.exec("INSERT INTO users (email, name) VALUES ('f@x', 'Alice')");
  db.exec("INSERT INTO recurring_rules (title, freq, start_time, end_time) VALUES ('Spor', 'daily', '07:00', '08:00')");
  db.exec("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (1, 1)");
  const s1 = startPlanning(db, "2026-11-15");
  activatePlannedSprint(db);
  const occ = db.prepare("SELECT id FROM tasks WHERE sprint_id = ? ORDER BY occurrence_date").all(s1.id) as any[];
  assert.equal(occ.length, 7);
  assert.equal(getTask(db, occ[0].id)!.blocks.length, 1);
  setBlockStatus(db, getTask(db, occ[0].id)!.blocks[0].id, "done");
  startPlanning(db, "2026-11-22");
  setStep(db, "grooming");
  activatePlannedSprint(db);
  const states = occ.map((o) => getTask(db, o.id)!);
  assert.equal(states[0].status, "done");
  assert.ok(states.slice(1).every((t) => t.missedAt && t.blocks[0].status === "missed"));
});

test("planning moves next-week occurrences instead of duplicating; cancel moves them back", () => {
  const db = openDb(":memory:");
  db.exec("INSERT INTO users (email, name) VALUES ('f@x', 'Alice')");
  db.exec("INSERT INTO recurring_rules (title, freq, start_time, end_time) VALUES ('Mesai', 'weekdays', '09:00', '18:00')");
  db.exec("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (1, 1)");
  // Like production: sprint 1 was opened for 16-22 Nov, then its dates were moved to 9-15 Nov.
  const s1 = startPlanning(db, "2026-11-15");
  activatePlannedSprint(db);
  db.exec(`UPDATE sprints SET start_date = '2026-11-09', end_date = '2026-11-15' WHERE id = ${s1.id}`);
  const occ = (sprintId: number) =>
    (db.prepare("SELECT count(*) AS n FROM tasks WHERE sprint_id = ? AND recurring_rule_id = 1").get(sprintId) as any).n;
  assert.equal(occ(s1.id), 5);

  const s2 = startPlanning(db, "2026-11-15");
  assert.equal(s2.startDate, "2026-11-16");
  setStep(db, "grooming");
  assert.equal(occ(s1.id), 0);
  assert.equal(occ(s2.id), 5);
  assert.equal((db.prepare("SELECT count(*) AS n FROM tasks").get() as any).n, 5); // no duplicates

  cancelPlanning(db);
  assert.equal(occ(s1.id), 5);
  assert.equal((db.prepare("SELECT count(*) AS n FROM tasks").get() as any).n, 5);

  startPlanning(db, "2026-11-15");
  setStep(db, "grooming");
  activatePlannedSprint(db);
  const closed = db.prepare("SELECT count(*) AS n FROM tasks WHERE sprint_id = ? AND missed_at IS NOT NULL").get(s1.id) as any;
  assert.equal(closed.n, 0); // next-week occurrences were not marked missed
});

test("migration 3 copies story points into points and keeps sp", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (2);");
  db.exec(MIGRATIONS[0] as string);
  db.exec(MIGRATIONS[1] as string);
  db.exec("INSERT INTO tasks (title, sp) VALUES ('a', 3), ('b', NULL), ('c', 5)");
  migrate(db);
  const rows = db.prepare("SELECT sp, points, unplanned_at FROM tasks ORDER BY id").all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { sp: 3, points: 3, unplanned_at: null },
    { sp: null, points: null, unplanned_at: null },
    { sp: 5, points: 5, unplanned_at: null },
  ]);
});

test("migration 4 adds user_avatars and keeps users", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (3);");
  for (const m of MIGRATIONS.slice(0, 3)) db.exec(m as string);
  db.exec("INSERT INTO users (email, name, avatar_url) VALUES ('f@x', 'Alice', 'https://g/1')");
  migrate(db);
  assert.equal((db.prepare("SELECT version FROM schema_version").get() as any).version, MIGRATIONS.length);
  assert.deepEqual({ ...(db.prepare("SELECT email, avatar_url FROM users").get() as any) }, { email: "f@x", avatar_url: "https://g/1" });
  assert.equal((db.prepare("SELECT count(*) AS n FROM user_avatars").get() as any).n, 0);
});

test("migration 17 moves parts, events and habit logs into calendar_items and keeps ids and values", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (16);");
  for (const m of MIGRATIONS.slice(0, 16)) db.exec(m as string);
  db.exec(`
    INSERT INTO users (email, name) VALUES ('a@x', 'A'), ('b@x', 'B');
    INSERT INTO tasks (title) VALUES ('one day'), ('split'), ('gone');
    INSERT INTO task_blocks (id, task_id, date, end_date, start_time, end_time, status, created_at, updated_at) VALUES
      (5, 1, '2026-12-01', NULL, NULL, NULL, 'planned', 'c1', 'u1'),
      (7, 2, '2026-12-04', '2026-12-05', '19:00', '23:30', 'done', 'c2', 'u2'),
      (9, 2, '2026-12-06', NULL, '21:00', '01:00', 'missed', 'c3', 'u3'),
      (11, 3, '2026-12-07', NULL, '09:00', '10:00', 'planned', 'c4', 'u4');
    INSERT INTO event_rules (title, freq, weekdays_mask, start_date) VALUES ('Mesai', 'weekly', 31, '2026-11-30');
    INSERT INTO calendar_events (id, title, kind, date, end_date, start_time, end_time, status, rule_id, occurrence_date, created_at, updated_at) VALUES
      (3, 'Doktor', 'out', '2026-12-02', NULL, '10:00', '11:00', 'planned', NULL, NULL, 'c5', 'u5'),
      (4, 'Mesai', 'busy', '2026-12-03', NULL, '09:00', '18:00', 'done', 1, '2026-12-03', 'c6', 'u6');
    INSERT INTO calendar_event_attendees (event_id, user_id) VALUES (3, 1), (3, 2), (4, 1);
    INSERT INTO bad_habits (id, name, color, user_id, kind) VALUES (1, 'Spor', '#10b981', 1, 'good'), (2, 'Sigara', '#ef4444', 1, 'bad');
    INSERT INTO habit_logs (id, habit_id, user_id, date, start_time, end_time, note, status, created_at, updated_at) VALUES
      (2, 1, 1, '2026-12-02', '18:00', '19:00', 'iyi', 'planned', 'c7', 'u7'),
      (6, 2, 2, '2026-12-03', NULL, NULL, '', 'done', 'c8', 'u8');
  `);
  migrate(db);
  assert.equal((db.prepare("SELECT version FROM schema_version").get() as any).version, MIGRATIONS.length);
  const rows = (sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));
  assert.deepEqual(rows("SELECT type, count(*) AS n FROM calendar_items GROUP BY type ORDER BY type"), [
    { type: "event", n: 2 },
    { type: "habit", n: 2 },
    { type: "part", n: 4 },
  ]);
  assert.deepEqual(rows("SELECT id, task_id, date, end_date, start_time, end_time, status, created_at, updated_at FROM v_task_blocks ORDER BY id"), [
    { id: 5, task_id: 1, date: "2026-12-01", end_date: null, start_time: null, end_time: null, status: "planned", created_at: "c1", updated_at: "u1" },
    { id: 7, task_id: 2, date: "2026-12-04", end_date: "2026-12-05", start_time: "19:00", end_time: "23:30", status: "done", created_at: "c2", updated_at: "u2" },
    { id: 9, task_id: 2, date: "2026-12-06", end_date: null, start_time: "21:00", end_time: "01:00", status: "missed", created_at: "c3", updated_at: "u3" },
    { id: 11, task_id: 3, date: "2026-12-07", end_date: null, start_time: "09:00", end_time: "10:00", status: "planned", created_at: "c4", updated_at: "u4" },
  ]);
  assert.deepEqual(rows("SELECT id, title, kind, date, start_time, end_time, status, rule_id, occurrence_date FROM v_calendar_events ORDER BY id"), [
    { id: 3, title: "Doktor", kind: "out", date: "2026-12-02", start_time: "10:00", end_time: "11:00", status: "planned", rule_id: null, occurrence_date: null },
    { id: 4, title: "Mesai", kind: "busy", date: "2026-12-03", start_time: "09:00", end_time: "18:00", status: "done", rule_id: 1, occurrence_date: "2026-12-03" },
  ]);
  assert.equal((db.prepare("SELECT count(*) AS n FROM calendar_event_attendees").get() as any).n, 3);
  assert.deepEqual(rows("SELECT id, habit_id, user_id, note, date, end_date, start_time, end_time, status FROM v_habit_logs ORDER BY id"), [
    { id: 2, habit_id: 1, user_id: 1, note: "iyi", date: "2026-12-02", end_date: null, start_time: "18:00", end_time: "19:00", status: "planned" },
    { id: 6, habit_id: 2, user_id: 2, note: "", date: "2026-12-03", end_date: null, start_time: null, end_time: null, status: "done" },
  ]);
  // The shared columns are gone from the detail tables.
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  for (const t of ["task_blocks", "calendar_events", "habit_logs"]) assert.ok(!cols(t).includes("date") && cols(t).includes("item_id"), t);
  // Deletes leave no orphan items: a task delete (cascade), a habit delete (cascade), an event delete.
  db.exec("DELETE FROM tasks WHERE id = 3; DELETE FROM bad_habits WHERE id = 2; DELETE FROM calendar_events WHERE id = 3;");
  assert.equal((db.prepare("SELECT count(*) AS n FROM calendar_items").get() as any).n, 5);
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM calendar_items i WHERE NOT EXISTS (SELECT 1 FROM task_blocks WHERE item_id = i.id) AND NOT EXISTS (SELECT 1 FROM calendar_events WHERE item_id = i.id) AND NOT EXISTS (SELECT 1 FROM habit_logs WHERE item_id = i.id)").get() as any).n,
    0,
  );
  // A detail row needs an item.
  assert.throws(() => db.exec("INSERT INTO task_blocks (task_id) VALUES (1)"), /item_id is required/);
  // Running migrate again changes nothing.
  migrate(db);
  assert.equal((db.prepare("SELECT count(*) AS n FROM calendar_items").get() as any).n, 5);
});

test("migration 17 rolls back when a check fails", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (16);");
  for (const m of MIGRATIONS.slice(0, 16)) db.exec(m as string);
  db.exec(`
    INSERT INTO tasks (title) VALUES ('t');
    INSERT INTO task_blocks (task_id, date) VALUES (1, '2026-12-01');
  `);
  // A broken row (a task part of a task that does not exist) fails foreign_key_check.
  db.exec("PRAGMA foreign_keys = OFF; INSERT INTO task_blocks (task_id, date) VALUES (99, '2026-12-02'); PRAGMA foreign_keys = ON;");
  assert.throws(() => migrate(db), /migration 17 check failed: foreign_key_check/);
  assert.equal((db.prepare("SELECT version FROM schema_version").get() as any).version, 16);
  assert.equal((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'calendar_items'").get() as any).n, 0);
  assert.equal((db.prepare("SELECT count(*) AS n FROM task_blocks WHERE date IS NOT NULL").get() as any).n, 2);
});
