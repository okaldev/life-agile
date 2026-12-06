// Good and bad habits, their logs and motivation lines. See openwiki/habits.md.
import { Hono } from "hono";
import type { AppEnv } from "../auth/auth.ts";
import type { DB } from "../db/db.ts";
import { nowIso, tx } from "../db/db.ts";
import { insertItem, updateItem } from "../db/items.ts";
import { getHabit, getHabitLog, listHabits, mapHabitLog } from "../db/repo.ts";
import { motivationMessages } from "../domain/habits.ts";
import { activeHabitStats } from "../domain/metrics.ts";
import { addDays, today } from "../domain/time.ts";
import { body, emit, HttpError, idParam, logActivity, v, type C } from "./common.ts";

const DEFAULT_COLOR = { bad: "#ef4444", good: "#10b981" } as const;

function habitKind(x: unknown): "bad" | "good" {
  if (x === undefined || x === null || x === "bad") return "bad";
  if (x === "good") return "good";
  throw new HttpError(400, "kind must be bad or good");
}

function habitPeriod(x: unknown): "day" | "week" | "month" {
  if (x === undefined || x === null || x === "day") return "day";
  if (x === "week" || x === "month") return x;
  throw new HttpError(400, "targetPeriod must be day, week or month");
}

function habitUnit(x: unknown): "count" | "minutes" {
  if (x === undefined || x === null || x === "count") return "count";
  if (x === "minutes") return "minutes";
  throw new HttpError(400, "targetUnit must be count or minutes");
}

function habitTargetCount(kind: "bad" | "good", unit: "count" | "minutes", x: unknown): number {
  const def = kind === "good" ? (unit === "minutes" ? 60 : 1) : 0;
  if (x === undefined || x === null) return def;
  const min = kind === "good" ? (unit === "minutes" ? 15 : 1) : 0;
  const max = unit === "minutes" ? 43200 : 31;
  return v.int(x, "targetCount", min, max, false)!;
}

type Row = Record<string, any>;

function getHabitRow(db: DB, id: number): Row {
  const r = db.prepare("SELECT * FROM bad_habits WHERE id = ?").get(id) as Row | undefined;
  if (!r) throw new HttpError(404, "habit not found");
  return r;
}

/** Start and end time: end needs a start and must be after it (else it is dropped). */
function times(b: Record<string, any>, prev?: { startTime: string | null; endTime: string | null }) {
  const startTime = "startTime" in b ? v.time(b.startTime, "startTime") : (prev?.startTime ?? null);
  let endTime = "endTime" in b ? v.time(b.endTime, "endTime") : (prev?.endTime ?? null);
  if (!startTime || (endTime && endTime <= startTime)) endTime = null;
  return { startTime, endTime };
}

/** Mark of a log: a bad habit log is always done; a good habit log can be planned, done or missed. */
function logStatus(kind: string, x: unknown, prev: string = "done"): "planned" | "done" | "missed" {
  const s = x === undefined ? prev : x;
  if (s !== "planned" && s !== "done" && s !== "missed") throw new HttpError(400, "bad status");
  if (kind !== "good" && s !== "done") throw new HttpError(400, "only good habits can be planned");
  return s;
}

/** Who did it: a known user id, default the current user. */
function logUser(db: DB, c: C, x: unknown): number {
  const id = v.int(x ?? c.get("user").id, "userId", 1, 1e9, false)!;
  if (!db.prepare("SELECT 1 FROM users WHERE id = ?").get(id)) throw new HttpError(400, "userId invalid");
  return id;
}

function emitHabits(db: DB, c: C) {
  emit(c, "habit.changed", listHabits(db));
}

