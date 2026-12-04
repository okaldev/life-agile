# Focus sessions (time tracking)

Code: `server/src/routes/focus.ts`, `server/src/db/focus.ts`, `server/src/domain/focus.ts`, `server/src/domain/focusStats.ts` (tests: `server/test/focus.test.ts`), `web/src/components/app/focus/`, `web/src/lib/focus.ts`.

A focus session records the real working time. Calendar parts are the plan; focus sessions are what happened. The two do not change each other.

## Status

Phase 1 (sessions, task switch, interruptions, the mandatory block review, the "Zaman" page, the edits) phase 2 (rhythm, breaks, check points, notifications, reminders, partner status), phase 3 (calendar bar, start from a planned part) and phase 4 (analysis, sharing, sprint report hours) are done.

The schema: migrations 20 and 21.

## Session

- One active session per user (unique index on `user_id` where `status = 'active'`). A second start answers 409.
- Two modes:
  - `open`: counts until the user stops it.
  - `timed`: one block of `workMin` minutes.
- A task is optional. The start can name several tasks (`taskIds`); the first one is the active task.
- Status: `active`, `finished`, `cancelled` (needs a reason), `auto_stopped`.
- Phase of an active session: `work`, `interrupted`, `review`, `break`.

## Rounds and segments

- `focus_rounds`: the plan of each round (`work_min`, `break_min`), the minutes added (`extra_min`), the minutes the user reports as lost afterwards (`lost_min`) and the block note ("Bu blokta ne yaptın?"). A timed session has one round per planned block; an open session has one round per block.
- `focus_segments`: the real time slices. `kind` is `work`, `break` or `interruption`. A work segment has the active task; an interruption has a reason (`phone`, `person`, `urgent`, `other`) and an optional note.
- Work time = sum of the work segments − `lost_min` of each round. Breaks and interruptions are counted on their own and never as work.
- Task switch closes the open work segment and opens a new one with the new task. Time per task comes only from these switches; the app does not guess.

## Flow

1. Start (`open` or `timed`). A work segment opens.
2. "Kesinti": the work segment closes and an interruption segment opens. "Devam": a new work segment opens with the last task. In a timed block, an interruption of one minute or more asks "Kaybedilen X dk'yı bloğa ekleyelim mi?"; yes adds the minutes to `extra_min`.
3. A timed block closes at its planned end (`work_min + extra_min` of work in the round): the work segment ends at that exact moment and the phase becomes `review`. The check runs on every focus request and on the scheduler tick (every 60 s).
4. "Bitir" (any mode) closes the open segment and sets `review`.
5. Review (mandatory): the dialog opens by itself. To finish, the user gives a result for at least one task or a short note. Results: `done` (the client sets the task to "Tamamlandı") or `progress` (the client moves a "Yapılacak" task to "Devam ediyor"). Also: "X dk kesinti oldu" (`lost_min`) and, for a timed block, "X dk daha çalıştım" (extends the last work segment, never past now). A timed block can take "+10 / +15 / +25 dk" from the review; work goes on.
6. "İptal et" asks for a reason. The session stays in the list with the mark and the reason.

## Zaman page (`/zaman`)

- Start button and "Elle ekle" (a finished session with one work segment, for a forgotten timer; date and times use `WhenFields`; at most 16 hours, not in the future).
- Week bars of work time, week total, days with sessions (and today), newest first.
- Per session: time range, mode, status, tasks with result and time, notes, interruptions.
- "Düzenle" (finished and cancelled sessions): change the time or the task of a segment, delete a segment (not the last one), change the note, delete the session.
- A session that crosses local midnight counts on both days (`splitByDay`, app time zone).

## Widget

- Sidebar card: phase, clock (time left for a timed block, else work time), task, "Kesinti" / "Devam", "Bitir", task switch. Collapsed sidebar: an icon with a phase dot and a popover.
- Phones: a bar above the bottom navigation while a session runs.
- Task view: "Odaklan" starts a session with the task; during another task "Bu göreve geç"; on the active task the live clock.

## Realtime

Every change broadcasts `focus.changed` `{userId, live}` (`live` is `FocusLive` or `null`). The bootstrap has `focus: FocusLive[]` (all running sessions). The client computes the clock from `live.workMs` at `live.at`.

## Rhythm (timed sessions)

- The start dialog takes a list of rounds: work minutes and the break after each round (the last round has no break). Quick choices: the 5 latest different rhythms of the user (`/focus/recent-plans`), then fixed ones (4 × 25/5, 3 × 50/10, 90). "N tur × W / B dk" builds an even plan. Every break can be different (for example a 30 minute break after round 2).
- During the session "Tur X/Y" in the card opens "Ritmi düzenle": past rounds are locked; the break of the current round and the later rounds can change.
- The current round is the round of the last segment.

## Breaks

