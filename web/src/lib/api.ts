// Small JSON API client. Every request carries the tab client id, so SSE echoes can be skipped.
import { toast } from "sonner";

export const CLIENT_ID = Math.random().toString(36).slice(2, 10);

const GROUP_KEY = "la.groupId";

export function getStoredGroupId(): number | null {
  try {
    const raw = localStorage.getItem(GROUP_KEY);
    const n = raw ? Number(raw) : NaN;
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function setStoredGroupId(id: number | null): void {
  try {
    if (id == null) localStorage.removeItem(GROUP_KEY);
    else localStorage.setItem(GROUP_KEY, String(id));
  } catch {}
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  quiet = false,
  retried = false,
  groupId?: number | null,
): Promise<T> {
  const explicit = groupId !== undefined;
  const gid = explicit ? groupId : getStoredGroupId();
  const res = await fetch(path, {
    method,
    headers: {
      "x-client-id": CLIENT_ID,
      ...(gid != null ? { "x-group-id": String(gid) } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  if (res.status === 401) {
    setStoredGroupId(null);
    window.location.href = "/giris";
    throw new ApiError(401, "unauthorized");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 403 && (data as { error?: string }).error === "forbidden group" && gid != null && !retried && !explicit) {
    setStoredGroupId(null);
    return request<T>(method, path, body, quiet, true);
  }
  if (!res.ok) {
    const err = new ApiError(res.status, (data as { error?: string }).error ?? res.statusText);
    if (!quiet) toast.error(`İşlem başarısız: ${err.message}`);
    throw err;
  }
  return data as T;
}

export const api = {
  get: <T>(path: string, groupId?: number | null) => request<T>("GET", path, undefined, false, false, groupId),
  post: <T>(path: string, body: unknown = {}) => request<T>("POST", path, body),
  patch: <T>(path: string, body: unknown) => request<T>("PATCH", path, body),
  put: <T>(path: string, body: unknown) => request<T>("PUT", path, body),
  del: <T>(path: string) => request<T>("DELETE", path),
  quietPost: <T>(path: string, body: unknown = {}) => request<T>("POST", path, body, true),
};
