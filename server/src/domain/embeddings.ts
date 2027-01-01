// Task text vectors (Gemini embeddings) for "similar tasks" search. See openwiki/suggest.md.
// Vectors are stored normalized in task_embeddings; search is a dot product over all rows (fast for a few thousand tasks).
import { createHash } from "node:crypto";
import type { DB } from "../db/db.ts";
import { available, rateLimited, take } from "./quota.ts";

export const EMBED_DIMS = 256;
/** Texts per batch request. Google counts each text as one request (100 per minute on the free tier). */
const BATCH = 90;
const TIMEOUT_MS = 8000;
const BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const OPENROUTER_EMBED_URL = "https://openrouter.ai/api/v1/embeddings";

export interface EmbedConfig {
  openrouterApiKey?: string;
  openrouterEmbedModel?: string;
  geminiApiKey?: string;
  embedModel?: string;
}

/** Active embedding model id, or null when no remote AI key is configured. */
export function activeEmbedModel(cfg: EmbedConfig): string | null {
  if (cfg.openrouterApiKey) return cfg.openrouterEmbedModel || "nvidia/nemotron-3.5-embed-1b:free";
  if (cfg.geminiApiKey) return cfg.embedModel || "gemini-embedding-2";
  return null;
}

/** The text of a task that is embedded: title, then the start of the description. */
export function taskText(title: string, description: string): string {
  return `${title.trim()}\n${(description ?? "").trim()}`.trim().slice(0, 1000);
}

export function textHash(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** Unit-length copy, so cosine similarity is a dot product. */
export function normalize(v: ArrayLike<number>): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  const out = new Float32Array(v.length);
  const s = n > 0 ? 1 / Math.sqrt(n) : 0;
  for (let i = 0; i < v.length; i++) out[i] = v[i] * s;
  return out;
}

export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length && i < b.length; i++) s += a[i] * b[i];
  return s;
}

export const toBlob = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
export const fromBlob = (b: Uint8Array) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

