// Settings section for managing workspaces (max 5), invite links, and directional cross-workspace sharing rules.
import { MAX_WORKSPACES, type GroupSummary, type GroupSyncFlags } from "@shared/types.ts";
import { ChevronDown, ChevronRight, Copy, LogOut, Plus, Trash2, UserPlus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { api, setStoredGroupId } from "@/lib/api";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { useConfirm } from "../ConfirmDialog";
import { WORKSPACE_COLORS, WORKSPACE_ICONS, WorkspaceIcon } from "../WorkspaceSwitcher";

export const SYNC_LABELS: { key: keyof GroupSyncFlags; label: string; hint: string }[] = [
  { key: "tasks", label: "Görevler ve backlog", hint: "Kaynak alandaki görevlerin bu alanda da görünür." },
  { key: "habits", label: "Alışkanlıklar", hint: "Kaynak alandaki alışkanlıkların bu alanın takviminde görünür." },
  { key: "recurring", label: "Tekrarlayan sorumluluklar", hint: "Kaynak alandaki tekrarlayan görevler bu alanda da oluşur." },
  { key: "ordinary", label: "Günlük iş sabitleri", hint: "Kaynak alandaki günlük iş sabitleri bu alanda da çıkar." },
  { key: "birthdays", label: "Doğum günleri", hint: "Kaynak alandaki doğum günleri bu alanın takviminde görünür." },
];

const EMPTY_SYNC: GroupSyncFlags = {
  tasks: false,
  habits: false,
  recurring: false,
  ordinary: false,
  birthdays: false,
};

const ALL_SYNC: GroupSyncFlags = {
  tasks: true,
  habits: true,
  recurring: true,
  ordinary: true,
  birthdays: true,
};

function anyOn(s: GroupSyncFlags): boolean {
  return s.tasks || s.habits || s.recurring || s.ordinary || s.birthdays;
}

function activeCount(s: GroupSyncFlags): number {
  return [s.tasks, s.habits, s.recurring, s.ordinary, s.birthdays].filter(Boolean).length;
}

function WorkspaceCard({
  target,
  allGroups,
  onReload,
}: {
  target: GroupSummary;
  allGroups: GroupSummary[];
  onReload: () => Promise<void>;
}) {
  const ask = useConfirm();
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);
  const [expandedSrc, setExpandedSrc] = useState<Record<number, boolean>>({});
  const sources = allGroups.filter((g) => g.id !== target.id);

  const makeInvite = async () => {
    const r = await api.post<{ url: string }>(`/api/groups/${target.id}/invites`);
    setInviteUrl(r.url);
  };

  const copy = (text: string) =>
    void navigator.clipboard.writeText(text).then(
      () => toast.success("Davet linki kopyalandı."),
      () => toast.error("Kopyalanamadı."),
    );

  const updateSync = async (sourceGroupId: number, sync: Partial<GroupSyncFlags>) => {
    await api.patch(`/api/groups/${target.id}/sync`, { sourceGroupId, sync });
    await onReload();
  };

  const leave = async () => {
    const solo = target.memberCount <= 1;
    const ok = await ask({
      title: solo ? `"${target.name}" çalışma alanını sil?` : `"${target.name}" alanından ayrıl?`,
      description: solo
        ? "Bu çalışma alanındaki tüm görev, sprint ve veriler silinir."
        : "Diğer çalışma alanlarındaki verilerin korunur.",
      confirmText: solo ? "Sil" : "Ayrıl",
      destructive: true,
    });
    if (!ok) return;
    const res = await api.del<{ activeGroupId: number }>(`/api/groups/${target.id}/leave`);
    setStoredGroupId(res.activeGroupId);
    await onReload();
    toast.success(solo ? "Çalışma alanı silindi." : "Çalışma alanından ayrıldın.");
  };

  return (
    <div className="space-y-4 rounded-lg border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium">
            {target.name}
            <span className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[11px] font-normal text-muted-foreground">
              {target.memberCount} kişi
            </span>
          </h3>
          <p className="text-xs text-muted-foreground">Bu alanın planlaması ve sprinti kendi içinde yürür.</p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="outline" onClick={() => void makeInvite()}>
            <UserPlus className="size-3.5" /> Davet linki
          </Button>
          <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => void leave()}>
            {target.memberCount <= 1 ? <Trash2 className="size-3.5" /> : <LogOut className="size-3.5" />}
            {target.memberCount <= 1 ? "Sil" : "Ayrıl"}
          </Button>
        </div>
      </div>

      {inviteUrl && (
        <div className="flex items-center gap-2 rounded-md border bg-muted/40 p-2">
          <code className="min-w-0 flex-1 truncate text-xs">{inviteUrl}</code>
          <Button size="sm" variant="secondary" onClick={() => copy(inviteUrl)}>
            <Copy className="size-3.5" /> Kopyala
          </Button>
        </div>
      )}

      {sources.length > 0 && (
        <div className="space-y-2 border-t pt-3">
          <div>
            <h4 className="text-xs font-medium">Diğer alanlardan bu alana paylaşım</h4>
            <p className="text-xs text-muted-foreground">
              Yalnızca senin seçtiğin kaynaklardaki kendi öğelerin burada görünür.
            </p>
          </div>
          <div className="divide-y rounded-md border">
            {sources.map((src) => {
              const flags = target.incomingSync?.[src.id] ?? EMPTY_SYNC;
              const on = anyOn(flags);
              const count = activeCount(flags);
              const open = !!expandedSrc[src.id];
              return (
                <div key={src.id} className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-sm"
                      onClick={() => setExpandedSrc((prev) => ({ ...prev, [src.id]: !open }))}
                    >
                      {open ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
                      <span className="truncate font-medium">{src.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {on ? `(${count}/5 açık)` : "(kapalı)"}
                      </span>
                    </button>
                    <Switch
                      checked={on}
                      onCheckedChange={(v) => void updateSync(src.id, v ? ALL_SYNC : EMPTY_SYNC)}
                      aria-label={`${src.name} paylaşımını aç veya kapat`}
                    />
                  </div>
                  {open && (
                    <div className="mt-2 space-y-1.5 border-t pt-2 pl-5">
                      {SYNC_LABELS.map((item) => (
                        <label key={item.key} className="flex cursor-pointer items-center gap-3 py-1">
                          <span className="min-w-0 flex-1">
                            <span className="block text-xs font-medium">{item.label}</span>
                            <span className="block text-[11px] text-muted-foreground">{item.hint}</span>
                          </span>
                          <Switch
                            checked={flags[item.key]}
                            onCheckedChange={(v) => void updateSync(src.id, { [item.key]: v })}
                          />
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function AppearancePicker({ group, onReload }: { group: GroupSummary; onReload: () => Promise<void> }) {
  const [open, setOpen] = useState(false);

  const save = async (patch: { icon?: string | null; color?: string | null }) => {
    await api.patch(`/api/groups/${group.id}`, patch);
    await onReload();
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="rounded-lg outline-none transition-opacity hover:opacity-85 focus:outline-none"
          title="Simge ve renk düzenle"
          aria-label={`${group.name} simge ve rengini düzenle`}
        >
          <WorkspaceIcon group={group} size="md" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 space-y-3 p-3" onCloseAutoFocus={(e) => e.preventDefault()}>
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">Simge</p>
          <div className="grid grid-cols-6 gap-1">
            {WORKSPACE_ICONS.map(({ key, label, Icon }) => (
              <button
                key={key}
                type="button"
                title={label}
                onClick={() => void save({ icon: group.icon === key ? null : key })}
                className={cn(
                  "flex size-8 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
                  group.icon === key && "border-primary bg-primary/10 text-primary",
                )}
              >
                <Icon className="size-4" />
              </button>
            ))}
          </div>
        </div>
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">Renk</p>
          <div className="flex flex-wrap gap-1.5">
            {WORKSPACE_COLORS.map((hex) => (
              <button
                key={hex}
                type="button"
                onClick={() => void save({ color: group.color === hex ? null : hex })}
                className={cn(
                  "size-6 rounded-full transition-transform hover:scale-110",
                  group.color === hex && "ring-2 ring-foreground ring-offset-2 ring-offset-background",
                )}
                style={{ backgroundColor: hex }}
                aria-label={hex}
              />
            ))}
          </div>
        </div>
        {(group.icon || group.color) && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 w-full text-xs text-muted-foreground"
            onClick={() => void save({ icon: null, color: null })}
          >
            Varsayılana dön
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function GroupSection() {
  const { state, reload, switchGroup } = useStore();
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);

  const active = state.groups.find((g) => g.id === state.activeGroupId) ?? state.groups[0] ?? null;
  const others = state.groups.filter((g) => !g.isPersonal);
  const canCreate = state.groups.length < MAX_WORKSPACES;

  const create = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    if (!newName.trim() || busy || !canCreate) return;
    setBusy(true);
    try {
      await api.post("/api/groups", { name: newName.trim() });
      setNewName("");
      await reload();
      toast.success("Çalışma alanı oluşturuldu.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Workspace switcher */}
      <div className="space-y-2 rounded-lg border bg-card p-4">
        <h3 className="text-sm font-medium">
          Çalışma alanların ({state.groups.length}/{MAX_WORKSPACES})
        </h3>
        <p className="text-xs text-muted-foreground">
          Kişisel alanın tüm çalışma alanlarındaki işlerini toplar ve kapatılamaz. Simgeye tıklayarak renk ve ikon seçebilirsin.
        </p>
        <div className="space-y-1.5 pt-1">
          {state.groups.map((g) => (
            <div key={g.id} className="flex items-center gap-2.5 rounded-md border px-3 py-2 text-sm">
              <AppearancePicker group={g} onReload={reload} />
              <span className="font-medium">{g.name}</span>
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                {g.isPersonal ? "Merkez · Tümü" : `${g.memberCount} kişi`}
              </span>
              <div className="ml-auto flex items-center gap-1.5">
                {active?.id === g.id ? (
                  <span className="text-xs font-medium text-emerald-600">Aktif</span>
                ) : (
                  <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => void switchGroup(g.id)}>
                    Geç
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Create new workspace */}
      {canCreate && (
        <form onSubmit={create} className="space-y-3 rounded-lg border bg-card p-4">
          <div>
            <h3 className="text-sm font-medium">Yeni çalışma alanı oluştur</h3>
            <p className="text-xs text-muted-foreground">
              Tek başına kullanabilir ya da davet linkiyle başkalarını ekleyebilirsin.
            </p>
          </div>
          <div className="flex gap-2">
            <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Örn. İş, Bizim Ev, Proje A" className="h-9" />
            <Button type="submit" disabled={!newName.trim() || busy}>
              <Plus className="size-4" /> Oluştur
            </Button>
          </div>
        </form>
      )}

      {/* Per-workspace invite and directional sync matrix */}
      {others.map((g) => (
        <WorkspaceCard key={g.id} target={g} allGroups={state.groups} onReload={reload} />
      ))}
    </div>
  );
}
