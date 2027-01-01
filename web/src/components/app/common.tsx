// Small shared UI pieces: avatars, person filter, SP and assignee pickers, category dot.
import type { Category, Epic, Task, User } from "@shared/types.ts";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RETRY_LABEL } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { useStore, type ViewFilter } from "@/lib/store";

export function UserAvatar({ user, className, ring }: { user: User | undefined; className?: string; ring?: boolean }) {
  if (!user) return null;
  return (
    <Avatar
      className={cn("size-6 text-[10px]", ring && "ring-2 ring-offset-1 ring-offset-background", className)}
      style={ring ? ({ "--tw-ring-color": user.color } as React.CSSProperties) : undefined}
      title={user.name}
    >
      {user.avatarUrl && <AvatarImage src={user.avatarUrl} alt={user.name} referrerPolicy="no-referrer" />}
      <AvatarFallback style={{ backgroundColor: user.color, color: "white" }}>{user.name.slice(0, 1)}</AvatarFallback>
    </Avatar>
  );
}

export function Assignees({ ids, className }: { ids: number[]; className?: string }) {
  const { state } = useStore();
  return (
    <div className={cn("flex -space-x-1.5", className)}>
      {ids.map((id) => (
        <UserAvatar key={id} user={state.users.find((u) => u.id === id)} className="size-5 border border-background" />
      ))}
    </div>
  );
}

/**
 * Toolbar of the Bugün and Takvim pages: the date and navigation on the left; on the right, in the same order on both
 * pages: page-own view switch, person filter, Ekle.
 */
export function PageToolbar({ left, right }: { left: React.ReactNode; right: React.ReactNode }) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">{left}</div>
      <div className="ml-auto flex flex-wrap items-center gap-2">{right}</div>
    </div>
  );
}

export function ViewTabs({ className }: { className?: string }) {
  const { state, setView } = useStore();
  const activeGroup = state.groups.find((g) => g.id === state.activeGroupId);
  const value = String(state.view);

  if (activeGroup?.isPersonal) {
    if (state.groups.length <= 1) return null;
    const ordered = [
      ...state.groups.filter((g) => g.isPersonal),
      ...state.groups.filter((g) => !g.isPersonal),
    ];
    return (
      <Tabs value={value} onValueChange={(v) => setView((v === "all" ? "all" : v) as ViewFilter)} className={className}>
        <TabsList className="h-8">
          {ordered.map((g) => (
            <TabsTrigger key={g.id} value={`g:${g.id}`} className="px-2.5 text-xs">
              {g.name}
            </TabsTrigger>
          ))}
          <TabsTrigger value="all" className="px-2.5 text-xs">
            Tümü
          </TabsTrigger>
        </TabsList>
      </Tabs>
    );
  }

  if (state.users.length <= 1) return null;

  return (
    <Tabs value={value} onValueChange={(v) => setView((v === "all" || v === "shared" ? v : Number(v)) as ViewFilter)} className={className}>
      <TabsList className="h-8">
        {state.users.map((u) => (
          <TabsTrigger key={u.id} value={String(u.id)} className="px-2.5 text-xs">
            {u.name}
          </TabsTrigger>
        ))}
        <TabsTrigger value="shared" className="px-2.5 text-xs">
          Ortak
        </TabsTrigger>
        <TabsTrigger value="all" className="px-2.5 text-xs">
          Tümü
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );
}

export function SpPicker({
  value,
  onChange,
  size = "md",
}: {
  value: number | null;
  onChange: (sp: number | null) => void;
  size?: "sm" | "md" | "lg";
}) {
  const dim = size === "lg" ? "size-11 text-base" : size === "sm" ? "size-7 text-xs" : "size-9 text-sm";
  return (
    <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Story point">
      {SP_VALUES.map((n) => (
        <button
          key={n}
          type="button"
          role="radio"
          aria-checked={value === n}
          onClick={() => onChange(value === n ? null : n)}
          className={cn(
            "rounded-md border font-medium tabular-nums transition-colors",
            dim,
            value === n ? "border-primary bg-primary text-primary-foreground" : "hover:bg-accent",
          )}
        >
          {spLabel(n)}
        </button>
      ))}
    </div>
  );
}