1. A block ends (timed: at its planned end; open: "Bitir"). The review asks "Bu blokta ne yaptın?" (mandatory). The user chooses "Kaydet, araya geç" (break minutes, default the round's break) or "Kaydet ve bitir". When the plan has more rounds, the break is the main button.
2. Break: a `break` segment opens. The card counts down; after the end it shows the overrun in amber. The card shows up to 3 personal suggestions (the latest used break kinds).
3. "Arayı bitir" or the end of the break opens "Arada ne yaptın?" (mandatory): one of 7 categories (`move`, `rest`, `food`, `screen`, `hobby`, `social`, `other`), optionally one of the user's own kinds of that category (for example Hobi → Ahşap), and a note. Then "Tur N'ye başla" (the next round, or a new one with the same lengths) or "Oturumu bitir". Work never starts again without this answer.
4. A kind can be linked to a habit. When the user picks a linked kind, the client also adds a habit log for today with the break's start and end time.
5. Break overrun: 30 minutes after the planned break end without an answer, the session stops (`auto_stopped`) at the planned break end.
6. The user's own kinds: "Ara önerilerim" on the Zaman page, or "Yeni" in "Arada ne yaptın?". A used kind is archived, not deleted.

## Check points (forgotten timers)

- They apply to an open session in `work` and to every session in `interrupted`.
- First check: `expected_min` (start dialog "Ne kadar sürer?") or the user's `check_min` (Zaman page, default 120) after the start. After a confirmation (or a resume or a new round): 60 minutes after it.
- At the check the user gets a push and the card shows "Hâlâ çalışıyor musun?" with "Evet, buradayım".
- No answer in 15 minutes: the session stops at the last confirmation (`auto_stopped`, `stop_resolved = 0`, `stop_limit_at` = the check time). Next time the app opens, it asks "Ne zaman bitirdin?" with times from the last confirmation up to the check time; the answer extends the last work segment.

## Notifications

Sent by the 60 s tick, once each (`sent_notifications` keys `focus-*`):

- "Blok bitti" when a timed block closes (again after an extension).
- "Ara bitti" when the break time is over.
- "Hâlâ çalışıyor musun?" / "Kesinti uzun sürdü" at a check point.
- "Oturum kapandı" on an auto stop.
- "Blok değerlendirmesi bekliyor" when a review waits 30 minutes.
- Reminders: "Beni uyar" (bell in the card) sets a reminder in N minutes with a note. Unsent reminders are removed when the session ends.

## Partner status

While the partner has a running session, the header shows its phase, task and work time instead of the page name ("Bob · Çalışıyor · Ödev · 42 dk").

## Calendar (phase 3)

- Bar (`web/src/components/app/focus/FocusTrack.tsx`): the current user's segments of the shown week from `/focus/range`, at the right edge of each Takvim day column. Work is solid green, a break is a dashed blue line, an interruption is amber. A segment over local midnight is cut per day. The open segment grows up to now (refresh every 30 s, and on `focus.changed`) and pulses.
- A click on the bar opens a popover: kind, time range, length, task (work), break kind, interruption reason, note, block note, link to the Zaman page.
- Start from a planned part: the task view opened from a part shows "Bu parçayla odaklan · N dk", and each planned part row in "Parçalar" has a play button. A part with a start and end time on one day starts a timed session of its length; else an open session. The session keeps the part (`blockId`); the start dialog shows its time.
- In the review of a session with a planned part, "Bitirirken takvimdeki parçayı Yapıldı işaretle" (default on) sets the part to done when the session ends with "Kaydet ve bitir".

## Analysis (phase 4)

The Zaman page has two tabs: "Kayıtlar" (the records above) and "Analiz" (`FocusAnalysis.tsx`, data from `GET /api/focus/stats`, `computeFocusStats`). Range: last 7, 28 or 90 days.

- Tiles: focus time (active days, per active day), sessions (average work per ended session), plan adherence, interruptions, breaks (average and planned length), cancelled and auto-stopped sessions.
- Plan adherence: ended rounds of timed sessions with work. A round is on plan when its work (minus `lost_min`) is at least 90 % of `work_min + extra_min`.
- Charts: focus per day, per local hour (the busiest hour is dark), per weekday.
- "Ara türü ve sonraki blok": per break category and own kind: count, average length, and the next round's average work and interruptions (only rounds that ended).
- Interruptions per reason, most worked tasks (top 8), cancelled sessions with their reason.
- "Gözlemler": short rule-based notes: busiest hours, plan adherence under 60 % or at least 85 % (4 rounds or more), breaks over plan by more than 2 minutes in half of the cases, a break kind whose next blocks are 5 minutes or more shorter or longer than the average (3 next blocks or more per kind, 2 kinds or more), 1 or more interruptions per work hour.
- Under 14 days since the first record the page says the notes get better with more data.

## Sharing

- `focus_prefs.share_stats`, default off. Switch "<partner> analizimi görsün" in Ayarlar (section Odak) and at the bottom of the own Analiz tab. A change writes an activity row.
- On: the partner sees the person's Analiz tab (a person switch appears) and the person's focus hours in the sprint report. Off: `GET /api/focus/stats?userId=` answers 403 for others, and the sprint report shows "paylaşmıyor". The records themselves (`/focus/range`) are always own only.

## Sprint report

`GET /api/sprints/:id/report` has `focus.users`: per user the focus time in the sprint dates up to today (`workMs`, null when hidden), done SP and SP per focus hour (only from half an hour of focus). The report shows a tile "Odak süresi".
