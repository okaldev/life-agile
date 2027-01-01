// Master template catalog for habits, recurring rules, categories, and ordinary presets.
// Predefined seed templates are globally shared with fixed names and base weights;
// custom names, spellings, and usage counts stay scoped to the visible records of the active view.
import type { DB } from "../db/db.ts";
import { habitScope, recurringScope, taskScope, type SuggestScope } from "./suggestScope.ts";

export type MasterKind = "habit_good" | "habit_bad" | "recurring" | "category" | "ordinary";

export interface MasterTemplate {
  id: number;
  kind: MasterKind;
  name: string;
  usageCount: number;
}

const SEED_MASTERS: Record<MasterKind, readonly { name: string; usageCount: number }[]> = {
  habit_good: [
    { name: "Kitap okuma", usageCount: 5 },
    { name: "Yürüyüş", usageCount: 5 },
    { name: "Koşu", usageCount: 5 },
    { name: "Su içme", usageCount: 5 },
    { name: "Meditasyon", usageCount: 4 },
    { name: "Spor", usageCount: 5 },
  ],
  habit_bad: [
    { name: "Sigara", usageCount: 5 },
    { name: "Gece atıştırma", usageCount: 4 },
    { name: "Fazla ekran", usageCount: 4 },
    { name: "Geç uyuma", usageCount: 4 },
  ],
  recurring: [
    { name: "Haftalık market", usageCount: 5 },
    { name: "Ev temizliği", usageCount: 5 },
    { name: "Fatura ödeme", usageCount: 4 },
  ],
  category: [
    { name: "Ev", usageCount: 5 },
    { name: "İş", usageCount: 5 },
    { name: "Sağlık", usageCount: 5 },
    { name: "Finans", usageCount: 5 },
    { name: "Sosyal", usageCount: 5 },
    { name: "Kişisel", usageCount: 5 },
  ],
  ordinary: [
    { name: "Yemek yemek", usageCount: 5 },
    { name: "Yemek hazırlamak", usageCount: 5 },
    { name: "Duş / kişisel bakım", usageCount: 4 },
    { name: "Yol / ulaşım", usageCount: 4 },
    { name: "Dinlenme", usageCount: 4 },
  ],
};

const TR_MAP: Record<string, string> = {
  ç: "c",
  ğ: "g",
  ı: "i",
  İ: "i",
  ö: "o",
  ş: "s",
  ü: "u",
};

