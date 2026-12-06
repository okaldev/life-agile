# Calendar: parts, events, marks, progress

Code: `server/src/domain/blocks.ts`, `server/src/domain/events.ts`, `server/src/routes/calendar.ts`, `web/src/components/app/calendar/`.

## Task parts (blocks)

- A task can have zero or more calendar parts in `task_blocks` (date, optional start/end, status).
- Example: homework in two sessions = one task with two parts.
- `tasks.date/start_time/end_time` are a cache of the earliest part (`syncTaskSchedule`). Do not write them directly. Sorting and old code read them.
- The old task API shape (`date/startTime/endTime` on task create or PATCH) still works for a task with zero or one part. With more parts it answers 409; use the part routes.
- Recurring occurrences always have exactly one part.
- Schema v2 migration created one part for every task that had a date (status `done` for done tasks).

## Adding items

- Touch screens: a tap on an empty slot opens the chooser and a tap on an item opens it. Press an item for 300 ms, then drag to move it (a quick swipe still scrolls; page scrolling stops while the item moves). Resize and the side-list drag are mouse only.
- Week view only (Bugün is the day view, [today.md](today.md)). On phones the 7 columns keep a minimum width and the week scrolls sideways.
- A click or drag on an empty slot opens the chooser (`SlotPanel`): new task, a part of an existing task, an event, or a good or bad habit log ([habits.md](habits.md)).
- Task, event and habit-log details open in the detail panel; the chooser itself is a small dialog.
- The "Ekle" button in the header opens the same chooser for the selected day (week view: today if shown, else Monday), without a time.

## Who

- Every calendar item (tasks, events, habits, routines and long bands) shows its people with one soft person-color strip on the right edge (two colors for shared items) and small photos. No item has a left border line.
- When the view filters to a single person (or only one user exists), the right-side owner strip is hidden.
- Photo badges (uploaded photo, else Google photo, else initial) sit in the top-right corner when the item is at least 64 px wide (CSS container query). Narrow items show only the strip, so the title stays readable.
- Events show the same badges; there is no second attendee row.

## Look (shared with Bugün)

Bugün's time view and Takvim draw items with the same pieces (`web/src/components/app/calendar/ItemLook.tsx`, `lookOf`):

- **Unified tint colors:** sprint tasks are blue, events are violet (the icon shows the event kind), good habits are emerald, bad habits are red, and routines (repeating duties) stay muted gray with a dashed border. No item uses a left edge bar.
- **Timed box:** tinted background by item category, the title line (status ✓ / ✕, icon or category dot, title, part number "2/3"), the time, and the person marks (right strip when multiple people can appear, photos). Bugün also shows the ✓ / ✕ buttons when there is room.
- **Routine:** items from a repeating rule (a task with a recurring rule, an event with a rule) are default things. They are drawn quiet: dashed outline, muted gray background, right-side owner strip when applicable. Items of 8 hours or more are long bands (below).
- **All-day card:** tinted by item category with a right-side owner strip (hidden in single-person view) and small photos. In a Takvim week column it is compact and shows the status icon instead of the buttons.
- **Planned good habit:** dashed outline in the good-habit color until it is done.

## Long events and long task parts

Timed events and task parts whose total span is 8 hours or more (for example "İstanbul'dayım 00:15–23:59", a 09:00–18:00 work day, or a multi-day event spanning across midnight) are drawn as a background band on every day they cover, not as a column item (`LongBand`). Total duration is judged from the full item span (`totalSpanMinutes`), so a shorter evening or morning slice of a multi-day long item still renders as a background band. The band is quiet: a dashed outline, a muted background, the right-side owner strip (unless filtered to one person) and a small label "Mesai · 09:00–18:00" with the photos on the right.

