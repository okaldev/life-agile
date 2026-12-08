// Gemini step of the suggestion: the 5 most similar past tasks as examples, answer limited to existing
// categories and the allowed SP values (enum schema), plus an optional more specific new category name. See openwiki/suggest.md.
import { rateLimited, take } from "./quota.ts";
import { findCategory, SP_STEPS, type CategoryRef, type Suggestion } from "./suggest.ts";

const TIMEOUT_MS = 5000;
const OPENROUTER_TIMEOUT_MS = 10_000;
const NONE = "YOK";
const BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";

export interface Example {
  title: string;
  categoryId: number | null;
  sp: number | null;
}

/** Request body. The schema enums make the model pick only an existing category (or YOK) and an allowed SP. */
export function suggestRequest(title: string, description: string, categories: CategoryRef[], examples: Example[]) {
  const live = categories.filter((c) => !c.archived);
  const names = new Map(categories.map((c) => [c.id, c.name]));
  const system = [
    "You pick the category and story points (SP) of a personal or household task of a couple.",
    "Copy the choices of the similar past tasks when they fit: they show this couple's own categories and SP scale.",
    `category: the best category from the list (${NONE} only when nothing fits at all).`,
    "newCategory: when the chosen category is only a broad or loose fit, a short Turkish name (1-2 words) for a more specific NEW category that would group this kind of task (e.g. Seyahat, Bahçe, Evcil hayvan). Not a name from the list. null when the chosen category fits well.",
    "SP: about 1 SP = 1 hour of work, 0 or 0.5 = a few minutes, 5 = a full day.",
  ].join("\n");
  const lines = examples.map(
    (e) => `- "${e.title}" → ${e.categoryId != null ? (names.get(e.categoryId) ?? NONE) : NONE}, ${e.sp ?? "?"} SP`,
  );
  const user = `New task: ${title}\nDescription: ${description || "-"}\n\nMost similar past tasks:\n${lines.join("\n") || "(none)"}`;
  return {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [{ text: user }] }],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          category: { type: "STRING", enum: [...live.map((c) => c.name), NONE] },
          newCategory: { type: "STRING", nullable: true },
          sp: { type: "STRING", enum: SP_STEPS.map(String) },
        },
        required: ["category", "sp"],
      },
    },
  };
}

/** Maps the answer to a suggestion; anything outside the lists is dropped. */
export function fromAnswer(
  a: { category?: string; newCategory?: string | null; sp?: string | number },
  categories: CategoryRef[],
  examples: Example[],
  source: "gemini" | "openrouter" = "gemini",
): Suggestion {
  let cat = a.category && a.category !== NONE ? findCategory(a.category, categories) : undefined;
  let newCategory: string | null = null;
  const name = a.newCategory?.trim().slice(0, 40);
  if (name) {
    // A "new" name that already exists (any case or Turkish letters) is that category; use it when nothing was picked.
    const existing = findCategory(name, categories);
    if (!existing) newCategory = name.charAt(0).toLocaleUpperCase("tr") + name.slice(1);
    else if (!cat) cat = existing;
  }
  const sp = Number(a.sp);
  return {
    categoryId: cat?.id ?? null,
    newCategory,
    sp: a.sp != null && SP_STEPS.includes(sp) ? sp : null,
    source,
    basedOn: examples.slice(0, 3).map((e) => e.title),
  };
}

/** Parses JSON from a model response, stripping markdown fences or surrounding text when needed. */
export function extractJson<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {}
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim()) as T;
    } catch {}
  }
  const start = trimmed.search(/[\[{]/);
  const end = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1)) as T;
    } catch {}
  }
  return null;
}

/** Builds an OpenRouter chat request for task category and SP suggestion. */
export function openrouterSuggestRequest(
  model: string,
  title: string,
  description: string,
  categories: CategoryRef[],
  examples: Example[],
) {
  const live = categories.filter((c) => !c.archived).map((c) => c.name);
  const names = new Map(categories.map((c) => [c.id, c.name]));
  const system = [
    "You pick the category and story points (SP) of a personal or household task of a couple.",
    "Copy the choices of the similar past tasks when they fit: they show this couple's own categories and SP scale.",
    `Allowed categories: ${[...live, NONE].join(", ")}. Use ${NONE} only when nothing fits at all.`,
    "newCategory: when the chosen category is only a broad or loose fit, a short Turkish name (1-2 words) for a more specific NEW category (e.g. Seyahat, Bahçe). Not a name from the list. null when the chosen category fits well.",
    `Allowed SP values: ${SP_STEPS.join(", ")} (about 1 SP = 1 hour, 0 or 0.5 = a few minutes, 5 = a full day).`,
    'Return ONLY a JSON object with keys: "category" (string), "newCategory" (string or null), "sp" (string from allowed SP values).',
  ].join("\n");
  const lines = examples.map(
    (e) => `- "${e.title}" → ${e.categoryId != null ? (names.get(e.categoryId) ?? NONE) : NONE}, ${e.sp ?? "?"} SP`,
  );
  const user = `New task: ${title}\nDescription: ${description || "-"}\n\nMost similar past tasks:\n${lines.join("\n") || "(none)"}`;
  return {
    model,
    temperature: 0,
    max_tokens: 200,
    reasoning: { enabled: false },
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  };
}

export async function openrouterJson<T>(apiKey: string, body: unknown, timeoutMs = OPENROUTER_TIMEOUT_MS): Promise<T | null> {
  if (!take("text")) return null;
  try {
    const res = await fetch(OPENROUTER_CHAT_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
        "http-referer": "https://github.com/okaldev/life-agile",
        "x-title": "Life Agile",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      if (res.status === 429) rateLimited("text");
      console.warn(`[openrouter] HTTP ${res.status}`);
      return null;
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content;
    return text ? extractJson<T>(text) : null;
  } catch (e) {
    console.warn(`[openrouter] failed: ${(e as Error).name}`);
    return null;
  }
}

export async function suggestOpenRouter(
  apiKey: string,
  model: string,
  title: string,
  description: string,
  categories: CategoryRef[],
  examples: Example[],
): Promise<Suggestion | null> {
  const a = await openrouterJson<{ category?: string; newCategory?: string | null; sp?: string | number }>(
    apiKey,
    openrouterSuggestRequest(model, title, description, categories, examples),
  );
  return a ? fromAnswer(a, categories, examples, "openrouter") : null;
}

export async function geminiJson<T>(apiKey: string, model: string, body: unknown, timeoutMs = TIMEOUT_MS): Promise<T | null> {
  if (!take("text")) return null; // over our minute or day limit: the caller falls back
  try {
    const res = await fetch(`${BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      if (res.status === 429) rateLimited("text");
      console.warn(`[gemini] HTTP ${res.status}`);
      return null;
    }
    const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
    return text ? (JSON.parse(text) as T) : null;
  } catch (e) {
    console.warn(`[gemini] failed: ${(e as Error).name}`);
    return null;
  }
}

export async function suggestGemini(
  apiKey: string,
  model: string,
  title: string,
  description: string,
  categories: CategoryRef[],
  examples: Example[],
): Promise<Suggestion | null> {
  const a = await geminiJson<{ category?: string; newCategory?: string | null; sp?: string }>(apiKey, model, suggestRequest(title, description, categories, examples));
  return a ? fromAnswer(a, categories, examples) : null;
}
