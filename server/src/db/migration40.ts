// Migration 40: Guard against duplicate sprints for the same workspace and week start_date.
// Additive, backward-compatible with c72d37c, and idempotent. Never alters or deletes existing rows.
import type { DatabaseSync } from "node:sqlite";

const INDEX_NAME = "sprints_group_start_date";

export function migration40(db: DatabaseSync): boolean {
  const existingIndex = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(INDEX_NAME);
  if (existingIndex) return true;

  const dups = db
    .prepare(
      `SELECT group_id, start_date, count(*) AS cnt
       FROM sprints
       WHERE group_id IS NOT NULL
       GROUP BY group_id, start_date
       HAVING count(*) > 1
       ORDER BY group_id, start_date`,
    )
    .all() as { group_id: number; start_date: string; cnt: number }[];

  if (dups.length > 0) {
    const details = dups.map((d) => {
      const ids = (
        db
          .prepare("SELECT id FROM sprints WHERE group_id = ? AND start_date = ? ORDER BY id")
          .all(d.group_id, d.start_date) as { id: number }[]
      ).map((r) => r.id);
      return `group_id=${d.group_id} start_date=${d.start_date} count=${d.cnt} sprint_ids=[${ids.join(",")}]`;
    });
    console.warn(
      `[migration40] Deferring unique index ${INDEX_NAME} due to duplicate (group_id, start_date) sprints; will retry on next boot: ${details.join("; ")}`,
    );
    return false;
  }

  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS ${INDEX_NAME} ON sprints(group_id, start_date) WHERE group_id IS NOT NULL`,
  );
  return true;
}
