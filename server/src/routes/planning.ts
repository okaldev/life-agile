// Sprint, planning wizard and retro routes. See openwiki/sprint-flow.md.
import { Hono } from "hono";
import type { PlanningStep } from "../../../shared/types.ts";
import type { AppEnv } from "../auth/auth.ts";
import type { DB } from "../db/db.ts";
import { getRule, getSprint, getSprintByStatus, listSprints, listTasks, mapRetro } from "../db/repo.ts";
import { sprintFocus } from "../db/focus.ts";
import { canAccessRecord, sameGroup } from "../domain/authz.ts";
import { groupAndPersonalHubs, recurringViewerGroups, taskViewerGroupsBatch } from "../domain/visibility.ts";
import { computeMetrics, sprintReport } from "../domain/metrics.ts";
import {
  cancelPlanning,
  ensureCurrentWeek,
  finishPlanning,
  getPlanningSprint,
  listWeeks,
  PlanningError,
  schedulePlanning,
  setRecurringSp,
  setStep,
  sprintStats,
  startPlanning,
} from "../domain/sprint.ts";
import { body, emit, HttpError, idParam, logActivity, v, type C } from "./common.ts";

const STEP_TR: Record<PlanningStep, string> = {
  retro: "Retro",
  grooming: "Grooming",
  estimation: "Estimation",
  start: "Kaydet",
};

