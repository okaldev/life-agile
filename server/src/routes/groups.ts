// Multi-tenant workspace (group) routes: list, create (max 5), switch, invite, join, directional sync, leave/delete.
import { Hono } from "hono";
import type { GroupSyncFlags } from "../../../shared/types.ts";
import type { AppEnv } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { DB } from "../db/db.ts";
import {
  createGroupInvite,
  createWorkspace,
  isGroupMember,
  joinGroupByInvite,
  leaveWorkspace,
  listUserGroups,
  previewGroupInvite,
  updateGroupSyncRule,
  updateWorkspace,
  userPersonalGroupId,
} from "../domain/groups.ts";
import { body, HttpError, idParam, v } from "./common.ts";

function parseSync(raw: unknown): Partial<GroupSyncFlags> {
  if (!raw || typeof raw !== "object") return {};
  const b = raw as Record<string, unknown>;
  const out: Partial<GroupSyncFlags> = {};
  for (const k of ["tasks", "habits", "recurring", "ordinary", "birthdays"] as const) {
    if (k in b) out[k] = !!b[k];
  }
  return out;
}

export function groupRoutes(db: DB, cfg: Config): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/groups", (c) => c.json({ activeGroupId: c.get("groupId"), groups: listUserGroups(db, c.get("user").id) }));

  app.post("/groups", async (c) => {
    const b = await body(c);
    const name = v.str(b.name, "name", 60);
    if (!name) throw new HttpError(400, "name required");
    try {
      const sync = b.sync ? parseSync(b.sync) : undefined;
      const group = createWorkspace(db, c.get("user").id, name, sync);
      return c.json({ group, groups: listUserGroups(db, c.get("user").id) }, 201);
    } catch (e: any) {
      if (e?.message === "MAX_GROUPS") throw new HttpError(409, "En fazla 5 çalışma alanın olabilir.");
      throw e;
    }
  });

  app.patch("/groups/:id", async (c) => {
    const gid = idParam(c);
    const uid = c.get("user").id;
    const b = await body(c);
    const patch: { name?: string; icon?: string | null; color?: string | null } = {};
    if ("name" in b) {
      const name = v.str(b.name, "name", 60);
      if (!name) throw new HttpError(400, "name required");
      patch.name = name;
    }
    if ("icon" in b) patch.icon = b.icon === null || b.icon === "" ? null : v.str(b.icon, "icon", 30);
    if ("color" in b) patch.color = b.color === null || b.color === "" ? null : v.str(b.color, "color", 20);
    try {
      const group = updateWorkspace(db, gid, uid, patch);
      return c.json({ group, groups: listUserGroups(db, uid) });
    } catch (e: any) {
      if (e?.message === "FORBIDDEN") throw new HttpError(403, "forbidden group");
      throw e;
    }
  });

  app.post("/groups/:id/switch", (c) => {
    const gid = idParam(c);
    const uid = c.get("user").id;
    if (!isGroupMember(db, gid, uid)) throw new HttpError(403, "forbidden group");
    db.prepare("UPDATE users SET active_group_id = ? WHERE id = ?").run(gid, uid);
    return c.json({ activeGroupId: gid, groups: listUserGroups(db, uid) });
  });

  app.post("/groups/:id/invites", (c) => {
    const gid = idParam(c);
    try {
      const { token, expiresAt } = createGroupInvite(db, gid, c.get("user").id);
      return c.json({ url: `${cfg.publicUrl}/katil?token=${token}`, token, expiresAt }, 201);
    } catch (e: any) {
      if (e?.message === "NOT_SHARED_GROUP") throw new HttpError(400, "Kişisel alana davet oluşturulamaz.");
      if (e?.message === "FORBIDDEN") throw new HttpError(403, "forbidden group");
      throw e;
    }
  });

  app.get("/groups/invite/:token", (c) => {
    const info = previewGroupInvite(db, c.req.param("token"));
    if (!info) throw new HttpError(404, "Davet geçersiz ya da süresi dolmuş.");
    return c.json(info);
  });

  app.post("/groups/join", async (c) => {
    const b = await body(c);
    const token = v.str(b.token, "token", 120);
    if (!token) throw new HttpError(400, "token required");
    try {
      const group = joinGroupByInvite(db, c.get("user").id, token, parseSync(b.sync));
      return c.json({ group, groups: listUserGroups(db, c.get("user").id) }, 201);
    } catch (e: any) {
      if (e?.message === "INVALID_INVITE") throw new HttpError(404, "Davet geçersiz ya da süresi dolmuş.");
      if (e?.message === "MAX_GROUPS") throw new HttpError(409, "En fazla 5 çalışma alanın olabilir.");
      throw e;
    }
  });

  app.patch("/groups/:id/sync", async (c) => {
    const targetGid = idParam(c);
    const uid = c.get("user").id;
    const b = await body(c);
    const sourceGid = b.sourceGroupId != null ? v.int(b.sourceGroupId, "sourceGroupId", 1, 1e9, false)! : userPersonalGroupId(db, uid);
    try {
      const group = updateGroupSyncRule(db, uid, sourceGid, targetGid, parseSync(b.sync ?? b));
      return c.json({ group, groups: listUserGroups(db, uid) });
    } catch (e: any) {
      if (e?.message === "FORBIDDEN") throw new HttpError(403, "forbidden group");
      if (e?.message === "SAME_GROUP") throw new HttpError(400, "Kaynak ve hedef aynı olamaz.");
      if (e?.message === "PERSONAL_IS_HUB") throw new HttpError(400, "Kişisel alan tüm çalışma alanlarını otomatik görür.");
      throw e;
    }
  });

  app.delete("/groups/:id/leave", (c) => {
    const gid = idParam(c);
    const uid = c.get("user").id;
    try {
      const activeGroupId = leaveWorkspace(db, gid, uid);
      return c.json({ activeGroupId, groups: listUserGroups(db, uid) });
    } catch (e: any) {
      if (e?.message === "CANNOT_LEAVE_PERSONAL") throw new HttpError(400, "Kişisel alan kapatılamaz.");
      if (e?.message === "FORBIDDEN") throw new HttpError(403, "forbidden group");
      throw e;
    }
  });

  return app;
}
