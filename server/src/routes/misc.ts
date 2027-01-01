// Bootstrap, categories, recurring rules, availability, presence and activity routes.
import { Hono } from "hono";
import { DEFAULT_UI_FEATURES, type Birthday, type Bootstrap, type UiFeatures } from "../../../shared/types.ts";
import type { AppEnv } from "../auth/auth.ts";
import { isPremiumEmail, type Config } from "../config.ts";
import type { DB } from "../db/db.ts";
import { tx } from "../db/db.ts";
import { listLive } from "../db/focus.ts";
import {
  getRule,
  getSprintByStatus,
  listCategories,
  listEpics,
  listHabits,
  listRules,
  listTasks,
  listUsers,
  mapActivity,
  mapAvailability,
} from "../db/repo.ts";
import { listOrdinaryPresets } from "../domain/events.ts";
import { canAccessRecord, sameGroup, usersInGroup } from "../domain/authz.ts";
import { isGroupMember, isPersonalGroup, listUserGroups, resolveTargetSync, syncedTaskClause, userOtherGroupIds, visibleGroupIdsFor } from "../domain/groups.ts";
import { linkOrCreateMaster, searchMasters, type MasterKind } from "../domain/masters.ts";
import { generateOccurrences, syncFutureOccurrences } from "../domain/recurrence.ts";
import { suggestScope } from "../domain/suggestScope.ts";
import { ensureCurrentWeek } from "../domain/sprint.ts";
import { timeZone, today } from "../domain/time.ts";
import { mergeViewerGroups, recurringViewerGroups, syncedGroupViewers, taskViewerGroupsBatch, userGroupIds } from "../domain/visibility.ts";
import { listPresence, touchPresence } from "../realtime/hub.ts";
import { body, emit, HttpError, idParam, logActivity, v, type C } from "./common.ts";

export function listBirthdays(db: DB, groupIds?: number[]): Birthday[] {
  const rows = (
    groupIds && groupIds.length > 0
      ? db
          .prepare(`SELECT id, name, month, day, year, note FROM birthdays WHERE group_id IN (${groupIds.map(() => "?").join(",")}) ORDER BY month, day, name`)
          .all(...groupIds)
      : db.prepare("SELECT id, name, month, day, year, note FROM birthdays ORDER BY month, day, name").all()
  ) as Record<string, any>[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    month: r.month,
    day: r.day,
    year: r.year ?? null,
    note: r.note ?? "",
  }));
}

export function getUserUiPrefs(db: DB, userId: number): { uiFeatures: UiFeatures; onboarded: boolean } {
  const row = db.prepare("SELECT features_json, onboarded_at FROM user_ui_prefs WHERE user_id = ?").get(userId) as
    | { features_json?: string; onboarded_at?: string | null }
    | undefined;
  let parsed: Partial<UiFeatures> = {};
  if (row?.features_json) {
    try {
      parsed = JSON.parse(row.features_json) as Partial<UiFeatures>;
    } catch {}
  }
  return {
    uiFeatures: {
      focus: parsed.focus ?? DEFAULT_UI_FEATURES.focus,
      habits: parsed.habits ?? DEFAULT_UI_FEATURES.habits,
      recurring: parsed.recurring ?? DEFAULT_UI_FEATURES.recurring,
      ordinary: parsed.ordinary ?? DEFAULT_UI_FEATURES.ordinary,
      birthdays: parsed.birthdays ?? DEFAULT_UI_FEATURES.birthdays,
    },
    onboarded: !!row?.onboarded_at,
  };
}

export function visibleRules(db: DB, groupId: number, userId: number) {
  if (isPersonalGroup(db, groupId)) {
    const otherIds = userOtherGroupIds(db, userId);
    if (otherIds.length === 0) return listRules(db, [groupId]);
    return [
      ...listRules(db, [groupId]),
      ...listRules(db, otherIds).filter((r) => r.assigneeIds.includes(userId)),
    ];
  }
  const sync = resolveTargetSync(db, groupId);
  if (sync.recurring.length === 0) return listRules(db, [groupId]);
  const byId = new Map(listRules(db, [groupId]).map((r) => [r.id, r]));
  const srcIds = [...new Set(sync.recurring.map((p) => p.sourceGroupId))];
  for (const r of listRules(db, srcIds)) {
    if (byId.has(r.id)) continue;
    if (sync.recurring.some((p) => p.sourceGroupId === r.groupId && r.assigneeIds.includes(p.userId))) {
      byId.set(r.id, r);
    }
  }
  return [...byId.values()];
}

