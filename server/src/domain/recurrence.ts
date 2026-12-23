// Recurring rules: which dates a rule hits in a week, and occurrence generation.
import type { RecurringRule } from "../../../shared/types.ts";
import type { DB } from "../db/db.ts";
import { nowIso, tx } from "../db/db.ts";
import { getRule, getSprint, listRules } from "../db/repo.ts";
import { addBlock, syncTaskSchedule } from "./blocks.ts";
import { visibleGroupIdsFor } from "./groups.ts";
import { weekDates, weekdayIndex, weekStart } from "./time.ts";

/**
 * "N times a week" rules have no days: each sprint gets N undated occurrences. Their occurrence key is
 * "<week start>#<n>" (unique per rule and sorts inside the week, so carry and cancel rules still work).
 */
export const flexKey = (weekStart: string, n: number) => `${weekStart}#${n}`;
export const isFlexKey = (key: string) => key.includes("#");

export function ruleHitsDay(rule: Pick<RecurringRule, "freq" | "weekdaysMask">, weekday: number): boolean {
  if (rule.freq === "daily") return true;
  if (rule.freq === "weekdays") return weekday < 5;
  return (rule.weekdaysMask & (1 << weekday)) !== 0;
}

/** Number of days in a calendar month (month is 1..12). */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** True when a fixed rule (daily, weekdays, weekly, or monthly) hits the given YYYY-MM-DD date. */
export function ruleHitsDate(rule: Pick<RecurringRule, "freq" | "weekdaysMask"> & { dayOfMonth?: number | null }, date: string): boolean {
  if (rule.dayOfMonth) {
    const y = Number(date.slice(0, 4));
    const m = Number(date.slice(5, 7));
    const d = Number(date.slice(8, 10));
    return d === Math.min(rule.dayOfMonth, daysInMonth(y, m));
  }
  return ruleHitsDay(rule, weekdayIndex(date));
}

export function occurrenceDates(rule: Pick<RecurringRule, "freq" | "weekdaysMask"> & { dayOfMonth?: number | null }, weekStart: string): string[] {
  return weekDates(weekStart).filter((d) => ruleHitsDate(rule, d));
}

/** SP of the latest occurrence of the rule outside the given sprint, else the rule default. */
export function previousSp(db: DB, rule: RecurringRule, sprintId: number): number | null {
  const r = db
    .prepare(
      `SELECT points AS sp FROM tasks WHERE recurring_rule_id = ? AND sprint_id IS NOT ? AND points IS NOT NULL
       ORDER BY occurrence_date DESC LIMIT 1`,
    )
    .get(rule.id, sprintId) as { sp: number } | undefined;
  return r?.sp ?? rule.defaultSp;
}

/**
 * Inserts missing occurrences of active rules for the sprint week.
 * Only dates >= fromDate are generated. Returns the new task ids.
 */
export function generateOccurrences(db: DB, sprintId: number, fromDate = "0000-00-00", onlyRuleId?: number): number[] {
  const sprint = getSprint(db, sprintId);
  if (!sprint) return [];
  const sprintGroupId = (db.prepare("SELECT group_id FROM sprints WHERE id = ?").get(sprintId) as { group_id: number | null } | undefined)?.group_id ?? null;
  const ruleGroups = sprintGroupId != null ? visibleGroupIdsFor(db, sprintGroupId, "sync_recurring") : undefined;
  const rules = (onlyRuleId ? [getRule(db, onlyRuleId)!] : listRules(db, ruleGroups)).filter((r) => r && r.active);
  const created: number[] = [];
  tx(db, () => {
    const insert = db.prepare(
      `INSERT INTO tasks (title, description, category_id, sprint_id, points, date, start_time, end_time,
         recurring_rule_id, occurrence_date, created_by, created_at, updated_at, unplanned_at, priority, group_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?)
       ON CONFLICT DO NOTHING`,
    );
    const assign = db.prepare("INSERT INTO task_assignees (task_id, user_id) VALUES (?, ?)");
    for (const rule of rules) {
      const sp = previousSp(db, rule, sprintId);
      const flex = rule.timesPerWeek ?? 0;
      // Fixed days: one dated occurrence per day. Flexible: N undated ones while the week is not over.
      const keys = flex
        ? sprint.endDate < fromDate
          ? []
          : Array.from({ length: flex }, (_, i) => flexKey(sprint.startDate, i + 1))
        : occurrenceDates(rule, sprint.startDate).filter((d) => d >= fromDate);
      for (const key of keys) {
        const date = flex ? null : key;
        const now = nowIso();
        const res = insert.run(
          rule.title,
          rule.description,
          rule.categoryId,
          sprintId,
          sp,
          date,
          date ? rule.startTime : null,
          date && rule.startTime ? rule.endTime : null,
          rule.id,
          key,
          now,
          now,
          sprint.status === "active" ? now : null, // a rule added mid-sprint is unplanned work
          rule.groupId ?? sprintGroupId,
        );
        if (res.changes > 0) {
          const id = Number(res.lastInsertRowid);
          for (const u of rule.assigneeIds) assign.run(id, u);
          if (date) addBlock(db, id, { date, startTime: rule.startTime, endTime: rule.endTime });
          created.push(id);
        }
      }
    }
  });
  return created;
}

