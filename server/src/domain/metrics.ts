// Dashboard metrics. Definitions: openwiki/metrics.md.
import type { HabitStats, Metrics, Sprint, SprintReport, SprintStats } from "../../../shared/types.ts";
import type { DB } from "../db/db.ts";
import { getSprintByStatus, listHabits, listRules, listSprints } from "../db/repo.ts";
import { habitStats, logMinutes } from "./habits.ts";
import { assignedTo, sprintStats } from "./sprint.ts";
import { addDays, daysBetween, localNow, today } from "./time.ts";

type Row = Record<string, any>;

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Remaining task SP per day of a sprint (default: the active one). Days after today have no value. */
export function burndown(
  db: DB,
  todayDate = today(),
  userId?: number | null,
  sprint: Sprint | null = getSprintByStatus(db, "active"),
): Metrics["burndown"] {
  const active = sprint;
  if (!active) return [];
  const tasks = db
    .prepare(`SELECT points AS sp, status, done_at FROM tasks WHERE sprint_id = ? AND cancelled_at IS NULL${assignedTo("tasks.id", userId)}`)
    .all(active.id) as { sp: number | null; status: string; done_at: string | null }[];
  const planned = tasks.reduce((s, t) => s + (t.sp ?? 0), 0);
  const doneByDate = tasks
    .filter((t) => t.status === "done" && t.done_at)
    // Work done after the last day (before the sprint closed) counts on the last day.
    .map((t) => {
      const date = localNow(new Date(t.done_at!)).date;
      return { sp: t.sp ?? 0, date: date > active.endDate ? active.endDate : date };
    });
  const days = daysBetween(active.startDate, active.endDate) + 1;
  return Array.from({ length: days }, (_, i) => {
    const date = addDays(active.startDate, i);
    const done = doneByDate.filter((d) => d.date <= date).reduce((s, d) => s + d.sp, 0);
    return {
      date,
      remaining: date <= todayDate ? planned - done : null,
      ideal: Math.round((planned * (days - 1 - i)) / (days - 1) * 10) / 10,
    };
  });
}

