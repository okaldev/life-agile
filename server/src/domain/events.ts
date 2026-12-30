// General calendar events (outside sprints) and repeating event rules. See openwiki/calendar.md.
import type { CalendarEvent, EventKind, EventRule, MarkStatus, OrdinaryPreset, RecurringFreq } from "../../../shared/types.ts";
import type { DB } from "../db/db.ts";
import { nowIso, tx } from "../db/db.ts";
import { insertItem, updateItem } from "../db/items.ts";
import { cleanSpan, cleanTimes } from "./blocks.ts";
import { linkOrCreateMaster } from "./masters.ts";
import { ruleHitsDay } from "./recurrence.ts";
import { addDays, daysBetween, weekdayIndex } from "./time.ts";

type Row = Record<string, any>;

const ids = (s: string | null | undefined): number[] =>
  s ? s.split(",").map(Number).sort((a, b) => a - b) : [];

const EVENT_SELECT = `
  SELECT e.*, (SELECT group_concat(user_id) FROM calendar_event_attendees a WHERE a.event_id = e.id) AS attendee_ids
  FROM v_calendar_events e`;

const RULE_SELECT = `
  SELECT r.*, (SELECT group_concat(user_id) FROM event_rule_attendees a WHERE a.rule_id = r.id) AS attendee_ids
  FROM event_rules r`;

export function mapEvent(r: Row): CalendarEvent {
  return {
    id: r.id,
    title: r.title,
    note: r.note,
    kind: r.kind,
    date: r.date,
    endDate: r.end_date ?? null,
    startTime: r.start_time ?? null,
    endTime: r.end_time ?? null,
    status: r.status,
    ruleId: r.rule_id ?? null,
    attendeeIds: ids(r.attendee_ids),
    sp: r.sp ?? null,
    ordinary: !!r.ordinary,
    groupId: r.group_id ?? null,
    updatedAt: r.updated_at,
  };
}

export function mapEventRule(r: Row): EventRule {
  return {
    id: r.id,
    title: r.title,
    note: r.note,
    kind: r.kind,
    freq: r.freq,
    weekdaysMask: r.weekdays_mask,
    startTime: r.start_time ?? null,
    endTime: r.end_time ?? null,
    startDate: r.start_date,
    active: !!r.active,
    attendeeIds: ids(r.attendee_ids),
    sp: r.sp ?? null,
    ordinary: !!r.ordinary,
    groupId: r.group_id ?? null,
  };
}

export function listOrdinaryPresets(db: DB, groupIds?: number[]): OrdinaryPreset[] {
  const rows = (
    groupIds && groupIds.length > 0
      ? db
          .prepare(
            `SELECT id, name, archived, group_id, master_id FROM ordinary_presets
             WHERE archived = 0 AND (group_id IN (${groupIds.map(() => "?").join(",")}) OR group_id IS NULL)
             ORDER BY CASE WHEN group_id = ? THEN 0 ELSE 1 END, id`,
          )
          .all(...groupIds, groupIds[0])
      : db.prepare("SELECT id, name, archived, group_id, master_id FROM ordinary_presets WHERE archived = 0 ORDER BY id").all()
  ) as Row[];
  const seenMaster = new Set<number>();
  const out: OrdinaryPreset[] = [];
  for (const r of rows) {
    if (r.master_id != null) {
      if (seenMaster.has(r.master_id)) continue;
      seenMaster.add(r.master_id);
    }
    out.push({ id: r.id, name: r.name, archived: !!r.archived });
  }
  return out;
}

export function createOrdinaryPreset(db: DB, name: string, groupId?: number): OrdinaryPreset {
  const masterId = linkOrCreateMaster(db, "ordinary", name);
  if (groupId != null) {
    const existing = db
      .prepare("SELECT id, name, archived FROM ordinary_presets WHERE group_id = ? AND master_id = ? LIMIT 1")
      .get(groupId, masterId) as Row | undefined;
    if (existing) {
      if (existing.archived) db.prepare("UPDATE ordinary_presets SET archived = 0 WHERE id = ?").run(existing.id);
      return { id: existing.id, name: existing.name, archived: false };
    }
  }
  const res = db.prepare("INSERT INTO ordinary_presets (name, group_id, master_id) VALUES (?, ?, ?)").run(name, groupId ?? null, masterId);
  return { id: Number(res.lastInsertRowid), name, archived: false };
}

