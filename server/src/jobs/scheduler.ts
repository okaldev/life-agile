// One-minute ticker: scheduled sprint start, reminders, nudges and daily backup. See openwiki/notifications.md.
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DB } from "../db/db.ts";
import { focusTick, liveOf } from "../db/focus.ts";
import { getPrefs, getSprint, getSprintByStatus, listUsers, mapActivity } from "../db/repo.ts";
import { activatePlannedSprint, ensureAllWeeks, getPlanningSprint } from "../domain/sprint.ts";
import {
  eveningText,
  eveningTime,
  fromMin,
  idleText,
  isIdle,
  summaryTime,
  toMin,
  IDLE_FROM,
  IDLE_HOURS,
  IDLE_UNTIL,
  SUMMARY_FALLBACK,
  type DayCounts,
} from "../domain/nudges.ts";
import { addDays, localNow, type LocalNow } from "../domain/time.ts";
import { groupAndPersonalHubs, userGroupIds } from "../domain/visibility.ts";
import { broadcast } from "../realtime/hub.ts";
import { sendToUser, type PushPayload } from "./push.ts";

const WINDOW_MIN = 30; // a scheduled job fires only within this many minutes after its time
const BACKUP_KEEP = 30;

// A type alias (not an interface), so SQL rows can be cast to it.
type DayItem = {
  id: number;
  title: string;
  start_time: string | null;
  end_time: string | null;
  end_date: string | null;
  status: string;
};

function lastSeenAt(db: DB, userId: number): string | null {
  return (db.prepare("SELECT last_seen_at FROM users WHERE id = ?").get(userId) as { last_seen_at: string | null } | undefined)?.last_seen_at ?? null;
}

/** Counts for the nudge texts. `unmarked` = planned timed items that already ended today. */
function dayCounts(now: LocalNow, open: DayItem[], done: number): DayCounts {
  const unmarked = open.filter(
    (x) => x.end_time && x.start_time && (!x.end_date || x.end_date === now.date) && x.end_time > x.start_time && x.end_time <= now.time,
  ).length;
  return { open: open.length, unmarked, done };
}

/** True when `now` is at or after `at` (HH:MM) but inside the window. */
export function due(now: LocalNow, at: string, window = WINDOW_MIN): boolean {
  const d = toMin(now.time) - toMin(at);
  return d >= 0 && d < window;
}

/** Records a send key. Returns false when the key was already used. */
function claim(db: DB, key: string): boolean {
  return db.prepare("INSERT OR IGNORE INTO sent_notifications (key) VALUES (?)").run(key).changes > 0;
}

async function notify(db: DB, key: string, userId: number, payload: PushPayload): Promise<void> {
  if (!claim(db, key)) return;
  await sendToUser(db, userId, payload);
}

export function backup(db: DB, dbPath: string, date: string): string | null {
  if (dbPath === ":memory:") return null;
  const dir = join(dirname(dbPath), "backups");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `agile-${date}.db`);
  if (!existsSync(file)) db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const files = readdirSync(dir)
    .filter((f) => /^agile-\d{4}-\d{2}-\d{2}\.db$/.test(f))
    .sort();
  for (const old of files.slice(0, Math.max(0, files.length - BACKUP_KEEP))) rmSync(join(dir, old));
  return file;
}

/** True when any workspace the user belongs to lacks a planned (or already-started) sprint for next week. */
function userNeedsPlanningReminder(db: DB, userId: number, nextWeekStart: string): boolean {
  const groups = db.prepare("SELECT group_id FROM group_members WHERE user_id = ?").all(userId) as { group_id: number }[];
  if (groups.length === 0) {
    return !db.prepare("SELECT 1 FROM sprints WHERE status = 'planned' AND start_date >= ? LIMIT 1").get(nextWeekStart);
  }
  const hasNext = db.prepare(
    "SELECT 1 FROM sprints WHERE group_id = ? AND status IN ('planned', 'active') AND start_date >= ? LIMIT 1",
  );
  return groups.some((g) => !hasNext.get(g.group_id, nextWeekStart));
}

