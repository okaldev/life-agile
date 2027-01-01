// Client store: bootstrap data patched by SSE events. See openwiki/realtime.md.
import {
  DEFAULT_UI_FEATURES,
  type Activity,
  type BadHabit,
  type Birthday,
  type Bootstrap,
  type CalendarEvent,
  type Category,
  type Epic,
  type FocusLive,
  type GroupSummary,
  type HabitLog,
  type OrdinaryPreset,
  type Presence,
  type RecurringRule,
  type ServerEvent,
  type Sprint,
  type Task,
  type UiFeatures,
  type User,
  type WeekSummary,
} from "@shared/types.ts";
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, type ReactNode } from "react";
import { api, getStoredGroupId, setStoredGroupId } from "./api";
import { setAppTimeZone } from "./dates";
import { GENERIC_LOAD_ERROR } from "./strings";

export type ViewFilter = "all" | "shared" | number | `g:${number}`;

export interface State {
  ready: boolean;
  bootstrapError: string | null;
  me: User | null;
  users: User[];
  categories: Category[];
  epics: Epic[];
  habits: BadHabit[];
  ordinaryPresets: OrdinaryPreset[];
  birthdays: Birthday[];
  activeSprint: Sprint | null;
  plannedSprint: Sprint | null;
  activeSprintIds: number[];
  weeks: WeekSummary[];
  tasks: Record<number, Task>;
  rules: RecurringRule[];
  presence: Record<number, Presence>;
  focus: Record<number, FocusLive>;
  activity: Activity[];
  vapidPublicKey: string | null;
  today: string;
  sourceUrl: string;
  holidays: string | null;
  view: ViewFilter;
  connected: boolean;
  uiFeatures: UiFeatures;
  onboarded: boolean;
  isPremium: boolean;
  envAccess?: { allowedEmails: string[]; premiumEmails: string[] };
  groups: GroupSummary[];
  activeGroupId: number | null;
  /** Event counters per type. Page-level data (retro, availability) refetches when its counter changes. */
  versions: Partial<Record<ServerEvent["type"], number>>;
}

type Action =
  | { type: "hydrate"; data: Bootstrap }
  | { type: "bootstrapError"; error: string | null }
  | { type: "task"; task: Task }
  | { type: "taskDelete"; id: number }
  | { type: "categories"; list: Category[] }
  | { type: "epic"; epic: Epic }
  | { type: "epicDelete"; id: number }
  | { type: "habits"; list: BadHabit[] }
  | { type: "ordinaryPresets"; list: OrdinaryPreset[] }
  | { type: "birthdays"; list: Birthday[] }
  | { type: "users"; list: User[] }
  | { type: "rules"; list: RecurringRule[] }
  | { type: "presence"; p: Presence }
  | { type: "focus"; userId: number; live: FocusLive | null }
  | { type: "activity"; list: Activity[]; prepend?: boolean }
  | { type: "view"; view: ViewFilter }
  | { type: "connected"; value: boolean }
  | { type: "uiPrefs"; uiFeatures: UiFeatures; onboarded: boolean }
  | { type: "event"; event: ServerEvent };

const initial: State = {
  ready: false,
  bootstrapError: null,
  me: null,
  users: [],
  categories: [],
  epics: [],
  habits: [],
  ordinaryPresets: [],
  birthdays: [],
  activeSprint: null,
  plannedSprint: null,
  activeSprintIds: [],
  weeks: [],
  tasks: {},
  rules: [],
  presence: {},
  focus: {},
  activity: [],
  vapidPublicKey: null,
  today: "",
  sourceUrl: "",
  holidays: "TR",
  view: "all",
  connected: false,
  uiFeatures: DEFAULT_UI_FEATURES,
  onboarded: true,
  isPremium: false,
  groups: [],
  activeGroupId: null,
  versions: {},
};

