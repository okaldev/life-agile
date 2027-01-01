// Task, checklist and comment routes. See openwiki/api.md.
import { Hono } from "hono";
import type { Task } from "../../../shared/types.ts";
import type { AppEnv } from "../auth/auth.ts";
import type { DB } from "../db/db.ts";
import { nowIso, tx } from "../db/db.ts";
import { getSprintByStatus, getTask, getTaskDetail, listComments, listTasks, mapChecklist, mapComment, setAssignees } from "../db/repo.ts";
import { addBlock, deleteBlock, followTaskStatus, getBlock, setBlockStatus, updateBlockTime } from "../domain/blocks.ts";
import { canAccessRecord, sameGroup, usersInGroup } from "../domain/authz.ts";
import { isGroupMember, isPersonalGroup, resolveTargetSync, syncedTaskClause, userOtherGroupIds } from "../domain/groups.ts";
import { diffTask, listHistory, recordHistory } from "../domain/history.ts";
import {
  assertWeekDate,
  ensureWeekForDate,
  getPlanningSprint,
  PastWeekError,
  settleDoneTask,
  trackPlanningSessionMove,
} from "../domain/sprint.ts";
import { today, weekStart } from "../domain/time.ts";
import { groupAndPersonalHubs, taskViewerGroups, taskViewerGroupsBatch } from "../domain/visibility.ts";
import { hooks } from "../hooks.ts";
import { body, type C, emit, HttpError, idParam, logActivity, shortTitle, spanEnd, v } from "./common.ts";

/** New tasks start with "Düşük" (low) priority. */
export const DEFAULT_PRIORITY = 1;

const STATUS_TR: Record<string, string> = { todo: "Yapılacak", in_progress: "Devam ediyor", done: "Tamamlandı" };

function validUsers(db: DB, ids: number[], groupId: number | null): number[] {
  if (ids.length === 0 || !usersInGroup(db, ids, groupId)) throw new HttpError(400, "assigneeIds invalid");
  return ids;
}

/** weekStart is an explicit null (backlog) or a real calendar date in strict YYYY-MM-DD format. */
function parseWeekStart(x: unknown): string | null {
  if (x === null) return null;
  try {
    return assertWeekDate(x);
  } catch (e) {
    if (e instanceof PastWeekError) throw new HttpError(400, e.message);
    throw e;
  }
}

/** Validates referenced epicId, categoryId, and sprintId are accessible to the caller and belong to `groupId`. */
function checkTaskRefs(
  db: DB,
  userId: number,
  groupId: number | null,
  cols: Record<string, unknown>,
  prevSprintId?: number | null,
): void {
  if (
    cols.epic_id != null &&
    (!canAccessRecord(db, userId, "epic", cols.epic_id as number) || !sameGroup(db, "epics", cols.epic_id as number, groupId))
  )
    throw new HttpError(400, "epicId invalid");
  if (
    cols.category_id != null &&
    (!canAccessRecord(db, userId, "category", cols.category_id as number) ||
      !sameGroup(db, "categories", cols.category_id as number, groupId))
  )
    throw new HttpError(400, "categoryId invalid");
  if (
    cols.sprint_id != null &&
    (!canAccessRecord(db, userId, "sprint", cols.sprint_id as number) ||
      !sameGroup(db, "sprints", cols.sprint_id as number, groupId))
  )
    throw new HttpError(400, "sprintId invalid");
  if (cols.sprint_id != null && cols.sprint_id !== prevSprintId) {
    const sp = db
      .prepare("SELECT id, start_date, status, group_id FROM sprints WHERE id = ?")
      .get(cols.sprint_id as number) as
      | { id: number; start_date: string; status: string; group_id: number | null }
      | undefined;
    if (sp) {
      if (sp.status === "closed") throw new HttpError(400, "cannot attach task to a past week");
      const active = getSprintByStatus(db, "active", sp.group_id);
      const curMonday = active ? weekStart(active.startDate) : weekStart(today());
      if (weekStart(sp.start_date) < curMonday && !(sp.group_id === null && !active && sp.status === "planned")) {
        throw new HttpError(400, "cannot attach task to a past week");
      }
    }
  }
}

