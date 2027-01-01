// Calendar routes: general events, event rules, tasks by date range, busy hours, task -> recurring.
// See openwiki/calendar.md.
import { Hono } from "hono";
import type { CalendarEvent, CalendarItem, EventKind, RecurringFreq } from "../../../shared/types.ts";
import type { AppEnv } from "../auth/auth.ts";
import type { DB } from "../db/db.ts";
import { tx } from "../db/db.ts";
import { getRule, getSprintByStatus, getTask, listTasks, listUsers, mapHabitLog } from "../db/repo.ts";
import { mapBlock } from "../domain/blocks.ts";
import {
  busyHours,
  createEvent,
  createEventRule,
  createOrdinaryPreset,
  deleteOrdinaryPreset,
  getEvent,
  getEventRule,
  listEventRules,
  listEvents,
  listOrdinaryPresets,
  materializeEvents,
  syncFutureEvents,
  updateEvent,
} from "../domain/events.ts";
import { canAccessRecord, sameGroup, usersInGroup } from "../domain/authz.ts";
import { isGroupMember, isPersonalGroup, resolveTargetSync, syncedHabitLogClause, syncedTaskClause, userOtherGroupIds, visibleGroupIdsFor } from "../domain/groups.ts";
import { linkOrCreateMaster } from "../domain/masters.ts";
import { generateOccurrences, ruleHitsDate } from "../domain/recurrence.ts";
import { getPlanningSprint } from "../domain/sprint.ts";
import { addDays, today } from "../domain/time.ts";
import { eventViewerGroups, eventViewerGroupsBatch, mergeViewerGroups, recurringViewerGroups, syncedGroupViewers, taskViewerGroups, taskViewerGroupsBatch } from "../domain/visibility.ts";
import { body, emit, HttpError, idParam, logActivity, shortTitle, spanEnd, v, type C } from "./common.ts";

const KINDS: EventKind[] = ["meet", "guest", "out", "busy", "other"];
const FREQS: RecurringFreq[] = ["daily", "weekdays", "weekly"];

function attendees(db: DB, x: unknown, groupId: number | null): number[] {
  const list = v.ids(x, "attendeeIds");
  if (list.length === 0 || !usersInGroup(db, list, groupId)) throw new HttpError(400, "attendeeIds invalid");
  return list;
}

function range(c: C): { from: string; to: string } {
  const from = v.date(c.req.query("from"), "from");
  const to = v.date(c.req.query("to"), "to");
  if (!from || !to || to < from) throw new HttpError(400, "from and to required");
  if (addDays(from, 62) < to) throw new HttpError(400, "range too long");
  return { from, to };
}

