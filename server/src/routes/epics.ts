// Epic routes: a big goal that groups tasks. See openwiki/epics.md.
import { Hono } from "hono";
import type { EpicSummary } from "../../../shared/types.ts";
import type { AppEnv } from "../auth/auth.ts";
import type { DB } from "../db/db.ts";
import { nowIso, tx } from "../db/db.ts";
import { getEpic, getTask, listEpics, listTasks } from "../db/repo.ts";
import { canAccessRecord } from "../domain/authz.ts";
import { isGroupMember } from "../domain/groups.ts";
import { epicViewerGroups, taskViewerGroupsBatch } from "../domain/visibility.ts";
import { body, emit, HttpError, idParam, logActivity, v } from "./common.ts";

const DEFAULT_COLOR = "#6366f1";

/** Epics with counts over all their tasks (all sprints and the backlog). Cancelled tasks are not counted. */
export function listEpicSummaries(db: DB, groupId?: number): EpicSummary[] {
  const rows = db
    .prepare(
      `SELECT t.epic_id,
         count(*) AS task_count,
         sum(t.status = 'done') AS done_count,
         coalesce(sum(t.points), 0) AS total_sp,
         coalesce(sum(CASE WHEN t.status = 'done' THEN t.points END), 0) AS done_sp
       FROM tasks t JOIN epics e ON e.id = t.epic_id
       WHERE t.epic_id IS NOT NULL AND t.cancelled_at IS NULL
         AND (t.group_id = e.group_id OR t.group_id IS NULL OR e.group_id IS NULL)
       GROUP BY t.epic_id`,
    )
    .all() as { epic_id: number; task_count: number; done_count: number; total_sp: number; done_sp: number }[];
  const byId = new Map(rows.map((r) => [r.epic_id, r]));
  return listEpics(db, groupId).map((e) => {
    const r = byId.get(e.id);
    return { ...e, taskCount: r?.task_count ?? 0, doneCount: r?.done_count ?? 0, totalSp: r?.total_sp ?? 0, doneSp: r?.done_sp ?? 0 };
  });
}

function short(title: string): string {
  return title.length > 40 ? `${title.slice(0, 39)}…` : title;
}

function epicGroupId(db: DB, id: number): number | null {
  return (db.prepare("SELECT group_id FROM epics WHERE id = ?").get(id) as { group_id: number | null } | undefined)?.group_id ?? null;
}

export function epicRoutes(db: DB): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/epics", (c) => c.json(listEpicSummaries(db, c.get("groupId"))));

  app.get("/epics/:id/tasks", (c) => {
    const id = idParam(c);
    const userId = c.get("user").id;
    if (!canAccessRecord(db, userId, "epic", id)) throw new HttpError(404, "not found");
    return c.json(listTasks(db, "t.epic_id = ? ORDER BY t.id", id).filter((t) => canAccessRecord(db, userId, "task", t.id)));
  });

  app.post("/epics", async (c) => {
    const b = await body(c);
    const title = v.str(b.title ?? "", "title", 120);
    if (!title) throw new HttpError(400, "title required");
    const description = v.str(b.description ?? "", "description", 5000);
    const color = v.str(b.color ?? DEFAULT_COLOR, "color", 20) || DEFAULT_COLOR;
    const rank = (db.prepare("SELECT coalesce(max(rank), 0) + 1 AS r FROM epics").get() as { r: number }).r;
    let gid = c.get("groupId");
    if (b.groupId != null) {
      const requested = v.int(b.groupId, "groupId", 1, 1e9, false)!;
      if (!isGroupMember(db, requested, c.get("user").id)) throw new HttpError(403, "forbidden group");
      gid = requested;
    }
    const res = db
      .prepare("INSERT INTO epics (title, description, color, rank, created_by, group_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(title, description, color, rank, c.get("user").id, gid);
    const epic = getEpic(db, Number(res.lastInsertRowid))!;
    const viewers = epicViewerGroups(db, gid);
    emit(c, "epic.upsert", epic, viewers);
    logActivity(db, c, "create", "epic", epic.id, `"${short(epic.title)}" epikini oluşturdu`, gid, viewers);
    return c.json(epic, 201);
  });

  app.patch("/epics/:id", async (c) => {
    const id = idParam(c);
    const prev = getEpic(db, id);
    if (!prev || !canAccessRecord(db, c.get("user").id, "epic", id)) throw new HttpError(404, "not found");
    const b = await body(c);
    const cols: Record<string, unknown> = {};
    if ("title" in b) {
      const t = v.str(b.title, "title", 120);
      if (!t) throw new HttpError(400, "title required");
      cols.title = t;
    }
    if ("description" in b) cols.description = v.str(b.description ?? "", "description", 5000);
    if ("color" in b) cols.color = v.str(b.color, "color", 20) || DEFAULT_COLOR;
    if ("status" in b) {
      if (b.status !== "open" && b.status !== "done") throw new HttpError(400, "bad status");
      cols.status = b.status;
    }
    if ("rank" in b) {
      if (typeof b.rank !== "number") throw new HttpError(400, "bad rank");
      cols.rank = b.rank;
    }
    if (Object.keys(cols).length === 0) return c.json(prev);
    cols.updated_at = nowIso();
    db.prepare(`UPDATE epics SET ${Object.keys(cols).map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(
      ...(Object.values(cols) as any[]),
      id,
    );
    const epic = getEpic(db, id)!;
    const gid = epicGroupId(db, id);
    const viewers = epicViewerGroups(db, gid);
    emit(c, "epic.upsert", epic, viewers);
    if (cols.status && cols.status !== prev.status)
      logActivity(db, c, "update", "epic", id, `"${short(epic.title)}" epikini ${epic.status === "done" ? "tamamladı" : "yeniden açtı"}`, gid, viewers);
    return c.json(epic);
  });

  app.delete("/epics/:id", (c) => {
    const id = idParam(c);
    const epic = getEpic(db, id);
    if (!epic || !canAccessRecord(db, c.get("user").id, "epic", id)) throw new HttpError(404, "not found");
    const gid = epicGroupId(db, id);
    const viewers = epicViewerGroups(db, gid);
    // The tasks stay; ON DELETE SET NULL clears their epic_id.
    const taskIds = (db.prepare("SELECT id FROM tasks WHERE epic_id = ?").all(id) as { id: number }[]).map((r) => r.id);
    tx(db, () => {
      db.prepare("UPDATE tasks SET epic_id = NULL, updated_at = ? WHERE epic_id = ?").run(nowIso(), id);
      db.prepare("DELETE FROM epics WHERE id = ?").run(id);
    });
    emit(c, "epic.delete", { id }, viewers);
    const unlinked = taskIds.length ? listTasks(db, `t.id IN (${taskIds.map(() => "?").join(",")})`, ...taskIds) : [];
    const taskViewers = taskViewerGroupsBatch(db, unlinked);
    for (const t of unlinked) emit(c, "task.upsert", t, taskViewers.get(t.id));
    logActivity(db, c, "delete", "epic", id, `"${short(epic.title)}" epikini sildi`, gid, viewers);
    return c.json({ ok: true });
  });

  return app;
}