function activeSprintId(db: DB, groupId?: number | null): number | null {
  const r = groupId
    ? (db.prepare("SELECT id FROM sprints WHERE status = 'active' AND (group_id = ? OR group_id IS NULL) ORDER BY id DESC LIMIT 1").get(groupId) as { id: number } | undefined)
    : (db.prepare("SELECT id FROM sprints WHERE status = 'active' ORDER BY id DESC LIMIT 1").get() as { id: number } | undefined);
  return r?.id ?? null;
}

function nextBacklogRank(db: DB): number {
  const r = db.prepare("SELECT coalesce(max(backlog_rank), 0) + 1 AS r FROM tasks WHERE sprint_id IS NULL").get() as {
    r: number;
  };
  return r.r;
}

/** Maps a partial request body to column updates. */
function columnsFrom(b: Record<string, any>): Record<string, unknown> {
  const cols: Record<string, unknown> = {};
  if ("title" in b) {
    const t = v.str(b.title, "title", 200);
    if (!t) throw new HttpError(400, "title required");
    cols.title = t;
  }
  if ("description" in b) cols.description = v.str(b.description ?? "", "description", 20000);
  if ("categoryId" in b) cols.category_id = v.int(b.categoryId, "categoryId", 1, 1e9);
  if ("epicId" in b) cols.epic_id = v.int(b.epicId, "epicId", 1, 1e9);
  if ("sprintId" in b) cols.sprint_id = v.int(b.sprintId, "sprintId", 1, 1e9);
  if ("status" in b) {
    if (!["todo", "in_progress", "done"].includes(b.status)) throw new HttpError(400, "bad status");
    cols.status = b.status;
  }
  if ("sp" in b) cols.points = v.points(b.sp, "sp");
  if ("priority" in b) cols.priority = v.int(b.priority, "priority", 0, 3, false);
  if ("dueDate" in b) cols.due_date = v.date(b.dueDate, "dueDate");
  if ("date" in b) cols.date = v.date(b.date, "date");
  if ("startTime" in b) cols.start_time = v.time(b.startTime, "startTime");
  if ("endTime" in b) cols.end_time = v.time(b.endTime, "endTime");
  if ("unplanned" in b) cols.unplanned_at = b.unplanned ? nowIso() : null;
  if ("cancelled" in b) cols.cancelled_at = b.cancelled ? nowIso() : null;
  if ("progressManual" in b) cols.progress_manual = v.int(b.progressManual, "progressManual", 0, 100);
  if ("backlogRank" in b) {
    if (typeof b.backlogRank !== "number") throw new HttpError(400, "bad backlogRank");
    cols.backlog_rank = b.backlogRank;
  }
  return cols;
}

type Schedule = { date?: string | null; endDate?: string | null; startTime?: string | null; endTime?: string | null };

/**
 * Takes date/start/end out of the column updates. Since schema v2 they live in task_blocks;
 * the task columns are only a cache of the first part (domain/blocks.ts syncTaskSchedule).
 */
function takeSchedule(cols: Record<string, unknown>): Schedule | null {
  const s: Schedule = {};
  let any = false;
  for (const [col, key] of [["date", "date"], ["start_time", "startTime"], ["end_time", "endTime"]] as const) {
    if (col in cols) {
      s[key] = cols[col] as string | null;
      delete cols[col];
      any = true;
    }
  }
  return any ? s : null;
}

/** Applies a single-part schedule change (old API shape). Tasks with several parts must use the part routes. */
function applySchedule(db: DB, task: Task, s: Schedule): void {
  const blocks = task.blocks;
  if (blocks.length > 1) throw new HttpError(409, "task has several calendar parts");
  const date = s.date !== undefined ? s.date : (blocks[0]?.date ?? null);
  if (!date) {
    if (blocks[0]) deleteBlock(db, blocks[0].id);
    return;
  }
  if (blocks[0]) updateBlockTime(db, blocks[0].id, { date, startTime: s.startTime, endTime: s.endTime });
  else
    addBlock(db, task.id, {
      date,
      startTime: s.startTime ?? null,
      endTime: s.endTime ?? null,
      status: task.status === "done" ? "done" : "planned",
    });
}