export function habitRoutes(db: DB): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/habits", (c) => c.json(listHabits(db)));

  app.post("/habits", async (c) => {
    const b = await body(c);
    const name = v.str(b.name ?? "", "name", 60);
    if (!name) throw new HttpError(400, "name required");
    const kind = habitKind(b.kind);
    const color = v.str(b.color ?? DEFAULT_COLOR[kind], "color", 20) || DEFAULT_COLOR[kind];
    const targetPeriod = habitPeriod(b.targetPeriod);
    const targetUnit = habitUnit(b.targetUnit);
    const targetCount = habitTargetCount(kind, targetUnit, b.targetCount);
    const me = c.get("user").id;
    const memberIds: number[] = Array.isArray(b.memberIds) && b.memberIds.length > 0 ? b.memberIds.map((x: unknown) => logUser(db, c, x)) : [me];
    const joined = today();
    const id = tx(db, () => {
      const res = db
        .prepare("INSERT INTO bad_habits (name, color, user_id, kind, sp, counter) VALUES (?, ?, ?, ?, ?, ?)")
        .run(name, color, me, kind, v.points(b.sp, "sp"), b.counter ? 1 : 0);
      const habitId = Number(res.lastInsertRowid);
      const ins = db.prepare(
        "INSERT OR IGNORE INTO habit_members (habit_id, user_id, target_period, target_count, target_unit, joined_date) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const uid of memberIds) ins.run(habitId, uid, targetPeriod, targetCount, targetUnit, joined);
      return habitId;
    });
    const habit = getHabit(db, id)!;
    emitHabits(db, c);
    return c.json(habit, 201);
  });

  app.patch("/habits/:id", async (c) => {
    const id = idParam(c);
    const row = getHabitRow(db, id);
    const b = await body(c);
    if ("kind" in b) db.prepare("UPDATE bad_habits SET kind = ? WHERE id = ?").run(habitKind(b.kind), id);
    if ("name" in b) {
      const name = v.str(b.name, "name", 60);
      if (!name) throw new HttpError(400, "name required");
      db.prepare("UPDATE bad_habits SET name = ? WHERE id = ?").run(name, id);
    }
    if ("color" in b) db.prepare("UPDATE bad_habits SET color = ? WHERE id = ?").run(v.str(b.color, "color", 20) || DEFAULT_COLOR[habitKind(row.kind)], id);
    if ("archived" in b) db.prepare("UPDATE bad_habits SET archived_at = ? WHERE id = ?").run(b.archived ? nowIso() : null, id);
    if ("sp" in b) db.prepare("UPDATE bad_habits SET sp = ? WHERE id = ?").run(v.points(b.sp, "sp"), id);
    if ("counter" in b) db.prepare("UPDATE bad_habits SET counter = ? WHERE id = ?").run(b.counter ? 1 : 0, id);
    emitHabits(db, c);
    return c.json(getHabit(db, id));
  });

  /** Join a habit or update a member's personal target (period, count, and unit). */
  app.put("/habits/:id/member", async (c) => {
    const id = idParam(c);
    const row = getHabitRow(db, id);
    const kind = habitKind(row.kind);
    const b = await body(c);
    const userId = logUser(db, c, b.userId);
    const targetPeriod = habitPeriod(b.targetPeriod);
    const targetUnit = habitUnit(b.targetUnit);
    const targetCount = habitTargetCount(kind, targetUnit, b.targetCount);
    db.prepare(
      `INSERT INTO habit_members (habit_id, user_id, target_period, target_count, target_unit, joined_date)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(habit_id, user_id) DO UPDATE SET
         target_period = excluded.target_period,
         target_count = excluded.target_count,
         target_unit = excluded.target_unit`,
    ).run(id, userId, targetPeriod, targetCount, targetUnit, today());
    emitHabits(db, c);
    return c.json(getHabit(db, id));
  });

  /** Leave a habit (stops tracking for that user; past logs stay). */
  app.delete("/habits/:id/member", (c) => {
    const id = idParam(c);
    getHabitRow(db, id);
    const q = c.req.query("userId");
    const userId = logUser(db, c, q ? Number(q) : undefined);
    db.prepare("DELETE FROM habit_members WHERE habit_id = ? AND user_id = ?").run(id, userId);
    emitHabits(db, c);
    return c.json(getHabit(db, id));
  });

  /** A habit with logs is archived (its stats stay); a habit without logs is deleted. */
  app.delete("/habits/:id", (c) => {
    const id = idParam(c);
    getHabitRow(db, id);
    const used = db.prepare("SELECT 1 FROM habit_logs WHERE habit_id = ? LIMIT 1").get(id);
    if (used) db.prepare("UPDATE bad_habits SET archived_at = coalesce(archived_at, ?) WHERE id = ?").run(nowIso(), id);
    else db.prepare("DELETE FROM bad_habits WHERE id = ?").run(id);
    emitHabits(db, c);
    return c.json({ ok: true, archived: !!used });
  });

  /** Motivation lines of the current user (good news only), best first. */
  app.get("/motivation", (c) => c.json(motivationMessages(activeHabitStats(db, today(), c.get("user").id))));

  /** Stats of every active habit: from one person's logs (`userId`) or from all logs. */
  app.get("/habit-stats", (c) => {
    const q = c.req.query("userId");
    const userId = q ? v.int(Number(q), "userId", 1, 1e9) : null;
    return c.json(activeHabitStats(db, today(), userId));
  });

  app.get("/habit-logs", (c) => {
    const from = v.date(c.req.query("from"), "from");
    const to = v.date(c.req.query("to"), "to");
    if (!from || !to || to < from) throw new HttpError(400, "from and to required");
    if (addDays(from, 62) < to) throw new HttpError(400, "range too long");
    const rows = db
      .prepare("SELECT * FROM v_habit_logs WHERE date >= ? AND date <= ? ORDER BY date, coalesce(start_time, ''), id")
      .all(from, to) as Row[];
    return c.json(rows.map(mapHabitLog));
  });

  app.post("/habit-logs", async (c) => {
    const b = await body(c);
    const habitId = v.int(b.habitId, "habitId", 1, 1e9, false)!;
    const habit = getHabitRow(db, habitId);
    if (habit.archived_at) throw new HttpError(400, "habit archived");
    const date = v.date(b.date, "date");
    if (!date) throw new HttpError(400, "date required");
    const { startTime, endTime } = times(b);
    const note = v.str(b.note ?? "", "note", 2000);
    const quantity = b.quantity === undefined ? 1 : v.int(b.quantity, "quantity", 1, 999, false)!;
    const userId = logUser(db, c, b.userId);
    const status = logStatus(habit.kind, b.status);
    // A new log takes the habit's default SP unless the request sets one.
    const sp = "sp" in b ? v.points(b.sp, "sp") : ((habit.sp as number | null) ?? null);
    const { logId, joined } = tx(db, () => {
      const itemId = insertItem(db, "habit", { date, startTime, endTime, status, sp });
      const newId = Number(
        db
          .prepare("INSERT INTO habit_logs (item_id, habit_id, user_id, note, quantity, created_by) VALUES (?, ?, ?, ?, ?, ?)")
          .run(itemId, habitId, userId, note, quantity, c.get("user").id).lastInsertRowid,
      );
      const nowDay = today();
      const m = db
        .prepare("INSERT OR IGNORE INTO habit_members (habit_id, user_id, target_period, target_count, joined_date) VALUES (?, ?, 'day', ?, ?)")
        .run(habitId, userId, habit.kind === "good" ? 1 : 0, date < nowDay ? date : nowDay);
      return { logId: newId, joined: Number(m.changes) > 0 };
    });
    const log = getHabitLog(db, logId)!;
    if (joined) emitHabits(db, c);
    emit(c, "habitLog.upsert", log);
    logActivity(db, c, "create", "habitLog", log.id, status === "planned" ? `"${habit.name}" planladı` : `"${habit.name}" kaydı ekledi`);
    return c.json(log, 201);
  });

  app.patch("/habit-logs/:id", async (c) => {
    const id = idParam(c);
    const prev = getHabitLog(db, id);
    if (!prev) throw new HttpError(404, "not found");
    const b = await body(c);
    let habitId = prev.habitId;
    if ("habitId" in b) {
      habitId = v.int(b.habitId, "habitId", 1, 1e9, false)!;
      getHabitRow(db, habitId);
    }
    const status = logStatus(getHabitRow(db, habitId).kind, b.status, prev.status);
    let date = prev.date;
    if ("date" in b) {
      const d = v.date(b.date, "date");
      if (!d) throw new HttpError(400, "date required");
      date = d;
    }
    const { startTime, endTime } = times(b, prev);
    const note = "note" in b ? v.str(b.note ?? "", "note", 2000) : prev.note;
    const quantity = "quantity" in b ? v.int(b.quantity, "quantity", 1, 999, false)! : prev.quantity;
    const userId = "userId" in b ? logUser(db, c, b.userId) : prev.userId;
    tx(db, () => {
      db.prepare("UPDATE habit_logs SET habit_id = ?, user_id = ?, note = ?, quantity = ? WHERE id = ?").run(habitId, userId, note, quantity, id);
      updateItem(db, "habit", id, { date, startTime, endTime, status, sp: "sp" in b ? v.points(b.sp, "sp") : undefined });
    });
    const log = getHabitLog(db, id)!;
    emit(c, "habitLog.upsert", log);
    return c.json(log);
  });

  app.delete("/habit-logs/:id", (c) => {
    const id = idParam(c);
    const log = getHabitLog(db, id);
    if (!log) throw new HttpError(404, "not found");
    db.prepare("DELETE FROM habit_logs WHERE id = ?").run(id);
    emit(c, "habitLog.delete", { id });
    const habit = getHabitRow(db, log.habitId);
    logActivity(db, c, "delete", "habitLog", id, `"${habit.name}" kaydını sildi`);
    return c.json({ ok: true });
  });

  return app;
}