export function bootstrap(db: DB, cfg: Config, c: C): Bootstrap {
  const me = c.get("user");
  const groupId = c.get("groupId");
  ensureCurrentWeek(db, groupId);
  const personal = isPersonalGroup(db, groupId);
  const otherIds = personal ? userOtherGroupIds(db, me.id) : [];
  const activeSprint = getSprintByStatus(db, "active", groupId);
  const plannedSprint = getSprintByStatus(db, "planned", groupId);
  const sprintIds = [activeSprint?.id, plannedSprint?.id].filter(Boolean) as number[];

  const sync = personal ? null : resolveTargetSync(db, groupId);
  const syncedTaskGroupIds = sync ? [...new Set(sync.tasks.map((p) => p.sourceGroupId))] : [];
  const extraActiveSprintIds = (personal ? otherIds : syncedTaskGroupIds)
    .map((sid) => getSprintByStatus(db, "active", sid)?.id)
    .filter((id): id is number => id != null);
  const activeSprintIds = [...new Set([...(activeSprint ? [activeSprint.id] : []), ...extraActiveSprintIds])];

  let tasks;
  if (personal && otherIds.length > 0) {
    // Personal hub includes own tasks PLUS tasks assigned to `me` from all other workspaces.
    const otherSprints = otherIds
      .flatMap((sid) => [getSprintByStatus(db, "active", sid)?.id, getSprintByStatus(db, "planned", sid)?.id])
      .filter(Boolean) as number[];
    const allOpenSprints = [...sprintIds, ...otherSprints];
    const otherPh = otherIds.map(() => "?").join(",");
    tasks = listTasks(
      db,
      `((t.group_id = ? OR t.group_id IS NULL) AND (t.sprint_id IS NULL OR t.sprint_id IN (${sprintIds.map(() => "?").join(",") || "NULL"})))
       OR (t.group_id IN (${otherPh}) AND EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = ?) AND (t.sprint_id IS NULL OR t.sprint_id IN (${allOpenSprints.map(() => "?").join(",") || "NULL"})))
       ORDER BY t.id`,
      groupId,
      ...sprintIds,
      ...otherIds,
      me.id,
      ...allOpenSprints,
    );
  } else if (sync && sync.tasks.length > 0) {
    // Active workspace native tasks plus user-scoped synced tasks from configured source workspaces.
    const srcOpenSprints = syncedTaskGroupIds
      .flatMap((sid) => [getSprintByStatus(db, "active", sid)?.id, getSprintByStatus(db, "planned", sid)?.id])
      .filter(Boolean) as number[];
    const clause = syncedTaskClause(sync.tasks);
    tasks = listTasks(
      db,
      `((t.group_id = ? OR t.group_id IS NULL) AND (t.sprint_id IS NULL OR t.sprint_id IN (${sprintIds.map(() => "?").join(",") || "NULL"})))
       OR ((${clause.sql.slice(4)}) AND (t.sprint_id IS NULL OR t.sprint_id IN (${srcOpenSprints.map(() => "?").join(",") || "NULL"})))
       ORDER BY t.id`,
      groupId,
      ...sprintIds,
      ...clause.params,
      ...srcOpenSprints,
    );
  } else {
    tasks = listTasks(
      db,
      `((t.group_id = ? OR t.group_id IS NULL) AND (t.sprint_id IS NULL OR t.sprint_id IN (${sprintIds.map(() => "?").join(",") || "NULL"}))) ORDER BY t.id`,
      groupId,
      ...sprintIds,
    );
  }

  let habits;
  if (personal && otherIds.length > 0) {
    habits = [
      ...listHabits(db, [groupId]),
      ...listHabits(db, otherIds).filter((h) => h.members.some((m) => m.userId === me.id)),
    ];
  } else if (sync && sync.habits.length > 0) {
    const byId = new Map(listHabits(db, [groupId]).map((h) => [h.id, h]));
    const srcIds = [...new Set(sync.habits.map((p) => p.sourceGroupId))];
    for (const h of listHabits(db, srcIds)) {
      if (byId.has(h.id)) continue;
      if (sync.habits.some((p) => p.sourceGroupId === h.groupId && h.members.some((m) => m.userId === p.userId))) {
        byId.set(h.id, h);
      }
    }
    habits = [...byId.values()];
  } else {
    habits = listHabits(db, [groupId]);
  }

  const epics = personal && otherIds.length > 0
    ? [
        ...listEpics(db, groupId),
        ...otherIds.flatMap((sid) => listEpics(db, sid)),
      ]
    : listEpics(db, groupId);

  const ordinaryGroupIds = personal
    ? [groupId, ...otherIds]
    : [...new Set([groupId, ...(sync?.ordinary.map((p) => p.sourceGroupId) ?? [])])];
  const birthdayGroupIds = personal
    ? [groupId, ...otherIds]
    : [...new Set([groupId, ...(sync?.birthdays.map((p) => p.sourceGroupId) ?? [])])];
  const recurringRules = visibleRules(db, groupId, me.id);

  const uiPrefs = getUserUiPrefs(db, me.id);
  return {
    me,
    users: listUsers(db, personal && otherIds.length > 0 ? [groupId, ...otherIds] : groupId),
    categories: listCategories(db, groupId),
    epics,
    habits,
    ordinaryPresets: listOrdinaryPresets(db, ordinaryGroupIds),
    birthdays: listBirthdays(db, birthdayGroupIds),
    activeSprint,
    plannedSprint,
    activeSprintIds,
    tasks,
    recurringRules,
    presence: listPresence(groupId),
    vapidPublicKey: cfg.vapidPublicKey || null,
    today: today(),
    timeZone: timeZone(),
    sourceUrl: cfg.sourceUrl,
    holidays: cfg.holidays,
    focus: listLive(db),
    uiFeatures: uiPrefs.uiFeatures,
    onboarded: uiPrefs.onboarded,
    isPremium: isPremiumEmail(cfg, me.email),
    ...(me.isAdmin
      ? {
          envAccess: {
            allowedEmails: cfg.allowed.map((a) => a.email),
            premiumEmails: cfg.premiumEmails,
          },
        }
      : {}),
    groups: listUserGroups(db, me.id),
    activeGroupId: groupId,
  };
}