/** Sets started_at / done_at on status change. */
function normalize(prev: Task | null, cols: Record<string, unknown>): void {
  if ("status" in cols && cols.status !== prev?.status) {
    if (cols.status === "in_progress" && !prev?.startedAt) cols.started_at = nowIso();
    cols.done_at = cols.status === "done" ? nowIso() : null;
    // Working on a cancelled task again brings it back.
    if (prev?.cancelledAt && !("cancelled_at" in cols)) cols.cancelled_at = null;
  }
  // A done task cannot be cancelled (openwiki/requirements.md, Tasks).
  if (cols.cancelled_at && (cols.status ?? prev?.status) === "done") throw new HttpError(400, "a done task cannot be cancelled");
}

function mapCategoryToGroup(db: DB, categoryId: number | null, targetGroupId: number): number | null {
  if (categoryId == null) return null;
  const old = db.prepare("SELECT name, group_id FROM categories WHERE id = ?").get(categoryId) as { name: string; group_id: number | null } | undefined;
  if (!old) return null;
  if (old.group_id === targetGroupId) return categoryId;
  const match = db
    .prepare("SELECT id FROM categories WHERE group_id = ? AND lower(name) = lower(?) AND archived = 0 LIMIT 1")
    .get(targetGroupId, old.name) as { id: number } | undefined;
  return match ? match.id : null;
}

