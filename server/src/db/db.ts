import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { migration40 } from "./migration40.ts";
import { MIGRATIONS } from "./migrations.ts";

export type DB = DatabaseSync;

export function openDb(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

export function migrate(db: DB): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
  const row = db.prepare("SELECT version FROM schema_version").get() as { version: number } | undefined;
  let version = row?.version ?? 0;
  if (!row) db.prepare("INSERT INTO schema_version (version) VALUES (0)").run();
  while (version < MIGRATIONS.length) {
    const applied = tx(db, () => {
      const m = MIGRATIONS[version];
      if (typeof m === "string") {
        db.exec(m);
        db.prepare("UPDATE schema_version SET version = ?").run(version + 1);
        return true;
      }
      if (m(db) === false) return false;
      db.prepare("UPDATE schema_version SET version = ?").run(version + 1);
      return true;
    });
    if (!applied) break;
    version++;
  }
  // If an earlier build recorded version >= 40 without creating the unique index, retry on boot.
  if (version >= 40) migration40(db);
}

let depth = 0;

/** Runs fn in a transaction. Nested calls join the outer transaction. */
export function tx<T>(db: DB, fn: () => T): T {
  if (depth > 0) return fn();
  depth++;
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    depth--;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
