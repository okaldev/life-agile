// Migration 40: Guard against duplicate sprints for the same workspace and week start_date.
// Additive, backward-compatible with c72d37c, and idempotent. Never alters or deletes existing rows.
import type { DatabaseSync } from "node:sqlite";

export function migration40(db: DatabaseSync): void {
  const dup = db
    .prepare(
      `SELECT 1 FROM sprints
       WHERE group_id IS NOT NULL
       GROUP BY group_id, start_date
       HAVING count(*) > 1
       LIMIT 1`,
    )
    .get();
  if (!dup) {
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS sprints_group_start_date ON sprints(group_id, start_date) WHERE group_id IS NOT NULL",
    );
  }
}