/** Fold Turkish diacritics, lowercase, and collapse whitespace for deduplication and search. */
export function normalizeMasterName(raw: string): string {
  return raw
    .trim()
    .replace(/[çğıİöşüÇĞÖŞÜ]/g, (ch) => TR_MAP[ch.toLowerCase()] ?? ch)
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/** Custom master rows visible in `scope` (plus legacy NULL group_id), with record-level user scoping. */
function workspaceMasterRows(db: DB, kind: MasterKind, scope: SuggestScope): { name: string }[] {
  switch (kind) {
    case "habit_good":
    case "habit_bad": {
      const h = habitScope(scope);
      return db
        .prepare(
          `SELECT h.name FROM bad_habits h
           WHERE h.kind = ? AND (${h.sql})
           ORDER BY h.archived_at IS NOT NULL, h.id DESC`,
        )
        .all(kind === "habit_good" ? "good" : "bad", ...h.params) as { name: string }[];
    }
    case "recurring": {
      const r = recurringScope(scope);
      return db
        .prepare(
          `SELECT r.title AS name FROM recurring_rules r
           WHERE r.deleted_at IS NULL AND (${r.sql})
           ORDER BY r.active DESC, r.id DESC`,
        )
        .all(...r.params) as { name: string }[];
    }
    case "category": {
      // Active workspace categories plus categories of visible synced tasks.
      const t = taskScope(scope);
      return db
        .prepare(`
          SELECT name FROM categories
           WHERE group_id = ? OR group_id IS NULL
              OR id IN (
                SELECT c.id FROM tasks t JOIN categories c ON c.id = t.category_id AND c.group_id = t.group_id
                WHERE t.group_id <> ? AND t.cancelled_at IS NULL AND (${t.sql})
              )
           ORDER BY archived ASC, id DESC
        `)
        .all(scope.groupId, scope.groupId, ...t.params) as { name: string }[];
    }
    case "ordinary": {
      const ph = scope.ordinaryGroupIds.map(() => "?").join(",");
      return db
        .prepare(
          `SELECT name FROM ordinary_presets
           WHERE archived = 0 AND (group_id IN (${ph}) OR group_id IS NULL)
           ORDER BY id DESC`,
        )
        .all(...scope.ordinaryGroupIds) as { name: string }[];
    }
  }
}

/**
 * Prefix-first Turkish-folded search over predefined seed templates plus custom items visible in `scope`
 * (and legacy NULL group_id). Never exposes other workspaces' custom names, spellings, or usage counts.
 */
export function searchMasters(db: DB, kind: MasterKind, query: string, limit = 8, scope?: SuggestScope | null): MasterTemplate[] {
  const norm = normalizeMasterName(query);
  const seeds = SEED_MASTERS[kind];
  const seedNorms = seeds.map((s) => normalizeMasterName(s.name));
  const seedIds = new Map<string, number>();
  if (seedNorms.length > 0) {
    const ph = seedNorms.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT id, normalized_name FROM master_templates WHERE kind = ? AND normalized_name IN (${ph})`)
      .all(kind, ...seedNorms) as { id: number; normalized_name: string }[];
    for (const r of rows) seedIds.set(r.normalized_name, r.id);
  }

  let nextFallbackId = -1;
  let nextCustomId = Math.max(0, ...seedIds.values()) + 1;
  let order = 0;
  const byNorm = new Map<string, MasterTemplate & { normalizedName: string; order: number }>();

  for (let i = 0; i < seeds.length; i++) {
    const s = seeds[i];
    const sn = seedNorms[i];
    byNorm.set(sn, {
      id: seedIds.get(sn) ?? nextFallbackId--,
      kind,
      name: s.name,
      normalizedName: sn,
      usageCount: s.usageCount,
      order: order++,
    });
  }

  if (scope) {
    for (const r of workspaceMasterRows(db, kind, scope)) {
      const rn = normalizeMasterName(r.name);
      if (!rn) continue;
      const existing = byNorm.get(rn);
      if (existing) {
        existing.usageCount += 1;
      } else {
        byNorm.set(rn, {
          id: nextCustomId++,
          kind,
          name: r.name.trim(),
          normalizedName: rn,
          usageCount: 1,
          order: order++,
        });
      }
    }
  }

  const all = [...byNorm.values()].sort((a, b) => b.usageCount - a.usageCount || a.order - b.order);
  const matched = !norm
    ? all
    : [
        ...all.filter((r) => r.normalizedName.startsWith(norm)),
        ...all.filter((r) => !r.normalizedName.startsWith(norm) && r.normalizedName.includes(norm)),
      ];
  return matched.slice(0, limit).map(({ id, kind: k, name, usageCount }) => ({ id, kind: k, name, usageCount }));
}

/** Links to an existing master (incrementing usage_count) or creates a new one, returning master_id. */
export function linkOrCreateMaster(db: DB, kind: MasterKind, name: string): number {
  const clean = name.trim();
  const norm = normalizeMasterName(clean);
  const existing = db.prepare("SELECT id FROM master_templates WHERE kind = ? AND normalized_name = ?").get(kind, norm) as { id: number } | undefined;
  if (existing) {
    db.prepare("UPDATE master_templates SET usage_count = usage_count + 1 WHERE id = ?").run(existing.id);
    return existing.id;
  }
  const res = db
    .prepare("INSERT INTO master_templates (kind, name, normalized_name, usage_count) VALUES (?, ?, ?, 1)")
    .run(kind, clean, norm);
  return Number(res.lastInsertRowid);
}
