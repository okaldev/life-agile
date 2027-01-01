// Good and bad habits, their logs and motivation lines. See openwiki/habits.md.
import { Hono } from "hono";
import { spFromDuration } from "../../../shared/sp.ts";
import type { AppEnv } from "../auth/auth.ts";
import type { DB } from "../db/db.ts";
import { nowIso, tx } from "../db/db.ts";
import { insertItem, updateItem } from "../db/items.ts";
import { getHabit, getHabitLog, listHabits, mapHabitLog } from "../db/repo.ts";
import { cleanSpan } from "../domain/blocks.ts";
import { canAccessRecord, sameGroup, usersInGroup } from "../domain/authz.ts";
import { isGroupMember, visibleGroupIdsFor } from "../domain/groups.ts";
import { linkOrCreateMaster } from "../domain/masters.ts";
import { motivationMessages } from "../domain/habits.ts";
import { activeHabitStats } from "../domain/metrics.ts";
import { addDays, today } from "../domain/time.ts";
import { habitLogViewerGroups, habitViewerGroups, mergeViewerGroups } from "../domain/visibility.ts";
import { body, emit, HttpError, idParam, logActivity, spanEnd, v, type C } from "./common.ts";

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

function getHabitRow(db: DB, id: number, userId: number): Row {
  if (!canAccessRecord(db, userId, "habit", id)) throw new HttpError(404, "not found");
  const r = db.prepare("SELECT * FROM bad_habits WHERE id = ?").get(id) as Row | undefined;
  if (!r) throw new HttpError(404, "not found");
  return r;
}

/** Normalizes habit log span (supports overnight/multi-day spans via cleanSpan). */
function times(
  date: string,
  b: Record<string, any>,
  prev?: { date: string; endDate: string | null; startTime: string | null; endTime: string | null },
) {
  const startRaw = "startTime" in b ? v.time(b.startTime, "startTime") : (prev?.startTime ?? null);
  const endRaw = "endTime" in b ? v.time(b.endTime, "endTime") : (prev?.endTime ?? null);
  const endDateRaw = "endDate" in b ? spanEnd(date, b.endDate) : (prev?.endDate ?? null);
  const { endDate, start, end } = cleanSpan(date, endDateRaw, startRaw, endRaw);
  return { endDate, startTime: start, endTime: end };
}

/** Mark of a log: a bad habit log is always done; a good habit log can be planned, done or missed. */
function logStatus(kind: string, x: unknown, prev: string = "done"): "planned" | "done" | "missed" {
  const s = x === undefined ? prev : x;
  if (s !== "planned" && s !== "done" && s !== "missed") throw new HttpError(400, "bad status");
  if (kind !== "good" && s !== "done") throw new HttpError(400, "only good habits can be planned");
  return s;
}

/** Who did it: a known user id (and workspace member when `groupId != null`), default the current user. */
function logUser(db: DB, c: C, x: unknown, groupId: number | null = null): number {
  const id = v.int(x ?? c.get("user").id, "userId", 1, 1e9, false)!;
  if (!usersInGroup(db, [id], groupId)) throw new HttpError(400, "userId invalid");
  return id;
}

function emitHabits(c: C, viewers: number[] | null | undefined) {
  emit(c, "habit.changed", { refresh: true }, viewers);
}

