// Migration 39: Add nullable edited_at column to comments (backward compatible and idempotent).
import type { DatabaseSync } from "node:sqlite";

export function migration39(db: DatabaseSync): void {
  const cols = db.prepare("PRAGMA table_info(comments)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "edited_at")) {
    db.exec("ALTER TABLE comments ADD COLUMN edited_at TEXT");
  }
}
