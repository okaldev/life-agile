// Category and SP suggestion: fetch with a short delay, create a suggested new category, and the "✨ Öneri" line.
// Used by the new-task form (fills empty fields) and the task view (offers chips). See openwiki/suggest.md.
import type { Category } from "@shared/types.ts";
import { Plus, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { fmtSp } from "./common";

export interface SuggestResult {
  categoryId: number | null;
  /** A category that does not exist yet. */
  newCategory: string | null;
  sp: number | null;
  epicId?: number | null;
  /** history: copied from a near-identical past task. */
  source: "local" | "gemini" | "openrouter" | "history" | "none";
  /** Titles of the most similar past tasks. */
  basedOn: string[];
}

/** Words of 3+ letters (what the server can use). */
const wordCount = (text: string) => text.split(/\s+/).filter((w) => w.replace(/[^\p{L}]/gu, "").length >= 3).length;

/**
 * The newest suggestion for the text. While typing it waits 1 s after the last change, or 2 s when there is only
 * one word (a title is often longer), so a task costs few Gemini calls. Null until the first answer.
 */
export function useSuggestion(title: string, description: string, taskId: number | null, enabled = true): SuggestResult | null {
  const [result, setResult] = useState<SuggestResult | null>(null);
  const seq = useRef(0);
  useEffect(() => {
    const n = wordCount(`${title} ${description}`);
    if (!enabled || n === 0) return;
    const wait = taskId ? 0 : n >= 2 ? 1000 : 2000;
    const id = ++seq.current;
    const timer = setTimeout(async () => {
      try {
        const s = await api.quietPost<SuggestResult>("/api/suggest", { title, description, taskId });
        if (id === seq.current) setResult(s);
      } catch {}
    }, wait);
    return () => clearTimeout(timer);
  }, [title, description, taskId, enabled]);
  return result;
}

const NEW_COLORS = ["#0ea5e9", "#f97316", "#a855f7", "#14b8a6", "#eab308", "#ec4899"];

/** Creates the suggested category (or finds it when it was just made by someone else). Returns its id. */
export async function createCategory(name: string): Promise<number | null> {
  const list = await api.post<Category[]>("/api/categories", { name, color: NEW_COLORS[name.length % NEW_COLORS.length] });
  const f = (s: string) => s.trim().toLocaleLowerCase("tr");
  return list.find((c) => f(c.name) === f(name))?.id ?? null;
}

export interface Chip {
  key: string;
  label: string;
  /** A new category: shown dashed with a plus. */
  isNew?: boolean;
  onClick: () => void | Promise<void>;
}

/**
 * "✨ Öneri: Ev · 1 SP" (values already filled in) and clickable chips (values the user can apply),
 * then the similar past tasks behind the suggestion.
 */
export function SuggestLine({ applied = [], chips = [], basedOn = [] }: { applied?: string[]; chips?: Chip[]; basedOn?: string[] }) {
  const [busy, setBusy] = useState(false);
  if (applied.length === 0 && chips.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground" title="Öneri — değiştirebilirsiniz">
      <Sparkles className="size-3.5 shrink-0 text-amber-500" />
      <span>Öneri{applied.length > 0 ? `: ${applied.join(" · ")}` : ":"}</span>
      {chips.map((c) => (
        <button
          key={c.key}
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await c.onClick();
            } finally {
              setBusy(false);
            }
          }}
          className={
            c.isNew
              ? "flex items-center gap-0.5 rounded-full border border-dashed px-2 py-0.5 text-foreground hover:bg-accent"
              : "rounded-full border px-2 py-0.5 text-foreground hover:bg-accent"
          }
          title={c.isNew ? "Yeni kategori: oluşturur ve seçer" : "Uygula"}
        >
          {c.isNew && <Plus className="size-3" />}
          {c.label}
          {c.isNew && <span className="text-muted-foreground"> (yeni)</span>}
        </button>
      ))}
      {basedOn.length > 0 && <span className="truncate">· benzer: {basedOn.slice(0, 2).map((t) => `“${t}”`).join(", ")}</span>}
    </div>
  );
}

export const spLabel = (sp: number) => `${fmtSp(sp)} Efor`;