/** One sprint's report: stats, burndown, open tasks, missed and unmarked items, habits. With userId: that person's. */
export function sprintReport(db: DB, sprint: Sprint, userId: number | null = null, todayDate = today()): SprintReport {
  const u = userId ? Number(userId) : null;
  const { startDate: from, endDate: to } = sprint;
  const openRows = db
    .prepare(
      `SELECT id, title, points AS sp FROM tasks
       WHERE sprint_id = ? AND status != 'done' AND cancelled_at IS NULL AND recurring_rule_id IS NULL${assignedTo("tasks.id", u)}
       ORDER BY id`,
    )
    .all(sprint.id) as { id: number; title: string; sp: number | null }[];
  const taskAssignees = db.prepare("SELECT user_id FROM task_assignees WHERE task_id = ? ORDER BY user_id");
  const eventAttendees = db.prepare("SELECT user_id FROM calendar_event_attendees WHERE event_id = ? ORDER BY user_id");
  const open = openRows.map((t) => ({
    ...t,
    assigneeIds: (taskAssignees.all(t.id) as { user_id: number }[]).map((r) => r.user_id),
  }));
  // Parts of the sprint's tasks, events and habit logs in the sprint dates, with the person filter.
  const items = (where: string) =>
    (
      db
        .prepare(
          `SELECT b.id AS id, t.id AS ref_id, 'part' AS type, t.title, b.date FROM v_task_blocks b JOIN tasks t ON t.id = b.task_id
             WHERE t.sprint_id = ? AND t.cancelled_at IS NULL AND ${where}${assignedTo("t.id", u)}
           UNION ALL
           SELECT e.id AS id, e.id AS ref_id, 'event', e.title, e.date FROM v_calendar_events e
             WHERE e.date >= ? AND e.date <= ? AND ${where.replaceAll("b.", "e.")}${
               u ? ` AND EXISTS (SELECT 1 FROM calendar_event_attendees a WHERE a.event_id = e.id AND a.user_id = ${u})` : ""
             }
           UNION ALL
           SELECT l.id AS id, l.user_id AS ref_id, 'habit', h.name, l.date FROM v_habit_logs l JOIN bad_habits h ON h.id = l.habit_id
             WHERE l.date >= ? AND l.date <= ? AND ${where.replaceAll("b.", "l.")}${u ? ` AND l.user_id = ${u}` : ""}
           ORDER BY 5, 4`,
        )
        .all(sprint.id, from, to, from, to) as { id: number; ref_id: number; type: "part" | "event" | "habit"; title: string; date: string }[]
    ).map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      date: r.date,
      userIds:
        r.type === "part"
          ? (taskAssignees.all(r.ref_id) as { user_id: number }[]).map((x) => x.user_id)
          : r.type === "event"
            ? (eventAttendees.all(r.ref_id) as { user_id: number }[]).map((x) => x.user_id)
            : r.ref_id
              ? [r.ref_id]
              : [],
    }));
  const missed = items("b.status = 'missed'");
  const unmarked = items(`b.status = 'planned' AND b.date < '${todayDate}'`).length;
  const habits = db
    .prepare(
      `SELECT h.id AS habitId, h.name, h.color, h.kind,
         sum(CASE WHEN l.status = 'done' THEN l.quantity ELSE 0 END) AS done, sum(CASE WHEN l.status = 'missed' THEN 1 ELSE 0 END) AS missed
       FROM v_habit_logs l JOIN bad_habits h ON h.id = l.habit_id
       WHERE l.date >= ? AND l.date <= ?${u ? ` AND l.user_id = ${u}` : ""}
       GROUP BY h.id ORDER BY h.kind DESC, h.id`,
    )
    .all(from, to) as SprintReport["habits"];
  return {
    stats: sprintStats(db, sprint, u),
    burndown: burndown(db, todayDate, u, sprint),
    open: { count: open.length, sp: open.reduce((s, t) => s + (t.sp ?? 0), 0), tasks: open },
    missed,
    unmarked,
    habits: habits.map((h) => ({ ...h })),
  };
}

/**
 * All dashboard numbers. With userId: only that person's work (tasks they are assigned to, their recurring rules,
 * their habit logs). A shared task counts for each of its people.
 */