function parseQueryInt(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!/^-?\d+$/.test(raw)) throw new HttpError(400, `bad ${name}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new HttpError(400, `bad ${name}`);
  return n;
}

export function taskRoutes(db: DB): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/tasks", (c) => {
    if (c.req.query("backlog")) {
      const gid = c.get("groupId");
      const uid = c.get("user").id;
      if (isPersonalGroup(db, gid)) {
        const otherIds = userOtherGroupIds(db, uid);
        if (otherIds.length > 0) {
          const ph = otherIds.map(() => "?").join(",");
          return c.json(
            listTasks(
              db,
              `t.sprint_id IS NULL AND (t.group_id = ? OR t.group_id IS NULL OR (t.group_id IN (${ph}) AND EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = ?))) ORDER BY t.backlog_rank, t.id`,
              gid,
              ...otherIds,
              uid,
            ),
          );
        }
        return c.json(listTasks(db, "t.sprint_id IS NULL AND (t.group_id = ? OR t.group_id IS NULL) ORDER BY t.backlog_rank, t.id", gid));
      }
      const sync = resolveTargetSync(db, gid);
      const clause = syncedTaskClause(sync.tasks);
      return c.json(
        listTasks(
          db,
          `t.sprint_id IS NULL AND (t.group_id = ? OR t.group_id IS NULL${clause.sql}) ORDER BY t.backlog_rank, t.id`,
          gid,
          ...clause.params,
        ),
      );
    }
    const sprintId = Number(c.req.query("sprintId"));
    if (!sprintId) throw new HttpError(400, "sprintId or backlog required");
    if (!Number.isInteger(sprintId) || sprintId <= 0 || !canAccessRecord(db, c.get("user").id, "sprint", sprintId))
      throw new HttpError(404, "not found");
    return c.json(
      listTasks(db, "t.sprint_id = ? AND (t.group_id IS (SELECT group_id FROM sprints WHERE id = ?) OR t.group_id IS NULL OR (SELECT group_id FROM sprints WHERE id = ?) IS NULL) ORDER BY t.id", sprintId, sprintId, sprintId),
    );
  });

  app.get("/tasks/:id/history", (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "task", id)) throw new HttpError(404, "not found");
    return c.json(listHistory(db, id));
  });

  app.get("/tasks/:id", (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "task", id)) throw new HttpError(404, "not found");
    const t = getTaskDetail(db, id);
    if (!t) throw new HttpError(404, "not found");
    return c.json(t);
  });

  app.post("/tasks", async (c) => {
    const b = await body(c);
    const user = c.get("user");
    if (!("title" in b)) throw new HttpError(400, "title required");
    const cols = columnsFrom(b);
    let gid = c.get("groupId");
    if (b.groupId != null) {
      const requested = v.int(b.groupId, "groupId", 1, 1e9, false)!;
      if (!isGroupMember(db, requested, user.id)) throw new HttpError(403, "forbidden group");
      gid = requested;
    }
    const assignees = validUsers(db, v.ids(b.assigneeIds ?? [user.id], "assigneeIds"), gid);
    if (gid !== c.get("groupId")) {
      if (cols.category_id != null) {
        if (!canAccessRecord(db, user.id, "category", cols.category_id as number)) throw new HttpError(400, "categoryId invalid");
        cols.category_id = mapCategoryToGroup(db, cols.category_id as number, gid);
      }
      // The new-task dialog keeps the active workspace's epic when another workspace is chosen.
      if (cols.epic_id != null) {
        if (!canAccessRecord(db, user.id, "epic", cols.epic_id as number)) throw new HttpError(400, "epicId invalid");
        if (!sameGroup(db, "epics", cols.epic_id as number, gid)) cols.epic_id = null;
      }
      if (cols.sprint_id != null) {
        if (!canAccessRecord(db, user.id, "sprint", cols.sprint_id as number)) throw new HttpError(400, "sprintId invalid");
        const sp = db.prepare("SELECT group_id, status FROM sprints WHERE id = ?").get(cols.sprint_id as number) as
          | { group_id: number | null; status: string }
          | undefined;
        if (!sp || sp.group_id !== gid) {
          cols.sprint_id = sp?.status === "active" ? activeSprintId(db, gid) : null;
        }
      }
    }
    const hasWeekStart = "weekStart" in b;
    const reqWeekStart = hasWeekStart ? parseWeekStart(b.weekStart) : undefined;
    if (hasWeekStart && reqWeekStart === null && !("sprint_id" in cols)) cols.sprint_id = null;
    checkTaskRefs(db, user.id, gid, cols);
    const schedule = takeSchedule(cols);
    normalize(null, cols);
    if (!("priority" in cols)) cols.priority = DEFAULT_PRIORITY;
    const now = nowIso();
    Object.assign(cols, { group_id: gid, created_by: user.id, created_at: now, updated_at: now });
    let createdWeek = false;
    const id = tx(db, () => {
      if (reqWeekStart) {
        try {
          const resolved = ensureWeekForDate(db, gid, reqWeekStart);
          cols.sprint_id = resolved.sprint.id;
          createdWeek = resolved.created;
        } catch (e) {
          if (e instanceof PastWeekError) throw new HttpError(400, e.message);
          throw e;
        }
      }
      if (!cols.sprint_id && !("backlog_rank" in cols)) cols.backlog_rank = nextBacklogRank(db);
      if (!("unplanned_at" in cols) && cols.sprint_id && cols.sprint_id === activeSprintId(db, gid)) cols.unplanned_at = nowIso();
      const keys = Object.keys(cols);
      const res = db
        .prepare(`INSERT INTO tasks (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`)
        .run(...(Object.values(cols) as any[]));
      const id = Number(res.lastInsertRowid);
      setAssignees(db, id, assignees);
      trackPlanningSessionMove(db, id, null, (cols.sprint_id as number | null) ?? null);
      if (schedule?.date) {
        applySchedule(db, getTask(db, id)!, schedule);
        // New task over several days: its one part spans them (no times).
        const endDate = spanEnd(schedule.date, b.endDate);
        if (endDate) {
          const part = getTask(db, id)!.blocks[0];
          if (part) updateBlockTime(db, part.id, { endDate });
        }
      }
      return id;
    });
    const task = getTask(db, id)!;
    const viewers = taskViewerGroups(db, task);
    recordHistory(db, id, user.id, [{ field: "created", oldValue: null, newValue: null }]);
    if (createdWeek) {
      emit(
        c,
        "sprint.changed",
        { activeSprint: getSprintByStatus(db, "active", gid), plannedSprint: getPlanningSprint(db, gid) },
        groupAndPersonalHubs(db, gid),
      );
    }
    emit(c, "task.upsert", task, viewers);
    logActivity(db, c, "create", "task", id, `"${shortTitle(task)}" görevini oluşturdu`, task.groupId, viewers);
    hooks.onAssigned(task, user.id, task.assigneeIds);
    return c.json(task, 201);
  });

  app.patch("/tasks/:id", async (c) => {
    const id = idParam(c);
    const userId = c.get("user").id;
    const prev = getTask(db, id);
    if (!prev || !canAccessRecord(db, userId, "task", id)) throw new HttpError(404, "not found");
    const b = await body(c);
    const cols = columnsFrom(b);
    let targetGid: number | null = prev.groupId ?? null;
    if ("groupId" in b && b.groupId != null) {
      const nextGid = v.int(b.groupId, "groupId", 1, 1e9, false)!;
      if (!isGroupMember(db, nextGid, userId)) throw new HttpError(403, "forbidden group");
      if (nextGid !== prev.groupId) {
        if (
          !("assigneeIds" in b) &&
          prev.assigneeIds.length > 0 &&
          !usersInGroup(db, prev.assigneeIds, nextGid)
        ) {
          throw new HttpError(
            400,
            "Görev taşınamadı: atanan kişilerden biri hedef çalışma alanının üyesi değil. Önce atanan kişileri değiştirin veya taşıma isteğinde hedef alanın üyelerini atayın.",
          );
        }
        targetGid = nextGid;
        cols.group_id = nextGid;
        // Explicit non-null refs stay as sent and are validated by checkTaskRefs below. Unsent refs remap or clear.
        if (!("sprint_id" in cols)) cols.sprint_id = null;
        if (!("category_id" in cols)) cols.category_id = mapCategoryToGroup(db, prev.categoryId, nextGid);
        if (!("epic_id" in cols) && prev.epicId != null && !sameGroup(db, "epics", prev.epicId, nextGid)) cols.epic_id = null;
      }
    }
    const hasWeekStart = "weekStart" in b;
    const reqWeekStart = hasWeekStart ? parseWeekStart(b.weekStart) : undefined;
    if (hasWeekStart && reqWeekStart === null && !("sprint_id" in cols)) cols.sprint_id = null;
    checkTaskRefs(db, userId, targetGid, cols, prev.sprintId);
    const schedule = takeSchedule(cols);
    if (schedule && prev.blocks.length > 1) throw new HttpError(409, "task has several calendar parts");
    normalize(prev, cols);
    const assignees = "assigneeIds" in b ? validUsers(db, v.ids(b.assigneeIds, "assigneeIds"), targetGid) : null;
    const viewersBefore = taskViewerGroups(db, prev);
    cols.updated_at = nowIso();
    let createdWeek = false;
    tx(db, () => {
      if (reqWeekStart) {
        try {
          const resolved = ensureWeekForDate(db, targetGid, reqWeekStart);
          cols.sprint_id = resolved.sprint.id;
          createdWeek = resolved.created;
        } catch (e) {
          if (e instanceof PastWeekError) throw new HttpError(400, e.message);
          throw e;
        }
      }
      if ("sprint_id" in cols && cols.sprint_id === null && prev.sprintId !== null && !("backlog_rank" in cols))
        cols.backlog_rank = nextBacklogRank(db);
      // Moving into the running sprint is unplanned work; leaving it clears the mark.
      if ("sprint_id" in cols && cols.sprint_id !== prev.sprintId && !("unplanned_at" in cols))
        cols.unplanned_at = cols.sprint_id && cols.sprint_id === activeSprintId(db, targetGid) ? nowIso() : null;
      const keys = Object.keys(cols);
      db.prepare(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(
        ...(Object.values(cols) as any[]),
        id,
      );
      if ("sprint_id" in cols) {
        trackPlanningSessionMove(db, id, prev.sprintId, (cols.sprint_id as number | null) ?? null);
      }
      if (assignees) setAssignees(db, id, assignees);
      if (schedule) applySchedule(db, getTask(db, id)!, schedule);
      if ("status" in cols && cols.status !== prev.status) followTaskStatus(db, id, cols.status as string);
      settleDoneTask(db, id);
    });
    const task = getTask(db, id)!;
    recordHistory(db, id, c.get("user").id, diffTask(prev, task));
    const viewersAfter = taskViewerGroups(db, task);
    const beforeList = viewersBefore ?? [c.get("groupId")];
    const afterList = viewersAfter ?? [c.get("groupId")];
    const afterSet = new Set(afterList);
    const lost = beforeList.filter((g) => !afterSet.has(g));
    if (createdWeek && targetGid != null) {
      emit(
        c,
        "sprint.changed",
        { activeSprint: getSprintByStatus(db, "active", targetGid), plannedSprint: getPlanningSprint(db, targetGid) },
        groupAndPersonalHubs(db, targetGid),
      );
    }
    if (lost.length > 0) emit(c, "task.delete", { id }, lost);
    emit(c, "task.upsert", task, viewersAfter);
    if (!!prev.cancelledAt !== !!task.cancelledAt)
      logActivity(db, c, "cancel", "task", id, `"${shortTitle(task)}" ${task.cancelledAt ? "görevini iptal etti" : "görevinin iptalini geri aldı"}`, task.groupId, viewersAfter);
    else if (prev.status !== task.status)
      logActivity(db, c, "status", "task", id, `"${shortTitle(task)}" → ${STATUS_TR[task.status]}`, task.groupId, viewersAfter);
    else if (prev.sprintId !== task.sprintId)
      logActivity(db, c, "move", "task", id, `"${shortTitle(task)}" ${task.sprintId ? "sprinte" : "backloga"} taşıdı`, task.groupId, viewersAfter);
    if (assignees) {
      const added = assignees.filter((u) => !prev.assigneeIds.includes(u));
      if (added.length) hooks.onAssigned(task, c.get("user").id, added);
    }
    return c.json(task);
  });

  app.delete("/tasks/:id", (c) => {
    const id = idParam(c);
    const prev = getTask(db, id);
    if (!prev || !canAccessRecord(db, c.get("user").id, "task", id)) throw new HttpError(404, "not found");
    const viewers = taskViewerGroups(db, prev);
    db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    emit(c, "task.delete", { id }, viewers);
    logActivity(db, c, "delete", "task", id, `"${shortTitle(prev)}" görevini sildi`, prev.groupId, viewers);
    return c.json({ ok: true });
  });

  app.post("/backlog/reorder", async (c) => {
    const ids = v.ids((await body(c)).ids, "ids");
    const userId = c.get("user").id;
    for (const id of ids) {
      if (!canAccessRecord(db, userId, "task", id)) throw new HttpError(404, "not found");
    }
    tx(db, () => {
      const upd = db.prepare("UPDATE tasks SET backlog_rank = ? WHERE id = ? AND sprint_id IS NULL");
      ids.forEach((id, i) => upd.run(i + 1, id));
    });
    if (ids.length) {
      const tasks = listTasks(db, `t.sprint_id IS NULL AND t.id IN (${ids.map(() => "?").join(",")})`, ...ids);
      const viewers = taskViewerGroupsBatch(db, tasks);
      for (const t of tasks) emit(c, "task.upsert", t, viewers.get(t.id));
    }
    return c.json({ ok: true });
  });

  // Calendar parts (blocks)
  app.post("/tasks/:id/blocks", async (c) => {
    const taskId = idParam(c);
    const task = getTask(db, taskId);
    if (!task || !canAccessRecord(db, c.get("user").id, "task", taskId)) throw new HttpError(404, "not found");
    const b = await body(c);
    const date = v.date(b.date, "date");
    if (!date) throw new HttpError(400, "date required");
    const block = addBlock(db, taskId, {
      date,
      endDate: spanEnd(date, b.endDate),
      startTime: v.time(b.startTime, "startTime"),
      endTime: v.time(b.endTime, "endTime"),
    });
    recordHistory(db, taskId, c.get("user").id, [
      { field: "part.add", oldValue: null, newValue: { date: block.date, startTime: block.startTime, endTime: block.endTime } },
    ]);
    const updated = getTask(db, taskId)!;
    const viewers = taskViewerGroups(db, updated);
    emit(c, "task.upsert", updated, viewers);
    if (task.blocks.length >= 1) logActivity(db, c, "split", "task", taskId, `"${shortTitle(task)}" görevine takvim parçası ekledi`, updated.groupId, viewers);
    return c.json(block, 201);
  });

  app.patch("/blocks/:id", async (c) => {
    const id = idParam(c);
    const prev = getBlock(db, id);
    if (!prev || !canAccessRecord(db, c.get("user").id, "task", prev.taskId)) throw new HttpError(404, "not found");
    const taskBefore = getTask(db, prev.taskId)!;
    const b = await body(c);
    const time: Schedule = {};
    if ("date" in b) {
      const d = v.date(b.date, "date");
      if (!d) throw new HttpError(400, "date required");
      time.date = d;
    }
    if ("startTime" in b) time.startTime = v.time(b.startTime, "startTime");
    if ("endTime" in b) time.endTime = v.time(b.endTime, "endTime");
    if ("endDate" in b) time.endDate = spanEnd((time.date as string) ?? prev.date, b.endDate);
    tx(db, () => {
      if (Object.keys(time).length) updateBlockTime(db, id, time as { date?: string; endDate?: string | null; startTime?: string | null; endTime?: string | null });
      if ("status" in b) {
        if (!["planned", "done", "missed"].includes(b.status)) throw new HttpError(400, "bad status");
        setBlockStatus(db, id, b.status);
        settleDoneTask(db, prev.taskId);
      }
    });
    const task = getTask(db, prev.taskId)!;
    const after = getBlock(db, id)!;
    const partChanges = [];
    if (after.status !== prev.status)
      partChanges.push({ field: "part.status", oldValue: { date: prev.date, status: prev.status }, newValue: { date: after.date, status: after.status } });
    if (after.date !== prev.date || after.startTime !== prev.startTime || after.endTime !== prev.endTime)
      partChanges.push({
        field: "part.move",
        oldValue: { date: prev.date, startTime: prev.startTime, endTime: prev.endTime },
        newValue: { date: after.date, startTime: after.startTime, endTime: after.endTime },
      });
    recordHistory(db, task.id, c.get("user").id, [...partChanges, ...diffTask(taskBefore, task).filter((x) => x.field !== "progressManual")]);
    const viewers = taskViewerGroups(db, task);
    emit(c, "task.upsert", task, viewers);
    if ("status" in b && b.status !== prev.status && b.status !== "planned")
      logActivity(db, c, "mark", "task", task.id, `"${shortTitle(task)}" ${b.status === "done" ? "yapıldı" : "yapılmadı"} olarak işaretledi`, task.groupId, viewers);
    return c.json(getBlock(db, id));
  });

  app.delete("/blocks/:id", (c) => {
    const id = idParam(c);
    const before = getBlock(db, id);
    if (!before || !canAccessRecord(db, c.get("user").id, "task", before.taskId)) throw new HttpError(404, "not found");
    const taskId = deleteBlock(db, id);
    if (taskId === null) throw new HttpError(404, "not found");
    recordHistory(db, taskId, c.get("user").id, [
      { field: "part.remove", oldValue: { date: before.date, startTime: before.startTime, endTime: before.endTime }, newValue: null },
    ]);
    const task = getTask(db, taskId)!;
    emit(c, "task.upsert", task, taskViewerGroups(db, task));
    return c.json({ ok: true });
  });

  // Checklist
  const touch = (c: C, taskId: number): Task | null => {
    db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(nowIso(), taskId);
    const t = getTask(db, taskId);
    if (t) emit(c, "task.upsert", t, taskViewerGroups(db, t));
    return t;
  };

  app.post("/tasks/:id/checklist", async (c) => {
    const taskId = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "task", taskId)) throw new HttpError(404, "not found");
    const text = v.str((await body(c)).text, "text", 500);
    if (!text) throw new HttpError(400, "text required");
    const res = db
      .prepare(
        `INSERT INTO checklist_items (task_id, text, rank)
         VALUES (?, ?, (SELECT coalesce(max(rank), 0) + 1 FROM checklist_items WHERE task_id = ?))`,
      )
      .run(taskId, text, taskId);
    recordHistory(db, taskId, c.get("user").id, [{ field: "checklist.add", oldValue: null, newValue: text }]);
    touch(c, taskId);
    return c.json(mapChecklist(db.prepare("SELECT * FROM checklist_items WHERE id = ?").get(res.lastInsertRowid) as any), 201);
  });

  app.patch("/checklist/:id", async (c) => {
    const id = idParam(c);
    const row = db.prepare("SELECT * FROM checklist_items WHERE id = ?").get(id) as any;
    if (!row || !canAccessRecord(db, c.get("user").id, "task", row.task_id)) throw new HttpError(404, "not found");
    const b = await body(c);
    if ("text" in b) db.prepare("UPDATE checklist_items SET text = ? WHERE id = ?").run(v.str(b.text, "text", 500), id);
    if ("done" in b && !!b.done !== !!row.done) {
      db.prepare("UPDATE checklist_items SET done = ? WHERE id = ?").run(b.done ? 1 : 0, id);
      recordHistory(db, row.task_id, c.get("user").id, [{ field: "checklist.done", oldValue: !!row.done, newValue: { text: row.text, done: !!b.done } }]);
    }
    touch(c, row.task_id);
    return c.json(mapChecklist(db.prepare("SELECT * FROM checklist_items WHERE id = ?").get(id) as any));
  });

  app.delete("/checklist/:id", (c) => {
    const id = idParam(c);
    const row = db.prepare("SELECT * FROM checklist_items WHERE id = ?").get(id) as any;
    if (!row || !canAccessRecord(db, c.get("user").id, "task", row.task_id)) throw new HttpError(404, "not found");
    db.prepare("DELETE FROM checklist_items WHERE id = ?").run(id);
    touch(c, row.task_id);
    return c.json({ ok: true });
  });

  // Comments
  app.get("/tasks/:id/comments", (c) => {
    const taskId = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "task", taskId)) throw new HttpError(404, "not found");
    const limit = Math.max(1, Math.min(200, parseQueryInt(c.req.query("limit"), "limit", 50)));
    const offset = Math.max(0, parseQueryInt(c.req.query("offset"), "offset", 0));
    return c.json(listComments(db, taskId, limit, offset));
  });

  app.post("/tasks/:id/comments", async (c) => {
    const taskId = idParam(c);
    const task = getTask(db, taskId);
    if (!task || !canAccessRecord(db, c.get("user").id, "task", taskId)) throw new HttpError(404, "not found");
    const text = v.str((await body(c)).body, "body", 5000);
    if (!text) throw new HttpError(400, "body required");
    const res = db.prepare("INSERT INTO comments (task_id, user_id, body) VALUES (?, ?, ?)").run(taskId, c.get("user").id, text);
    recordHistory(db, taskId, c.get("user").id, [{ field: "comment", oldValue: null, newValue: null }]);
    const updated = touch(c, taskId) ?? task;
    logActivity(db, c, "comment", "task", taskId, `"${shortTitle(task)}" görevine yorum yaptı`, updated.groupId, taskViewerGroups(db, updated));
    return c.json(mapComment(db.prepare("SELECT * FROM comments WHERE id = ?").get(res.lastInsertRowid) as any), 201);
  });

  app.patch("/comments/:id", async (c) => {
    const id = idParam(c);
    const row = db.prepare("SELECT * FROM comments WHERE id = ?").get(id) as any;
    if (!row || !canAccessRecord(db, c.get("user").id, "comment", id)) throw new HttpError(404, "not found");
    if (row.user_id !== c.get("user").id) throw new HttpError(403, "own comments only");
    const text = v.str((await body(c)).body, "body", 5000);
    if (!text) throw new HttpError(400, "body required");
    if (text === row.body) return c.json(mapComment(row));
    db.prepare("UPDATE comments SET body = ?, edited_at = ? WHERE id = ?").run(text, nowIso(), id);
    recordHistory(db, row.task_id, c.get("user").id, [{ field: "comment.edit", oldValue: null, newValue: null }]);
    const task = touch(c, row.task_id);
    if (task) logActivity(db, c, "comment.edit", "task", row.task_id, `"${shortTitle(task)}" görevindeki yorumunu düzenledi`, task.groupId, taskViewerGroups(db, task));
    return c.json(mapComment(db.prepare("SELECT * FROM comments WHERE id = ?").get(id) as any));
  });

  app.delete("/comments/:id", (c) => {
    const id = idParam(c);
    const row = db.prepare("SELECT * FROM comments WHERE id = ?").get(id) as any;
    if (!row || !canAccessRecord(db, c.get("user").id, "task", row.task_id)) throw new HttpError(404, "not found");
    if (row.user_id !== c.get("user").id) throw new HttpError(403, "own comments only");
    db.prepare("DELETE FROM comments WHERE id = ?").run(id);
    recordHistory(db, row.task_id, c.get("user").id, [{ field: "comment.remove", oldValue: null, newValue: null }]);
    const task = touch(c, row.task_id);
    if (task) logActivity(db, c, "comment.remove", "task", row.task_id, `"${shortTitle(task)}" görevindeki yorumunu sildi`, task.groupId, taskViewerGroups(db, task));
    return c.json({ ok: true });
  });

  return app;
}