- Labels: each band has a title like a task item (title, then hours; photos top right when the lane is wide enough) at its start. When an item drawn over the band covers that place, the label moves down to the first free place in the band, 6 px below that item (`freeLabelMinute`), so labels never cover the text of other items. A click opens the item (a task opens with its part line for done / missed).
- Person lanes (`dayLanes`, `assignLanes`): on a day with bands, when a band and another person's item (or two people's bands) share hours, the column splits into one lane per person (ordered by user id). A person's bands and items that overlap a band sit in that person's lane; any item overlapping an already-laned item also enters a lane so full-width items never collide with laned items. Shared items and items outside band hours that do not collide with laned items use the full column.
- Long items cannot be dragged or resized on the grid; edit them in their dialog.

## Real time (focus sessions)

The Takvim week shows the current user's focus time as a thin bar at the right edge of each day column (`FocusTrack`, [focus.md](focus.md)). It is the real time, next to the plan; the two do not change each other.

## Date and time of an item (task part or event)

Tasks, events and habit logs use the same rules and the same picker family (`web/src/components/app/When.tsx`, server `cleanSpan` in `server/src/domain/blocks.ts`).

### Date and time pickers (ruler family)

All date and time inputs of the app use one set of parts in `When.tsx`. No form uses `DatePicker` or `TimePicker` directly.

| Mode | Component | Where |
|---|---|---|
| Span: day strip + ruler | `WhenFields` | Task parts (`TaskParts.tsx`), new task, event form, habit log form (`oneDay`) |
| Time only: ruler of one day | `TimeRangeFields` | Repeating rule times (`RecurringPage.tsx`), "Yaptım" rows of the day wizard |
| Day only: day strip + month popup | `DayFields` | Due date "Son tarih" |

The span picker, top to bottom:

1. Day strip: the 7 days of a week, ‹ › for other weeks, a calendar icon for a month popup, and "Kaldır" when the item may have no day (`clearable`). A tap moves the item to that day and keeps its timed length.
2. Horizontal ruler over the week (36 px per hour), always shown below the day strip once a day is picked (no "Saatli / Saatsiz" toggle):
   - When untimed, the ruler is empty; tapping it creates a 1-hour range.
   - Drag the body to move it. Drag an edge to stretch it. Steps are 15 minutes.
   - Stretch past midnight for an overnight or multi-day item (multi-day items always have times; there is no untimed multi-day picker). The ruler scrolls at its edges.
   - A tap on an empty place moves the start there and keeps the length.
   - The edge grips sit mostly outside the box, so a short box can still be moved.
   - The change is sent once, on release.
3. Summary line with duration and two time fields for exact input. Clearing the start time removes the time (and `endDate`) to make a single-day all-day item.

`oneDay` (habit logs, repeating events) keeps the end on the start day. An open part picker stays open after each save (the part row follows the saved values).

### Shared form fields

`web/src/components/app/ItemFields.tsx` holds the property editors that tasks, events and habit logs share. Each shows as a pill (or an inline row) and opens a popover:

- `WhenProp` (Zaman), `TimeProp` (Saat of a rule), `DueProp` (Son tarih).
- `SpProp` (SP), `PeopleProp` (Kişiler; `single` for "Kim" of a log), `MarkProp` (Durum: Planlı / Yapıldı / Yapılmadı).

The task panel, the event form and the habit log form use these, so a field looks and works the same everywhere.

| Given | Meaning | Calendar |
|---|---|---|
| One day, no time | Do it some time that day | All-day row at the top of the day |
| Several days, no time | Spans the days | One bar below the all-day row (week view) |
| Times on one day | From start to end | On the hour grid; 8 h or more is a soft background band (`LongBand`) |
| Times, end before start on one day | Overnight: ends the next day (21:00 → 01:00 is saved with `end_date` = next day) | Two pieces |
| Times over several days | From start day+time to end day+time (Fri 19:00 → Sat 23:30) | One piece per day: first day from the start to 24:00, middle days whole, last day from 00:00 to the end |
| Ruler from 00:00 to 24:00 | Saved as 00:00 → 23:59 | The whole day as a band |

- A day piece shows the whole span ("Cum 19:00 → Cts 23:30"), opens the item on click and cannot be dragged (edit it in the picker). It counts once in "İşaretlenmemiş".
- Moving a multi-day item (part drag or a new start day in the picker) keeps its length.
- Drag across days (week view, desktop): dragging from a slot into a later day column opens the chooser with the span; a new task, a part or an event keeps both times.
- Progress counts a timed multi-day part by its real length.
- Repeating events stay on one day.

