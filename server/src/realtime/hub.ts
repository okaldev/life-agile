// In-memory SSE hub and presence, scoped per group (workspace). See openwiki/realtime.md.
import type { Presence, ServerEvent, ServerEventType } from "../../../shared/types.ts";

export interface Client {
  userId: number;
  groupId?: number;
  send: (event: string, data: string) => void;
}

const clients = new Set<Client>();
const presence = new Map<string, Presence & { groupId?: number }>();

const pKey = (userId: number, groupId?: number) => `${groupId ?? 0}:${userId}`;

export function addClient(c: Client): () => void {
  clients.add(c);
  touchPresence(c.userId, {}, c.groupId);
  return () => {
    clients.delete(c);
    if (!isOnline(c.userId, c.groupId)) {
      const p = presence.get(pKey(c.userId, c.groupId));
      if (p) {
        p.online = false;
        p.at = new Date().toISOString();
        broadcast("presence", p, c.userId, null, c.groupId);
      }
    }
  };
}

export function isOnline(userId: number, groupId?: number): boolean {
  for (const c of clients) {
    if (c.userId === userId && (groupId == null || c.groupId === groupId)) return true;
  }
  return false;
}

export function broadcast<T>(
  type: ServerEventType,
  data: T,
  by: number | null,
  clientId: string | null,
  groupId?: number | number[],
): void {
  const payload: ServerEvent<T> = { type, data, by, clientId };
  const text = JSON.stringify(payload);
  const allowed = groupId == null ? null : Array.isArray(groupId) ? new Set(groupId) : null;
  for (const c of clients) {
    if (groupId != null && c.groupId != null) {
      if (allowed) {
        if (!allowed.has(c.groupId)) continue;
      } else if (c.groupId !== groupId) {
        continue;
      }
    }
    try {
      c.send("message", text);
    } catch {
      clients.delete(c);
    }
  }
}

export function touchPresence(
  userId: number,
  update: { page?: string | null; taskId?: number | null; hover?: string | null },
  groupId?: number,
): Presence {
  const key = pKey(userId, groupId);
  const prev = presence.get(key);
  const p: Presence & { groupId?: number } = {
    userId,
    groupId,
    page: update.page !== undefined ? update.page : (prev?.page ?? null),
    taskId: update.taskId !== undefined ? update.taskId : (prev?.taskId ?? null),
    hover: update.hover !== undefined ? update.hover : update.page !== undefined && update.page !== prev?.page ? null : (prev?.hover ?? null),
    online: isOnline(userId, groupId),
    at: new Date().toISOString(),
  };
  presence.set(key, p);
  broadcast("presence", p, userId, null, groupId);
  return p;
}

export function listPresence(groupId?: number): Presence[] {
  return [...presence.values()]
    .filter((p) => groupId == null || p.groupId === groupId)
    .map(({ groupId: _g, ...p }) => ({ ...p, online: isOnline(p.userId, groupId) }));
}

export function clientCount(): number {
  return clients.size;
}
