// Suggestions: category and SP for the new-task form, and new categories for Settings. See openwiki/suggest.md.
import { Hono } from "hono";
import type { AppEnv } from "../auth/auth.ts";
import { isPremiumEmail, type Config } from "../config.ts";
import type { DB } from "../db/db.ts";
import { listCategories } from "../db/repo.ts";
import { createHash } from "node:crypto";
import { canAccessRecord } from "../domain/authz.ts";
import { activeEmbedModel, embedTexts, nearestTasks, storedVector, syncEmbeddings, taskText } from "../domain/embeddings.ts";
import { usage } from "../domain/quota.ts";
import { EMPTY, findCategory, fold, stems, suggestLocal, words, type HistoryItem, type Suggestion } from "../domain/suggest.ts";
import { geminiJson, openrouterJson, suggestGemini, suggestOpenRouter, type Example } from "../domain/suggestGemini.ts";
import { body, HttpError, v } from "./common.ts";

/** Recent workspace tasks (plus legacy NULL group_id) with a workspace category or points; one row per title. */
function history(db: DB, groupId: number, excludeId: number | null = null): HistoryItem[] {
  const ex = excludeId ?? 0;
  const rows = db
    .prepare(
      `SELECT t.title, t.description, c.id AS category_id, t.points
       FROM tasks t
       LEFT JOIN categories c ON c.id = t.category_id AND (c.group_id = ? OR c.group_id IS NULL)
       WHERE t.cancelled_at IS NULL
         AND (t.group_id = ? OR t.group_id IS NULL)
         AND (c.id IS NOT NULL OR t.points IS NOT NULL)
         AND t.id != ?
         AND t.id IN (
           SELECT max(t2.id)
           FROM tasks t2
           LEFT JOIN categories c2 ON c2.id = t2.category_id AND (c2.group_id = ? OR c2.group_id IS NULL)
           WHERE t2.cancelled_at IS NULL
             AND (t2.group_id = ? OR t2.group_id IS NULL)
             AND (c2.id IS NOT NULL OR t2.points IS NOT NULL)
             AND t2.id != ?
           GROUP BY lower(t2.title)
         )
       ORDER BY t.id DESC LIMIT 600`,
    )
    .all(groupId, groupId, ex, groupId, groupId, ex) as {
    title: string;
    description: string;
    category_id: number | null;
    points: number | null;
  }[];
  return rows.map((r) => ({ title: r.title, description: r.description ?? "", categoryId: r.category_id, sp: r.points }));
}

export interface CategoryIdea {
  name: string;
  reason: string;
  tasks: { id: number; title: string; categoryId: number | null }[];
}

/** A past task this similar (cosine) is "the same task": its values are used without asking Gemini. */
export const SAME_TASK = 0.95;

const CACHE_MAX = 500;
const CACHE_MS = 24 * 3600_000;

/**
 * Answers for the same words (stems, any order) on the same data. The data part changes when a task with a
 * category or SP, or a category, changes, so a correction is seen at once.
 */
function cacheKey(db: DB, groupId: number, title: string, description: string, taskId: number | null): string {
  const data = db
    .prepare(
      `SELECT (SELECT count(*) || ':' || coalesce(max(updated_at), '') FROM tasks WHERE (group_id = ? OR group_id IS NULL) AND (category_id IS NOT NULL OR points IS NOT NULL))
         || '|' || (SELECT coalesce(group_concat(id || name || archived, ','), '') FROM categories WHERE group_id = ? OR group_id IS NULL) AS v`,
    )
    .get(groupId, groupId) as { v: string };
  const words = stems(`${title} ${description}`).sort().join(" ");
  return createHash("sha1").update(`${groupId}|${taskId ?? ""}|${words}|${data.v}`).digest("hex");
}