## Multi-day items and holidays

- `end_date` is inclusive, max 32 days. A multi-day item counts as unmarked only after its last day.
- Public holidays (`shared/holidays.ts`, `HOLIDAYS=TR` by default): fixed national days, Cumhuriyet Bayramı arifesi (half day), Ramazan Bayramı (3 days) and Kurban Bayramı (4 days) with their arife (half day). Bayram dates: a table for 2025–2030 (Diyanet), the Umm al-Qura calendar (Intl) for other years.

## Marks: done / missed

A part has status `planned`, `done` or `missed`. An event has the same three values and uses the same top Yapıldı / Yapılmadı bar (`MarkButtons`) in its detail panel and in "İşaretlenmemiş".

- A task with exactly one part follows the part:
  - part `done` → task `done`
  - part `missed` → task `missed_at` is set, task is not done
  - part back to `planned` → task back to `todo`, `missed_at` cleared
- Board status change on a one-part task updates the part too (`followTaskStatus`).
- A split task: marking a part done moves the task from `todo` to `in_progress`. The task is done only when a user marks it done.
- Past parts and events still `planned` are "işaretlenmemiş". The calendar highlights them and lists them for quick marking. Nothing is marked automatically during the sprint.
- Sprint close: recurring occurrences of the closed sprint that are not done get `missed_at`, and their planned parts become `missed`.

## Opening a part

Clicking a task part opens the task view directly (`openTask(taskId, { blockId })`). While that part is still planned, a top line "Bu parça" asks Yapıldı / Yapılmadı (rules above). After marking, the line goes away. The Takvim badge shows the result: one part = green (done) or red (missed) badge; several parts = one dot per part (green, red, gray). Undo is in the parts list of the Takvim badge: each part row has a fixed-width ✓ / ✕ toggle; a click on the active one sets the part back to planned. Progress (slider, %25/50/75, back to auto) and "Görevi tamamla" are in the task view's İlerleme property (shared `ProgressControl`, `web/src/components/app/TaskParts.tsx`).

## Progress

`computeProgress` (0–100), first rule that applies:

1. Task done → 100.
2. `progress_manual` set (user override in the task dialog) → that value.
3. Task has a checklist → done items / all items. A checklist wins over the parts.
4. Task has parts → done part minutes / all part minutes. A part without time or end counts as 60 minutes. Missed parts stay in the total.
5. Else 0.

## Events

- `calendar_events`: general events outside sprints (kind: `meet` buluşma, `guest` misafir, `out` dışarıda, `busy` meşgul, `other` diğer). Attendees: one or both users. Optional time.
- Events can have SP (the "SP" field of the event form; for a series it is the default of each occurrence). The SP counts for each attendee, in planned SP and, when marked done, in done SP (see [data-model.md](data-model.md#sp-rules)). Events without SP count only as busy hours: the estimation step shows them per person and the target suggestion subtracts them.
- Repeating events: `event_rules` (daily / weekdays / weekly mask, optional time, `start_date`). `GET /api/items` and `GET /api/calendar-events?from&to` create the missing occurrences in the range (only dates ≥ `start_date`; an existing `(rule_id, occurrence_date)` is skipped, and a unique index stops duplicates).
- Editing one occurrence changes only that occurrence. Editing the rule updates future `planned` occurrences. Deleting the rule soft-deletes it and removes future planned occurrences; past ones stay.
- Busy hours of a user in a range = event minutes inside the range for events the user attends, status not `missed`, without SP (`eventMinutesIn`): timed events by their real span (a multi-day or overnight event is cut to the range), all-day days = 8 h each.

## Convert a task to recurring

`POST /api/tasks/:id/to-recurring` creates a rule from the task (title, description, category, assignees, SP as default SP) and the given schedule. If the task date matches the rule, the task becomes that day's occurrence. Then occurrences are generated for the active sprint (from today) and the groomed planned sprint. Otherwise the task stays a normal task.