export function habitRoutes(db: DB): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/habits", (c) => c.json(listHabits(db, visibleGroupIdsFor(db, c.get("groupId"), "sync_habits"))));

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
    let gid = c.get("groupId");
    if (b.groupId != null) {
      const requested = v.int(b.groupId, "groupId", 1, 1e9, false)!;
      if (!isGroupMember(db, requested, me)) throw new HttpError(403, "forbidden group");
      gid = requested;
    }
    const memberIds: number[] =
      Array.isArray(b.memberIds) && b.memberIds.length > 0 ? b.memberIds.map((x: unknown) => logUser(db, c, x, gid)) : [me];
    const joined = today();
    const id = tx(db, () => {
      const masterId = linkOrCreateMaster(db, kind === "good" ? "habit_good" : "habit_bad", name);
      const existing = db
        .prepare("SELECT id FROM bad_habits WHERE group_id = ? AND kind = ? AND master_id = ? AND archived_at IS NULL LIMIT 1")
        .get(gid, kind, masterId) as { id: number } | undefined;
      const habitId = existing
        ? existing.id
        : Number(
            db
              .prepare("INSERT INTO bad_habits (name, color, user_id, kind, sp, counter, group_id, master_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
              .run(name, color, me, kind, null, b.counter ? 1 : 0, gid, masterId).lastInsertRowid,
          );
      const ins = db.prepare(
        "INSERT OR IGNORE INTO habit_members (habit_id, user_id, target_period, target_count, target_unit, joined_date) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const uid of memberIds) ins.run(habitId, uid, targetPeriod, targetCount, targetUnit, joined);
      return habitId;
    });
    const habit = getHabit(db, id)!;
    emitHabits(c, habitViewerGroups(db, habit));
    return c.json(habit, 201);
  });

  app.patch("/habits/:id", async (c) => {
    const id = idParam(c);
    const row = getHabitRow(db, id, c.get("user").id);
    const b = await body(c);
    if ("kind" in b) db.prepare("UPDATE bad_habits SET kind = ? WHERE id = ?").run(habitKind(b.kind), id);
    if ("name" in b) {
      const name = v.str(b.name, "name", 60);
      if (!name) throw new HttpError(400, "name required");
      const effectiveKind = "kind" in b ? habitKind(b.kind) : habitKind(row.kind);
      const masterId = linkOrCreateMaster(db, effectiveKind === "good" ? "habit_good" : "habit_bad", name);
      db.prepare("UPDATE bad_habits SET name = ?, master_id = ? WHERE id = ?").run(name, masterId, id);
    }
    if ("color" in b) db.prepare("UPDATE bad_habits SET color = ? WHERE id = ?").run(v.str(b.color, "color", 20) || DEFAULT_COLOR[habitKind(row.kind)], id);
    if ("archived" in b) db.prepare("UPDATE bad_habits SET archived_at = ? WHERE id = ?").run(b.archived ? nowIso() : null, id);
    if ("sp" in b) db.prepare("UPDATE bad_habits SET sp = ? WHERE id = ?").run(v.points(b.sp, "sp"), id);
    if ("counter" in b) db.prepare("UPDATE bad_habits SET counter = ? WHERE id = ?").run(b.counter ? 1 : 0, id);
    const habit = getHabit(db, id)!;
    emitHabits(c, habitViewerGroups(db, habit));
    return c.json(habit);
  });

  /** Join a habit or update a member's personal target (period, count, and unit). */
  app.put("/habits/:id/member", async (c) => {
    const id = idParam(c);
    const row = getHabitRow(db, id, c.get("user").id);
    const prevHabit = getHabit(db, id);
    const prevViewers = prevHabit ? habitViewerGroups(db, prevHabit) : null;
    const kind = habitKind(row.kind);
    const b = await body(c);
    const userId = logUser(db, c, b.userId, row.group_id ?? null);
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
    const habit = getHabit(db, id)!;
    emitHabits(c, mergeViewerGroups(prevViewers, habitViewerGroups(db, habit)));
    return c.json(habit);
  });

  /** Leave a habit (stops tracking for that user; past logs stay). */
  app.delete("/habits/:id/member", (c) => {
    const id = idParam(c);
    getHabitRow(db, id, c.get("user").id);
    const prevHabit = getHabit(db, id);
    const prevViewers = prevHabit ? habitViewerGroups(db, prevHabit) : null;
    const q = c.req.query("userId");
    const userId = logUser(db, c, q ? Number(q) : undefined);
    db.prepare("DELETE FROM habit_members WHERE habit_id = ? AND user_id = ?").run(id, userId);
    const habit = getHabit(db, id)!;
    emitHabits(c, mergeViewerGroups(prevViewers, habitViewerGroups(db, habit)));
    return c.json(habit);
  });

  /** A habit with logs is archived (its stats stay); a habit without logs is deleted. */
  app.delete("/habits/:id", (c) => {
    const id = idParam(c);
    getHabitRow(db, id, c.get("user").id);
    const prevHabit = getHabit(db, id);
    const viewers = prevHabit ? habitViewerGroups(db, prevHabit) : null;
    const used = db.prepare("SELECT 1 FROM habit_logs WHERE habit_id = ? LIMIT 1").get(id);
    if (used) db.prepare("UPDATE bad_habits SET archived_at = coalesce(archived_at, ?) WHERE id = ?").run(nowIso(), id);
    else db.prepare("DELETE FROM bad_habits WHERE id = ?").run(id);
    emitHabits(c, viewers);
    return c.json({ ok: true, archived: !!used });
  });

  /** Motivation lines of the current user (good news only), best first. */
  app.get("/motivation", (c) => c.json(motivationMessages(activeHabitStats(db, today(), c.get("user").id, c.get("groupId")))));

  /** Stats of every active habit: from one person's logs (`userId`) or from all logs. */
  app.get("/habit-stats", (c) => {
    const q = c.req.query("userId");
    const userId = q ? v.int(Number(q), "userId", 1, 1e9) : null;
    return c.json(activeHabitStats(db, today(), userId, c.get("groupId")));
  });

  app.get("/habit-logs", (c) => {
    const from = v.date(c.req.query("from"), "from");
    const to = v.date(c.req.query("to"), "to");
    if (!from || !to || to < from) throw new HttpError(400, "from and to required");
    if (addDays(from, 62) < to) throw new HttpError(400, "range too long");
    const habitGids = visibleGroupIdsFor(db, c.get("groupId"), "sync_habits");
    const ph = habitGids.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT l.* FROM v_habit_logs l JOIN bad_habits h ON h.id = l.habit_id
         WHERE (h.group_id IN (${ph}) OR h.group_id IS NULL) AND l.date <= ? AND coalesce(l.end_date, l.date) >= ?
         ORDER BY l.date, coalesce(l.start_time, ''), l.id`,
      )
      .all(...habitGids, to, from) as Row[];
    return c.json(rows.map(mapHabitLog));
  });

  app.post("/habit-logs", async (c) => {
    const b = await body(c);
    const habitId = v.int(b.habitId, "habitId", 1, 1e9, false)!;
    const habit = getHabitRow(db, habitId, c.get("user").id);
    if (habit.archived_at) throw new HttpError(400, "habit archived");
    const date = v.date(b.date, "date");
    if (!date) throw new HttpError(400, "date required");
    const { endDate, startTime, endTime } = times(date, b);
    const note = v.str(b.note ?? "", "note", 2000);
    const quantity = b.quantity === undefined ? 1 : v.int(b.quantity, "quantity", 1, 999, false)!;
    const userId = logUser(db, c, b.userId, habit.group_id ?? null);
    const status = logStatus(habit.kind, b.status);
    // Timed habit logs (good and bad) auto-assign SP from duration unless the request sets SP.
    const sp = "sp" in b ? v.points(b.sp, "sp") : spFromDuration(startTime, endTime, date, endDate);
    const { logId } = tx(db, () => {
      const itemId = insertItem(db, "habit", { date, endDate, startTime, endTime, status, sp });
      const newId = Number(
        db
          .prepare("INSERT INTO habit_logs (item_id, habit_id, user_id, note, quantity, created_by) VALUES (?, ?, ?, ?, ?, ?)")
          .run(itemId, habitId, userId, note, quantity, c.get("user").id).lastInsertRowid,
      );
      const nowDay = today();
      db
        .prepare("INSERT OR IGNORE INTO habit_members (habit_id, user_id, target_period, target_count, joined_date) VALUES (?, ?, 'day', ?, ?)")
        .run(habitId, userId, habit.kind === "good" ? 1 : 0, date < nowDay ? date : nowDay);
      return { logId: newId };
    });
    const log = getHabitLog(db, logId)!;
    const logViewers = habitLogViewerGroups(db, log);
    const habitDto = getHabit(db, habitId);
    emitHabits(c, mergeViewerGroups(habitDto ? habitViewerGroups(db, habitDto) : null, logViewers));
    emit(c, "habitLog.upsert", log, logViewers);
    logActivity(
      db,
      c,
      "create",
      "habitLog",
      log.id,
      status === "planned" ? `"${habit.name}" planladı` : `"${habit.name}" kaydı ekledi`,
      habit.group_id,
      logViewers,
    );
    return c.json(log, 201);
  });

  app.patch("/habit-logs/:id", async (c) => {
    const id = idParam(c);
    const callerId = c.get("user").id;
    const prev = getHabitLog(db, id);
    if (!prev || !canAccessRecord(db, callerId, "habitLog", id)) throw new HttpError(404, "not found");
    const prevHabit = db.prepare("SELECT group_id FROM bad_habits WHERE id = ?").get(prev.habitId) as
      | { group_id: number | null }
      | undefined;
    if (!prevHabit) throw new HttpError(404, "not found");
    const b = await body(c);
    let habitId = prev.habitId;
    if ("habitId" in b) {
      habitId = v.int(b.habitId, "habitId", 1, 1e9, false)!;
      if (!canAccessRecord(db, callerId, "habit", habitId) || !sameGroup(db, "bad_habits", habitId, prevHabit.group_id))
        throw new HttpError(404, "not found");
    }
    const habitRow = db.prepare("SELECT * FROM bad_habits WHERE id = ?").get(habitId) as Row | undefined;
    if (!habitRow) throw new HttpError(404, "not found");
    const status = logStatus(habitRow.kind, b.status, prev.status);
    let date = prev.date;
    if ("date" in b) {
      const d = v.date(b.date, "date");
      if (!d) throw new HttpError(400, "date required");
      date = d;
    }
    const { endDate, startTime, endTime } = times(date, b, prev);
    const note = "note" in b ? v.str(b.note ?? "", "note", 2000) : prev.note;
    const quantity = "quantity" in b ? v.int(b.quantity, "quantity", 1, 999, false)! : prev.quantity;
    const userId = "userId" in b ? logUser(db, c, b.userId, habitRow.group_id ?? null) : prev.userId;
    let nextSp: number | null | undefined = "sp" in b ? v.points(b.sp, "sp") : undefined;
    if (nextSp === undefined && (startTime !== prev.startTime || endTime !== prev.endTime || endDate !== prev.endDate)) {
      const prevAuto = spFromDuration(prev.startTime, prev.endTime, prev.date, prev.endDate);
      if (prev.sp === null || prev.sp === prevAuto) nextSp = spFromDuration(startTime, endTime, date, endDate);
    }
    const viewersBefore = habitLogViewerGroups(db, prev);
    const prevHabitDto = habitId !== prev.habitId || userId !== prev.userId ? getHabit(db, prev.habitId) : null;
    tx(db, () => {
      db.prepare("UPDATE habit_logs SET habit_id = ?, user_id = ?, note = ?, quantity = ? WHERE id = ?").run(habitId, userId, note, quantity, id);
      updateItem(db, "habit", id, { date, endDate, startTime, endTime, status, sp: nextSp });
    });
    const log = getHabitLog(db, id)!;
    const viewersAfter = habitLogViewerGroups(db, log);
    if (habitId !== prev.habitId || userId !== prev.userId) {
      const nextHabitDto = getHabit(db, habitId);
      const habitTargets = mergeViewerGroups(
        mergeViewerGroups(prevHabitDto ? habitViewerGroups(db, prevHabitDto) : null, nextHabitDto ? habitViewerGroups(db, nextHabitDto) : null),
        mergeViewerGroups(viewersBefore, viewersAfter),
      );
      emitHabits(c, habitTargets);
    }
    const beforeList = viewersBefore ?? [c.get("groupId")];
    const afterList = viewersAfter ?? [c.get("groupId")];
    const afterSet = new Set(afterList);
    const lost = beforeList.filter((g) => !afterSet.has(g));
    if (lost.length > 0) emit(c, "habitLog.delete", { id }, lost);
    emit(c, "habitLog.upsert", log, viewersAfter);
    return c.json(log);
  });

  app.delete("/habit-logs/:id", (c) => {
    const id = idParam(c);
    const log = getHabitLog(db, id);
    if (!log || !canAccessRecord(db, c.get("user").id, "habitLog", id)) throw new HttpError(404, "not found");
    const logViewers = habitLogViewerGroups(db, log);
    const habitDto = getHabit(db, log.habitId);
    const habit = db.prepare("SELECT name, group_id FROM bad_habits WHERE id = ?").get(log.habitId) as
      | { name: string; group_id: number | null }
      | undefined;
    db.prepare("DELETE FROM habit_logs WHERE id = ?").run(id);
    emitHabits(c, mergeViewerGroups(habitDto ? habitViewerGroups(db, habitDto) : null, logViewers));
    emit(c, "habitLog.delete", { id }, logViewers);
    if (habit) logActivity(db, c, "delete", "habitLog", id, `"${habit.name}" kaydını sildi`, habit.group_id, logViewers);
    return c.json({ ok: true });
  });

  return app;
}
