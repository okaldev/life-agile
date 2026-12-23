// shadcn TeamSwitcher-style workspace selector for the sidebar (expanded and collapsed).
import { MAX_WORKSPACES, type GroupSummary } from "@shared/types.ts";
import {
  BookOpen,
  Briefcase,
  Building2,
  Check,
  ChevronsUpDown,
  Code2,
  Dumbbell,
  Folder,
  Heart,
  Home,
  Plus,
  Rocket,
  Settings2,
  Sparkles,
  Star,
  Users,
  type LucideIcon,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";

export const WORKSPACE_ICONS: { key: string; label: string; Icon: LucideIcon }[] = [
  { key: "home", label: "Ev", Icon: Home },
  { key: "briefcase", label: "İş", Icon: Briefcase },
  { key: "users", label: "Ekip", Icon: Users },
  { key: "folder", label: "Klasör", Icon: Folder },
  { key: "rocket", label: "Proje", Icon: Rocket },
  { key: "heart", label: "Aile", Icon: Heart },
  { key: "book", label: "Okul", Icon: BookOpen },
  { key: "code", label: "Kod", Icon: Code2 },
  { key: "star", label: "Yıldız", Icon: Star },
  { key: "sparkles", label: "Fikir", Icon: Sparkles },
  { key: "dumbbell", label: "Spor", Icon: Dumbbell },
  { key: "building", label: "Şirket", Icon: Building2 },
];

export const WORKSPACE_COLORS: string[] = [
  "#3b82f6",
  "#10b981",
  "#8b5cf6",
  "#f59e0b",
  "#ef4444",
  "#ec4899",
  "#06b6d4",
  "#64748b",
];

const ICON_MAP = new Map(WORKSPACE_ICONS.map((x) => [x.key, x.Icon]));

const BADGE_TONES = [
  "bg-blue-500/15 text-blue-600 dark:text-blue-400 border-blue-500/25",
  "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/25",
  "bg-violet-500/15 text-violet-600 dark:text-violet-400 border-violet-500/25",
  "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/25",
];

export function WorkspaceIcon({ group, size = "md" }: { group: GroupSummary; size?: "xs" | "sm" | "md" }) {
  const dim = size === "xs" ? "size-4 rounded text-[9px]" : size === "sm" ? "size-6 rounded-md text-[11px]" : "size-8 rounded-lg text-xs";
  const iconCls = size === "xs" ? "size-2.5" : size === "sm" ? "size-3.5" : "size-4";
  const CustomIcon = group.icon ? ICON_MAP.get(group.icon) : undefined;
  const color = group.color;

  if (color) {
    const initial = group.name.trim().slice(0, 1).toLocaleUpperCase("tr-TR") || "W";
    return (
      <span
        className={cn("flex shrink-0 items-center justify-center font-semibold text-white", dim)}
        style={{ backgroundColor: color }}
      >
        {CustomIcon ? <CustomIcon className={iconCls} /> : group.isPersonal ? <Home className={iconCls} /> : initial}
      </span>
    );
  }

  if (group.isPersonal) {
    const Icon = CustomIcon ?? Home;
    return (
      <span className={cn("flex shrink-0 items-center justify-center bg-primary text-primary-foreground", dim)}>
        <Icon className={iconCls} />
      </span>
    );
  }

  const tone = BADGE_TONES[group.id % BADGE_TONES.length];
  const initial = group.name.trim().slice(0, 1).toLocaleUpperCase("tr-TR") || "W";
  return (
    <span className={cn("flex shrink-0 items-center justify-center border font-semibold", dim, tone)}>
      {CustomIcon ? <CustomIcon className={iconCls} /> : initial}
    </span>
  );
}

function subtitle(g: GroupSummary): string {
  if (g.isPersonal) return "Ana sayfa · Tümü";
  return g.memberCount > 1 ? `${g.memberCount} kişi` : "1 kişi";
}

export function WorkspaceSwitcher({ collapsed = false, mobile = false }: { collapsed?: boolean; mobile?: boolean }) {
  const { state, switchGroup } = useStore();
  if (state.groups.length === 0) return null;

  const active = state.groups.find((g) => g.id === state.activeGroupId) ?? state.groups[0];
  const canAdd = state.groups.length < MAX_WORKSPACES;

  const trigger = mobile ? (
    <DropdownMenuTrigger asChild>
      <button
        type="button"
        className="flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-1 outline-none transition-colors hover:bg-accent focus:outline-none data-[state=open]:bg-accent"
        aria-label={`Çalışma alanı: ${active.name}`}
      >
        <WorkspaceIcon group={active} size="sm" />
        <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
    </DropdownMenuTrigger>
  ) : (
    <DropdownMenuTrigger asChild>
      <button
        type="button"
        className={cn(
          "flex items-center rounded-lg text-left outline-none transition-colors hover:bg-accent focus:outline-none data-[state=open]:bg-accent",
          collapsed ? "size-10 justify-center" : "w-full gap-2.5 px-2 py-1.5",
        )}
        aria-label={`Çalışma alanı: ${active.name}`}
      >
        <WorkspaceIcon group={active} size="md" />
        {!collapsed && (
          <>
            <span className="grid min-w-0 flex-1 text-left leading-tight">
              <span className="truncate text-sm font-semibold">{active.name}</span>
              <span className="truncate text-[11px] text-muted-foreground">{subtitle(active)}</span>
            </span>
            <ChevronsUpDown className="ml-auto size-4 shrink-0 text-muted-foreground" />
          </>
        )}
      </button>
    </DropdownMenuTrigger>
  );

  return (
    <div className={mobile ? "shrink-0" : "mb-3"}>
      <DropdownMenu>
        {collapsed && !mobile ? (
          <Tooltip>
            <TooltipTrigger asChild>{trigger}</TooltipTrigger>
            <TooltipContent side="right">
              {active.name} ({subtitle(active)})
            </TooltipContent>
          </Tooltip>
        ) : (
          trigger
        )}
        <DropdownMenuContent
          className="w-60 rounded-lg"
          align="start"
          side={collapsed && !mobile ? "right" : "bottom"}
          sideOffset={6}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
            Çalışma alanları ({state.groups.length}/{MAX_WORKSPACES})
          </DropdownMenuLabel>
          {state.groups.map((g) => {
            const isActive = g.id === active.id;
            return (
              <DropdownMenuItem
                key={g.id}
                className="gap-2.5 p-2"
                onSelect={() => {
                  if (!isActive) void switchGroup(g.id);
                }}
              >
                <WorkspaceIcon group={g} size="sm" />
                <span className="grid min-w-0 flex-1 leading-tight">
                  <span className="truncate text-sm font-medium">{g.name}</span>
                  <span className="truncate text-[11px] text-muted-foreground">{subtitle(g)}</span>
                </span>
                {isActive && <Check className="ml-auto size-4 shrink-0 text-primary" />}
              </DropdownMenuItem>
            );
          })}
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild className="gap-2.5 p-2">
            <a href="/ayarlar">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-md border bg-background">
                {canAdd ? <Plus className="size-3.5" /> : <Settings2 className="size-3.5" />}
              </span>
              <span className="text-sm font-medium text-muted-foreground">
                {canAdd ? "Çalışma alanı ekle" : "Alanları yönet"}
              </span>
            </a>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
