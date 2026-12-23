// Vision Board: infinite canvas with notes, photos, and Epic cards linked by visual connectors.
import type { Epic, VisionItem } from "@shared/types.ts";
import { ImagePlus, Layers, Maximize2, Minus, Plus, StickyNote } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { EpicMark, UserAvatar } from "../common";
import { COLORS as EPIC_COLORS, useEpicSummaries } from "../epics/EpicDetail";
import { compressVisionImage } from "./imageCompress";
import { VisionCard } from "./VisionCard";

const MIN_ZOOM = 0.35;
const MAX_ZOOM = 2.0;

interface Camera {
  x: number;
  y: number;
  zoom: number;
}

export default function VisionPage() {
  const { state, dispatch } = useStore();
  const epicSummaries = useEpicSummaries();
  const [items, setItems] = useState<VisionItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [boardUserId, setBoardUserId] = useState<number | null>(() => state.me?.id ?? null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [cam, setCam] = useState<Camera>({ x: 0, y: 0, zoom: 1 });
  const [epicMenuOpen, setEpicMenuOpen] = useState(false);
  const [newEpicTitle, setNewEpicTitle] = useState("");
  const [newEpicColor, setNewEpicColor] = useState(EPIC_COLORS[0]);
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    if (boardUserId == null && state.me?.id != null) setBoardUserId(state.me.id);
  }, [boardUserId, state.me?.id]);

  const activeBoardUser = boardUserId ?? state.me?.id ?? null;
  const isOwnBoard = activeBoardUser == null || activeBoardUser === state.me?.id;
  const visibleItems = useMemo(
    () => (activeBoardUser == null ? items : items.filter((it) => (it.createdBy ?? state.me?.id) === activeBoardUser)),
    [items, activeBoardUser, state.me?.id],
  );

  const stageRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const camRef = useRef(cam);
  camRef.current = cam;
  const itemsRef = useRef(visibleItems);
  itemsRef.current = visibleItems;
  const didInitialFit = useRef(false);
  const touchPts = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{ dist: number; midX: number; midY: number; cam: Camera } | null>(null);
  const cancelSinglePanRef = useRef<(() => void) | null>(null);

  const v = state.versions;
  const load = useCallback(() => {
    void api
      .get<VisionItem[]>("/api/vision")
      .then((list) => {
        setItems(list);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  useEffect(() => {
    didInitialFit.current = false;
    load();
  }, [load, state.activeGroupId, v["vision.upsert"], v["vision.delete"], v["epic.delete"]]);

  const fitAll = useCallback((list: VisionItem[] = itemsRef.current) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (list.length === 0) {
      setCam({ x: rect.width / 2, y: rect.height / 2, zoom: 1 });
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const it of list) {
      minX = Math.min(minX, it.x);
      minY = Math.min(minY, it.y);
      maxX = Math.max(maxX, it.x + it.w);
      maxY = Math.max(maxY, it.y + it.h);
    }
    const pad = 80;
    const bw = Math.max(1, maxX - minX + pad * 2);
    const bh = Math.max(1, maxY - minY + pad * 2);
    const zoom = Math.min(1, Math.max(MIN_ZOOM, Math.min(rect.width / bw, rect.height / bh)));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    setCam({ x: rect.width / 2 - cx * zoom, y: rect.height / 2 - cy * zoom, zoom });
  }, []);

  useEffect(() => {
    if (loaded && !didInitialFit.current) {
      didInitialFit.current = true;
      fitAll(visibleItems);
    }
  }, [loaded, visibleItems, fitAll]);

  /** Converts viewport center (or a client point) into world canvas coordinates. */
  const centerWorld = useCallback((offsetX = 0, offsetY = 0) => {
    const el = stageRef.current;
    const rect = el?.getBoundingClientRect() ?? { width: 800, height: 600 };
    const c = camRef.current;
    return {
      x: Math.round((rect.width / 2 - c.x) / c.zoom + offsetX),
      y: Math.round((rect.height / 2 - c.y) / c.zoom + offsetY),
    };
  }, []);

  const nextZ = () => itemsRef.current.reduce((m, i) => Math.max(m, i.zIndex), 0) + 1;

  const addNote = async () => {
    const jitter = (itemsRef.current.length % 5) * 18;
    const pt = centerWorld(-120 + jitter, -80 + jitter);
    const created = await api.post<VisionItem>("/api/vision/items", {
      kind: "note",
      x: pt.x,
      y: pt.y,
      w: 240,
      h: 170,
      title: "",
      body: "",
      color: "amber",
    });
    setItems((prev) => [...prev.filter((i) => i.id !== created.id), created]);
    setSelectedId(created.id);
  };

  const uploadAndAddImage = useCallback(
    async (file: File, dropWorld?: { x: number; y: number }) => {
      if (!file.type.startsWith("image/")) return;
      setUploading(true);
      try {
        const compressed = await compressVisionImage(file);
        const uploaded = await api.post<{ id: number; url: string }>("/api/vision/images", compressed);
        const aspect = compressed.width / Math.max(1, compressed.height);
        const w = 280;
        const h = Math.max(150, Math.min(420, Math.round(w / aspect) + 32));
        const pt = dropWorld ?? centerWorld(-w / 2, -h / 2);
        const created = await api.post<VisionItem>("/api/vision/items", {
          kind: "image",
          x: pt.x,
          y: pt.y,
          w,
          h,
          imageId: uploaded.id,
          title: "",
        });
        setItems((prev) => [...prev.filter((i) => i.id !== created.id), created]);
        setSelectedId(created.id);
      } catch (err: any) {
        toast.error(err?.message || "Görsel yüklenemedi.");
      } finally {
        setUploading(false);
      }
    },
    [centerWorld],
  );

  // Paste image from clipboard directly onto the canvas.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
      if (file) {
        e.preventDefault();
        void uploadAndAddImage(file);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [uploadAndAddImage]);

  const placeEpic = async (epicId: number, at?: { x: number; y: number }) => {
    const pt = at ?? centerWorld(-130, -70);
    const created = await api.post<VisionItem>("/api/vision/items", {
      kind: "epic",
      x: pt.x,
      y: pt.y,
      w: 260,
      h: 136,
      epicId,
    });
    setItems((prev) => [...prev.filter((i) => i.id !== created.id), created]);
    setSelectedId(created.id);
    setEpicMenuOpen(false);
  };

  const createAndPlaceEpic = async () => {
    const clean = newEpicTitle.trim();
    if (!clean) return;
    const epic = await api.post<Epic>("/api/epics", { title: clean, description: "", color: newEpicColor });
    dispatch({ type: "epic", epic });
    setNewEpicTitle("");
    await placeEpic(epic.id);
  };

  const patchItem = async (id: number, patch: Partial<VisionItem>) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)));
    const updated = await api.patch<VisionItem>(`/api/vision/items/${id}`, patch).catch(() => null);
    if (updated) setItems((prev) => prev.map((it) => (it.id === id ? updated : it)));
  };

  const deleteItem = async (id: number) => {
    setItems((prev) => prev.filter((it) => it.id !== id));
    if (selectedId === id) setSelectedId(null);
    await api.del(`/api/vision/items/${id}`).catch(() => {});
  };

  const createEpicFromItem = async (source: VisionItem, title: string, color: string) => {
    const epic = await api.post<Epic>("/api/epics", { title, description: source.body.slice(0, 500), color });
    dispatch({ type: "epic", epic });
    await patchItem(source.id, { epicId: epic.id });
    await placeEpic(epic.id, { x: Math.round(source.x + source.w + 48), y: Math.round(source.y) });
    toast.success(`"${epic.title}" epiki oluşturuldu ve bağlandı.`);
  };

  // Zoom around a viewport point (cx, cy).
  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const px = cx ?? rect.width / 2;
    const py = cy ?? rect.height / 2;
    setCam((c) => {
      const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(c.zoom * factor * 100) / 100));
      const ratio = nextZoom / c.zoom;
      return {
        zoom: nextZoom,
        x: px - (px - c.x) * ratio,
        y: py - (py - c.y) * ratio,
      };
    });
  }, []);

  // Wheel: Ctrl/Cmd+wheel (and trackpad pinch) zooms around cursor; 2-finger scroll pans.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        const factor = Math.exp(-e.deltaY * 0.005);
        zoomAt(Math.min(1.25, Math.max(0.8, factor)), e.clientX - rect.left, e.clientY - rect.top);
      } else {
        setCam((c) => ({ ...c, x: c.x - e.deltaX, y: c.y - e.deltaY }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  // Two-finger touch pan & pinch-zoom tracking.
  useEffect(() => {
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerType !== "touch" || !touchPts.current.has(ev.pointerId)) return;
      touchPts.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (touchPts.current.size === 2 && pinchRef.current && stageRef.current) {
        const pts = [...touchPts.current.values()];
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const rect = stageRef.current.getBoundingClientRect();
        const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
        const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
        const p = pinchRef.current;
        const scale = p.dist > 10 ? dist / p.dist : 1;
        const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(p.cam.zoom * scale * 100) / 100));
        const ratio = nextZoom / p.cam.zoom;
        setCam({
          zoom: nextZoom,
          x: midX - (p.midX - p.cam.x) * ratio,
          y: midY - (p.midY - p.cam.y) * ratio,
        });
      }
    };
    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerType !== "touch") return;
      touchPts.current.delete(ev.pointerId);
      if (touchPts.current.size < 2) pinchRef.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
  }, []);

  const trackTouchDown = (e: React.PointerEvent) => {
    if (e.pointerType !== "touch") return;
    touchPts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touchPts.current.size === 2 && stageRef.current) {
      cancelSinglePanRef.current?.();
      const pts = [...touchPts.current.values()];
      const rect = stageRef.current.getBoundingClientRect();
      pinchRef.current = {
        dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y),
        midX: (pts[0].x + pts[1].x) / 2 - rect.left,
        midY: (pts[0].y + pts[1].y) / 2 - rect.top,
        cam: { ...camRef.current },
      };
    }
  };

  // Background drag-to-pan (mouse & single-finger touch).
  const startPan = (e: React.PointerEvent) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if (e.pointerType === "touch" && touchPts.current.size >= 2) return;
    setSelectedId(null);
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = { ...camRef.current };
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId || pinchRef.current) return;
      setCam({ ...orig, x: orig.x + (ev.clientX - startX), y: orig.y + (ev.clientY - startY) });
    };
    const up = (ev?: PointerEvent) => {
      if (ev && ev.pointerId !== pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      cancelSinglePanRef.current = null;
    };
    cancelSinglePanRef.current = () => up();
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  // Drag a card on the canvas.
  const startDragCard = (item: VisionItem, e: React.PointerEvent) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.stopPropagation();
    const z = nextZ();
    const startX = e.clientX;
    const startY = e.clientY;
    let moved = false;
    let nx = item.x;
    let ny = item.y;
    setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, zIndex: z } : it)));

    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / camRef.current.zoom;
      const dy = (ev.clientY - startY) / camRef.current.zoom;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      moved = true;
      nx = Math.round(item.x + dx);
      ny = Math.round(item.y + dy);
      setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, x: nx, y: ny, zIndex: z } : it)));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (moved) void patchItem(item.id, { x: nx, y: ny, zIndex: z });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  // Resize a card from its bottom-right handle.
  const startResizeCard = (item: VisionItem, e: React.PointerEvent) => {
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    let nw = item.w;
    let nh = item.h;
    const move = (ev: PointerEvent) => {
      nw = Math.max(160, Math.min(1200, Math.round(item.w + (ev.clientX - startX) / camRef.current.zoom)));
      nh = Math.max(100, Math.min(1200, Math.round(item.h + (ev.clientY - startY) / camRef.current.zoom)));
      setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, w: nw, h: nh } : it)));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (nw !== item.w || nh !== item.h) void patchItem(item.id, { w: nw, h: nh });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const summaryById = useMemo(() => new Map((epicSummaries ?? []).map((e) => [e.id, e])), [epicSummaries]);

  // SVG connectors between linked note/image cards and Epic cards present on the canvas.
  const connectors = useMemo(() => {
    const epicCards = new Map<number, VisionItem>();
    for (const it of visibleItems) {
      if (it.kind === "epic" && it.epicId != null) epicCards.set(it.epicId, it);
    }
    const out: { key: string; x1: number; y1: number; x2: number; y2: number; color: string }[] = [];
    for (const it of visibleItems) {
      if (it.kind === "epic" || it.epicId == null) continue;
      const target = epicCards.get(it.epicId);
      if (!target) continue;
      const ep = state.epics.find((e) => e.id === it.epicId);
      out.push({
        key: `${it.id}-${target.id}`,
        x1: it.x + it.w / 2,
        y1: it.y + it.h / 2,
        x2: target.x + target.w / 2,
        y2: target.y + target.h / 2,
        color: ep?.color ?? "#6366f1",
      });
    }
    return out;
  }, [visibleItems, state.epics]);

  const placedEpicIds = useMemo(() => new Set(visibleItems.filter((i) => i.kind === "epic" && i.epicId).map((i) => i.epicId!)), [visibleItems]);
  const unplacedEpics = state.epics.filter((e) => e.status === "open" && !placedEpicIds.has(e.id));

  const gridStep = Math.max(12, 24 * cam.zoom);

  return (
    <div
      ref={stageRef}
      onPointerDownCapture={trackTouchDown}
      onPointerDown={startPan}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (!isOwnBoard) return;
        const file = [...e.dataTransfer.files].find((f) => f.type.startsWith("image/"));
        if (!file || !stageRef.current) return;
        const rect = stageRef.current.getBoundingClientRect();
        const c = camRef.current;
        const world = {
          x: Math.round((e.clientX - rect.left - c.x) / c.zoom - 140),
          y: Math.round((e.clientY - rect.top - c.y) / c.zoom - 100),
        };
        void uploadAndAddImage(file, world);
      }}
      className="relative h-[calc(100dvh-11rem)] w-full touch-none overflow-hidden rounded-xl border bg-muted/20 select-none md:h-[calc(100dvh-7.5rem)]"
      style={{
        backgroundImage: "radial-gradient(circle, color-mix(in oklab, var(--muted-foreground) 25%, transparent) 1px, transparent 1px)",
        backgroundSize: `${gridStep}px ${gridStep}px`,
        backgroundPosition: `${cam.x}px ${cam.y}px`,
      }}
    >
      {/* Top-right per-person board switcher */}
      {state.users.length > 1 && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="absolute top-3 right-3 z-20 inline-flex items-center gap-0.5 rounded-lg border bg-background/95 p-1 shadow-sm backdrop-blur-xs"
        >
          {state.users.map((u) => {
            const active = u.id === activeBoardUser;
            return (
              <button
                key={u.id}
                type="button"
                onClick={() => {
                  setBoardUserId(u.id);
                  setSelectedId(null);
                  didInitialFit.current = false;
                }}
                className={cn(
                  "flex h-7 items-center gap-1.5 rounded-md px-2 text-xs transition-colors",
                  active ? "bg-primary font-medium text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <UserAvatar user={u} className="size-4" />
                <span>{u.name}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Floating creation toolbar (own board only) */}
      {!isOwnBoard ? (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="absolute top-3 left-3 z-20 rounded-lg border bg-background/95 px-3 py-1.5 text-xs text-muted-foreground shadow-sm backdrop-blur-xs"
        >
          Sadece görüntüleme
        </div>
      ) : (
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className="absolute top-3 left-3 z-20 flex flex-wrap items-center gap-1.5 rounded-lg border bg-background/95 p-1.5 shadow-sm backdrop-blur-xs"
      >
        <Button size="sm" variant="ghost" className="h-8 gap-1.5 px-2.5 text-xs" onClick={() => void addNote()}>
          <StickyNote className="size-3.5" /> Metin
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-8 gap-1.5 px-2.5 text-xs"
          disabled={uploading}
          onClick={() => fileRef.current?.click()}
        >
          <ImagePlus className="size-3.5" /> {uploading ? "Yükleniyor…" : "Fotoğraf"}
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void uploadAndAddImage(f);
          }}
        />
        <Popover open={epicMenuOpen} onOpenChange={setEpicMenuOpen}>
          <PopoverTrigger asChild>
            <Button size="sm" variant="ghost" className="h-8 gap-1.5 px-2.5 text-xs">
              <Layers className="size-3.5" /> Epik
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-64 space-y-2 p-2.5">
            {unplacedEpics.length > 0 && (
              <div className="space-y-1">
                <p className="px-1 text-[11px] font-medium text-muted-foreground">Mevcut epiki panoya ekle</p>
                <div className="max-h-40 space-y-0.5 overflow-y-auto">
                  {unplacedEpics.map((e) => (
                    <button
                      key={e.id}
                      type="button"
                      onClick={() => void placeEpic(e.id)}
                      className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent"
                    >
                      <EpicMark epic={e} />
                      <span className="truncate">{e.title}</span>
                    </button>
                  ))}
                </div>
                <div className="border-t pt-2" />
              </div>
            )}
            <div className="space-y-2">
              <p className="px-1 text-[11px] font-medium text-muted-foreground">Yeni epik oluştur</p>
              <Input
                value={newEpicTitle}
                onChange={(e) => setNewEpicTitle(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void createAndPlaceEpic()}
                placeholder="Epik adı…"
                className="h-8 text-xs"
              />
              <div className="flex items-center justify-between gap-1">
                <div className="flex items-center gap-1">
                  {EPIC_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setNewEpicColor(c)}
                      className={cn("size-4 rounded-sm", newEpicColor === c && "scale-110 ring-2 ring-foreground ring-offset-1")}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
                <Button size="sm" className="h-7 px-2 text-xs" disabled={!newEpicTitle.trim()} onClick={() => void createAndPlaceEpic()}>
                  <Plus className="size-3.5" /> Ekle
                </Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
      )}

      {/* Empty hint */}
      {loaded && visibleItems.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center">
          <div className="max-w-xs space-y-1.5 rounded-xl border border-dashed bg-background/80 p-5 backdrop-blur-xs">
            <p className="text-sm font-medium">Vision Board boş</p>
            <p className="text-xs text-muted-foreground">
              {isOwnBoard
                ? "Sol üstten metin, fotoğraf veya epik ekle; fotoğrafı sürükleyip bırakabilir ya da yapıştırabilirsin (Ctrl/⌘+V)."
                : "Bu kişi henüz Vision Board'una öğe eklememiş."}
            </p>
          </div>
        </div>
      )}

      {/* World transform layer */}
      <div
        className="absolute top-0 left-0 origin-top-left"
        style={{ transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.zoom})` }}
      >
        {/* SVG connector lines between linked notes/images and their Epic cards */}
        {connectors.length > 0 && (
          <svg className="pointer-events-none absolute top-0 left-0 overflow-visible" width={1} height={1}>
            {connectors.map((c) => {
              const mx = (c.x1 + c.x2) / 2;
              const d = `M ${c.x1} ${c.y1} C ${mx} ${c.y1}, ${mx} ${c.y2}, ${c.x2} ${c.y2}`;
              return (
                <path
                  key={c.key}
                  d={d}
                  fill="none"
                  stroke={c.color}
                  strokeWidth={2}
                  strokeDasharray="6 5"
                  strokeOpacity={0.55}
                />
              );
            })}
          </svg>
        )}

        {visibleItems.map((item) => (
          <VisionCard
            key={item.id}
            item={item}
            epicSummary={item.epicId ? summaryById.get(item.epicId) : undefined}
            selected={isOwnBoard && selectedId === item.id}
            onSelect={() => isOwnBoard && setSelectedId(item.id)}
            onDragStart={(e) => isOwnBoard && startDragCard(item, e)}
            onResizeStart={(e) => isOwnBoard && startResizeCard(item, e)}
            onPatch={(p) => {
              if (isOwnBoard) void patchItem(item.id, p);
            }}
            onDelete={() => {
              if (isOwnBoard) void deleteItem(item.id);
            }}
            onCreateEpicFromItem={(t, c) => (isOwnBoard ? createEpicFromItem(item, t, c) : Promise.resolve())}
          />
        ))}
      </div>

      {/* Bottom-right zoom controls */}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className="absolute right-3 bottom-3 z-20 flex items-center gap-0.5 rounded-lg border bg-background/95 p-1 shadow-sm backdrop-blur-xs"
      >
        <Button size="icon" variant="ghost" className="size-7" onClick={() => zoomAt(0.85)} aria-label="Uzaklaştır">
          <Minus className="size-3.5" />
        </Button>
        <button
          type="button"
          onClick={() => setCam((c) => ({ ...c, zoom: 1 }))}
          className="w-11 text-center text-xs tabular-nums text-muted-foreground hover:text-foreground"
          title="Yakınlaştırmayı sıfırla"
        >
          %{Math.round(cam.zoom * 100)}
        </button>
        <Button size="icon" variant="ghost" className="size-7" onClick={() => zoomAt(1.15)} aria-label="Yakınlaştır">
          <Plus className="size-3.5" />
        </Button>
        <Button size="icon" variant="ghost" className="size-7" onClick={() => fitAll()} title="Tümüne sığdır" aria-label="Tümüne sığdır">
          <Maximize2 className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