function reducer(s: State, a: Action): State {
  switch (a.type) {
    case "hydrate": {
      const d = a.data;
      const groups = d.groups ?? [];
      const activeGroupId = d.activeGroupId ?? null;
      const activeGroup = groups.find((g) => g.id === activeGroupId);
      let view = s.view;
      if (activeGroup?.isPersonal) {
        if (view !== "all" && !(typeof view === "string" && view.startsWith("g:") && groups.some((g) => `g:${g.id}` === view))) {
          view = "all";
        }
      } else if (typeof view === "string" && view.startsWith("g:")) {
        view = "all";
      }
      return {
        ...s,
        ready: true,
        bootstrapError: null,
        me: d.me,
        users: d.users,
        categories: d.categories,
        epics: d.epics,
        habits: d.habits,
        ordinaryPresets: d.ordinaryPresets ?? [],
        birthdays: d.birthdays ?? [],
        activeSprint: d.activeSprint,
        plannedSprint: d.plannedSprint,
        activeSprintIds: d.activeSprintIds ?? (d.activeSprint ? [d.activeSprint.id] : []),
        weeks: d.weeks ?? [],
        tasks: Object.fromEntries(d.tasks.map((t) => [t.id, t])),
        rules: d.recurringRules,
        presence: Object.fromEntries(d.presence.map((p) => [p.userId, p])),
        focus: Object.fromEntries(d.focus.map((f) => [f.userId, f])),
        vapidPublicKey: d.vapidPublicKey,
        today: d.today,
        sourceUrl: d.sourceUrl,
        holidays: d.holidays,
        view,
        uiFeatures: d.uiFeatures ?? DEFAULT_UI_FEATURES,
        onboarded: d.onboarded ?? true,
        isPremium: !!d.isPremium,
        envAccess: d.envAccess,
        groups,
        activeGroupId,
      };
    }
    case "bootstrapError":
      return { ...s, bootstrapError: a.error };
    case "task":
      return { ...s, tasks: { ...s.tasks, [a.task.id]: a.task } };
    case "taskDelete": {
      const tasks = { ...s.tasks };
      delete tasks[a.id];
      return { ...s, tasks };
    }
    case "categories":
      return { ...s, categories: a.list };
    case "epic":
      return {
        ...s,
        epics: s.epics.some((e) => e.id === a.epic.id) ? s.epics.map((e) => (e.id === a.epic.id ? a.epic : e)) : [...s.epics, a.epic],
      };
    case "epicDelete":
      return { ...s, epics: s.epics.filter((e) => e.id !== a.id) };
    case "habits":
      return { ...s, habits: a.list };
    case "ordinaryPresets":
      return { ...s, ordinaryPresets: a.list };
    case "birthdays":
      return { ...s, birthdays: a.list };
    case "users":
      return { ...s, users: a.list, me: a.list.find((u) => u.id === s.me?.id) ?? s.me };
    case "rules":
      return { ...s, rules: a.list };
    case "presence":
      return { ...s, presence: { ...s.presence, [a.p.userId]: a.p } };
    case "focus": {
      const focus = { ...s.focus };
      if (a.live) focus[a.userId] = a.live;
      else delete focus[a.userId];
      return { ...s, focus };
    }
    case "activity":
      return { ...s, activity: a.prepend ? [...a.list, ...s.activity].slice(0, 100) : a.list };
    case "view":
      return { ...s, view: a.view };
    case "connected":
      return { ...s, connected: a.value };
    case "uiPrefs":
      return { ...s, uiFeatures: a.uiFeatures, onboarded: a.onboarded };
    case "event":
      return { ...s, versions: { ...s.versions, [a.event.type]: (s.versions[a.event.type] ?? 0) + 1 } };
  }
}

interface StoreApi {
  state: State;
  dispatch: (a: Action) => void;
  reload: () => Promise<void>;
  /** Applies a task locally before the server answers. */
  patchTask: (
    id: number,
    patch: Partial<Task> & { assigneeIds?: number[]; unplanned?: boolean; cancelled?: boolean; weekStart?: string | null },
  ) => Promise<Task | null>;
  createTask: (body: Partial<Task> & { title: string; assigneeIds: number[]; endDate?: string | null; weekStart?: string | null }) => Promise<Task>;
  deleteTask: (id: number) => Promise<void>;
  setView: (v: ViewFilter) => void;
  switchGroup: (groupId: number) => Promise<void>;
}

