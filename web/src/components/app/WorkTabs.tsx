// Header tab groups: one main navigation item opens a group, its pages are tabs in the header, with a Sprint planlama
// button. The "work" group also has the "Gün" button: it opens a choice between the "Günü planla" and "Günü değerlendir"
// wizards (?gun=sec, then ?gun=planla|degerlendir).
// Groups: "work" (Bugün, Takvim, Board; Sprint planlama belongs here) and "backlog" (Backlog, Epikler).
// Each main item opens the view of its group used last on this device. See openwiki/architecture.md (Navigation).
import { SunMoon, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";

export const TAB_GROUPS = {
  work: [
    { page: "today", href: "/bugun", label: "Bugün" },
    { page: "calendar", href: "/takvim", label: "Hafta" },
    { page: "board", href: "/board", label: "Board" },
  ],
  backlog: [
    { page: "backlog", href: "/backlog", label: "Backlog" },
    { page: "epics", href: "/epikler", label: "Epikler" },
    { page: "vision", href: "/vizyon", label: "Vision Board", shortLabel: "Vision" },
  ],
} as const;

export type TabGroup = keyof typeof TAB_GROUPS;

/** The group a page belongs to (the planning page belongs to "work"), or null. */
export function groupOf(page: string): TabGroup | null {
  if (page === "planning") return "work";
  for (const g of Object.keys(TAB_GROUPS) as TabGroup[]) if (TAB_GROUPS[g].some((v) => v.page === page)) return g;
  return null;
}

const lastKey = (g: TabGroup) => (g === "work" ? "la.workPage" : `la.${g}Page`);

/** Link of a main navigation item: the view of the group used last on this device, else its first view. */
export function groupHref(g: TabGroup): string {
  const views = TAB_GROUPS[g];
  try {
    const last = localStorage.getItem(lastKey(g));
    const v = views.find((x) => x.page === last);
    if (v) return v.href;
  } catch {}
  return g === "work" ? "/" : views[0].href;
}

/** Remembers the current view, so the main item of its group opens it next time. */
export function rememberGroupPage(page: string): void {
  const g = groupOf(page);
  if (!g || page === "planning") return;
  try {
    localStorage.setItem(lastKey(g), page);
  } catch {}
}

export type WizardParam = "sec" | "planla" | "degerlendir";

/** Opens a day wizard: sets ?gun= in the address (so a reload or a notification link opens it too). */
export function openWizard(w: WizardParam | null): void {
  const url = new URL(location.href);
  if (w) url.searchParams.set("gun", w);
  else url.searchParams.delete("gun");
  history[w ? "pushState" : "replaceState"](null, "", url);
  window.dispatchEvent(new Event("la:wizard"));
}

/** The wizard asked for by the address (?gun=sec|planla|degerlendir), kept in sync with openWizard and back/forward. */
export function useWizardParam(): WizardParam | null {
  const read = (): WizardParam | null => {
    if (typeof location === "undefined") return null;
    const g = new URLSearchParams(location.search).get("gun");
    return g === "sec" || g === "planla" || g === "degerlendir" ? g : null;
  };
  const [w, setW] = useState<WizardParam | null>(read);
  useEffect(() => {
    const sync = () => setW(read());
    window.addEventListener("la:wizard", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("la:wizard", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);
  return w;
}

const btnCls = "relative flex h-8 items-center gap-1.5 rounded-md border px-2 text-sm text-muted-foreground transition-colors hover:text-foreground sm:px-2.5";

export function GroupTabs({ group, page }: { group: TabGroup; page: string }) {
  const { state } = useStore();
  const planning = !!state.plannedSprint?.planningStep;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [scrollbar-width:none] sm:gap-2">
      <nav className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-muted p-0.5" aria-label="Görünümler">
        {TAB_GROUPS[group].map((v) => (
          <a
            key={v.page}
            href={v.href}
            aria-current={v.page === page ? "page" : undefined}
            className={cn(
              "flex h-7 items-center rounded-md px-2.5 text-sm transition-colors sm:px-3",
              v.page === page ? "bg-background font-medium shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {"shortLabel" in v && v.shortLabel ? (
              <>
                <span className="sm:hidden">{v.shortLabel}</span>
                <span className="hidden sm:inline">{v.label}</span>
              </>
            ) : (
              v.label
            )}
          </a>
        ))}
      </nav>
      {group === "work" && <DayButtons />}
      <a
        href="/planlama"
        aria-current={page === "planning" ? "page" : undefined}
        title="Haftanı planla"
        className={cn(btnCls, "shrink-0", page === "planning" && "bg-accent font-medium text-foreground")}
      >
        <Users className="size-4" />
        <span className="hidden lg:inline">Haftanı planla</span>
        {planning && <span className="absolute top-0.5 right-0.5 size-2 rounded-full bg-emerald-500" />}
      </a>
    </div>
  );
}

function DayButtons() {
  return (
    <button
      type="button"
      className={cn(btnCls, "shrink-0")}
      title="Günü planla ya da değerlendir"
      aria-label="Günü planla ya da değerlendir"
      onClick={() => openWizard("sec")}
    >
      <SunMoon className="size-4" />
      <span className="hidden lg:inline">Gün</span>
    </button>
  );
}
