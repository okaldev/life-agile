// Vision Board routes: infinite canvas notes, compressed SQLite-backed photos, and Epic cards.
import { Hono } from "hono";
import type { VisionItem, VisionItemKind } from "../../../shared/types.ts";
import type { AppEnv } from "../auth/auth.ts";
import type { DB } from "../db/db.ts";
import { nowIso, tx } from "../db/db.ts";
import { canAccessRecord, sameGroup } from "../domain/authz.ts";
import { isGroupMember } from "../domain/groups.ts";
import { body, emit, HttpError, idParam, v } from "./common.ts";
import { groupAndPersonalHubs } from "../domain/visibility.ts";

export const VISION_IMAGE_MAX_BYTES = 1_500_000;
const DATA_URL = /^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/=]+)$/;
const KINDS: VisionItemKind[] = ["note", "image", "epic"];

type Row = Record<string, any>;

function mapItem(r: Row): VisionItem {
  return {
    id: r.id,
    groupId: r.group_id,
    kind: r.kind as VisionItemKind,
    x: Number(r.x),
    y: Number(r.y),
    w: Number(r.w),
    h: Number(r.h),
    zIndex: Number(r.z_index),
    title: r.title ?? "",
    body: r.body ?? "",
    color: r.color ?? "",
    imageUrl: r.image_id != null ? `/api/vision/images/${r.image_id}` : null,
    epicId: r.epic_id ?? null,
    createdBy: r.created_by ?? null,
    updatedAt: r.updated_at,
  };
}

function getItem(db: DB, id: number, groupId: number): VisionItem | null {
  const r = db.prepare("SELECT * FROM vision_items WHERE id = ? AND group_id = ?").get(id, groupId) as Row | undefined;
  return r ? mapItem(r) : null;
}