export function planningRoutes(db: DB): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  /** Sends the sprint state and the tasks of both open sprints and the backlog. */
  const broadcastAll = (c: C) => {
    const gid = c.get("groupId");
    emit(c, "sprint.changed", {
      activeSprint: getSprintByStatus(db, "active", gid),
      plannedSprint: getPlanningSprint(db, gid),
    }, groupAndPersonalHubs(db, gid));
  };

  const wrap = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof PlanningError) throw new HttpError(409, e.message);
      throw e;
    }
  };

  app.get("/sprints", (c) => {
    const gid = c.get("groupId");
    ensureCurrentWeek(db, gid);
    return c.json(listSprints(db, gid).map((s) => sprintStats(db, s)));
  });
  app.get("/weeks", (c) => {
    const gid = c.get("groupId");
    return c.json(listWeeks(db, gid));
  });
  app.get("/metrics", (c) => {
    const gid = c.get("groupId");
    ensureCurrentWeek(db, gid);
    const u = Number(c.req.query("userId"));
    return c.json(computeMetrics(db, undefined, Number.isInteger(u) && u > 0 ? u : null, gid));
  });
  app.get("/sprints/:id/report", (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "sprint", id)) throw new HttpError(404, "not found");
    const sprint = getSprint(db, id);
    if (!sprint) throw new HttpError(404, "not found");
    const u = Number(c.req.query("userId"));
    const report = sprintReport(db, sprint, Number.isInteger(u) && u > 0 ? u : null);
    const focus = sprintFocus(db, c.get("user").id, sprint.startDate, sprint.endDate, report.stats.perUser);
    return c.json({ ...report, focus });
  });
  app.get("/sprints/:id/tasks", (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "sprint", id)) throw new HttpError(404, "not found");
    return c.json(
      listTasks(db, "t.sprint_id = ? AND (t.group_id IS (SELECT group_id FROM sprints WHERE id = ?) OR t.group_id IS NULL OR (SELECT group_id FROM sprints WHERE id = ?) IS NULL) ORDER BY t.id", id, id, id),
    );
  });

  app.patch("/sprints/:id", async (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "sprint", id)) throw new HttpError(404, "not found");
    const b = await body(c);
    if ("goal" in b) db.prepare("UPDATE sprints SET goal = ? WHERE id = ?").run(v.str(b.goal, "goal", 300), id);
    broadcastAll(c);
    return c.json(getSprint(db, id));
  });

  app.put("/sprints/:id/members/:userId", async (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "sprint", id)) throw new HttpError(404, "not found");
    const userId = idParam(c, "userId");
    const target = v.int((await body(c)).targetSp, "targetSp", 0, 500, false)!;
    const res = db
      .prepare("UPDATE sprint_members SET target_sp = ? WHERE sprint_id = ? AND user_id = ?")
      .run(target, id, userId);
    if (res.changes === 0) throw new HttpError(404, "not found");
    broadcastAll(c);
    return c.json(getSprint(db, id));
  });

  app.post("/planning/start", (c) => {
    const gid = c.get("groupId");
    ensureCurrentWeek(db, gid);
    const had = getPlanningSprint(db, gid);
    const sprint = wrap(() => startPlanning(db, undefined, gid));
    if (!had || (!had.planningStep && !had.scheduledAt))
      logActivity(db, c, "planning", "sprint", sprint.id, `Sprint ${sprint.number} planlamasını başlattı`);
    broadcastAll(c);
    emit(c, "planning.changed", { refresh: true }, groupAndPersonalHubs(db, c.get("groupId")));
    return c.json(sprint);
  });

  app.post("/planning/step", async (c) => {
    const step = (await body(c)).step as PlanningStep;
    const sprint = wrap(() => setStep(db, step, c.get("groupId")));
    broadcastAll(c);
    emit(c, "planning.changed", { refresh: true }, groupAndPersonalHubs(db, c.get("groupId")));
    logActivity(db, c, "planning", "sprint", sprint.id, `Planlama: ${STEP_TR[step]} adımına geçti`);
    return c.json(sprint);
  });

  app.post("/planning/recurring-sp", async (c) => {
    const b = await body(c);
    const planned = getPlanningSprint(db, c.get("groupId"));
    if (!planned) throw new HttpError(409, "no planning session");
    const ruleId = v.int(b.ruleId, "ruleId", 1, 1e9, false)!;
    if (!canAccessRecord(db, c.get("user").id, "recurringRule", ruleId)) throw new HttpError(404, "not found");
    const sp = v.points(b.sp, "sp");
    const ids = setRecurringSp(db, planned.id, ruleId, sp);
    const changedTasks = listTasks(db, `t.id IN (${ids.map(() => "?").join(",") || "NULL"})`, ...ids);
    const viewers = taskViewerGroupsBatch(db, changedTasks);
    for (const t of changedTasks) emit(c, "task.upsert", t, viewers.get(t.id));
    const rule = getRule(db, ruleId);
    emit(c, "recurring.changed", { refresh: true }, rule ? recurringViewerGroups(db, rule) : undefined);
    return c.json({ ok: true });
  });

  app.post("/planning/cancel", (c) => {
    cancelPlanning(db, c.get("groupId"));
    broadcastAll(c);
    emit(c, "planning.changed", { refresh: true }, groupAndPersonalHubs(db, c.get("groupId")));
    logActivity(db, c, "planning", "sprint", null, "Planlamayı iptal etti");
    return c.json({ ok: true });
  });

  app.post("/planning/schedule", (c) => {
    const sprint = wrap(() => schedulePlanning(db, undefined, c.get("groupId")));
    broadcastAll(c);
    emit(c, "planning.changed", { refresh: true }, groupAndPersonalHubs(db, c.get("groupId")));
    logActivity(db, c, "planning", "sprint", sprint.id, `Sprint ${sprint.number} planlandı, ${sprint.startDate} 00:00'da başlayacak`);
    return c.json(sprint);
  });

  app.post("/planning/finish", (c) => {
    const sprint = wrap(() => finishPlanning(db, c.get("groupId")));
    broadcastAll(c);
    emit(c, "planning.changed", { refresh: true }, groupAndPersonalHubs(db, c.get("groupId")));
    logActivity(db, c, "planning", "sprint", sprint.id, `Sprint ${sprint.number} planlandı, ${sprint.startDate} 00:00'da başlayacak`);
    return c.json(sprint);
  });

  app.get("/retro/:sprintId", (c) => {
    const id = idParam(c, "sprintId");
    if (!canAccessRecord(db, c.get("user").id, "sprint", id)) throw new HttpError(404, "not found");
    return c.json(
      (db.prepare("SELECT * FROM retro_items WHERE sprint_id = ? ORDER BY id").all(id) as any[]).map(mapRetro),
    );
  });

  /** Links an action to the task made from it ({taskId} or null). */
  app.patch("/retro/items/:id", async (c) => {
    const id = idParam(c);
    const userId = c.get("user").id;
    if (!canAccessRecord(db, userId, "retroItem", id)) throw new HttpError(404, "not found");
    const retroGroup = db
      .prepare("SELECT s.group_id FROM retro_items ri JOIN sprints s ON s.id = ri.sprint_id WHERE ri.id = ?")
      .get(id) as { group_id: number | null } | undefined;
    if (!retroGroup) throw new HttpError(404, "not found");
    const b = await body(c);
    const taskId = v.int(b.taskId, "taskId", 1, 1e9);
    if (taskId && (!canAccessRecord(db, userId, "task", taskId) || !sameGroup(db, "tasks", taskId, retroGroup.group_id)))
      throw new HttpError(400, "unknown task");
    if (!db.prepare("UPDATE retro_items SET task_id = ? WHERE id = ?").run(taskId, id).changes) throw new HttpError(404, "not found");
    const item = mapRetro(db.prepare("SELECT * FROM retro_items WHERE id = ?").get(id) as any);
    emit(c, "retro.upsert", item, groupAndPersonalHubs(db, retroGroup?.group_id));
    return c.json(item);
  });

  app.post("/retro/:sprintId", async (c) => {
    const sprintId = idParam(c, "sprintId");
    if (!canAccessRecord(db, c.get("user").id, "sprint", sprintId)) throw new HttpError(404, "not found");
    const b = await body(c);
    if (!["good", "bad", "try"].includes(b.kind)) throw new HttpError(400, "bad kind");
    const text = v.str(b.text, "text", 1000);
    if (!text) throw new HttpError(400, "text required");
    const sprintRow = db.prepare("SELECT group_id FROM sprints WHERE id = ?").get(sprintId) as { group_id: number | null } | undefined;
    const res = db
      .prepare("INSERT INTO retro_items (sprint_id, user_id, kind, text, group_id) VALUES (?, ?, ?, ?, ?)")
      .run(sprintId, c.get("user").id, b.kind, text, sprintRow?.group_id ?? null);
    const item = mapRetro(db.prepare("SELECT * FROM retro_items WHERE id = ?").get(res.lastInsertRowid) as any);
    emit(c, "retro.upsert", item, groupAndPersonalHubs(db, sprintRow?.group_id));
    return c.json(item, 201);
  });

  app.delete("/retro/items/:id", (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "retroItem", id)) throw new HttpError(404, "not found");
    const retroGroup = db
      .prepare("SELECT s.group_id FROM retro_items ri JOIN sprints s ON s.id = ri.sprint_id WHERE ri.id = ?")
      .get(id) as { group_id: number | null } | undefined;
    db.prepare("DELETE FROM retro_items WHERE id = ?").run(id);
    emit(c, "retro.delete", { id }, groupAndPersonalHubs(db, retroGroup?.group_id));
    return c.json({ ok: true });
  });

  return app;
}