export async function tick(db: DB, dbPath: string, now: LocalNow = localNow()): Promise<void> {
  const users = listUsers(db);

  const focus = focusTick(db);
  for (const userId of focus.changed)
    broadcast("focus.changed", { userId, live: liveOf(db, userId) }, userId, null, userGroupIds(db, userId));
  for (const p of focus.pushes) await notify(db, p.key, p.userId, p.payload);

  if (due(now, "03:00") && claim(db, `backup:${now.date}`)) {
    try {
      const f = backup(db, dbPath, now.date);
      if (f) console.log(`[jobs] backup written: ${f}`);
    } catch (err) {
      console.error("[jobs] backup failed", err);
    }
  }

  // Automatic calendar week start and rollover per workspace (openwiki/sprint-flow.md).
  for (const res of ensureAllWeeks(db, now.date)) {
    if (!res.started) continue;
    const { groupId, sprint, rolledOver } = res;
    console.log(`[jobs] workspace ${groupId}: week ${sprint.number} (${sprint.startDate}..${sprint.endDate}) started`);
    const inserted = db.prepare(
      "INSERT INTO activity (user_id, action, entity, entity_id, summary, group_id) VALUES (NULL, 'planning', 'sprint', ?, ?, ?)",
    ).run(sprint.id, `Hafta ${sprint.number} başladı`, groupId);
    const targets = groupAndPersonalHubs(db, groupId) ?? [groupId];
    broadcast(
      "sprint.changed",
      {
        activeSprint: getSprintByStatus(db, "active", groupId),
        plannedSprint: getPlanningSprint(db, groupId, now.date),
      },
      null,
      null,
      targets,
    );
    broadcast("planning.changed", { refresh: true }, null, null, targets);
    const activity = db.prepare("SELECT * FROM activity WHERE id = ?").get(inserted.lastInsertRowid) as Parameters<typeof mapActivity>[0];
    broadcast("activity", mapActivity(activity), null, null, targets);
    if (rolledOver || now.weekday === 0) {
      for (const u of listUsers(db, groupId)) {
        await notify(db, `sprint-start:${sprint.id}:${u.id}`, u.id, {
          title: `Hafta ${sprint.number} başladı`,
          body: sprint.goal || "Yeni hafta başladı.",
          url: "/board",
          tag: `sprint-start-${groupId}`,
        });
      }
    }
  }

  // Legacy fallback for scheduled sprints without a workspace (group_id IS NULL).
  const legacyDue = db
    .prepare(
      `SELECT id FROM sprints
       WHERE group_id IS NULL AND status = 'planned' AND scheduled_at IS NOT NULL AND planning_step IS NULL AND start_date <= ?
       ORDER BY id DESC LIMIT 1`,
    )
    .get(now.date) as { id: number } | undefined;
  if (legacyDue) {
    const started = activatePlannedSprint(db, null, legacyDue.id);
    console.log(`[jobs] sprint ${started.number} started on schedule`);
    const startedGroupId =
      (db.prepare("SELECT group_id FROM sprints WHERE id = ?").get(started.id) as { group_id: number | null } | undefined)?.group_id ?? null;
    const inserted = db
      .prepare("INSERT INTO activity (user_id, action, entity, entity_id, summary, group_id) VALUES (NULL, 'planning', 'sprint', ?, ?, ?)")
      .run(started.id, `Sprint ${started.number} zamanında başladı`, startedGroupId);

    // L3 (intentional): legacy sprints have no workspace, so there is no workspace to broadcast to.
    // Notify only explicit sprint_members through their personal hubs (and by push); everyone else
    // sees the change on their next load. This avoids leaking the sprint goal to other users.
    let sprintTargets: number[];
    let recipients: ReturnType<typeof listUsers>;
    if (startedGroupId != null) {
      sprintTargets = groupAndPersonalHubs(db, startedGroupId) ?? [startedGroupId];
      recipients = listUsers(db, startedGroupId);
    } else {
      const memberIds = new Set(started.members.map((m) => m.userId));
      recipients = users.filter((u) => memberIds.has(u.id));
      sprintTargets = (
        db
          .prepare(
            `SELECT DISTINCT pg.id FROM sprint_members sm
             JOIN group_members pm ON pm.user_id = sm.user_id
             JOIN groups pg ON pg.id = pm.group_id AND pg.is_personal = 1
             WHERE sm.sprint_id = ? ORDER BY pg.id`,
          )
          .all(started.id) as { id: number }[]
      ).map((r) => r.id);
    }
    if (sprintTargets.length > 0) {
      broadcast(
        "sprint.changed",
        {
          activeSprint: startedGroupId != null ? getSprintByStatus(db, "active", startedGroupId) : getSprint(db, started.id),
          plannedSprint: null,
        },
        null,
        null,
        sprintTargets,
      );
      broadcast("planning.changed", { refresh: true }, null, null, sprintTargets);
      const activity = db.prepare("SELECT * FROM activity WHERE id = ?").get(inserted.lastInsertRowid) as Parameters<typeof mapActivity>[0];
      broadcast("activity", mapActivity(activity), null, null, sprintTargets);
    }
    for (const u of recipients)
      await notify(db, `sprint-start:${started.id}:${u.id}`, u.id, {
        title: `Sprint ${started.number} başladı`,
        body: started.goal || "Yeni hafta, yeni sprint.",
        url: "/board",
        tag: "sprint-start",
      });
  }

  const nextWeekStart = addDays(now.date, 1);

  for (const u of users) {
    const prefs = getPrefs(db, u.id);

    if (prefs.planningReminder && now.weekday === 6 && due(now, "20:00") && userNeedsPlanningReminder(db, u.id, nextWeekStart)) {
      await notify(db, `planning:${now.date}:${u.id}`, u.id, {
        title: "Sprint planlama zamanı",
        body: "Retro, grooming ve estimation için hazır mısınız?",
        url: "/planlama",
        tag: "planning",
      });
    }

    // Today's calendar parts of the user (tasks of any sprint or the backlog) and events.
    const allBlocks = db
      .prepare(
        `SELECT b.id, b.start_time, b.end_time, b.end_date, b.status, t.id AS task_id, t.title, t.points AS sp
         FROM v_task_blocks b JOIN tasks t ON t.id = b.task_id
         WHERE b.date = ? AND t.cancelled_at IS NULL
           AND EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = ?)
         ORDER BY coalesce(b.start_time, '')`,
      )
      .all(now.date, u.id) as (DayItem & { task_id: number; sp: number | null })[];
    const allEvents = db
      .prepare(
        `SELECT e.id, e.title, e.start_time, e.end_time, e.end_date, e.status FROM v_calendar_events e
         WHERE e.date = ?
           AND EXISTS (SELECT 1 FROM calendar_event_attendees a WHERE a.event_id = e.id AND a.user_id = ?)
         ORDER BY coalesce(e.start_time, '')`,
      )
      .all(now.date, u.id) as DayItem[];
    // A one-part task that is done has a done part; a split task may be done with planned parts left.
    const doneTasks = new Set(
      (db.prepare("SELECT id FROM tasks WHERE status = 'done' AND id IN (SELECT task_id FROM v_task_blocks WHERE date = ?)").all(now.date) as { id: number }[]).map(
        (r) => r.id,
      ),
    );
    const blocks = allBlocks.filter((b) => b.status === "planned" && !doneTasks.has(b.task_id));
    const events = allEvents.filter((e) => e.status === "planned");
    // Good habits of the user today: planned ones work like task parts (reminder, "yapıldı mı?").
    const allHabits = db
      .prepare(
        `SELECT l.id, h.name AS title, l.start_time, l.end_time, l.end_date, l.status FROM v_habit_logs l
         JOIN bad_habits h ON h.id = l.habit_id
         WHERE l.date = ? AND l.user_id = ? AND h.kind = 'good'
         ORDER BY coalesce(l.start_time, '')`,
      )
      .all(now.date, u.id) as DayItem[];
    const habits = allHabits.filter((h) => h.status === "planned");
    const doneCount = [...allBlocks, ...allEvents, ...allHabits].filter((x) => x.status === "done").length;
    const counts = dayCounts(now, [...blocks, ...events, ...habits], doneCount);

    // Daily summary: before the first timed item; an empty day gets a nudge at the fallback time.
    if (prefs.dailySummary) {
      const items = [...blocks, ...events];
      if (items.length && due(now, summaryTime(items.map((x) => x.start_time)))) {
        const sp = [...new Map(blocks.map((b) => [b.task_id, b.sp ?? 0])).values()].reduce((s, x) => s + x, 0);
        const list = items
          .sort((a, b) => (a.start_time ?? "").localeCompare(b.start_time ?? ""))
          .map((x) => (x.start_time ? `${x.start_time} ${x.title}` : x.title));
        await notify(db, `daily:${now.date}:${u.id}`, u.id, {
          title: `Bugün ${blocks.length} görev${events.length ? `, ${events.length} etkinlik` : ""} · ${sp} SP`,
          body: list.slice(0, 5).join(", ") + (list.length > 5 ? "…" : ""),
          url: "/bugun",
          tag: "daily",
        });
      } else if (!items.length && counts.done === 0 && due(now, SUMMARY_FALLBACK)) {
        await notify(db, `daily:${now.date}:${u.id}`, u.id, {
          title: "Bugün için plan yok",
          body: "Takvimin boş. Günü planla: görevler, alışkanlıklar, saatler.",
          url: "/bugun?gun=planla",
          tag: "daily",
        });
      }
    }

    if (prefs.taskReminderMin > 0) {
      const timed = [
        ...blocks.map((b) => ({ key: `block:${b.id}`, title: b.title, start: b.start_time, tag: `task-${b.task_id}` })),
        ...events.map((e) => ({ key: `event:${e.id}`, title: e.title, start: e.start_time, tag: `event-${e.id}` })),
        ...habits.map((h) => ({ key: `habit:${h.id}`, title: h.title, start: h.start_time, tag: `habit-${h.id}` })),
      ];
      for (const t of timed) {
        if (!t.start) continue;
        const before = toMin(t.start) - toMin(now.time);
        if (before >= 0 && before <= prefs.taskReminderMin) {
          await notify(db, `${t.key}:${now.date}:${u.id}`, u.id, {
            title: t.title,
            body: before === 0 ? "Şimdi başlıyor" : `${before} dakika sonra (${t.start})`,
            url: "/takvim",
            tag: t.tag,
          });
        }
      }
    }

    if (prefs.nudges) {
      // App not opened for IDLE_HOURS during the day: at most one nudge in each IDLE_HOURS slot from IDLE_FROM.
      if (now.time >= IDLE_FROM && now.time < IDLE_UNTIL && isIdle(lastSeenAt(db, u.id), Date.now())) {
        const slot = Math.floor((toMin(now.time) - toMin(IDLE_FROM)) / (IDLE_HOURS * 60));
        await notify(db, `idle:${now.date}:${slot}:${u.id}`, u.id, { ...idleText(counts), url: "/bugun", tag: "idle" });
      }
    }

    // Evening review before bedtime: mark today's items, or fill in an empty day.
    if (prefs.bedtime && due(now, eveningTime(prefs.bedtime))) {
      await notify(db, `evening:${now.date}:${u.id}`, u.id, { ...eveningText(counts), url: "/bugun?gun=degerlendir", tag: "evening" });
    }
  }

  // Keep the dedupe table small.
  db.prepare("DELETE FROM sent_notifications WHERE sent_at < ?").run(new Date(Date.now() - 14 * 86_400_000).toISOString());
}

export function startScheduler(db: DB, dbPath: string): () => void {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await tick(db, dbPath);
    } catch (err) {
      console.error("[jobs] tick failed", err);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(run, 60_000);
  void run();
  return () => clearInterval(timer);
}
