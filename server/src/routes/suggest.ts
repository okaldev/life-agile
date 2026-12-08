// Suggestions: category and SP for the new-task form, and new categories for Settings. See openwiki/suggest.md.
import { Hono } from "hono";
import type { AppEnv } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { DB } from "../db/db.ts";
import { listCategories } from "../db/repo.ts";
import { createHash } from "node:crypto";
import { activeEmbedModel, embedTexts, nearestTasks, storedVector, syncEmbeddings, taskText } from "../domain/embeddings.ts";
import { usage } from "../domain/quota.ts";
import { EMPTY, findCategory, fold, stems, suggestLocal, words, type HistoryItem, type Suggestion } from "../domain/suggest.ts";
import { geminiJson, openrouterJson, suggestGemini, suggestOpenRouter, type Example } from "../domain/suggestGemini.ts";
import { body, HttpError, v } from "./common.ts";

/** Recent tasks with a category or points; one row per title so recurring copies do not dominate. */
function history(db: DB, excludeId: number | null = null): HistoryItem[] {
  const rows = db
    .prepare(
      `SELECT title, description, category_id, points FROM tasks
       WHERE cancelled_at IS NULL AND (category_id IS NOT NULL OR points IS NOT NULL) AND id != ?
       AND id IN (SELECT max(id) FROM tasks GROUP BY lower(title))
       ORDER BY id DESC LIMIT 600`,
    )
    .all(excludeId ?? 0) as { title: string; description: string; category_id: number | null; points: number | null }[];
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
function cacheKey(db: DB, title: string, description: string, taskId: number | null): string {
  const data = db
    .prepare(
      `SELECT (SELECT count(*) || ':' || coalesce(max(updated_at), '') FROM tasks WHERE category_id IS NOT NULL OR points IS NOT NULL)
         || '|' || (SELECT group_concat(id || name || archived, ',') FROM categories) AS v`,
    )
    .get() as { v: string };
  const words = stems(`${title} ${description}`).sort().join(" ");
  return createHash("sha1").update(`${taskId ?? ""}|${words}|${data.v}`).digest("hex");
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
    if (words(`${title} ${description}`).length === 0) return c.json(EMPTY);
    const categories = listCategories(db);
    const local = suggestLocal(title, description, history(db, taskId), categories);
    const embedModel = activeEmbedModel(cfg);
    if (!provider || !embedModel) return c.json(local);

    const key = cacheKey(db, title, description, taskId);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return c.json(hit.value);

    // Catch up on new or edited tasks in the background (no wait).
    void syncEmbeddings(db, cfg, 200).catch(() => {});
    // 1. The 5 most similar past tasks (vector search). A saved task uses its stored vector.
    const text = taskText(title, description);
    const query = (taskId ? storedVector(db, taskId, embedModel, text) : null) ?? ((await embedTexts(cfg, [text])) ?? [])[0];
    const near = query ? nearestTasks(db, query, embedModel, 5, taskId) : [];
    // 2. Nearly the same task as before: use its values, no remote chat call.
    const same = near[0];
    if (same && same.score >= SAME_TASK) {
      const cat = categories.find((x) => x.id === same.categoryId && !x.archived);
      if (cat || same.sp != null)
        return c.json(remember(key, { categoryId: cat?.id ?? null, newCategory: null, sp: same.sp, source: "history", basedOn: [same.title] }));
    }
    // 3. The AI model picks from the existing lists, with the similar tasks as examples.
    const examples: Example[] = query
      ? near
      : local.basedOn.length
        ? history(db, taskId).filter((h) => local.basedOn.includes(h.title))
        : [];
    const remote =
      provider === "openrouter"
        ? await suggestOpenRouter(cfg.openrouterApiKey, cfg.openrouterModel, title, description, categories, examples)
        : await suggestGemini(cfg.geminiApiKey, cfg.geminiModel, title, description, categories, examples);
    // Only remote AI answers are kept; a fallback is tried again next time.
    return c.json(remote ? remember(key, remote) : local);
  });

  /** New categories that would group several existing tasks. Needs OpenRouter or Gemini. */
  app.post("/categories/suggest", async (c) => {
    if (!provider) throw new HttpError(409, "category suggestions need OPENROUTER_API_KEY or GEMINI_API_KEY");
    const categories = listCategories(db);
    const names = new Map(categories.map((x) => [x.id, x.name]));
    const tasks = db
      .prepare(
        `SELECT id, title, category_id FROM tasks WHERE cancelled_at IS NULL
         AND id IN (SELECT max(id) FROM tasks GROUP BY lower(title)) ORDER BY id DESC LIMIT 200`,
      )
      .all() as { id: number; title: string; category_id: number | null }[];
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