/** Applies rule field changes to its open occurrences on or after fromDate. */
export function syncFutureOccurrences(
  db: DB,
  ruleId: number,
  fromDate: string,
): { changed: number[]; removed: number[] } {
  const changed: number[] = [];
  const removed: number[] = [];
  const rule = getRule(db, ruleId);
  if (!rule) return { changed, removed };
  // Flexible occurrences of the current week count as future too (they have no date).
  const rows = db
    .prepare(
      `SELECT id, occurrence_date FROM tasks
       WHERE recurring_rule_id = ? AND status = 'todo' AND missed_at IS NULL
         AND (occurrence_date >= ? OR (occurrence_date LIKE '%#%' AND substr(occurrence_date, 1, 10) >= ?))`,
    )
    .all(ruleId, fromDate, weekStart(fromDate)) as { id: number; occurrence_date: string }[];
  tx(db, () => {
    for (const r of rows) {
      const flex = isFlexKey(r.occurrence_date);
      const keep = !rule.active
        ? false
        : rule.timesPerWeek
          ? flex && Number(r.occurrence_date.split("#")[1]) <= rule.timesPerWeek
          : !flex && ruleHitsDate(rule, r.occurrence_date);
      if (!keep) {
        db.prepare("DELETE FROM tasks WHERE id = ?").run(r.id);
        removed.push(r.id);
        continue;
      }
      if (flex) {
        db.prepare("UPDATE tasks SET title = ?, description = ?, category_id = ?, updated_at = ? WHERE id = ?").run(
          rule.title,
          rule.description,
          rule.categoryId,
          nowIso(),
          r.id,
        );
        db.prepare("DELETE FROM task_assignees WHERE task_id = ?").run(r.id);
        for (const u of rule.assigneeIds) db.prepare("INSERT INTO task_assignees (task_id, user_id) VALUES (?, ?)").run(r.id, u);
        changed.push(r.id);
        continue;
      }
      db.prepare(
        `UPDATE tasks SET title = ?, description = ?, category_id = ?, start_time = ?, end_time = ?, updated_at = ?
         WHERE id = ?`,
      ).run(rule.title, rule.description, rule.categoryId, rule.startTime, rule.startTime ? rule.endTime : null, nowIso(), r.id);
      db.prepare(
        "UPDATE calendar_items SET start_time = ?, end_time = ? WHERE status = 'planned' AND id IN (SELECT item_id FROM task_blocks WHERE task_id = ?)",
      ).run(
        rule.startTime,
        rule.startTime ? rule.endTime : null,
        r.id,
      );
      syncTaskSchedule(db, r.id);
      db.prepare("DELETE FROM task_assignees WHERE task_id = ?").run(r.id);
      for (const u of rule.assigneeIds)
        db.prepare("INSERT INTO task_assignees (task_id, user_id) VALUES (?, ?)").run(r.id, u);
      changed.push(r.id);
    }
  });
  return { changed, removed };
}