export function AssigneePicker({ value, onChange }: { value: number[]; onChange: (ids: number[]) => void }) {
  const { state } = useStore();
  const allIds = state.users.map((u) => u.id);
  const options: { label: string; ids: number[] }[] = [
    ...state.users.map((u) => ({ label: u.name, ids: [u.id] })),
    { label: "İkisi", ids: allIds },
  ];
  const key = (ids: number[]) => [...ids].sort().join(",");
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => (
        <button
          key={o.label}
          type="button"
          onClick={() => onChange(o.ids)}
          className={cn(
            "rounded-md border px-3 py-1.5 text-sm transition-colors",
            key(value) === key(o.ids) ? "border-primary bg-primary text-primary-foreground" : "hover:bg-accent",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Epic mark: a small square in the epic color (a category is a round dot). */
export function EpicMark({ epic, className }: { epic: Pick<Epic, "color">; className?: string }) {
  return <span className={cn("inline-block size-2 shrink-0 rounded-[2px]", className)} style={{ backgroundColor: epic.color }} />;
}

/** Epic chip on task cards: a link to the epic on the Epikler page. */
export function EpicTag({ epic, compact }: { epic: Epic; compact?: boolean }) {
  return (
    <a
      href={`/epikler?epic=${epic.id}`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className={cn(
        "inline-flex max-w-36 items-center gap-1 rounded px-1 font-medium text-foreground/90 transition-colors hover:brightness-95 dark:hover:brightness-110",
        compact ? "max-w-28 py-0 text-[10px] leading-tight" : "py-0.5 text-[11px]",
      )}
      title={`Epik: ${epic.title}`}
      style={{ backgroundColor: `${epic.color}26` }}
    >
      <EpicMark epic={epic} className={compact ? "size-1.5" : undefined} />
      <span className="truncate">{epic.title}</span>
    </a>
  );
}

export function CategoryDot({ category, className }: { category: Category | undefined; className?: string }) {
  if (!category) return null;
  return <span className={cn("inline-block size-2 shrink-0 rounded-full", className)} style={{ backgroundColor: category.color }} />;
}

export function SpBadge({ sp, className }: { sp: number | null; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded border px-1 text-[11px] font-semibold tabular-nums",
        sp == null && "border-dashed text-muted-foreground",
        className,
      )}
      title="Story point"
    >
      {sp == null ? "–" : spLabel(sp)}
    </span>
  );
}

export const SP_VALUES = [0, 0.5, 1, 2, 3, 4, 5];

/** Short label for one story point value: 0.5 -> "½". */
export const spLabel = (n: number) => (n === 0.5 ? "½" : String(n));

/** SP sums in Turkish number format: 2.5 -> "2,5". */
export const fmtSp = (n: number) => (Number.isInteger(n) ? String(n) : n.toLocaleString("tr-TR", { maximumFractionDigits: 1 }));

/** Sum of SP; a task counts for each assignee when a user is given. */
export function sumSp(tasks: Task[], userId?: number): number {
  return tasks.filter((t) => userId == null || t.assigneeIds.includes(userId)).reduce((s, t) => s + (t.sp ?? 0), 0);
}

export function EmptyState({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed p-8 text-center">
      <p className="text-sm font-medium">{title}</p>
      {children}
    </div>
  );
}

export function LoadErrorState({
  title,
  detail,
  onRetry,
  retrying,
}: {
  title: string;
  detail?: string | null;
  onRetry: () => void;
  retrying: boolean;
}) {
  return (
    <EmptyState title={title}>
      {detail && <p className="text-xs text-muted-foreground">{detail}</p>}
      <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
        {RETRY_LABEL}
      </Button>
    </EmptyState>
  );
}

/** Owner strip on the left edge of a row: person color, two colors for shared tasks. Parent must be relative. */
export function OwnerStrip({ ids }: { ids: number[] }) {
  const { state } = useStore();
  const colors = ids.map((id) => state.users.find((u) => u.id === id)?.color).filter(Boolean) as string[];
  if (colors.length === 0) return null;
  const bg =
    colors.length === 1
      ? colors[0]
      : `linear-gradient(to bottom, ${colors.map((c, i) => `${c} ${(i * 100) / colors.length}% ${((i + 1) * 100) / colors.length}%`).join(", ")})`;
  return <span className="pointer-events-none absolute inset-y-0 left-0 w-1 rounded-l-lg" style={{ background: bg }} aria-hidden />;
}

/** Owner name chip: a person name, or "Ortak" for shared tasks. */
export function OwnerChip({ ids, className }: { ids: number[]; className?: string }) {
  const { state } = useStore();
  const users = ids.map((id) => state.users.find((u) => u.id === id)).filter((u) => !!u);
  if (users.length === 0) return null;
  const shared = users.length > 1;
  return (
    <span
      className={cn("inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[11px] font-medium", className)}
      style={{
        backgroundColor: shared ? "var(--muted)" : `color-mix(in oklab, ${users[0].color} 18%, transparent)`,
        color: shared ? undefined : users[0].color,
      }}
    >
      {shared && users.map((u) => <span key={u.id} className="size-2 rounded-full" style={{ backgroundColor: u.color }} />)}
      {shared ? "Ortak" : users[0].name}
    </span>
  );
}
