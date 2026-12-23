// Migration 35: Multi-workspace support (up to 5 workspaces per user, permanent Personal hub)
// and directional cross-workspace sharing rules (group_sync_rules).
import type { DatabaseSync } from "node:sqlite";
import { linkOrCreateMaster } from "../domain/masters.ts";

const SEED_CATEGORIES: [string, string][] = [
  ["Ev", "#10b981"],
  ["İş", "#3b82f6"],
  ["Sağlık", "#ef4444"],
  ["Finans", "#f59e0b"],
  ["Sosyal", "#a855f7"],
  ["Kişisel", "#06b6d4"],
];

const SEED_PRESETS = ["Yemek yemek", "Yemek hazırlamak", "Duş / kişisel bakım", "Yol / ulaşım", "Dinlenme"];

export function migration35(db: DatabaseSync): void {
  db.exec(`
    ALTER TABLE groups ADD COLUMN is_personal INTEGER NOT NULL DEFAULT 0;
    UPDATE groups SET is_personal = 1 WHERE kind = 'private';

    CREATE TABLE group_sync_rules (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      source_group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      target_group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      sync_tasks INTEGER NOT NULL DEFAULT 0,
      sync_habits INTEGER NOT NULL DEFAULT 0,
      sync_recurring INTEGER NOT NULL DEFAULT 0,
      sync_ordinary INTEGER NOT NULL DEFAULT 0,
      sync_birthdays INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, source_group_id, target_group_id),
      CHECK (source_group_id <> target_group_id)
    );
    CREATE INDEX group_sync_rules_target ON group_sync_rules(target_group_id);
    CREATE INDEX group_sync_rules_source ON group_sync_rules(source_group_id);
    CREATE INDEX tasks_group_sprint ON tasks(group_id, sprint_id);
  `);

  // Ensure every existing user has a permanent Personal workspace (is_personal = 1).
  const users = db.prepare("SELECT id FROM users ORDER BY id").all() as { id: number }[];
  for (const u of users) {
    let priv = db
      .prepare(
        `SELECT g.id FROM groups g JOIN group_members m ON m.group_id = g.id
         WHERE m.user_id = ? AND g.is_personal = 1 LIMIT 1`,
      )
      .get(u.id) as { id: number } | undefined;

    if (!priv) {
      const privId = Number(
        db.prepare("INSERT INTO groups (name, kind, is_personal, created_by) VALUES ('Kişisel', 'private', 1, ?)").run(u.id).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO group_members (group_id, user_id, role, sync_tasks, sync_habits, sync_recurring, sync_ordinary, sync_birthdays)
         VALUES (?, ?, 'owner', 1, 1, 1, 1, 1)`,
      ).run(privId, u.id);
      for (const [name, color] of SEED_CATEGORIES) {
        const masterId = linkOrCreateMaster(db, "category", name);
        db.prepare("INSERT INTO categories (name, color, group_id, master_id) VALUES (?, ?, ?, ?)").run(name, color, privId, masterId);
      }
      for (const preset of SEED_PRESETS) {
        const masterId = linkOrCreateMaster(db, "ordinary", preset);
        db.prepare("INSERT INTO ordinary_presets (name, group_id, master_id) VALUES (?, ?, ?)").run(preset, privId, masterId);
      }
      priv = { id: privId };
    }

    // Backfill directional sync rules from legacy group_members.sync_* flags (Personal -> each non-personal group).
    const memberships = db
      .prepare(
        `SELECT m.group_id, m.sync_tasks, m.sync_habits, m.sync_recurring, m.sync_ordinary, m.sync_birthdays
         FROM group_members m JOIN groups g ON g.id = m.group_id
         WHERE m.user_id = ? AND g.is_personal = 0`,
      )
      .all(u.id) as {
      group_id: number;
      sync_tasks: number;
      sync_habits: number;
      sync_recurring: number;
      sync_ordinary: number;
      sync_birthdays: number;
    }[];

    for (const m of memberships) {
      if (m.group_id === priv.id) continue;
      db.prepare(
        `INSERT OR IGNORE INTO group_sync_rules
         (user_id, source_group_id, target_group_id, sync_tasks, sync_habits, sync_recurring, sync_ordinary, sync_birthdays)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(u.id, priv.id, m.group_id, m.sync_tasks, m.sync_habits, m.sync_recurring, m.sync_ordinary, m.sync_birthdays);
    }
  }

  const fkErrors = db.prepare("PRAGMA foreign_key_check").all();
  if (fkErrors.length > 0) throw new Error(`migration35 foreign key check failed: ${JSON.stringify(fkErrors)}`);
}