export function miscRoutes(db: DB, cfg: Config): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/me", (c) => c.json(c.get("user")));
  app.put("/me/ui-prefs", async (c) => {
    const userId = c.get("user").id;
    const b = await body(c);
    const cur = getUserUiPrefs(db, userId);
    const nextFeatures: UiFeatures = { ...cur.uiFeatures };
    if (b.features && typeof b.features === "object") {
      for (const k of ["focus", "habits", "recurring", "ordinary", "birthdays"] as const) {
        if (k in b.features) nextFeatures[k] = !!b.features[k];
      }
    }
    const onboardedAt = b.onboarded === true ? new Date().toISOString() : cur.onboarded ? undefined : null;
    db.prepare(
      `INSERT INTO user_ui_prefs (user_id, features_json, onboarded_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET features_json = excluded.features_json, onboarded_at = coalesce(excluded.onboarded_at, user_ui_prefs.onboarded_at)`,
    ).run(userId, JSON.stringify(nextFeatures), onboardedAt ?? null);
    return c.json(getUserUiPrefs(db, userId));
  });
  app.get("/bootstrap", (c) => c.json(bootstrap(db, cfg, c)));

  // Predefined seed templates plus custom items visible in the active view
  app.get("/masters", (c) => {
    const kind = c.req.query("kind") as MasterKind;
    if (!["habit_good", "habit_bad", "recurring", "category", "ordinary"].includes(kind)) throw new HttpError(400, "invalid kind");
    const q = c.req.query("q") ?? "";
    return c.json(searchMasters(db, kind, q, 8, suggestScope(db, c.get("groupId"), c.get("user").id)));
  });

  // Categories
  app.get("/categories", (c) => c.json(listCategories(db, c.get("groupId"))));
  app.post("/categories", async (c) => {
    const b = await body(c);
    const name = v.str(b.name, "name", 40);
    if (!name) throw new HttpError(400, "name required");
    const color = v.str(b.color ?? "#64748b", "color", 20);
    const gid = c.get("groupId");
    const masterId = linkOrCreateMaster(db, "category", name);
    const existing = db
      .prepare("SELECT id, archived FROM categories WHERE group_id = ? AND master_id = ? LIMIT 1")
      .get(gid, masterId) as { id: number; archived: number } | undefined;
    if (existing) {
      if (existing.archived) db.prepare("UPDATE categories SET archived = 0, color = ? WHERE id = ?").run(color, existing.id);
    } else {
      db.prepare("INSERT INTO categories (name, color, group_id, master_id) VALUES (?, ?, ?, ?)").run(name, color, gid, masterId);
    }
    emit(c, "category.changed", { refresh: true }, gid);
    return c.json(listCategories(db, gid), 201);
  });
  app.patch("/categories/:id", async (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "category", id)) throw new HttpError(404, "not found");
    const b = await body(c);
    if ("name" in b) {
      const name = v.str(b.name, "name", 40);
      if (name) {
        const masterId = linkOrCreateMaster(db, "category", name);
        db.prepare("UPDATE categories SET name = ?, master_id = ? WHERE id = ?").run(name, masterId, id);
      }
    }
    if ("color" in b) db.prepare("UPDATE categories SET color = ? WHERE id = ?").run(v.str(b.color, "color", 20), id);
    if ("archived" in b) db.prepare("UPDATE categories SET archived = ? WHERE id = ?").run(b.archived ? 1 : 0, id);
    const gid = (db.prepare("SELECT group_id FROM categories WHERE id = ?").get(id) as { group_id: number | null }).group_id ?? c.get("groupId");
    emit(c, "category.changed", { refresh: true }, gid);
    return c.json(listCategories(db, gid));
  });

  // Recurring rules
  const ruleCols = (b: Record<string, any>) => {
    const cols: Record<string, unknown> = {};
    if ("title" in b) {
      cols.title = v.str(b.title, "title", 200);
      if (!cols.title) throw new HttpError(400, "title required");
    }
    if ("description" in b) cols.description = v.str(b.description ?? "", "description", 5000);
    if ("categoryId" in b) cols.category_id = v.int(b.categoryId, "categoryId", 1, 1e9);
    if ("freq" in b) {
      if (!["daily", "weekdays", "weekly"].includes(b.freq)) throw new HttpError(400, "bad freq");
      cols.freq = b.freq;
    }
    if ("weekdaysMask" in b) cols.weekdays_mask = v.int(b.weekdaysMask, "weekdaysMask", 0, 127, false);
    if ("startTime" in b) cols.start_time = v.time(b.startTime, "startTime");
    if ("endTime" in b) cols.end_time = v.time(b.endTime, "endTime");
    if ("defaultSp" in b) cols.default_sp = v.points(b.defaultSp, "defaultSp");
    if ("active" in b) cols.active = b.active ? 1 : 0;
    if ("timesPerWeek" in b) {
      cols.times_per_week = v.int(b.timesPerWeek, "timesPerWeek", 1, 7);
      // "N times a week" has no days and no time.
      if (cols.times_per_week) Object.assign(cols, { freq: "weekly", weekdays_mask: 0, day_of_month: null, start_time: null, end_time: null });
    }
    if ("dayOfMonth" in b) {
      cols.day_of_month = v.int(b.dayOfMonth, "dayOfMonth", 1, 31);
      if (cols.day_of_month) Object.assign(cols, { freq: "weekly", weekdays_mask: 0, times_per_week: null });
    }
    return cols;
  };

  /** Applies a rule change to open sprints: regenerates missing and updates future occurrences. */
  const applyRule = (c: C, ruleId: number, prevRuleViewers?: number[] | null) => {
    const rule = getRule(db, ruleId);
    const ruleGid = rule?.groupId ?? c.get("groupId");
    const from = today();
    const beforeTasks = listTasks(db, "t.recurring_rule_id = ? AND t.status = 'todo' AND t.missed_at IS NULL", ruleId);
    const beforeByTask = taskViewerGroupsBatch(db, beforeTasks);
    const { changed, removed } = syncFutureOccurrences(db, ruleId, from);
    const created: number[] = [];
    const active = getSprintByStatus(db, "active", ruleGid);
    const planned = getSprintByStatus(db, "planned", ruleGid);
    if (active) created.push(...generateOccurrences(db, active.id, from, ruleId));
    if (planned?.groomedAt) created.push(...generateOccurrences(db, planned.id, from, ruleId));
    for (const id of removed) emit(c, "task.delete", { id }, beforeByTask.get(id));
    if (changed.length) {
      const changedTasks = listTasks(db, `t.id IN (${changed.map(() => "?").join(",")})`, ...changed);
      const afterByTask = taskViewerGroupsBatch(db, changedTasks);
      for (const t of changedTasks) {
        const after = afterByTask.get(t.id) ?? null;
        const before = beforeByTask.get(t.id);
        if (before) {
          const afterSet = new Set(after ?? [c.get("groupId")]);
          const lost = before.filter((g) => !afterSet.has(g));
          if (lost.length > 0) emit(c, "task.delete", { id: t.id }, lost);
        }
        emit(c, "task.upsert", t, after);
      }
    }
    if (created.length) {
      const createdTasks = listTasks(db, `t.id IN (${created.map(() => "?").join(",")})`, ...created);
      const createdViewers = taskViewerGroupsBatch(db, createdTasks);
      for (const t of createdTasks) emit(c, "task.upsert", t, createdViewers.get(t.id));
    }
    const ruleViewers = mergeViewerGroups(prevRuleViewers, rule ? recurringViewerGroups(db, rule) : null);
    emit(c, "recurring.changed", { refresh: true }, ruleViewers);
  };

  app.get("/recurring", (c) => c.json(visibleRules(db, c.get("groupId"), c.get("user").id)));
  app.post("/recurring", async (c) => {
    const b = await body(c);
    const userId = c.get("user").id;
    if (!("title" in b) || !("freq" in b)) throw new HttpError(400, "title and freq required");
    const cols = ruleCols(b);
    let gid = c.get("groupId");
    if (b.groupId != null) {
      const requested = v.int(b.groupId, "groupId", 1, 1e9, false)!;
      if (!isGroupMember(db, requested, userId)) throw new HttpError(403, "forbidden group");
      gid = requested;
    }
    if (
      cols.category_id != null &&
      (!canAccessRecord(db, userId, "category", cols.category_id as number) || !sameGroup(db, "categories", cols.category_id as number, gid))
    )
      throw new HttpError(400, "categoryId invalid");
    cols.created_by = userId;
    cols.group_id = gid;
    cols.master_id = linkOrCreateMaster(db, "recurring", String(cols.title));
    const assignees = v.ids(b.assigneeIds ?? [userId], "assigneeIds");
    if (!assignees.length) throw new HttpError(400, "assigneeIds required");
    if (!usersInGroup(db, assignees, gid)) throw new HttpError(400, "assigneeIds invalid");
    const id = tx(db, () => {
      const keys = Object.keys(cols);
      const res = db
        .prepare(`INSERT INTO recurring_rules (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`)
        .run(...(Object.values(cols) as any[]));
      const id = Number(res.lastInsertRowid);
      for (const u of assignees) db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(id, u);
      return id;
    });
    const rule = getRule(db, id)!;
    const ruleViewers = recurringViewerGroups(db, rule);
    applyRule(c, id, ruleViewers);
    logActivity(db, c, "create", "recurring", id, `"${cols.title}" tekrarlayan görevini ekledi`, rule.groupId, ruleViewers);
    return c.json(rule, 201);
  });
  app.patch("/recurring/:id", async (c) => {
    const id = idParam(c);
    const userId = c.get("user").id;
    const prev = getRule(db, id);
    if (!prev || !canAccessRecord(db, userId, "recurringRule", id)) throw new HttpError(404, "not found");
    const b = await body(c);
    const cols = ruleCols(b);
    if (
      cols.category_id != null &&
      (!canAccessRecord(db, userId, "category", cols.category_id as number) ||
        !sameGroup(db, "categories", cols.category_id as number, prev.groupId ?? null))
    )
      throw new HttpError(400, "categoryId invalid");
    let assignees: number[] | null = null;
    if ("assigneeIds" in b) {
      assignees = v.ids(b.assigneeIds, "assigneeIds");
      if (!assignees.length) throw new HttpError(400, "assigneeIds required");
      if (!usersInGroup(db, assignees, prev.groupId ?? null)) throw new HttpError(400, "assigneeIds invalid");
    }
    if (cols.title) cols.master_id = linkOrCreateMaster(db, "recurring", String(cols.title));
    const prevViewers = recurringViewerGroups(db, prev);
    tx(db, () => {
      const keys = Object.keys(cols);
      if (keys.length)
        db.prepare(`UPDATE recurring_rules SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(
          ...(Object.values(cols) as any[]),
          id,
        );
      if (assignees) {
        db.prepare("DELETE FROM recurring_rule_assignees WHERE rule_id = ?").run(id);
        for (const u of assignees) db.prepare("INSERT INTO recurring_rule_assignees (rule_id, user_id) VALUES (?, ?)").run(id, u);
      }
    });
    applyRule(c, id, prevViewers);
    return c.json(getRule(db, id));
  });
  app.delete("/recurring/:id", (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "recurringRule", id)) throw new HttpError(404, "not found");
    const rule = getRule(db, id);
    if (!rule) throw new HttpError(404, "not found");
    const prevViewers = recurringViewerGroups(db, rule);
    db.prepare("UPDATE recurring_rules SET active = 0, deleted_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    applyRule(c, id, prevViewers);
    logActivity(db, c, "delete", "recurring", id, `"${rule.title}" tekrarlayan görevini sildi`, rule.groupId, prevViewers);
    return c.json({ ok: true });
  });

  // Availability (leave days)
  app.get("/availability", (c) => {
    const from = v.date(c.req.query("from"), "from") ?? "0000-00-00";
    const to = v.date(c.req.query("to"), "to") ?? "9999-99-99";
    return c.json(
      (db.prepare("SELECT * FROM availability WHERE date BETWEEN ? AND ? ORDER BY date").all(from, to) as any[]).map(
        mapAvailability,
      ),
    );
  });
  app.put("/availability", async (c) => {
    const b = await body(c);
    // Both users plan together, so either one may set the leave days of the other.
    const userId = b.userId === undefined ? c.get("user").id : v.int(b.userId, "userId", 1, 1e9, false)!;
    if (!db.prepare("SELECT 1 FROM users WHERE id = ?").get(userId)) throw new HttpError(400, "unknown user");
    const date = v.date(b.date, "date");
    if (!date) throw new HttpError(400, "date required");
    if (b.kind === null) db.prepare("DELETE FROM availability WHERE user_id = ? AND date = ?").run(userId, date);
    else {
      if (!["off", "half"].includes(b.kind)) throw new HttpError(400, "bad kind");
      db.prepare(
        `INSERT INTO availability (user_id, date, kind, note) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, date) DO UPDATE SET kind = excluded.kind, note = excluded.note`,
      ).run(userId, date, b.kind, v.str(b.note ?? "", "note", 200));
    }
    emit(c, "availability.changed", { userId, date }, userGroupIds(db, userId));
    return c.json({ ok: true });
  });

  // Presence and activity
  app.post("/presence", async (c) => {
    const b = await body(c);
    const page = typeof b.page === "string" ? b.page.slice(0, 40) : null;
    const update: { page?: string | null; taskId?: number | null; hover?: string | null } = {};
    if ("page" in b) update.page = page;
    if ("taskId" in b) update.taskId = Number.isInteger(b.taskId) ? b.taskId : null;
    if ("hover" in b) update.hover = typeof b.hover === "string" && /^[a-z]+:\d+$/.test(b.hover) ? b.hover : null;
    return c.json(touchPresence(c.get("user").id, update));
  });
  app.get("/activity", (c) => {
    const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 200);
    const gid = c.get("groupId");
    return c.json((db.prepare("SELECT * FROM activity WHERE group_id = ? OR group_id IS NULL ORDER BY id DESC LIMIT ?").all(gid, limit) as any[]).map(mapActivity));
  });

  // Birthdays (managed in Settings, shown on Takvim & Bugün alongside holidays)
  app.get("/birthdays", (c) => c.json(listBirthdays(db, visibleGroupIdsFor(db, c.get("groupId"), "sync_birthdays"))));
  app.post("/birthdays", async (c) => {
    const b = await body(c);
    const name = v.str(b.name, "name", 80);
    if (!name) throw new HttpError(400, "name required");
    const month = v.int(b.month, "month", 1, 12, false)!;
    const day = v.int(b.day, "day", 1, 31, false)!;
    const year = b.year == null || b.year === "" ? null : v.int(b.year, "year", 1900, 2100, true);
    const note = v.str(b.note ?? "", "note", 200);
    const gid = c.get("groupId");
    db.prepare("INSERT INTO birthdays (name, month, day, year, note, group_id) VALUES (?, ?, ?, ?, ?, ?)").run(name, month, day, year, note, gid);
    const list = listBirthdays(db, visibleGroupIdsFor(db, gid, "sync_birthdays"));
    emit(c, "birthdays.changed", { refresh: true }, syncedGroupViewers(db, gid, "sync_birthdays"));
    return c.json(list, 201);
  });
  app.patch("/birthdays/:id", async (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "birthday", id)) throw new HttpError(404, "not found");
    const b = await body(c);
    const cur = db.prepare("SELECT * FROM birthdays WHERE id = ?").get(id) as Record<string, any> | undefined;
    const birthdayGroup = (cur?.group_id as number | null | undefined) ?? c.get("groupId");
    if (!cur) throw new HttpError(404, "not found");
    const name = "name" in b ? v.str(b.name, "name", 80) : cur.name;
    if (!name) throw new HttpError(400, "name required");
    const month = "month" in b ? v.int(b.month, "month", 1, 12, false)! : cur.month;
    const day = "day" in b ? v.int(b.day, "day", 1, 31, false)! : cur.day;
    const year = "year" in b ? (b.year == null || b.year === "" ? null : v.int(b.year, "year", 1900, 2100, true)) : cur.year;
    const note = "note" in b ? v.str(b.note ?? "", "note", 200) : cur.note;
    db.prepare("UPDATE birthdays SET name = ?, month = ?, day = ?, year = ?, note = ? WHERE id = ?").run(name, month, day, year, note, id);
    const list = listBirthdays(db, visibleGroupIdsFor(db, c.get("groupId"), "sync_birthdays"));
    emit(c, "birthdays.changed", { refresh: true }, syncedGroupViewers(db, birthdayGroup, "sync_birthdays"));
    return c.json(list);
  });
  app.delete("/birthdays/:id", (c) => {
    const id = idParam(c);
    if (!canAccessRecord(db, c.get("user").id, "birthday", id)) throw new HttpError(404, "not found");
    const birthdayGroup = (db.prepare("SELECT group_id FROM birthdays WHERE id = ?").get(id) as { group_id: number | null } | undefined)?.group_id ?? c.get("groupId");
    const res = db.prepare("DELETE FROM birthdays WHERE id = ?").run(id);
    if (!res.changes) throw new HttpError(404, "not found");
    const list = listBirthdays(db, visibleGroupIdsFor(db, c.get("groupId"), "sync_birthdays"));
    emit(c, "birthdays.changed", { refresh: true }, syncedGroupViewers(db, birthdayGroup, "sync_birthdays"));
    return c.json(list);
  });

  return app;
}