const Ctx = createContext<StoreApi | null>(null);

export function StoreProvider({ page, children }: { page: string; children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initial);
  const stateRef = useRef(state);
  stateRef.current = state;

  const reload = useCallback(async () => {
    try {
      const data = await api.get<Bootstrap>("/api/bootstrap");
      setAppTimeZone(data.timeZone);
      if (data.activeGroupId) setStoredGroupId(data.activeGroupId);
      dispatch({ type: "hydrate", data });
      void api.get<Activity[]>("/api/activity?limit=50").then((list) => dispatch({ type: "activity", list })).catch(() => {});
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : GENERIC_LOAD_ERROR;
      dispatch({ type: "bootstrapError", error: message });
      throw err;
    }
  }, []);

  const switchGroup = useCallback(
    async (groupId: number) => {
      await api.post(`/api/groups/${groupId}/switch`);
      setStoredGroupId(groupId);
      await reload();
    },
    [reload],
  );

  // Initial load, saved view filter, activity.
  useEffect(() => {
    try {
      const v = localStorage.getItem("la.view");
      if (v) {
        const parsed: ViewFilter = v === "all" || v === "shared" || v.startsWith("g:") ? (v as ViewFilter) : Number(v);
        dispatch({ type: "view", view: parsed });
      }
    } catch {}
    void reload().catch(() => {});
  }, [reload]);

  // SSE stream.
  useEffect(() => {
    let es: EventSource | null = null;
    let first = true;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const open = () => {
      const gid = getStoredGroupId();
      es = new EventSource(gid ? `/api/events?groupId=${gid}` : "/api/events");
      es.addEventListener("hello", () => {
        dispatch({ type: "connected", value: true });
        if (!first) void reload().catch(() => {});
        first = false;
        void api.quietPost("/api/presence", { page, taskId: null }).catch(() => {});
      });
      es.addEventListener("message", (m) => {
        const ev = JSON.parse((m as MessageEvent).data) as ServerEvent<any>;
        handleEvent(ev);
      });
      es.onerror = () => {
        dispatch({ type: "connected", value: false });
        es?.close();
        if (!closed) retry = setTimeout(open, 3000);
      };
    };
    const handleEvent = (ev: ServerEvent<any>) => {
      switch (ev.type) {
        case "task.upsert":
          // Also own echoes: part and mark routes change tasks without a local optimistic copy.
          dispatch({ type: "task", task: ev.data });
          break;
        case "task.delete":
          dispatch({ type: "taskDelete", id: ev.data.id });
          break;
        case "users.changed":
          if (Array.isArray(ev.data)) dispatch({ type: "users", list: ev.data });
          else void reload();
          break;
        case "epic.upsert":
          dispatch({ type: "epic", epic: ev.data });
          break;
        case "epic.delete":
          dispatch({ type: "epicDelete", id: ev.data.id });
          break;
        case "habit.changed":
          if (Array.isArray(ev.data)) dispatch({ type: "habits", list: ev.data });
          else void reload();
          break;
        case "ordinaryPresets.changed":
          if (Array.isArray(ev.data)) dispatch({ type: "ordinaryPresets", list: ev.data });
          else void reload();
          break;
        case "birthdays.changed":
          if (Array.isArray(ev.data)) dispatch({ type: "birthdays", list: ev.data });
          else void reload();
          break;
        case "category.changed":
          if (Array.isArray(ev.data)) dispatch({ type: "categories", list: ev.data });
          else void reload();
          break;
        case "recurring.changed":
          if (Array.isArray(ev.data)) dispatch({ type: "rules", list: ev.data });
          else void reload().catch(() => {});
          break;
        case "sprint.changed":
        case "planning.changed":
          void reload().catch(() => {});
          break;
        case "presence":
          dispatch({ type: "presence", p: ev.data });
          return;
        case "focus.changed":
          dispatch({ type: "focus", userId: ev.data.userId, live: ev.data.live });
          break;
        case "activity":
          dispatch({ type: "activity", list: [ev.data], prepend: true });
          return;
      }
      dispatch({ type: "event", event: ev });
    };
    open();
    const ping = setInterval(() => {
      void api.quietPost("/api/presence", { page }).catch(() => {});
    }, 60_000);
    return () => {
      closed = true;
      clearTimeout(retry);
      clearInterval(ping);
      es?.close();
    };
  }, [page, reload, state.activeGroupId]);

  const patchTask = useCallback(
    async (
      id: number,
      patch: Partial<Task> & { assigneeIds?: number[]; unplanned?: boolean; cancelled?: boolean; weekStart?: string | null },
    ) => {
      const prev = stateRef.current.tasks[id];
      const { weekStart: _weekStart, ...optimistic } = patch;
      if (prev) dispatch({ type: "task", task: { ...prev, ...optimistic } });
      try {
        const task = await api.patch<Task>(`/api/tasks/${id}`, patch);
        dispatch({ type: "task", task });
        return task;
      } catch {
        if (prev) dispatch({ type: "task", task: prev });
        return null;
      }
    },
    [],
  );

  const createTask = useCallback(
    async (body: Partial<Task> & { title: string; assigneeIds: number[]; endDate?: string | null; weekStart?: string | null }) => {
      const task = await api.post<Task>("/api/tasks", body);
      dispatch({ type: "task", task });
      return task;
    },
    [],
  );

  const deleteTask = useCallback(async (id: number) => {
    await api.del(`/api/tasks/${id}`);
    dispatch({ type: "taskDelete", id });
  }, []);

  const setView = useCallback((view: ViewFilter) => {
    try {
      localStorage.setItem("la.view", String(view));
    } catch {}
    dispatch({ type: "view", view });
  }, []);

  const value = useMemo(
    () => ({ state, dispatch, reload, patchTask, createTask, deleteTask, setView, switchGroup }),
    [state, reload, patchTask, createTask, deleteTask, setView, switchGroup],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useStore(): StoreApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("useStore outside StoreProvider");
  return v;
}

/** Tasks that match the person filter. */
/**
 * Work of the running week: tasks of the active sprint, plus tasks already carried into a scheduled
 * (planned early) sprint. They stay on the board and calendar until the new sprint starts.
 */
export function isActiveWork(task: Task, s: Pick<State, "activeSprint" | "plannedSprint" | "activeSprintIds">): boolean {
  if (task.sprintId !== null && s.activeSprintIds.includes(task.sprintId)) return true;
  if (!s.activeSprint) return false;
  if (task.sprintId === s.activeSprint.id) return true;
  return (
    !!s.plannedSprint?.scheduledAt &&
    task.sprintId === s.plannedSprint.id &&
    task.carriedFromSprintId === s.activeSprint.id &&
    !task.recurringRuleId
  );
}

export function matchesView(task: Task, view: ViewFilter): boolean {
  if (view === "all") return true;
  if (typeof view === "string") {
    if (view === "shared") return task.assigneeIds.length > 1;
    return task.groupId === Number(view.slice(2));
  }
  return task.assigneeIds.includes(view);
}

export function eventMatchesView(event: CalendarEvent, view: ViewFilter): boolean {
  if (view === "all") return true;
  if (typeof view === "string") {
    if (view === "shared") return event.attendeeIds.length > 1;
    return event.groupId === Number(view.slice(2));
  }
  return event.attendeeIds.includes(view);
}

export function habitMatchesView(habit: BadHabit, log: HabitLog, view: ViewFilter): boolean {
  if (view === "all") return true;
  if (typeof view === "string") {
    if (view === "shared") return false;
    return habit.groupId === Number(view.slice(2));
  }
  return log.userId === view;
}

export function useTasks(filter: (t: Task) => boolean, deps: unknown[] = []): Task[] {
  const { state } = useStore();
  return useMemo(
    () => Object.values(state.tasks).filter((t) => matchesView(t, state.view) && filter(t)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.tasks, state.view, ...deps],
  );
}

export function usePartner(): User | null {
  const { state } = useStore();
  return state.users.find((u) => u.id !== state.me?.id) ?? null;
}

/** Sends the focused task to the partner (presence). */
export function focusTask(page: string, taskId: number | null): void {
  void api.quietPost("/api/presence", { page, taskId }).catch(() => {});
}