function finiteNum(x: unknown, name: string, min: number, max: number): number {
  const n = Number(x);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${name} invalid`);
  return Math.round(n * 10) / 10;
}

export function visionRoutes(db: DB): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/vision", (c) => {
    const gid = c.get("groupId");
    // Drop any orphan epic cards whose epic was deleted (ON DELETE SET NULL cleared epic_id).
    db.prepare("DELETE FROM vision_items WHERE group_id = ? AND kind = 'epic' AND epic_id IS NULL").run(gid);
    const rows = db.prepare("SELECT * FROM vision_items WHERE group_id = ? ORDER BY z_index, id").all(gid) as Row[];
    return c.json(rows.map(mapItem));
  });

  app.post("/vision/images", async (c) => {
    const b = await body(c);
    const m = DATA_URL.exec(String(b.dataUrl ?? ""));
    if (!m) throw new HttpError(400, "dataUrl must be a webp, jpeg or png data URL");
    const data = Buffer.from(m[2], "base64");
    if (data.length === 0 || data.length > VISION_IMAGE_MAX_BYTES) {
      throw new HttpError(400, "image too large (max 1.5 MB)");
    }
    const width = b.width != null ? v.int(b.width, "width", 1, 10000) : null;
    const height = b.height != null ? v.int(b.height, "height", 1, 10000) : null;
    const res = db
      .prepare("INSERT INTO vision_images (group_id, mime, data, width, height, created_by) VALUES (?, ?, ?, ?, ?, ?)")
      .run(c.get("groupId"), m[1], data, width, height, c.get("user").id);
    const id = Number(res.lastInsertRowid);
    return c.json({ id, url: `/api/vision/images/${id}` }, 201);
  });

  app.get("/vision/images/:id", (c) => {
    const id = idParam(c);
    const r = db.prepare("SELECT group_id, mime, data FROM vision_images WHERE id = ?").get(id) as
      | { group_id: number; mime: string; data: Uint8Array }
      | undefined;
    if (!r || !isGroupMember(db, r.group_id, c.get("user").id)) throw new HttpError(404, "image not found");
    return c.body(Buffer.from(r.data), 200, {
      "content-type": r.mime,
      "cache-control": "private, max-age=31536000, immutable",
    });
  });

  app.post("/vision/items", async (c) => {
    const b = await body(c);
    const gid = c.get("groupId");
    const kind = b.kind as VisionItemKind;
    if (!KINDS.includes(kind)) throw new HttpError(400, "invalid kind");
    const x = b.x !== undefined ? finiteNum(b.x, "x", -50000, 50000) : 0;
    const y = b.y !== undefined ? finiteNum(b.y, "y", -50000, 50000) : 0;
    const defaultW = kind === "image" ? 280 : kind === "epic" ? 250 : 240;
    const defaultH = kind === "image" ? 220 : kind === "epic" ? 130 : 160;
    const w = b.w !== undefined ? finiteNum(b.w, "w", 140, 1600) : defaultW;
    const h = b.h !== undefined ? finiteNum(b.h, "h", 80, 1600) : defaultH;
    const title = v.str(b.title ?? "", "title", 200);
    const noteBody = v.str(b.body ?? "", "body", 10000);
    const color = v.str(b.color ?? "", "color", 30);

    let imageId: number | null = null;
    if (kind === "image") {
      imageId = v.int(b.imageId, "imageId", 1, 1e9, false);
      const img = db.prepare("SELECT id FROM vision_images WHERE id = ? AND group_id = ?").get(imageId, gid);
      if (!img) throw new HttpError(400, "imageId invalid");
    }

    let epicId: number | null = b.epicId != null ? v.int(b.epicId, "epicId", 1, 1e9) : null;
    if (kind === "epic" && epicId == null) throw new HttpError(400, "epicId required");
    if (epicId != null && (!canAccessRecord(db, c.get("user").id, "epic", epicId) || !sameGroup(db, "epics", epicId, gid))) {
      throw new HttpError(400, "epicId invalid");
    }

    const nextZ = ((db.prepare("SELECT coalesce(max(z_index), 0) + 1 AS z FROM vision_items WHERE group_id = ?").get(gid) as { z: number }).z) || 1;
    const now = nowIso();
    const res = db
      .prepare(
        `INSERT INTO vision_items (group_id, kind, x, y, w, h, z_index, title, body, color, image_id, epic_id, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(gid, kind, x, y, w, h, nextZ, title, noteBody, color, imageId, epicId, c.get("user").id, now, now);
    const item = getItem(db, Number(res.lastInsertRowid), gid)!;
    emit(c, "vision.upsert", item, groupAndPersonalHubs(db, gid));
    return c.json(item, 201);
  });

  app.patch("/vision/items/:id", async (c) => {
    const id = idParam(c);
    const gid = c.get("groupId");
    const prev = getItem(db, id, gid);
    if (!prev) throw new HttpError(404, "not found");
    const b = await body(c);
    const cols: Record<string, unknown> = {};
    if ("x" in b) cols.x = finiteNum(b.x, "x", -50000, 50000);
    if ("y" in b) cols.y = finiteNum(b.y, "y", -50000, 50000);
    if ("w" in b) cols.w = finiteNum(b.w, "w", 140, 1600);
    if ("h" in b) cols.h = finiteNum(b.h, "h", 80, 1600);
    if ("zIndex" in b) cols.z_index = v.int(b.zIndex, "zIndex", 0, 1e9, false);
    if ("title" in b) cols.title = v.str(b.title ?? "", "title", 200);
    if ("body" in b) cols.body = v.str(b.body ?? "", "body", 10000);
    if ("color" in b) cols.color = v.str(b.color ?? "", "color", 30);
    if ("epicId" in b) {
      const epicId = b.epicId == null ? null : v.int(b.epicId, "epicId", 1, 1e9);
      if (epicId != null && (!canAccessRecord(db, c.get("user").id, "epic", epicId) || !sameGroup(db, "epics", epicId, gid)))
        throw new HttpError(400, "epicId invalid");
      cols.epic_id = epicId;
    }
    if (Object.keys(cols).length === 0) return c.json(prev);
    cols.updated_at = nowIso();
    db.prepare(`UPDATE vision_items SET ${Object.keys(cols).map((k) => `${k} = ?`).join(", ")} WHERE id = ? AND group_id = ?`).run(
      ...(Object.values(cols) as any[]),
      id,
      gid,
    );
    const item = getItem(db, id, gid)!;
    emit(c, "vision.upsert", item, groupAndPersonalHubs(db, gid));
    return c.json(item);
  });

  app.delete("/vision/items/:id", (c) => {
    const id = idParam(c);
    const gid = c.get("groupId");
    const row = db.prepare("SELECT id, image_id FROM vision_items WHERE id = ? AND group_id = ?").get(id, gid) as
      | { id: number; image_id: number | null }
      | undefined;
    if (!row) throw new HttpError(404, "not found");
    tx(db, () => {
      db.prepare("DELETE FROM vision_items WHERE id = ? AND group_id = ?").run(id, gid);
      if (row.image_id != null) {
        const used = db.prepare("SELECT 1 FROM vision_items WHERE image_id = ? LIMIT 1").get(row.image_id);
        if (!used) db.prepare("DELETE FROM vision_images WHERE id = ?").run(row.image_id);
      }
    });
    emit(c, "vision.delete", { id }, groupAndPersonalHubs(db, gid));
    return c.json({ ok: true });
  });

  return app;
}
