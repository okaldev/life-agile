// Category and story point suggestion for a new task (pure, local, no network). See openwiki/suggest.md.
// 1. Similar past tasks (shared word stems, IDF weighted) vote for a category and give an SP median.
// 2. When history does not decide the category, a small keyword list maps words to an existing category.
// Only existing categories are suggested; new categories come from the category suggestion in Settings.

export const SP_STEPS = [0, 0.5, 1, 2, 3, 4, 5];

export interface HistoryItem {
  title: string;
  description: string;
  categoryId: number | null;
  sp: number | null;
}

export interface CategoryRef {
  id: number;
  name: string;
  archived?: boolean;
}

export interface Suggestion {
  categoryId: number | null;
  /** A category that does not exist yet; the user may create it (AI only). */
  newCategory: string | null;
  sp: number | null;
  /** Suggested open epic matching title/description stems or past tasks in that epic. */
  epicId?: number | null;
  /** history: copied from a near-identical past task (no AI call). */
  source: "local" | "gemini" | "openrouter" | "history" | "none";
  /** Titles of the most similar past tasks the suggestion is based on (max 3). */
  basedOn: string[];
}

export const EMPTY: Suggestion = { categoryId: null, newCategory: null, sp: null, source: "none", basedOn: [] };

const FOLD: Record<string, string> = { ı: "i", İ: "i", ş: "s", ğ: "g", ü: "u", ö: "o", ç: "c", â: "a", î: "i", û: "u" };

/** Lower case (Turkish rules) and Turkish letters folded to ASCII. */
export function fold(text: string): string {
  return text
    .toLocaleLowerCase("tr")
    .replace(/[ıİşğüöçâîû]/g, (c) => FOLD[c] ?? c);
}

const STOP = new Set(
  ["ve", "ile", "icin", "bir", "bu", "su", "da", "de", "ki", "mi", "mu", "gibi", "daha", "cok", "her", "olan", "olarak", "sonra", "once", "kadar", "ama", "veya", "yap", "yapmak", "lazim", "gerek", "gerekiyor", "the", "and", "for"].map(fold),
);

