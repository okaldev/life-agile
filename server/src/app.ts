// Builds the Hono app. Kept separate from index.ts so tests can create it with a temp DB.
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import type { User } from "../../shared/types.ts";
import type { AppEnv } from "./auth/auth.ts";
import { authRoutes, requireUser, SESSION_COOKIE, userFromSession } from "./auth/auth.ts";
import type { Config } from "./config.ts";
import type { DB } from "./db/db.ts";
import { ensureUserGroups, isGroupMember } from "./domain/groups.ts";
import { setTimeZone } from "./domain/time.ts";
import { setQuotaDb } from "./domain/quota.ts";
import { oauthDiscoveryRoutes, oauthRoutes } from "./mcp/oauth.ts";
import { mcpRoutes } from "./mcp/protocol.ts";
import { ToolError, type InternalCall } from "./mcp/tools.ts";
import { addClient } from "./realtime/hub.ts";
import { accountRoutes } from "./routes/admin.ts";
import { calendarRoutes } from "./routes/calendar.ts";
import { epicRoutes } from "./routes/epics.ts";
import { focusRoutes } from "./routes/focus.ts";
import { groupRoutes } from "./routes/groups.ts";
import { habitRoutes } from "./routes/habits.ts";
import { suggestRoutes } from "./routes/suggest.ts";
import { HttpError } from "./routes/common.ts";
import { miscRoutes } from "./routes/misc.ts";
import { planningRoutes } from "./routes/planning.ts";
import { profileRoutes } from "./routes/profile.ts";
import { pushRoutes } from "./routes/push.ts";
import { taskRoutes } from "./routes/tasks.ts";
import { tokenRoutes } from "./routes/tokens.ts";
import { visionRoutes } from "./routes/vision.ts";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const PUBLIC_PREFIXES = ["/_astro/", "/icons/", "/giris", "/kurulum", "/davet"];
const PUBLIC_FILES = new Set(["/manifest.webmanifest", "/sw.js", "/favicon.svg", "/favicon.ico", "/robots.txt"]);

function mountDomainRoutes(target: Hono<AppEnv>, db: DB, cfg: Config): void {
  target.route("/", miscRoutes(db, cfg));
  target.route("/", taskRoutes(db));
  target.route("/", planningRoutes(db));
  target.route("/", calendarRoutes(db));
  target.route("/", epicRoutes(db));
  target.route("/", habitRoutes(db));
  target.route("/", suggestRoutes(db, cfg));
  target.route("/", visionRoutes(db));
}

export function createApp(db: DB, cfg: Config, extra?: (api: Hono<AppEnv>) => void): Hono<AppEnv> {
  setQuotaDb(db);
  setTimeZone(cfg.timeZone);
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    console.error("[app] unhandled error", err);
    return c.json({ error: "server error" }, 500);
  });

  app.get("/api/health", (c) => c.json({ ok: true }));
  app.route("/.well-known", oauthDiscoveryRoutes(cfg));
  app.route("/oauth", oauthRoutes(db, cfg));
  app.route("/auth", authRoutes(db, cfg));

  const api = new Hono<AppEnv>();
  api.use("*", requireUser(db, cfg));
  api.get("/events", (c) => {
    const userId = c.get("user").id;
    const groupId = c.get("groupId");
    c.header("Cache-Control", "no-cache, no-transform");
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      const remove = addClient({
        userId,
        groupId,
        send: (event, data) => {
          void stream.writeSSE({ event, data });
        },
      });
      let open = true;
      stream.onAbort(() => {
        open = false;
        remove();
      });
      await stream.writeSSE({ event: "hello", data: "{}" });
      while (open) {
        await stream.sleep(25_000);
        if (open) await stream.writeSSE({ event: "ping", data: "{}" });
      }
    });
  });
  mountDomainRoutes(api, db, cfg);
  api.route("/", groupRoutes(db, cfg));
  api.route("/", pushRoutes(db));
  api.route("/", focusRoutes(db));
  api.route("/", profileRoutes(db));
  api.route("/", accountRoutes(db, cfg));
  api.route("/", tokenRoutes(db, cfg));
  extra?.(api);
  app.route("/api", api);

  // Internal domain router for MCP tool execution (bypasses cookie/Origin, keeps validation, history and SSE).
  const internalUsers = new WeakMap<Request, User>();
  const internalApi = new Hono<AppEnv>();
  internalApi.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    console.error("[mcp] internal error", err);
    return c.json({ error: "server error" }, 500);
  });
  internalApi.use("*", async (c, next) => {
    const user = internalUsers.get(c.req.raw);
    if (!user) return c.json({ error: "unauthorized" }, 401);
    c.set("user", user);
    c.set("clientId", null);
    const rawGroup = c.req.header("x-group-id") ?? c.req.query("groupId");
    if (rawGroup != null && rawGroup !== "") {
      const gid = Number(rawGroup);
      if (!Number.isInteger(gid) || gid <= 0 || !isGroupMember(db, gid, user.id)) {
        return c.json({ error: "forbidden group" }, 403);
      }
      c.set("groupId", gid);
    } else {
      c.set("groupId", ensureUserGroups(db, user.id));
    }
    await next();
  });
  mountDomainRoutes(internalApi, db, cfg);
  internalApi.route("/", groupRoutes(db, cfg));
  internalApi.route("/", focusRoutes(db));

  const makeMcpCall = (user: User): InternalCall => async (method, path, payload, groupId) => {
    const headers: Record<string, string> = {};
    if (groupId !== undefined) headers["x-group-id"] = String(groupId);
    const init: RequestInit = { method, headers };
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(payload);
    }
    const req = new Request(`http://internal${path}`, init);
    internalUsers.set(req, user);
    const res = await internalApi.fetch(req);
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const msg = data && typeof data === "object" && "error" in data ? String(data.error) : `HTTP ${res.status}`;
      throw new ToolError(msg);
    }
    return data;
  };
  app.route("/mcp", mcpRoutes(db, cfg, makeMcpCall));

  // Static UI (web/dist). Pages need a session; assets and the login page do not.
  const root = resolve(cfg.webDist);
  app.get("*", (c) => {
    const path = decodeURIComponent(new URL(c.req.url).pathname);
    const isPublic = PUBLIC_FILES.has(path) || PUBLIC_PREFIXES.some((p) => path.startsWith(p));
    if (!isPublic && !userFromSession(db, getCookie(c, SESSION_COOKIE))) return c.redirect("/giris");
    const file = resolveFile(root, path);
    // A 404 must never be cached (CDN or browser): during a deploy a new asset can be asked for a moment
    // before it exists, and a cached 404 would then break the page for hours.
    if (!file) return c.text("Not found", 404, { "cache-control": "no-store" });
    const ext = extname(file);
    const headers: Record<string, string> = { "content-type": MIME[ext] ?? "application/octet-stream" };
    headers["cache-control"] = path.startsWith("/_astro/") ? "public, max-age=31536000, immutable" : "no-cache";
    return c.body(readFileSync(file), 200, headers);
  });

  return app;
}

function resolveFile(root: string, path: string): string | null {
  const safe = normalize(path).replace(/^(\.\.[/\\])+/, "");
  const candidates = [join(root, safe), join(root, safe, "index.html"), join(root, `${safe}.html`)];
  for (const f of candidates) {
    if (!f.startsWith(root)) continue;
    if (existsSync(f) && statSync(f).isFile()) return f;
  }
  return null;
}