export function deleteOrdinaryPreset(db: DB, id: number): boolean {
  const res = db.prepare("UPDATE ordinary_presets SET archived = 1 WHERE id = ?").run(id);
  return res.changes > 0;
}

export function getEvent(db: DB, id: number): CalendarEvent | null {
  const r = db.prepare(`${EVENT_SELECT} WHERE e.id = ?`).get(id) as Row | undefined;
  return r ? mapEvent(r) : null;
}

export function getEventRule(db: DB, id: number): EventRule | null {
  const r = db.prepare(`${RULE_SELECT} WHERE r.id = ?`).get(id) as Row | undefined;
  return r ? mapEventRule(r) : null;
}

export function listEventRules(
  db: DB,
  groupId?: number,
  sharedForUser?: { userId: number; sharedGroupIds: number[] },
): EventRule[] {
  let rows: Row[];
  if (groupId != null && sharedForUser && sharedForUser.sharedGroupIds.length > 0) {
    const ph = sharedForUser.sharedGroupIds.map(() => "?").join(",");
    rows = db
      .prepare(
        `${RULE_SELECT}
         WHERE r.deleted_at IS NULL
           AND (
             r.group_id = ? OR r.group_id IS NULL
             OR (r.group_id IN (${ph}) AND EXISTS (SELECT 1 FROM event_rule_attendees a WHERE a.rule_id = r.id AND a.user_id = ?))
           )
         ORDER BY r.id`,
      )
      .all(groupId, ...sharedForUser.sharedGroupIds, sharedForUser.userId) as Row[];
  } else if (groupId != null) {
    rows = db
      .prepare(`${RULE_SELECT} WHERE r.deleted_at IS NULL AND (r.group_id = ? OR r.group_id IS NULL) ORDER BY r.id`)
      .all(groupId) as Row[];
  } else {
    rows = db.prepare(`${RULE_SELECT} WHERE r.deleted_at IS NULL ORDER BY r.id`).all() as Row[];
  }
  return rows.map(mapEventRule);
}

function setAttendees(db: DB, table: "calendar_event_attendees" | "event_rule_attendees", id: number, userIds: number[]): void {
  const col = table === "calendar_event_attendees" ? "event_id" : "rule_id";
  db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(id);
  for (const u of userIds) db.prepare(`INSERT OR IGNORE INTO ${table} (${col}, user_id) VALUES (?, ?)`).run(id, u);
}

export interface EventInput {
  title: string;
  note: string;
  kind: EventKind;
  date: string;
  /** Inclusive last day of a multi-day event. With times: starts at date+startTime, ends at endDate+endTime. */
  endDate?: string | null;
  startTime: string | null;
  endTime: string | null;
  attendeeIds: number[];
  /** SP of the event (each attendee spends it); for a rule, the default of each occurrence. */
  sp?: number | null;
  /** Ordinary daily activity: always zero SP, excluded from busy hours and metrics. */
  ordinary?: boolean;
  /** Optional initial mark status (defaults to "planned"). */
  status?: MarkStatus;
  groupId?: number | null;
}

/** Events use the same span rules as task parts (cleanSpan in blocks.ts). */
export const cleanEventSpan = cleanSpan;