export function calendarRoutes(db: DB): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  const visibleEventRules = (c: C) => {
    const gid = c.get("groupId");
    const uid = c.get("user").id;
    const sharedForUser = isPersonalGroup(db, gid) ? { userId: uid, sharedGroupIds: userOtherGroupIds(db, uid) } : undefined;
    return listEventRules(db, gid, sharedForUser);
  };

  app.get("/calendar-events", (c) => {
    const { from, to } = range(c);
    const gid = c.get("groupId");
    const uid = c.get("user").id;
    const sharedForUser = isPersonalGroup(db, gid) ? { userId: uid, sharedGroupIds: userOtherGroupIds(db, uid) } : undefined;
    materializeEvents(db, from, to);
    return c.json(listEvents(db, from, to, gid, sharedForUser));
  });

  // All calendar items of a range in one list: task parts, events and habit logs (overlap with [from, to]).
  app.get("/items", (c) => {
    const { from, to } = range(c);
    const gid = c.get("groupId");
    const uid = c.get("user").id;
    const priv = isPersonalGroup(db, gid);
    const sharedIds = priv ? userOtherGroupIds(db, uid) : [];
    materializeEvents(db, from, to);

    let partRows: Record<string, any>[];
    let logRows: Record<string, any>[];
    if (priv && sharedIds.length > 0) {
      const shPh = sharedIds.map(() => "?").join(",");
      partRows = db
        .prepare(
          `SELECT b.* FROM v_task_blocks b JOIN tasks t ON t.id = b.task_id
           WHERE (
             t.group_id = ? OR t.group_id IS NULL
             OR (t.group_id IN (${shPh}) AND EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = ?))
           ) AND b.date <= ? AND coalesce(b.end_date, b.date) >= ?
           ORDER BY b.date, coalesce(b.start_time, ''), b.id`,
        )
        .all(gid, ...sharedIds, uid, to, from) as Record<string, any>[];
      logRows = db
        .prepare(
          `SELECT l.* FROM v_habit_logs l JOIN bad_habits h ON h.id = l.habit_id
           WHERE (
             h.group_id = ? OR h.group_id IS NULL
             OR (h.group_id IN (${shPh}) AND l.user_id = ?)
           ) AND l.date <= ? AND coalesce(l.end_date, l.date) >= ?
           ORDER BY l.date, coalesce(l.start_time, ''), l.id`,
        )
        .all(gid, ...sharedIds, uid, to, from) as Record<string, any>[];
    } else {
      const sync = resolveTargetSync(db, gid);
      const taskClause = syncedTaskClause(sync.tasks);
      const habitClause = syncedHabitLogClause(sync.habits);
      partRows = db
        .prepare(
          `SELECT b.* FROM v_task_blocks b JOIN tasks t ON t.id = b.task_id
           WHERE (t.group_id = ? OR t.group_id IS NULL${taskClause.sql}) AND b.date <= ? AND coalesce(b.end_date, b.date) >= ?
           ORDER BY b.date, coalesce(b.start_time, ''), b.id`,
        )
        .all(gid, ...taskClause.params, to, from) as Record<string, any>[];
      logRows = db
        .prepare(
          `SELECT l.* FROM v_habit_logs l JOIN bad_habits h ON h.id = l.habit_id
           WHERE (h.group_id = ? OR h.group_id IS NULL${habitClause.sql}) AND l.date <= ? AND coalesce(l.end_date, l.date) >= ?
           ORDER BY l.date, coalesce(l.start_time, ''), l.id`,
        )
        .all(gid, ...habitClause.params, to, from) as Record<string, any>[];
    }
    const parts = partRows.map((r): CalendarItem => ({ type: "part", taskId: r.task_id, block: mapBlock(r) }));
    const events = listEvents(db, from, to, gid, sharedIds.length ? { userId: uid, sharedGroupIds: sharedIds } : undefined).map(
      (event): CalendarItem => ({ type: "event", event }),
    );
    const logs = logRows.map((r): CalendarItem => ({ type: "habit", log: mapHabitLog(r) }));
    return c.json([...parts, ...events, ...logs]);
  });

  app.post("/calendar-events", async (c) => {
    const b = await body(c);
    const title = v.str(b.title, "title", 200);
    if (!title) throw new HttpError(400, "title required");
    const date = v.date(b.date, "date");
    if (!date) throw new HttpError(400, "date required");
    const ordinary = !!b.ordinary;
    const kind = ordinary ? "other" : KINDS.includes(b.kind) ? (b.kind as EventKind) : "other";
    const status = b.status && ["planned", "done", "missed"].includes(b.status) ? b.status : undefined;
    let eventGroupId = c.get("groupId");
    if (b.groupId != null) {
      const requested = v.int(b.groupId, "groupId", 1, 1e9, false)!;
      if (!isGroupMember(db, requested, c.get("user").id)) throw new HttpError(403, "forbidden group");
      eventGroupId = requested;
    }
    const input = {
      title,
      note: v.str(b.note ?? "", "note", 5000),
      kind,
      date,
      endDate: spanEnd(date, b.endDate),
      startTime: v.time(b.startTime, "startTime"),
      endTime: v.time(b.endTime, "endTime"),
      attendeeIds: attendees(db, b.attendeeIds ?? [c.get("user").id], eventGroupId),
      sp: ordinary ? null : v.points(b.sp, "sp"),
      ordinary,
      groupId: eventGroupId,
      ...(status ? { status } : {}),
    };
    const userId = c.get("user").id;
    let created: number[];
    let activityViewers: number[] | null;
    if (b.repeat) {
      if (!FREQS.includes(b.repeat.freq)) throw new HttpError(400, "bad repeat.freq");
      const mask = v.int(b.repeat.weekdaysMask ?? 0, "weekdaysMask", 0, 127, false)!;
      if (b.repeat.freq === "weekly" && mask === 0) throw new HttpError(400, "weekdaysMask required");
      const rule = createEventRule(db, { ...input, freq: b.repeat.freq, weekdaysMask: mask, startDate: date }, userId);
      created = materializeEvents(db, date, addDays(date, 20), rule.id);
      activityViewers = eventViewerGroups(db, rule);
      emit(c, "eventRules.changed", { refresh: true }, activityViewers);
    } else {
      const ev = createEvent(db, input, userId);
      created = [ev.id];
      activityViewers = eventViewerGroups(db, ev);
    }
    for (const id of created) {
      const ev = getEvent(db, id);
      if (ev) emit(c, "calendarEvent.upsert", ev, eventViewerGroups(db, ev));
    }
    logActivity(
      db,
      c,
      "create",
      "event",
      created[0] ?? null,
      `"${title}" etkinliğini ekledi${b.repeat ? " (tekrarlı)" : ""}`,
      eventGroupId,
      activityViewers,
    );
    return c.json(created.map((id) => getEvent(db, id)), 201);
  });

  app.patch("/calendar-events/:id", async (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "calendarEvent", id)) throw new HttpError(404, "not found");
    const existing = getEvent(db, id);
    if (!existing) throw new HttpError(404, "not found");
    const b = await body(c);
    const patch: Record<string, unknown> = {};
    if ("title" in b) {
      patch.title = v.str(b.title, "title", 200);
      if (!patch.title) throw new HttpError(400, "title required");
    }
    if ("note" in b) patch.note = v.str(b.note ?? "", "note", 5000);
    if ("kind" in b) {
      if (!KINDS.includes(b.kind)) throw new HttpError(400, "bad kind");
      patch.kind = b.kind;
    }
    if ("date" in b) {
      const d = v.date(b.date, "date");
      if (!d) throw new HttpError(400, "date required");
      patch.date = d;
    }
    if ("startTime" in b) patch.startTime = v.time(b.startTime, "startTime");
    if ("endTime" in b) patch.endTime = v.time(b.endTime, "endTime");
    if ("endDate" in b) patch.endDate = spanEnd((patch.date as string) ?? existing.date, b.endDate);
    if ("status" in b) {
      if (!["planned", "done", "missed"].includes(b.status)) throw new HttpError(400, "bad status");
      patch.status = b.status;
    }
    if ("attendeeIds" in b) patch.attendeeIds = attendees(db, b.attendeeIds, existing.groupId ?? null);
    if ("ordinary" in b) patch.ordinary = !!b.ordinary;
    if ("sp" in b) patch.sp = v.points(b.sp, "sp");
    const viewersBefore = eventViewerGroups(db, existing);
    const ev = updateEvent(db, id, patch)!;
    const viewersAfter = eventViewerGroups(db, ev);
    const beforeList = viewersBefore ?? [c.get("groupId")];
    const afterList = viewersAfter ?? [c.get("groupId")];
    const afterSet = new Set(afterList);
    const lost = beforeList.filter((g) => !afterSet.has(g));
    if (lost.length > 0) emit(c, "calendarEvent.delete", { id }, lost);
    emit(c, "calendarEvent.upsert", ev, viewersAfter);
    return c.json(ev);
  });

  app.delete("/calendar-events/:id", (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "calendarEvent", id)) throw new HttpError(404, "not found");
    const ev = getEvent(db, id);
    if (!ev) throw new HttpError(404, "not found");
    const viewers = eventViewerGroups(db, ev);
    if (ev.ruleId) {
      // Keep the rule from creating it again: mark it missed instead of deleting.
      updateEvent(db, id, { status: "missed" });
      emit(c, "calendarEvent.upsert", getEvent(db, id), viewers);
    } else {
      db.prepare("DELETE FROM calendar_events WHERE id = ?").run(id);
      emit(c, "calendarEvent.delete", { id }, viewers);
    }
    logActivity(db, c, "delete", "event", id, `"${ev.title}" etkinliğini sildi`, ev.groupId, viewers);
    return c.json({ ok: true });
  });

  // Event rules (series)
  app.get("/event-rules", (c) => c.json(visibleEventRules(c)));

  const applyRule = (c: C, ruleId: number, prevRuleViewers?: number[] | null) => {
    const from = today();
    const existingIds = (
      db.prepare("SELECT id FROM v_calendar_events WHERE rule_id = ? AND status = 'planned' AND date >= ?").all(ruleId, from) as { id: number }[]
    ).map((r) => r.id);
    const beforeByEvent = eventViewerGroupsBatch(
      db,
      existingIds.map((eid) => getEvent(db, eid)).filter((e): e is CalendarEvent => e != null),
    );
    const { changed, removed } = syncFutureEvents(db, ruleId, from);
    const created = materializeEvents(db, from, addDays(from, 20), ruleId);
    for (const id of removed) emit(c, "calendarEvent.delete", { id }, beforeByEvent.get(id));
    const changedEvents = changed.map((id) => getEvent(db, id)).filter((e): e is CalendarEvent => e != null);
    const changedViewers = eventViewerGroupsBatch(db, changedEvents);
    for (const ev of changedEvents) {
      const id = ev.id;
      const after = changedViewers.get(id) ?? null;
      const before = beforeByEvent.get(id);
      if (before) {
        const afterSet = new Set(after ?? [c.get("groupId")]);
        const lost = before.filter((g) => !afterSet.has(g));
        if (lost.length > 0) emit(c, "calendarEvent.delete", { id }, lost);
      }
      emit(c, "calendarEvent.upsert", ev, after);
    }
    const createdEvents = created.map((id) => getEvent(db, id)).filter((e): e is CalendarEvent => e != null);
    const createdViewers = eventViewerGroupsBatch(db, createdEvents);
    for (const ev of createdEvents) emit(c, "calendarEvent.upsert", ev, createdViewers.get(ev.id));
    const rule = getEventRule(db, ruleId);
    const ruleViewers = mergeViewerGroups(prevRuleViewers, rule ? eventViewerGroups(db, rule) : null);
    emit(c, "eventRules.changed", { refresh: true }, ruleViewers);
  };

  app.patch("/event-rules/:id", async (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "eventRule", id)) throw new HttpError(404, "not found");
    const rule = getEventRule(db, id);
    if (!rule) throw new HttpError(404, "not found");
    const b = await body(c);
    const cols: Record<string, unknown> = {};
    if ("title" in b) {
      cols.title = v.str(b.title, "title", 200);
      if (!cols.title) throw new HttpError(400, "title required");
    }
    if ("note" in b) cols.note = v.str(b.note ?? "", "note", 5000);
    if ("kind" in b) {
      if (!KINDS.includes(b.kind)) throw new HttpError(400, "bad kind");
      cols.kind = b.kind;
    }
    if ("freq" in b) {
      if (!FREQS.includes(b.freq)) throw new HttpError(400, "bad freq");
      cols.freq = b.freq;
    }
    if ("weekdaysMask" in b) cols.weekdays_mask = v.int(b.weekdaysMask, "weekdaysMask", 0, 127, false);
    if ("startTime" in b) cols.start_time = v.time(b.startTime, "startTime");
    if ("endTime" in b) cols.end_time = v.time(b.endTime, "endTime");
    if ("active" in b) cols.active = b.active ? 1 : 0;
    if ("sp" in b) cols.sp = v.points(b.sp, "sp");
    const nextAttendees = "attendeeIds" in b ? attendees(db, b.attendeeIds, rule.groupId ?? null) : null;
    const prevRuleViewers = eventViewerGroups(db, rule);
    tx(db, () => {
      const keys = Object.keys(cols);
      if (keys.length)
        db.prepare(`UPDATE event_rules SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...(Object.values(cols) as any[]), id);
      if (nextAttendees) {
        db.prepare("DELETE FROM event_rule_attendees WHERE rule_id = ?").run(id);
        for (const u of nextAttendees) db.prepare("INSERT INTO event_rule_attendees (rule_id, user_id) VALUES (?, ?)").run(id, u);
      }
    });
    applyRule(c, id, prevRuleViewers);
    return c.json(getEventRule(db, id));
  });

  app.delete("/event-rules/:id", (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "eventRule", id)) throw new HttpError(404, "not found");
    const rule = getEventRule(db, id);
    if (!rule) throw new HttpError(404, "not found");
    const ruleViewers = eventViewerGroups(db, rule);
    db.prepare("UPDATE event_rules SET active = 0, deleted_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    applyRule(c, id, ruleViewers);
    logActivity(db, c, "delete", "event", null, `"${rule.title}" etkinlik serisini sildi`, rule.groupId, ruleViewers);
    return c.json({ ok: true });
  });

  // Tasks that have parts in a date range (weeks outside the open sprints).
  app.get("/calendar", (c) => {
    const { from, to } = range(c);
    const gid = c.get("groupId");
    const uid = c.get("user").id;
    const priv = isPersonalGroup(db, gid);
    const sharedIds = priv ? userOtherGroupIds(db, uid) : [];
    if (priv && sharedIds.length > 0) {
      const shPh = sharedIds.map(() => "?").join(",");
      return c.json(
        listTasks(
          db,
          `(
            t.group_id = ? OR t.group_id IS NULL
            OR (t.group_id IN (${shPh}) AND EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = ?))
          ) AND EXISTS (SELECT 1 FROM v_task_blocks b WHERE b.task_id = t.id AND b.date <= ? AND coalesce(b.end_date, b.date) >= ?) ORDER BY t.id`,
          gid,
          ...sharedIds,
          uid,
          to,
          from,
        ),
      );
    }
    const sync = resolveTargetSync(db, gid);
    const taskClause = syncedTaskClause(sync.tasks);
    return c.json(
      listTasks(
        db,
        `(t.group_id = ? OR t.group_id IS NULL${taskClause.sql}) AND EXISTS (SELECT 1 FROM v_task_blocks b WHERE b.task_id = t.id AND b.date <= ? AND coalesce(b.end_date, b.date) >= ?) ORDER BY t.id`,
        gid,
        ...taskClause.params,
        to,
        from,
      ),
    );
  });

  app.get("/busy", (c) => {
    const { from, to } = range(c);
    materializeEvents(db, from, to);
    return c.json(listUsers(db).map((u) => ({ userId: u.id, hours: busyHours(db, u.id, from, to) })));
  });

  // Convert a task into a recurring rule.
  app.post("/tasks/:id/to-recurring", async (c) => {
    const taskId = idParam(c);
    const userId = c.get("user").id;
    const task = getTask(db, taskId);
    if (!task || !canAccessRecord(db, userId, "task", taskId)) throw new HttpError(404, "not found");
    if (task.recurringRuleId) throw new HttpError(409, "task is already recurring");
    const b = await body(c);
    const timesPerWeek = "timesPerWeek" in b ? v.int(b.timesPerWeek, "timesPerWeek", 1, 7) : null;
    const dayOfMonth = !timesPerWeek && "dayOfMonth" in b ? v.int(b.dayOfMonth, "dayOfMonth", 1, 31) : null;
    let freq: RecurringFreq;
    let mask: number;
    if (timesPerWeek || dayOfMonth) {
      freq = "weekly";
      mask = 0;
    } else {
      if (!FREQS.includes(b.freq)) throw new HttpError(400, "bad freq");
      freq = b.freq;
      mask = v.int(b.weekdaysMask ?? 0, "weekdaysMask", 0, 127, false)!;
      if (freq === "weekly" && mask === 0) throw new HttpError(400, "weekdaysMask required");
    }
    const title = "title" in b ? v.str(b.title, "title", 200) : task.title;
    if (!title) throw new HttpError(400, "title required");
    const description = "description" in b ? v.str(b.description ?? "", "description", 5000) : task.description;
    const gid = task.groupId ?? c.get("groupId");
    const categoryId = "categoryId" in b ? v.int(b.categoryId, "categoryId", 1, 1e9) : task.categoryId;
    if (
      "categoryId" in b &&
      categoryId != null &&
      (!canAccessRecord(db, userId, "category", categoryId) || !sameGroup(db, "categories", categoryId, gid))
    )
      throw new HttpError(400, "categoryId invalid");
    const active = "active" in b ? (b.active ? 1 : 0) : 1;
    const startTime = timesPerWeek ? null : "startTime" in b ? v.time(b.startTime, "startTime") : task.startTime;
    const endTime = startTime ? ("endTime" in b ? v.time(b.endTime, "endTime") : task.endTime) : null;
    const assignees = "assigneeIds" in b ? v.ids(b.assigneeIds, "assigneeIds") : task.assigneeIds;
    if (!assignees.length) throw new HttpError(400, "assigneeIds required");
    if (!usersInGroup(db, assignees, gid)) throw new HttpError(400, "assigneeIds invalid");
    const defaultSp = "defaultSp" in b ? v.points(b.defaultSp, "defaultSp") : task.sp;
    const ruleLike = { freq, weekdaysMask: mask, dayOfMonth };

    const masterId = linkOrCreateMaster(db, "recurring", title);
    const { ruleId, linked } = tx(db, () => {
      const res = db
        .prepare(
          `INSERT INTO recurring_rules (title, description, category_id, freq, weekdays_mask, times_per_week, day_of_month, start_time, end_time, default_sp, active, created_by, group_id, master_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(title, description, categoryId, freq, mask, timesPerWeek, dayOfMonth, startTime, endTime, defaultSp, active, c.get("user").id, gid, masterId);
      const ruleId = Number(res.lastInsertRowid);
      for (const u of assignees) db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(ruleId, u);
      // A dated task on a day the rule hits becomes that day's occurrence (one part only).
      const linked =
        !timesPerWeek &&
        !!task.date &&
        task.sprintId !== null &&
        task.blocks.length <= 1 &&
        ruleHitsDate(ruleLike, task.date);
      if (linked)
        db.prepare("UPDATE tasks SET recurring_rule_id = ?, occurrence_date = ? WHERE id = ?").run(ruleId, task.date, taskId);
      const from = today();
      const activeSprint = getSprintByStatus(db, "active", gid);
      const planned = getPlanningSprint(db, gid);
      if (activeSprint) generateOccurrences(db, activeSprint.id, from, ruleId);
      if (planned?.groomedAt) generateOccurrences(db, planned.id, from, ruleId);
      return { ruleId, linked };
    });

    const rule = getRule(db, ruleId)!;
    const ruleViewers = recurringViewerGroups(db, rule);
    const ruleTasks = listTasks(db, "t.recurring_rule_id = ?", ruleId);
    const ruleTaskViewers = taskViewerGroupsBatch(db, ruleTasks);
    for (const t of ruleTasks) emit(c, "task.upsert", t, ruleTaskViewers.get(t.id));
    emit(c, "recurring.changed", { refresh: true }, ruleViewers);
    logActivity(db, c, "create", "recurring", ruleId, `"${shortTitle(task)}" görevini tekrarlayana çevirdi`, rule.groupId, ruleViewers);
    return c.json({ rule, linked }, 201);
  });

  // Reusable presets for ordinary daily activities ("Günlük iş").
  app.get("/ordinary-presets", (c) => c.json(listOrdinaryPresets(db, visibleGroupIdsFor(db, c.get("groupId"), "sync_ordinary"))));
  app.post("/ordinary-presets", async (c) => {
    const b = await body(c);
    const name = v.str(b.name, "name", 80);
    if (!name) throw new HttpError(400, "name required");
    const gid = c.get("groupId");
    const preset = createOrdinaryPreset(db, name, gid);
    emit(c, "ordinaryPresets.changed", { refresh: true }, syncedGroupViewers(db, gid, "sync_ordinary"));
    return c.json(preset, 201);
  });
  app.delete("/ordinary-presets/:id", (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "ordinaryPreset", id)) throw new HttpError(404, "not found");
    const presetGroup = (db.prepare("SELECT group_id FROM ordinary_presets WHERE id = ?").get(id) as { group_id: number | null } | undefined)?.group_id ?? c.get("groupId");
    if (!deleteOrdinaryPreset(db, id)) throw new HttpError(404, "not found");
    emit(c, "ordinaryPresets.changed", { refresh: true }, syncedGroupViewers(db, presetGroup, "sync_ordinary"));
    return c.json({ ok: true });
  });

  return app;
}