/** Suggests the best-matching open epic for a task by stem overlap against open epics and their tasks. */
function suggestEpicId(db: DB, title: string, description: string, groupId: number, excludeId: number | null): number | null {
  const qStems = new Set(stems(`${title} ${description}`));
  if (qStems.size === 0) return null;
  const epics = db
    .prepare("SELECT id, title, description FROM epics WHERE status = 'open' AND (group_id = ? OR group_id IS NULL)")
    .all(groupId) as { id: number; title: string; description: string }[];
  if (epics.length === 0) return null;

  const scores = new Map<number, number>();
  for (const ep of epics) {
    const eStems = new Set(stems(`${ep.title} ${ep.description ?? ""}`));
    let hits = 0;
    for (const w of qStems) if (eStems.has(w)) hits++;
    if (hits > 0) scores.set(ep.id, (scores.get(ep.id) ?? 0) + hits * 2);
  }

  const epicIds = epics.map((e) => e.id);
  const ph = epicIds.map(() => "?").join(",");
  const epicTasks = db
    .prepare(
      `SELECT epic_id, title, description FROM tasks
       WHERE cancelled_at IS NULL AND (group_id = ? OR group_id IS NULL) AND epic_id IN (${ph}) AND id != ?
       ORDER BY id DESC LIMIT 300`,
    )
    .all(groupId, ...epicIds, excludeId ?? 0) as { epic_id: number; title: string; description: string }[];

  for (const t of epicTasks) {
    const tStems = new Set(stems(`${t.title} ${t.description ?? ""}`));
    let hits = 0;
    for (const w of qStems) if (tStems.has(w)) hits++;
    if (hits > 0) scores.set(t.epic_id, (scores.get(t.epic_id) ?? 0) + hits / Math.max(1, Math.sqrt(tStems.size)));
  }

  let bestId: number | null = null;
  let bestScore = 0;
  for (const [id, sc] of scores) {
    if (sc > bestScore) {
      bestScore = sc;
      bestId = id;
    }
  }
  return bestScore >= 0.8 ? bestId : null;
}