/** Embeds texts with one batch request. Null on any error (the caller falls back). */
export async function embedTexts(cfg: EmbedConfig, texts: string[]): Promise<Float32Array[] | null> {
  const activeModel = activeEmbedModel(cfg);
  if (!activeModel || texts.length === 0) return texts.length ? null : [];
  if (!take("embed", texts.length)) return null; // over our minute or day limit: the caller falls back
  try {
    if (cfg.openrouterApiKey) {
      const res = await fetch(OPENROUTER_EMBED_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.openrouterApiKey}`,
          "http-referer": "https://github.com/okaldev/life-agile",
          "x-title": "Life Agile",
        },
        body: JSON.stringify({ model: activeModel, input: texts, dimensions: EMBED_DIMS }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        if (res.status === 429) rateLimited("embed");
        console.warn(`[embed] OpenRouter HTTP ${res.status}`);
        return null;
      }
      const data = (await res.json()) as { data?: { index?: number; embedding?: number[] }[] };
      const items = [...(data.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const out = items.map((e) => normalize(e.embedding ?? []));
      return out.length === texts.length && out.every((v) => v.length > 0) ? out : null;
    }
    const model = `models/${activeModel}`;
    const res = await fetch(`${BASE}/${encodeURIComponent(activeModel)}:batchEmbedContents`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": cfg.geminiApiKey! },
      body: JSON.stringify({
        requests: texts.map((text) => ({
          model,
          content: { parts: [{ text }] },
          outputDimensionality: EMBED_DIMS,
          taskType: "SEMANTIC_SIMILARITY",
        })),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      if (res.status === 429) rateLimited("embed");
      console.warn(`[embed] HTTP ${res.status}`);
      return null;
    }
    const data = (await res.json()) as { embeddings?: { values?: number[] }[] };
    const out = (data.embeddings ?? []).map((e) => normalize(e.values ?? []));
    return out.length === texts.length && out.every((v) => v.length > 0) ? out : null;
  } catch (e) {
    console.warn(`[embed] failed: ${(e as Error).name}`);
    return null;
  }
}

let syncing = false;

/**
 * Embeds tasks whose vector is missing or stale (text or model changed). Runs in batches; one run at a time.
 * Returns the number of tasks embedded.
 */
export async function syncEmbeddings(db: DB, cfg: EmbedConfig, max = 1000): Promise<number> {
  const model = activeEmbedModel(cfg);
  if (!model || syncing) return 0;
  syncing = true;
  try {
    const rows = db
      .prepare(
        `SELECT t.id, t.title, t.description, e.text_hash, e.model FROM tasks t
         LEFT JOIN task_embeddings e ON e.task_id = t.id ORDER BY t.id DESC`,
      )
      .all() as { id: number; title: string; description: string | null; text_hash: string | null; model: string | null }[];
    const todo = rows
      .map((r) => ({ id: r.id, text: taskText(r.title, r.description ?? ""), r }))
      .filter((x) => x.r.model !== model || x.r.text_hash !== textHash(x.text))
      .slice(0, max);
    const put = db.prepare(
      `INSERT INTO task_embeddings (task_id, model, text_hash, vector, updated_at) VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       ON CONFLICT(task_id) DO UPDATE SET model = excluded.model, text_hash = excluded.text_hash, vector = excluded.vector, updated_at = excluded.updated_at`,
    );
    let done = 0;
    // As many as the quota allows now; the rest waits for the next run (every 2 minutes).
    for (let i = 0; i < todo.length; ) {
      const size = Math.min(BATCH, available("embed"), todo.length - i);
      if (size <= 0) break;
      const chunk = todo.slice(i, i + size);
      i += size;
      const vecs = await embedTexts(cfg, chunk.map((x) => x.text));
      if (!vecs) break;
      chunk.forEach((x, j) => {
        // The task may be gone by now (cascade); ignore that row.
        try {
          put.run(x.id, model, textHash(x.text), toBlob(vecs[j]));
          done++;
        } catch {}
      });
    }
    if (done) console.log(`[embed] ${done} task vector(s) updated`);
    return done;
  } finally {
    syncing = false;
  }
}

/** The stored vector of a task, when it still matches the given text (no embedding call needed). */
export function storedVector(db: DB, taskId: number, model: string, text: string): Float32Array | null {
  const r = db
    .prepare("SELECT vector FROM task_embeddings WHERE task_id = ? AND model = ? AND text_hash = ?")
    .get(taskId, model, textHash(text)) as { vector: Uint8Array } | undefined;
  return r ? fromBlob(r.vector) : null;
}

export interface SimilarTask {
  id: number;
  title: string;
  categoryId: number | null;
  sp: number | null;
  score: number;
}

/** The k most similar tasks in the workspace (plus legacy NULL group_id) that have a category or SP (not cancelled), best first. */
export function nearestTasks(
  db: DB,
  query: Float32Array,
  model: string,
  k = 5,
  excludeId: number | null = null,
  groupId: number | null = null,
): SimilarTask[] {
  const rows = (
    groupId != null
      ? db
          .prepare(
            `SELECT t.id, t.title, c.id AS category_id, t.points, e.vector
             FROM task_embeddings e
             JOIN tasks t ON t.id = e.task_id
             LEFT JOIN categories c ON c.id = t.category_id AND (c.group_id = ? OR c.group_id IS NULL)
             WHERE e.model = ?
               AND t.cancelled_at IS NULL
               AND (t.group_id = ? OR t.group_id IS NULL)
               AND (c.id IS NOT NULL OR t.points IS NOT NULL)
               AND t.id != ?`,
          )
          .all(groupId, model, groupId, excludeId ?? 0)
      : db
          .prepare(
            `SELECT t.id, t.title, c.id AS category_id, t.points, e.vector
             FROM task_embeddings e
             JOIN tasks t ON t.id = e.task_id
             LEFT JOIN categories c ON c.id = t.category_id AND c.group_id IS NULL
             WHERE e.model = ?
               AND t.cancelled_at IS NULL
               AND t.group_id IS NULL
               AND (c.id IS NOT NULL OR t.points IS NOT NULL)
               AND t.id != ?`,
          )
          .all(model, excludeId ?? 0)
  ) as { id: number; title: string; category_id: number | null; points: number | null; vector: Uint8Array }[];
  const seen = new Set<string>();
  return rows
    .map((r) => ({ id: r.id, title: r.title, categoryId: r.category_id, sp: r.points, score: dot(query, fromBlob(r.vector)) }))
    .sort((a, b) => b.score - a.score || b.id - a.id)
    .filter((t) => {
      // One example per title (recurring copies would fill all five places).
      const key = t.title.trim().toLocaleLowerCase("tr");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, k);
}

/** Embeds missing vectors now and then (every 2 minutes; first run shortly after start). */
export function startEmbeddingSync(db: DB, cfg: EmbedConfig): () => void {
  if (!activeEmbedModel(cfg)) return () => {};
  const run = () => void syncEmbeddings(db, cfg).catch((e) => console.warn(`[embed] sync error: ${(e as Error).name}`));
  const first = setTimeout(run, 5_000);
  const timer = setInterval(run, 120_000);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