/** Words of 3+ letters without stopwords, folded. */
export function words(text: string): string[] {
  return fold(text)
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

/** Rough Turkish stem: the first 5 letters ("veterinere" → "veter"). */
export function stems(text: string): string[] {
  return [...new Set(words(text).map((w) => w.slice(0, 5)))];
}

/** Nearest SP step. */
export function snapSp(x: number): number {
  return SP_STEPS.reduce((best, s) => (Math.abs(s - x) < Math.abs(best - x) ? s : best), SP_STEPS[0]);
}

export interface Neighbour {
  item: HistoryItem;
  score: number;
}

/** The k past tasks that share the most (rare) word stems with the text. */
export function neighbours(text: string, history: HistoryItem[], k = 5): Neighbour[] {
  const query = stems(text);
  if (query.length === 0 || history.length === 0) return [];
  const docs = history.map((item) => ({ item, stems: new Set(stems(`${item.title} ${item.description}`)) }));
  const df = new Map<string, number>();
  for (const d of docs) for (const s of d.stems) df.set(s, (df.get(s) ?? 0) + 1);
  const idf = (s: string) => Math.log(1 + docs.length / (df.get(s) ?? docs.length));
  return docs
    .map((d) => ({ item: d.item, score: query.reduce((sum, s) => sum + (d.stems.has(s) ? idf(s) : 0), 0) }))
    .filter((n) => n.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

/** Built-in hints: category name → folded word starts. Names may not exist as categories yet. */
export const KEYWORDS: { name: string; words: string[] }[] = [
  { name: "Evcil hayvan", words: ["kedi", "kopek", "veter", "mama", "kum", "akvary", "kus"] },
  { name: "Araba", words: ["araba", "arac", "lasti", "muaye", "benzi", "yakit", "kasko", "servi"] },
  { name: "Seyahat", words: ["bilet", "otel", "ucak", "tatil", "valiz", "vize", "pasap", "rezer"] },
  { name: "Sağlık", words: ["dokto", "hasta", "ilac", "dis", "tahli", "spor", "kosu", "yuruy", "egzer", "randev", "vitam"] },
  { name: "Finans", words: ["fatur", "odeme", "banka", "vergi", "kira", "kredi", "aidat", "sigor", "butce", "para"] },
  { name: "İş", words: ["topla", "rapor", "sunum", "mail", "eposta", "proje", "musteri", "teklif", "toplanti"] },
  { name: "Sosyal", words: ["dogum", "arkad", "dugun", "ziyar", "parti", "hedi", "aile", "anne", "baba", "kutla"] },
  { name: "Ev", words: ["temiz", "camas", "bulas", "marke", "yemek", "tamir", "utu", "supur", "mutfa", "banyo", "cop", "alisv"] },
  { name: "Kişisel", words: ["kitap", "kurs", "ders", "ogren", "oku", "dil", "medit", "hobi", "gunluk"] },
];

/** A word matches a hint when it starts with it; hints of 3 letters must match the whole word ("dis" ≠ "disari"). */
const hit = (word: string, hint: string) => (hint.length <= 3 ? word === hint : word.startsWith(hint));

/** Category name from the keyword list, or null. Each hint counts once; ties go to the earlier (more specific) entry. */
export function keywordCategory(text: string): string | null {
  const ws = words(text);
  let best: { name: string; hits: number } | null = null;
  for (const k of KEYWORDS) {
    const hits = k.words.filter((kw) => ws.some((w) => hit(w, fold(kw)))).length;
    if (hits > 0 && (!best || hits > best.hits)) best = { name: k.name, hits };
  }
  return best?.name ?? null;
}

/** Existing (not archived) category with this name, compared without case and Turkish letters. */
export function findCategory(name: string, categories: CategoryRef[]): CategoryRef | undefined {
  const f = fold(name.trim());
  return categories.find((c) => !c.archived && fold(c.name.trim()) === f);
}

/** Weighted median of [value, weight] pairs. */
function weightedMedian(pairs: [number, number][]): number | null {
  if (pairs.length === 0) return null;
  const sorted = [...pairs].sort((a, b) => a[0] - b[0]);
  const half = sorted.reduce((s, p) => s + p[1], 0) / 2;
  let acc = 0;
  for (const [v, w] of sorted) {
    acc += w;
    if (acc >= half) return v;
  }
  return sorted.at(-1)![0];
}

/** Share of the vote the winning category needs. */
const MIN_SHARE = 0.6;

export function suggestLocal(title: string, description: string, history: HistoryItem[], categories: CategoryRef[]): Suggestion {
  const text = `${title} ${description}`;
  if (words(text).length === 0) return EMPTY;
  const live = new Set(categories.filter((c) => !c.archived).map((c) => c.id));
  const near = neighbours(text, history);

  let categoryId: number | null = null;
  const votes = new Map<number, number>();
  let total = 0;
  for (const n of near) {
    if (n.item.categoryId == null || !live.has(n.item.categoryId)) continue;
    votes.set(n.item.categoryId, (votes.get(n.item.categoryId) ?? 0) + n.score);
    total += n.score;
  }
  const top = [...votes].sort((a, b) => b[1] - a[1])[0];
  if (top && top[1] / total >= MIN_SHARE) categoryId = top[0];

  if (categoryId == null) {
    const name = keywordCategory(text);
    const existing = name ? findCategory(name, categories) : undefined;
    if (existing) categoryId = existing.id;
  }

  const median = weightedMedian(near.filter((n) => n.item.sp != null).map((n) => [n.item.sp!, n.score]));
  const sp = median == null ? null : snapSp(median);

  if (categoryId == null && sp == null) return EMPTY;
  return { categoryId, newCategory: null, sp, source: "local", basedOn: near.slice(0, 3).map((n) => n.item.title) };
}
