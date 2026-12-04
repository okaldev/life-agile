# Notifications and jobs

Code: `server/src/jobs/`, `web/public/sw.js`.

## Web Push

- VAPID keys come from env (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`). When they are empty, the server creates `data/vapid.json` on the first start and uses it (`loadVapidKeys`, `server/src/jobs/push.ts`).
- The settings page asks for permission and posts the subscription to `POST /api/push/subscribe`.
- iOS: works only after "Ana ekrana ekle" (iOS 16.4+). Android: works in Chrome.
- A `404` or `410` from the push service deletes the subscription.

## Scheduler

A ticker runs every 60 s in the app time zone (`APP_TIMEZONE`) (`server/src/jobs/scheduler.ts`). Each tick first runs the focus jobs ([focus.md](focus.md)): it closes timed blocks whose end has passed, stops sessions without an answer, sends the focus pushes (block end, break end, check, review waiting, reminders) and broadcasts `focus.changed`. A scheduled job fires only in the 30 minutes after its time, so a restart at noon does not send the morning summary. `sent_notifications` stops double sends (rows older than 14 days are deleted).

The same ticker starts a scheduled sprint at 00:00 of its start date (no time window: a restart later that day still starts it) and sends "Sprint N başladı" to each user once (key `sprint-start:<sprintId>:<userId>`). See [sprint-flow.md](sprint-flow.md).

Times and texts of the daily jobs are pure logic in `server/src/domain/nudges.ts` (tests: `server/test/nudges.test.ts`). "Today's items" = the user's task parts (assignee, task not done or cancelled) and events (attendee) with `date` = today.

| Job | When | Condition | Pref |
|---|---|---|---|
| Planning reminder | Sunday 20:00 | no planned sprint | `planning_reminder` |
| Daily summary | 15 min before the first timed item of today; 08:30 when no item has a time | user has planned items today | `daily_summary` |
| Empty day | 08:30 | no items today (none planned, none done) | `daily_summary` |
| Task / event reminder | `task_reminder_min` before the start (default 10) | planned timed item | `task_reminder_min` > 0 |
| "Yapıldı mı?" | 30 min after a timed one-day item ends | item still planned | `nudges` |
| Idle nudge | 10:00–21:00, once a day | no API request for 6 h (`users.last_seen_at`; never seen: no nudge) | `nudges` |
| Evening review | 30 min before `bedtime` (default 23:00) | always: asks to mark open items, or to fill an empty day | `bedtime` not NULL |
| Partner change | On assign (`hooks.onAssigned`) | the other user assigned a task to you | `partner_changes` |
| Backup | Every day 03:00 | always | - |

Notes:
- The daily summary and the nudges open `/bugun` ([today.md](today.md)). The empty-day summary opens `/bugun?gun=planla` (the "Günü planla" wizard); the evening review opens `/bugun?gun=degerlendir`. Task and event reminders open `/takvim`.
- Planned good habits with a time count as timed items: they get the reminder before the start and "Yapıldı mı?" after the end ([habits.md](habits.md#planned-good-habits)).
- "Yapıldı mı?" notifications use one tag (`unmarked`), so a newer one replaces the older one on the device.
- The idle and evening texts depend on today's counts (open, ended but unmarked, done).
- A typical day with 4 timed items: 1 summary + 4 reminders + up to 4 "Yapıldı mı?" + 1 evening review. Marking items on time stops the "Yapıldı mı?" ones.

## Backup

`VACUUM INTO 'data/backups/agile-YYYY-MM-DD.db'`. Keep the newest 30 files.
