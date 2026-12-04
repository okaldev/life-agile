// One-minute ticker: scheduled sprint start, reminders, nudges and daily backup. See openwiki/notifications.md.
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DB } from "../db/db.ts";
import { focusTick, liveOf } from "../db/focus.ts";
import { getPrefs, getSprintByStatus, listUsers } from "../db/repo.ts";
import { dueScheduledSprint, finishPlanning } from "../domain/sprint.ts";
import {
  eveningText,
  eveningTime,
  fromMin,
  idleText,
  isIdle,
  summaryTime,
  toMin,
  IDLE_FROM,
  IDLE_UNTIL,
  SUMMARY_FALLBACK,
  UNMARKED_AFTER_MIN,
  type DayCounts,
} from "../domain/nudges.ts";
import { localNow, type LocalNow } from "../domain/time.ts";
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

export async function tick(db: DB, dbPath: string, now: LocalNow = localNow()): Promise<void> {
  const users = listUsers(db);

  const focus = focusTick(db);
  for (const userId of focus.changed) broadcast("focus.changed", { userId, live: liveOf(db, userId) }, userId, null);
  for (const p of focus.pushes) await notify(db, p.key, p.userId, p.payload);

  if (due(now, "03:00") && claim(db, `backup:${now.date}`)) {
    try {
      const f = backup(db, dbPath, now.date);
      if (f) console.log(`[jobs] backup written: ${f}`);
    } catch (err) {
      console.error("[jobs] backup failed", err);
    }
  }

  // A scheduled sprint starts by itself at 00:00 of its start date (openwiki/sprint-flow.md).
  if (dueScheduledSprint(db, now.date)) {
    const started = finishPlanning(db);
    console.log(`[jobs] sprint ${started.number} started on schedule`);
    db.prepare("INSERT INTO activity (user_id, action, entity, entity_id, summary) VALUES (NULL, 'planning', 'sprint', ?, ?)").run(
      started.id,
      `Sprint ${started.number} zamanında başladı`,
    );
    broadcast("sprint.changed", { activeSprint: getSprintByStatus(db, "active"), plannedSprint: null }, null, null);
    broadcast("planning.changed", { refresh: true }, null, null);
    for (const u of users)
      await notify(db, `sprint-start:${started.id}:${u.id}`, u.id, {
        title: `Sprint ${started.number} başladı`,
        body: started.goal || "Yeni hafta, yeni sprint.",
        url: "/board",
        tag: "sprint-start",
      });
  }

  const planned = getSprintByStatus(db, "planned");

  for (const u of users) {
    const prefs = getPrefs(db, u.id);

    if (prefs.planningReminder && now.weekday === 6 && due(now, "20:00") && !planned) {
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
        `SELECT l.id, h.name AS title, l.start_time, l.end_time, NULL AS end_date, l.status FROM v_habit_logs l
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
      // "Did you do it?": UNMARKED_AFTER_MIN after a timed one-day item ends. One tag, so a newer one replaces the older.
      const ended = [
        ...blocks.map((b) => ({ ...b, key: `block:${b.id}` })),
        ...events.map((e) => ({ ...e, key: `event:${e.id}` })),
        ...habits.map((h) => ({ ...h, key: `habit:${h.id}` })),
      ].filter(
        (x) => x.end_time && x.start_time && (!x.end_date || x.end_date === now.date) && x.end_time > x.start_time,
      );
      for (const x of ended) {
        if (!due(now, fromMin(Math.min(toMin(x.end_time!) + UNMARKED_AFTER_MIN, 23 * 60 + 59)))) continue;
        await notify(db, `unmarked:${x.key}:${u.id}`, u.id, {
          title: `${x.title} yapıldı mı?`,
          body: counts.unmarked > 1 ? `Bugün ${counts.unmarked} iş işaretlenmedi.` : "Yapıldı ya da yapılmadı olarak işaretle.",
          url: "/bugun",
          tag: "unmarked",
        });
      }

      // App not opened for a while during the day: one nudge per day at most.
      if (now.time >= IDLE_FROM && now.time < IDLE_UNTIL && isIdle(lastSeenAt(db, u.id), Date.now())) {
        await notify(db, `idle:${now.date}:${u.id}`, u.id, { ...idleText(counts), url: "/bugun", tag: "idle" });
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