export function computeMetrics(db: DB, todayDate = today(), userId: number | null = null): Metrics {
  const sprints = listSprints(db).filter((s) => s.status !== "planned");
  const stats: SprintStats[] = sprints.map((s) => sprintStats(db, s, userId));
  const closed = stats.filter((s) => s.sprint.status === "closed");
  const allUsers = (db.prepare("SELECT id FROM users ORDER BY id").all() as { id: number }[]).map((r) => r.id);
  const userIds = userId ? allUsers.filter((u) => u === userId) : allUsers;
  const mine = (col: string) => assignedTo(col, userId);

  const hitRate: Metrics["hitRate"] = [
    ...userIds.map((userId) => {
      const rows = closed.map((s) => s.perUser.find((p) => p.userId === userId)).filter((p) => p && p.targetSp > 0);
      return { userId, hit: rows.filter((p) => p!.doneSp >= p!.targetSp).length, total: rows.length };
    }),
    (() => {
      const rows = closed.filter((s) => s.perUser.some((p) => p.targetSp > 0));
      const hit = rows.filter((s) => s.perUser.every((p) => p.doneSp >= p.targetSp)).length;
      return { userId: null, hit, total: rows.length };
    })(),
  ];

  const carryOver: Metrics["carryOver"] = stats.slice(1).map((s, i) => {
    const prev = stats[i];
    const base = prev.taskCount + s.carriedInCount;
    return { sprintId: s.sprint.id, number: s.sprint.number, rate: base ? s.carriedInCount / base : 0, carried: s.carriedInCount, base };
  });

  const recent = stats.slice(-4).map((s) => s.sprint.id);
  const recentList = recent.length ? recent.join(",") : "NULL";

  const recurring: Metrics["recurring"] = listRules(db)
    .filter((r) => r.active && (!userId || r.assigneeIds.includes(userId)))
    .map((rule) => {
      const occ = db
        .prepare(
          `SELECT status, occurrence_date, missed_at FROM tasks
           WHERE recurring_rule_id = ? AND sprint_id IN (${recentList}) AND occurrence_date <= ?${mine("tasks.id")}
           ORDER BY occurrence_date DESC`,
        )
        .all(rule.id, todayDate) as { status: string; occurrence_date: string; missed_at: string | null }[];
      let streak = 0;
      for (const o of occ) {
        if (o.status === "done") streak++;
        else if (o.occurrence_date === todayDate && !o.missed_at) continue; // today is not over yet
        else break;
      }
      // Past days count even when nobody marked them; today counts once it is marked.
      const counted = occ.filter((o) => o.occurrence_date < todayDate || o.status === "done" || o.missed_at);
      return {
        ruleId: rule.id,
        title: rule.title,
        done: counted.filter((o) => o.status === "done").length,
        missed: counted.filter((o) => o.status !== "done").length,
        total: counted.length,
        streak,
      };
    });

  const catRows = db
    .prepare(
      `SELECT category_id, sum(coalesce(points, 0)) AS all_sp,
         sum(CASE WHEN sprint_id IN (${recentList}) THEN coalesce(points, 0) ELSE 0 END) AS recent_sp
       FROM tasks WHERE status = 'done' AND sprint_id IS NOT NULL${mine("tasks.id")} GROUP BY category_id`,
    )
    .all() as Row[];
  const categories = catRows.map((r) => ({ categoryId: r.category_id ?? null, recentSp: r.recent_sp, allSp: r.all_sp }));

  const timed = db
    .prepare(
      `SELECT points AS sp, started_at, done_at FROM tasks
       WHERE status = 'done' AND points IS NOT NULL AND started_at IS NOT NULL AND done_at IS NOT NULL${mine("tasks.id")}`,
    )
    .all() as { sp: number; started_at: string; done_at: string }[];
  const estimateAccuracy = [0, 0.5, 1, 2, 3, 4, 5]
    .map((sp) => {
      const hours = timed
        .filter((t) => t.sp === sp)
        .map((t) => (Date.parse(t.done_at) - Date.parse(t.started_at)) / 3_600_000)
        .filter((h) => h >= 0);
      return { sp, medianHours: hours.length ? Math.round(median(hours) * 10) / 10 : 0, count: hours.length };
    })
    .filter((x) => x.count > 0);

  const habits = activeHabitStats(db, todayDate, userId);

  return { sprints: stats, burndown: burndown(db, todayDate, userId), hitRate, carryOver, recurring, categories, estimateAccuracy, habits };
}

/** Stats of active habits: for one person (only habits they track, using their goal) or all people combined. */
export function activeHabitStats(db: DB, todayDate: string, userId: number | null): HabitStats[] {
  const logs = db.prepare(
    `SELECT date, start_time, end_time, quantity FROM v_habit_logs WHERE habit_id = ? AND date <= ? AND status = 'done'${userId ? ` AND user_id = ${Number(userId)}` : ""}`,
  );
  return listHabits(db)
    .filter((h) => !h.archived && (userId == null || h.members.some((m) => m.userId === userId)))
    .map((h) => {
      const member = userId != null ? h.members.find((m) => m.userId === userId) : undefined;
      return habitStats(
        h,
        (logs.all(h.id, todayDate) as { date: string; start_time: string | null; end_time: string | null; quantity: number }[]).map((r) => ({
          date: r.date,
          minutes: logMinutes(r.start_time, r.end_time),
          quantity: Math.max(1, Number(r.quantity ?? 1)),
        })),
        todayDate,
        member
          ? { targetPeriod: member.targetPeriod, targetCount: member.targetCount, targetUnit: member.targetUnit, joinedDate: member.joinedDate }
          : undefined,
      );
    });
}