export function createEvent(db: DB, input: EventInput, userId: number, ruleId: number | null = null): CalendarEvent {
  const ordinary = !!input.ordinary;
  const kind: EventKind = ordinary ? "other" : input.kind;
  const sp = ordinary ? null : input.sp;
  const span = ruleId ? cleanTimes(input.startTime, input.endTime) : null;
  const { endDate, start, end } = span ? { endDate: null, ...span } : cleanEventSpan(input.date, input.endDate, input.startTime, input.endTime);
  const now = nowIso();
  return tx(db, () => {
    const itemId = insertItem(db, "event", { date: input.date, endDate, startTime: start, endTime: end, status: input.status ?? "planned", sp }, now);
    const res = db
      .prepare("INSERT INTO calendar_events (item_id, title, note, kind, ordinary, group_id, rule_id, occurrence_date, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(itemId, input.title, input.note, kind, ordinary ? 1 : 0, input.groupId ?? null, ruleId, ruleId ? input.date : null, userId);
    const id = Number(res.lastInsertRowid);
    setAttendees(db, "calendar_event_attendees", id, input.attendeeIds);
    return getEvent(db, id)!;
  });
}

export function updateEvent(
  db: DB,
  id: number,
  patch: Partial<EventInput> & { status?: MarkStatus },
): CalendarEvent | null {
  const prev = getEvent(db, id);
  if (!prev) return null;
  const next = { ...prev, ...patch };
  const ordinary = !!next.ordinary;
  const kind: EventKind = ordinary ? "other" : next.kind;
  const sp = ordinary ? null : (next.sp ?? null);
  const span = prev.ruleId ? cleanTimes(next.startTime, next.endTime) : null;
  const { endDate, start, end } = span ? { endDate: null, ...span } : cleanEventSpan(next.date, next.endDate, next.startTime, next.endTime);
  tx(db, () => {
    db.prepare("UPDATE calendar_events SET title = ?, note = ?, kind = ?, ordinary = ? WHERE id = ?").run(next.title, next.note, kind, ordinary ? 1 : 0, id);
    updateItem(db, "event", id, { date: next.date, endDate, startTime: start, endTime: end, status: next.status, sp });
    if (patch.attendeeIds) setAttendees(db, "calendar_event_attendees", id, patch.attendeeIds);
  });
  return getEvent(db, id);
}

export interface EventRuleInput extends Omit<EventInput, "date"> {
  freq: RecurringFreq;
  weekdaysMask: number;
  startDate: string;
}

export function createEventRule(db: DB, input: EventRuleInput, userId: number): EventRule {
  const ordinary = !!input.ordinary;
  const kind: EventKind = ordinary ? "other" : input.kind;
  const sp = ordinary ? null : (input.sp ?? null);
  const { start, end } = cleanTimes(input.startTime, input.endTime);
  return tx(db, () => {
    const res = db
      .prepare(
        `INSERT INTO event_rules (title, note, kind, ordinary, freq, weekdays_mask, start_time, end_time, start_date, created_by, sp, group_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.title, input.note, kind, ordinary ? 1 : 0, input.freq, input.weekdaysMask, start, end, input.startDate, userId, sp, input.groupId ?? null);
    const id = Number(res.lastInsertRowid);
    setAttendees(db, "event_rule_attendees", id, input.attendeeIds);
    return getEventRule(db, id)!;
  });
}

/**
 * Creates the missing occurrences of active rules for dates in [from, to].
 * Idempotent: the unique index (rule_id, occurrence_date) skips existing ones.
 * Returns the new event ids.
 */
export function materializeEvents(db: DB, from: string, to: string, onlyRuleId?: number): number[] {
  const days = daysBetween(from, to);
  if (days < 0 || days > 62) return []; // guard against huge ranges
  const rules = listEventRules(db).filter((r) => r.active && (!onlyRuleId || r.id === onlyRuleId));
  const created: number[] = [];
  const now = nowIso();
  tx(db, () => {
    // Check first, so a skipped occurrence leaves no item row behind.
    const exists = db.prepare("SELECT 1 FROM calendar_events WHERE rule_id = ? AND occurrence_date = ?");
    const insert = db.prepare(
      "INSERT INTO calendar_events (item_id, title, note, kind, ordinary, rule_id, occurrence_date, created_by, group_id) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)",
    );
    for (const rule of rules) {
      for (let i = 0; i <= days; i++) {
        const date = addDays(from, i);
        if (date < rule.startDate || !ruleHitsDay(rule, weekdayIndex(date))) continue;
        if (exists.get(rule.id, date)) continue;
        const itemId = insertItem(db, "event", { date, startTime: rule.startTime, endTime: rule.endTime, sp: rule.ordinary ? null : rule.sp }, now);
        const id = Number(insert.run(itemId, rule.title, rule.note, rule.kind, rule.ordinary ? 1 : 0, rule.id, date, rule.groupId ?? null).lastInsertRowid);
        setAttendees(db, "calendar_event_attendees", id, rule.attendeeIds);
        created.push(id);
      }
    }
  });
  return created;
}

export function listEvents(
  db: DB,
  from: string,
  to: string,
  groupId?: number,
  sharedForUser?: { userId: number; sharedGroupIds: number[] },
): CalendarEvent[] {
  // Overlap: multi-day events that started before the range are included too.
  let rows: Row[];
  if (groupId != null && sharedForUser && sharedForUser.sharedGroupIds.length > 0) {
    const ph = sharedForUser.sharedGroupIds.map(() => "?").join(",");
    rows = db
      .prepare(
        `${EVENT_SELECT}
         WHERE e.date <= ? AND coalesce(e.end_date, e.date) >= ?
           AND (
             e.group_id = ? OR e.group_id IS NULL
             OR (e.group_id IN (${ph}) AND EXISTS (SELECT 1 FROM calendar_event_attendees a WHERE a.event_id = e.id AND a.user_id = ?))
           )
         ORDER BY e.date, coalesce(e.start_time, ''), e.id`,
      )
      .all(to, from, groupId, ...sharedForUser.sharedGroupIds, sharedForUser.userId) as Row[];
  } else if (groupId != null) {
    rows = db
      .prepare(`${EVENT_SELECT} WHERE e.date <= ? AND coalesce(e.end_date, e.date) >= ? AND (e.group_id = ? OR e.group_id IS NULL) ORDER BY e.date, coalesce(e.start_time, ''), e.id`)
      .all(to, from, groupId) as Row[];
  } else {
    rows = db
      .prepare(`${EVENT_SELECT} WHERE e.date <= ? AND coalesce(e.end_date, e.date) >= ? ORDER BY e.date, coalesce(e.start_time, ''), e.id`)
      .all(to, from) as Row[];
  }
  return rows.map(mapEvent);
}

/**
 * Applies a rule change to its future planned occurrences (date >= fromDate):
 * updates fields, deletes occurrences on days the rule no longer hits or when the rule is inactive.
 */
export function syncFutureEvents(db: DB, ruleId: number, fromDate: string): { changed: number[]; removed: number[] } {
  const rule = getEventRule(db, ruleId);
  const changed: number[] = [];
  const removed: number[] = [];
  if (!rule) return { changed, removed };
  const rows = db
    .prepare("SELECT id, date FROM v_calendar_events WHERE rule_id = ? AND status = 'planned' AND date >= ?")
    .all(ruleId, fromDate) as { id: number; date: string }[];
  tx(db, () => {
    for (const r of rows) {
      if (!rule.active || r.date < rule.startDate || !ruleHitsDay(rule, weekdayIndex(r.date))) {
        db.prepare("DELETE FROM calendar_events WHERE id = ?").run(r.id);
        removed.push(r.id);
        continue;
      }
      db.prepare("UPDATE calendar_events SET title = ?, note = ?, kind = ? WHERE id = ?").run(rule.title, rule.note, rule.kind, r.id);
      updateItem(db, "event", r.id, { startTime: rule.startTime, endTime: rule.endTime, sp: rule.sp });
      setAttendees(db, "calendar_event_attendees", r.id, rule.attendeeIds);
      changed.push(r.id);
    }
  });
  return { changed, removed };
}

const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
export const ALL_DAY_EVENT_HOURS = 8;

/** Event minutes inside [from, to] (whole days). All-day days count 8 h; a start without an end counts 1 h. */
export function eventMinutesIn(
  e: { date: string; endDate: string | null; startTime: string | null; endTime: string | null },
  from: string,
  to: string,
): number {
  const last = e.endDate ?? e.date;
  if (!e.startTime) {
    const a = e.date > from ? e.date : from;
    const b = last < to ? last : to;
    return a > b ? 0 : (daysBetween(a, b) + 1) * ALL_DAY_EVENT_HOURS * 60;
  }
  // Minutes on a timeline that starts at `from` 00:00.
  const at = (day: string, time: string) => daysBetween(from, day) * 1440 + toMin(time);
  const start = at(e.date, e.startTime);
  const end = e.endTime ? at(last, e.endTime) : e.endDate ? at(last, "24:00") : start + 60;
  const lo = Math.max(start, 0);
  const hi = Math.min(end, (daysBetween(from, to) + 1) * 1440);
  return Math.max(0, hi - lo);
}

/**
 * Hours of events the user attends in [from, to]. Missed events do not count. Events with SP do not count either:
 * their SP already takes from the target (planned SP), so the hours would count twice.
 */
export function busyHours(db: DB, userId: number, from: string, to: string): number {
  const rows = db
    .prepare(
      `SELECT e.date, e.end_date, e.start_time, e.end_time FROM v_calendar_events e
       JOIN calendar_event_attendees a ON a.event_id = e.id AND a.user_id = ?
       WHERE e.date <= ? AND coalesce(e.end_date, e.date) >= ? AND e.status != 'missed' AND e.sp IS NULL AND e.ordinary = 0`,
    )
    .all(userId, to, from) as { date: string; end_date: string | null; start_time: string | null; end_time: string | null }[];
  const minutes = rows.reduce(
    (s, r) => s + eventMinutesIn({ date: r.date, endDate: r.end_date, startTime: r.start_time, endTime: r.end_time }, from, to),
    0,
  );
  return Math.round((minutes / 60) * 10) / 10;
}