export function suggestRoutes(db: DB, cfg: Config): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const cache = new Map<string, { at: number; value: Suggestion }>();
  const remember = (key: string, value: Suggestion) => {
    cache.delete(key);
    cache.set(key, { at: Date.now(), value });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
    return value;
  };

  const provider = cfg.openrouterApiKey ? "openrouter" : cfg.geminiApiKey ? "gemini" : null;

  app.get("/suggest/usage", (c) => c.json({ enabled: !!provider, provider, ...usage() }));

  app.post("/suggest", async (c) => {
    const b = await body(c);
    const title = v.str(b.title ?? "", "title", 200);
    const description = v.str(b.description ?? "", "description", 2000);
    // An existing task (task view) must not be its own example.
    const taskId = v.int(b.taskId ?? null, "taskId", 1, 1e9);
    if (taskId != null && !canAccessRecord(db, c.get("user").id, "task", taskId)) throw new HttpError(404, "not found");
    if (words(`${title} ${description}`).length === 0) return c.json(EMPTY);
    const gid = c.get("groupId");
    const categories = listCategories(db, gid);
    const epicId = suggestEpicId(db, title, description, gid, taskId);
    const withEpic = (s: Suggestion): Suggestion => (epicId != null && s.epicId == null ? { ...s, epicId, source: s.source === "none" ? "local" : s.source } : s);
    const hist = history(db, gid, taskId);
    const local = withEpic(suggestLocal(title, description, hist, categories));
    const embedModel = activeEmbedModel(cfg);
    if (!provider || !embedModel) return c.json(local);

    const key = cacheKey(db, gid, title, description, taskId);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return c.json(withEpic(hit.value));

    // Catch up on new or edited tasks in the background (no wait).
    void syncEmbeddings(db, cfg, 200).catch(() => {});
    // 1. The 5 most similar past tasks (vector search). A saved task uses its stored vector.
    const text = taskText(title, description);
    const query = (taskId ? storedVector(db, taskId, embedModel, text) : null) ?? ((await embedTexts(cfg, [text])) ?? [])[0];
    const near = query ? nearestTasks(db, query, embedModel, 5, taskId, gid) : [];
    // 2. Nearly the same task as before: use its values, no remote chat call.
    const same = near[0];
    if (same && same.score >= SAME_TASK) {
      const cat = categories.find((x) => x.id === same.categoryId && !x.archived);
      if (cat || same.sp != null)
        return c.json(withEpic(remember(key, { categoryId: cat?.id ?? null, newCategory: null, sp: same.sp, source: "history", basedOn: [same.title] })));
      if (epicId != null)
        return c.json({ categoryId: null, newCategory: null, sp: null, epicId, source: "history", basedOn: [same.title] });
    }
    // 3. The AI model picks from the existing lists (Premium only; non-premium users get free vector + local suggestions).
    if (!isPremiumEmail(cfg, c.get("user").email)) return c.json(local);
    const examples: Example[] = query
      ? near
      : local.basedOn.length
        ? hist.filter((h) => local.basedOn.includes(h.title))
        : [];
    const remote =
      provider === "openrouter"
        ? await suggestOpenRouter(cfg.openrouterApiKey, cfg.openrouterModel, title, description, categories, examples)
        : await suggestGemini(cfg.geminiApiKey, cfg.geminiModel, title, description, categories, examples);
    // Only remote AI answers are kept; a fallback is tried again next time.
    return c.json(remote ? withEpic(remember(key, remote)) : local);
  });

  /** New categories that would group several existing tasks. Needs Premium + OpenRouter or Gemini. */
  app.post("/categories/suggest", async (c) => {
    if (!provider) throw new HttpError(409, "category suggestions need OPENROUTER_API_KEY or GEMINI_API_KEY");
    if (!isPremiumEmail(cfg, c.get("user").email)) throw new HttpError(403, "premium required for AI category suggestions");
    const gid = c.get("groupId");
    const categories = listCategories(db, gid);
    const names = new Map(categories.map((x) => [x.id, x.name]));
    const tasks = db
      .prepare(
        `SELECT t.id, t.title, c.id AS category_id
         FROM tasks t
         LEFT JOIN categories c ON c.id = t.category_id AND (c.group_id = ? OR c.group_id IS NULL)
         WHERE t.cancelled_at IS NULL
           AND (t.group_id = ? OR t.group_id IS NULL)
           AND t.id IN (
             SELECT max(id) FROM tasks
             WHERE cancelled_at IS NULL AND (group_id = ? OR group_id IS NULL)
             GROUP BY lower(title)
           )
         ORDER BY t.id DESC LIMIT 200`,
      )
      .all(gid, gid, gid) as { id: number; title: string; category_id: number | null }[];
    if (tasks.length < 5) return c.json([]);
    const live = categories.filter((x) => !x.archived).map((x) => x.name);
    const systemPrompt = [
      "You help a couple organize the categories of their personal and household tasks.",
      `Existing categories: ${live.join(", ")}.`,
      "Suggest 0 to 5 NEW categories (not in the list) that would each group at least 3 of the tasks better than now.",
      "Use short Turkish names (1-2 words). Give a one-sentence Turkish reason. List the exact titles of the matching tasks.",
      "Return an empty list when the current categories are good enough.",
    ].join("\n");
    const userPrompt = tasks.map((t) => `- ${t.title} [${t.category_id != null ? (names.get(t.category_id) ?? "-") : "-"}]`).join("\n");
    type RawIdea = { name: string; reason: string; taskTitles: string[] };
    let answer: RawIdea[] | null = null;
    if (provider === "openrouter") {
      const res = await openrouterJson<RawIdea[] | { ideas?: RawIdea[] }>(
        cfg.openrouterApiKey,
        {
          model: cfg.openrouterModel,
          temperature: 0,
          max_tokens: 1000,
          reasoning: { enabled: false },
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content: `${systemPrompt}\nReturn ONLY a JSON object: {"ideas": [{"name": string, "reason": string, "taskTitles": string[]}]}.`,
            },
            { role: "user", content: userPrompt },
          ],
        },
        20_000,
      );
      answer = Array.isArray(res) ? res : Array.isArray(res?.ideas) ? res.ideas : null;
    } else {
      const request = {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: "application/json",
          responseSchema: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                name: { type: "STRING" },
                reason: { type: "STRING" },
                taskTitles: { type: "ARRAY", items: { type: "STRING" } },
              },
              required: ["name", "reason", "taskTitles"],
            },
          },
        },
      };
      answer = await geminiJson<RawIdea[]>(cfg.geminiApiKey, cfg.geminiModel, request, 20_000);
    }
    if (!answer) throw new HttpError(409, "category suggestion failed");
    const byTitle = new Map(tasks.map((t) => [fold(t.title.trim()), t]));
    const ideas: CategoryIdea[] = [];
    for (const a of answer.slice(0, 5)) {
      const name = (a.name ?? "").trim().slice(0, 40);
      if (!name || findCategory(name, categories) || ideas.some((i) => fold(i.name) === fold(name))) continue;
      const matched = [...new Set((a.taskTitles ?? []).map((t) => byTitle.get(fold(t.trim()))).filter((t) => !!t))];
      if (matched.length < 2) continue; // a category needs real tasks behind it
      ideas.push({
        name,
        reason: (a.reason ?? "").trim().slice(0, 200),
        tasks: matched.map((t) => ({ id: t!.id, title: t!.title, categoryId: t!.category_id })),
      });
    }
    return c.json(ideas);
  });

  return app;
}
