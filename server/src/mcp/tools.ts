// Safe-mode MCP tool definitions and handlers for Life Agile. See openwiki/mcp.md.
import type { CalendarItem, RecurringRule, Task, User } from "../../../shared/types.ts";
import { today } from "../domain/time.ts";

export type InternalCall = (method: string, path: string, payload?: unknown, groupId?: number) => Promise<unknown>;

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpTool extends McpToolDef {
  run: (args: Record<string, unknown>, ctx: { user: User; call: InternalCall }) => Promise<unknown>;
}

function reqInt(args: Record<string, unknown>, key: string): number {
  const n = args[key];
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) throw new ToolError(`${key} must be a positive integer`);
  return n;
}

function optInt(args: Record<string, unknown>, key: string): number | undefined {
  if (args[key] === undefined || args[key] === null) return undefined;
  const n = args[key];
  if (typeof n !== "number" || !Number.isInteger(n)) throw new ToolError(`${key} must be an integer`);
  return n;
}

function optGroupId(args: Record<string, unknown>): number | undefined {
  if (args.groupId === undefined || args.groupId === null) return undefined;
  return reqInt(args, "groupId");
}

function reqStr(args: Record<string, unknown>, key: string): string {
  const s = args[key];
  if (typeof s !== "string" || !s.trim()) throw new ToolError(`${key} is required`);
  return s.trim();
}

function pick(args: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (k in args && args[k] !== undefined) out[k] = args[k];
  return out;
}

function qs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : "";
}

/** Resolves target user filter: null when allUsers=true, explicit userId/assigneeId if given, else current user. */
function targetUser(args: Record<string, unknown>, currentUserId: number, key = "userId"): number | null {
  if (args.allUsers === true) return null;
  if (typeof args[key] === "number" && Number.isInteger(args[key]) && (args[key] as number) > 0) return args[key] as number;
  return currentUserId;
}

function filterCalendarItems(items: CalendarItem[], tasksById: Map<number, Task>, uid: number | null): CalendarItem[] {
  if (uid === null) return items;
  return items.filter((item) => {
    if (item.type === "part") {
      const task = tasksById.get(item.taskId);
      return task ? task.assigneeIds.includes(uid) : false;
    }
    if (item.type === "event") return item.event.attendeeIds.includes(uid);
    return item.log.userId === uid;
  });
}

const SP_SCHEMA = {
  type: ["number", "null"],
  enum: [0, 0.5, 1, 2, 3, 4, 5, null],
  description: "Story points (0, 0.5, 1, 2, 3, 4, 5, or null).",
};

const GROUP_ID_SCHEMA = {
  type: "integer",
  description: "Optional workspace (group) ID (see list_workspaces; defaults to your active workspace).",
};

export const MCP_TOOLS: McpTool[] = [
  // --- Workspaces, Overview & Today (3) ---
  {
    name: "list_workspaces",
    description: "List all workspaces (groups) the authenticated user belongs to, including activeGroupId and sync settings.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run(_args, { call }) {
      return call("GET", "/groups");
    },
  },
  {
    name: "get_overview",
    description:
      "Get workspace overview: current user, workspaces, users, categories, epics, habits, birthdays, ordinary presets, active/planned sprints, today's date, and timezone.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { call }) {
      const gid = optGroupId(args);
      const b = (await call("GET", "/bootstrap", undefined, gid)) as Record<string, unknown>;
      return {
        me: b.me,
        activeGroupId: b.activeGroupId,
        groups: b.groups,
        users: b.users,
        today: b.today,
        timeZone: b.timeZone,
        activeSprint: b.activeSprint,
        activeSprintIds: b.activeSprintIds,
        plannedSprint: b.plannedSprint,
        categories: b.categories,
        epics: b.epics,
        habits: b.habits,
        birthdays: b.birthdays,
        ordinaryPresets: b.ordinaryPresets,
        recurringRuleCount: Array.isArray(b.recurringRules) ? b.recurringRules.length : 0,
        openTaskCount: Array.isArray(b.tasks) ? b.tasks.length : 0,
      };
    },
  },
  {
    name: "get_today",
    description:
      "Get today's calendar items (task parts, events, habit logs), availability, and active sprint open tasks. Defaults to the authenticated user. Pass userId for another user (see get_overview for user IDs) or allUsers: true for everyone.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Optional YYYY-MM-DD date (defaults to today in app timezone)." },
        userId: { type: "integer", description: "Optional user ID (defaults to the authenticated user)." },
        allUsers: { type: "boolean", description: "Set true to include all users (default: false)." },
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { user, call }) {
      const d = typeof args.date === "string" && args.date ? args.date : today();
      const uid = targetUser(args, user.id, "userId");
      const gid = optGroupId(args);
      const [rawItems, rawAvailability, calTasks, b] = await Promise.all([
        call("GET", `/items${qs({ from: d, to: d })}`, undefined, gid) as Promise<CalendarItem[]>,
        call("GET", `/availability${qs({ from: d, to: d })}`, undefined, gid) as Promise<{ userId: number }[]>,
        call("GET", `/calendar${qs({ from: d, to: d })}`, undefined, gid) as Promise<Task[]>,
        call("GET", "/bootstrap", undefined, gid) as Promise<{
          activeGroupId: number;
          activeSprint: { id: number } | null;
          activeSprintIds?: number[];
          tasks: Task[];
        }>,
      ]);
      const tasksById = new Map<number, Task>();
      for (const t of b.tasks) tasksById.set(t.id, t);
      for (const t of calTasks) tasksById.set(t.id, t);

      const items = filterCalendarItems(rawItems, tasksById, uid);
      const availability = uid === null ? rawAvailability : rawAvailability.filter((a) => a.userId === uid);
      const activeIds = new Set<number>(
        Array.isArray(b.activeSprintIds) && b.activeSprintIds.length > 0
          ? b.activeSprintIds
          : b.activeSprint
            ? [b.activeSprint.id]
            : [],
      );
      const activeTasks =
        activeIds.size > 0
          ? b.tasks.filter(
              (t) =>
                t.sprintId != null &&
                activeIds.has(t.sprintId) &&
                !t.cancelledAt &&
                t.status !== "done" &&
                (uid === null || t.assigneeIds.includes(uid)),
            )
          : [];
      return {
        date: d,
        activeGroupId: b.activeGroupId,
        filteredUserId: uid,
        activeSprint: b.activeSprint,
        activeSprintIds: [...activeIds],
        items,
        availability,
        openSprintTasks: activeTasks,
      };
    },
  },

  // --- Tasks & Backlog (12) ---
  {
    name: "list_tasks",
    description:
      "List and filter tasks from the active sprint, planned sprint, backlog, or a specific sprint. Defaults to the authenticated user's tasks. Pass assigneeId for another user or allUsers: true for everyone.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["active", "planned", "backlog", "all"],
          description: "Which tasks to fetch (default: active).",
        },
        sprintId: { type: "integer", description: "Fetch tasks for a specific sprint ID (overrides scope)." },
        assigneeId: { type: "integer", description: "Filter by assignee user ID (defaults to the authenticated user)." },
        allUsers: { type: "boolean", description: "Set true to include tasks for all users (default: false)." },
        status: { type: "string", enum: ["todo", "in_progress", "done"], description: "Filter by status." },
        epicId: { type: "integer", description: "Filter by epic ID." },
        categoryId: { type: "integer", description: "Filter by category ID." },
        query: { type: "string", description: "Case-insensitive text search in title and description." },
        includeCancelled: { type: "boolean", description: "Include cancelled tasks (default: false)." },
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { user, call }) {
      const gid = optGroupId(args);
      let tasks: Task[];
      if (typeof args.sprintId === "number") {
        tasks = (await call("GET", `/sprints/${reqInt(args, "sprintId")}/tasks`, undefined, gid)) as Task[];
      } else {
        const scope = typeof args.scope === "string" ? args.scope : "active";
        if (scope === "backlog") {
          tasks = (await call("GET", "/tasks?backlog=1", undefined, gid)) as Task[];
        } else {
          const b = (await call("GET", "/bootstrap", undefined, gid)) as {
            activeSprint: { id: number } | null;
            activeSprintIds?: number[];
            plannedSprint: { id: number } | null;
            tasks: Task[];
          };
          if (scope === "all") {
            tasks = b.tasks;
          } else if (scope === "planned") {
            tasks = b.plannedSprint ? b.tasks.filter((t) => t.sprintId === b.plannedSprint!.id) : [];
          } else {
            const activeIds = new Set<number>(
              Array.isArray(b.activeSprintIds) && b.activeSprintIds.length > 0
                ? b.activeSprintIds
                : b.activeSprint
                  ? [b.activeSprint.id]
                  : [],
            );
            tasks = activeIds.size > 0 ? b.tasks.filter((t) => t.sprintId != null && activeIds.has(t.sprintId)) : [];
          }
        }
      }
      const uid = targetUser(args, user.id, "assigneeId");
      if (!args.includeCancelled) tasks = tasks.filter((t) => !t.cancelledAt);
      if (uid !== null) tasks = tasks.filter((t) => t.assigneeIds.includes(uid));
      if (typeof args.status === "string") tasks = tasks.filter((t) => t.status === args.status);
      if (typeof args.epicId === "number") tasks = tasks.filter((t) => t.epicId === args.epicId);
      if (typeof args.categoryId === "number") tasks = tasks.filter((t) => t.categoryId === args.categoryId);
      if (typeof args.query === "string" && args.query.trim()) {
        const q = args.query.trim().toLowerCase();
        tasks = tasks.filter((t) => t.title.toLowerCase().includes(q) || t.description.toLowerCase().includes(q));
      }
      return tasks;
    },
  },
  {
    name: "get_task",
    description: "Get full task details including checklist, comments, calendar blocks, and optional change history.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "integer", description: "Task ID." },
        includeHistory: { type: "boolean", description: "Include task change history (default: false)." },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "taskId");
      const detail = (await call("GET", `/tasks/${id}`)) as Record<string, unknown>;
      if (!args.includeHistory) return detail;
      const history = await call("GET", `/tasks/${id}/history`);
      return { ...detail, history };
    },
  },
  {
    name: "create_task",
    description: "Create a new task in a sprint or the backlog (sprintId null = backlog). Assignees default to the current user.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Task title (max 200 chars)." },
        description: { type: "string", description: "Optional task description." },
        assigneeIds: { type: "array", items: { type: "integer" }, description: "Assignee user IDs (default: [current user])." },
        sprintId: { type: ["integer", "null"], description: "Sprint ID, or null for backlog." },
        weekStart: { type: ["string", "null"], description: "Optional week date YYYY-MM-DD (normalized to Monday); creates future week if missing." },
        categoryId: { type: ["integer", "null"], description: "Category ID." },
        epicId: { type: ["integer", "null"], description: "Epic ID." },
        sp: SP_SCHEMA,
        priority: { type: "integer", minimum: 0, maximum: 3, description: "0=none, 1=low, 2=high, 3=urgent." },
        dueDate: { type: ["string", "null"], description: "Due date YYYY-MM-DD." },
        date: { type: ["string", "null"], description: "Calendar start date YYYY-MM-DD." },
        endDate: { type: ["string", "null"], description: "Optional multi-day end date YYYY-MM-DD." },
        startTime: { type: ["string", "null"], description: "Start time HH:MM (requires date)." },
        endTime: { type: ["string", "null"], description: "End time HH:MM (requires startTime)." },
        unplanned: { type: "boolean", description: "Mark as unplanned task in active sprint." },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["title"],
      additionalProperties: false,
    },
    async run(args, { user, call }) {
      const gid = optGroupId(args);
      const payload = pick(args, [
        "title",
        "description",
        "assigneeIds",
        "sprintId",
        "weekStart",
        "categoryId",
        "epicId",
        "sp",
        "priority",
        "dueDate",
        "date",
        "endDate",
        "startTime",
        "endTime",
        "unplanned",
        "groupId",
      ]);
      if (!payload.assigneeIds) payload.assigneeIds = [user.id];
      return call("POST", "/tasks", payload, gid);
    },
  },
  {
    name: "update_task",
    description:
      "Update a task (status, fields, assignees, move between workspaces with groupId, move between sprint and backlog, or cancel with cancelled: true).",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "integer", description: "Task ID." },
        title: { type: "string" },
        description: { type: "string" },
        status: { type: "string", enum: ["todo", "in_progress", "done"] },
        sp: SP_SCHEMA,
        priority: { type: "integer", minimum: 0, maximum: 3 },
        categoryId: { type: ["integer", "null"] },
        epicId: { type: ["integer", "null"] },
        sprintId: { type: ["integer", "null"], description: "Sprint ID or null to move to backlog." },
        weekStart: { type: ["string", "null"], description: "Optional week date YYYY-MM-DD (normalized to Monday); creates future week if missing." },
        dueDate: { type: ["string", "null"] },
        assigneeIds: { type: "array", items: { type: "integer" } },
        progressManual: { type: ["integer", "null"], minimum: 0, maximum: 100 },
        unplanned: { type: "boolean" },
        cancelled: { type: "boolean", description: "Set true to cancel the task, false to restore it." },
        groupId: { type: "integer", description: "Move the task to another workspace (group) ID." },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "taskId");
      const payload = pick(args, [
        "title",
        "description",
        "status",
        "sp",
        "priority",
        "categoryId",
        "epicId",
        "sprintId",
        "weekStart",
        "dueDate",
        "assigneeIds",
        "progressManual",
        "unplanned",
        "cancelled",
        "groupId",
      ]);
      return call("PATCH", `/tasks/${id}`, payload);
    },
  },
  {
    name: "suggest_task_metadata",
    description: "Suggest categoryId, newCategory, sp, and epicId for a task title and description.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Task title." },
        description: { type: "string", description: "Optional task description." },
        taskId: { type: "integer", description: "Optional existing task ID to exclude from similarity search." },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["title"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const gid = optGroupId(args);
      return call("POST", "/suggest", pick(args, ["title", "description", "taskId"]), gid);
    },
  },
  {
    name: "add_task_block",
    description: "Schedule a calendar time block (part) for a task.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "integer" },
        date: { type: "string", description: "YYYY-MM-DD." },
        endDate: { type: ["string", "null"], description: "Optional inclusive end date YYYY-MM-DD." },
        startTime: { type: ["string", "null"], description: "HH:MM." },
        endTime: { type: ["string", "null"], description: "HH:MM." },
      },
      required: ["taskId", "date"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "taskId");
      return call("POST", `/tasks/${id}/blocks`, pick(args, ["date", "endDate", "startTime", "endTime"]));
    },
  },
  {
    name: "update_task_block",
    description: "Reschedule a task calendar block or mark its status (planned, done, missed).",
    inputSchema: {
      type: "object",
      properties: {
        blockId: { type: "integer" },
        date: { type: "string", description: "YYYY-MM-DD." },
        endDate: { type: ["string", "null"], description: "YYYY-MM-DD or null." },
        startTime: { type: ["string", "null"], description: "HH:MM or null." },
        endTime: { type: ["string", "null"], description: "HH:MM or null." },
        status: { type: "string", enum: ["planned", "done", "missed"] },
      },
      required: ["blockId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "blockId");
      return call("PATCH", `/blocks/${id}`, pick(args, ["date", "endDate", "startTime", "endTime", "status"]));
    },
  },
  {
    name: "add_checklist_item",
    description: "Add a checklist item to a task.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "integer" },
        text: { type: "string" },
      },
      required: ["taskId", "text"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "taskId");
      return call("POST", `/tasks/${id}/checklist`, { text: reqStr(args, "text") });
    },
  },
  {
    name: "update_checklist_item",
    description: "Update a checklist item text or toggle its done state.",
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "integer" },
        text: { type: "string" },
        done: { type: "boolean" },
      },
      required: ["itemId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "itemId");
      return call("PATCH", `/checklist/${id}`, pick(args, ["text", "done"]));
    },
  },
  {
    name: "add_task_comment",
    description: "Add a comment to a task.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "integer" },
        body: { type: "string" },
      },
      required: ["taskId", "body"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "taskId");
      return call("POST", `/tasks/${id}/comments`, { body: reqStr(args, "body") });
    },
  },
  {
    name: "list_comments",
    description: "List comments on a task in chronological order (oldest first), paginated, with author name and edit info.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "integer", description: "Task ID." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max comments to return (default: 50, max: 200)." },
        offset: { type: "integer", minimum: 0, description: "Number of comments to skip (default: 0)." },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "taskId");
      const limit = optInt(args, "limit");
      const offset = optInt(args, "offset");
      return call("GET", `/tasks/${id}/comments${qs({ limit, offset })}`);
    },
  },
  {
    name: "update_task_comment",
    description: "Edit one of your own comments on a task.",
    inputSchema: {
      type: "object",
      properties: {
        commentId: { type: "integer", description: "Comment ID." },
        body: { type: "string", description: "Updated comment text." },
      },
      required: ["commentId", "body"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "commentId");
      return call("PATCH", `/comments/${id}`, { body: reqStr(args, "body") });
    },
  },

  // --- Calendar, Availability, Birthdays & Ordinary Presets (8) ---
  {
    name: "list_calendar_items",
    description:
      "List calendar items (task parts, events, habit logs) and availability in a date range (max 62 days). Defaults to the authenticated user. Pass userId for another user or allUsers: true for everyone.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date YYYY-MM-DD." },
        to: { type: "string", description: "End date YYYY-MM-DD." },
        userId: { type: "integer", description: "Optional user ID (defaults to the authenticated user)." },
        allUsers: { type: "boolean", description: "Set true to include all users (default: false)." },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
    async run(args, { user, call }) {
      const uid = targetUser(args, user.id, "userId");
      const gid = optGroupId(args);
      const q = qs({ from: reqStr(args, "from"), to: reqStr(args, "to") });
      const [rawItems, rawAvailability, calTasks] = await Promise.all([
        call("GET", `/items${q}`, undefined, gid) as Promise<CalendarItem[]>,
        call("GET", `/availability${q}`, undefined, gid) as Promise<{ userId: number }[]>,
        call("GET", `/calendar${q}`, undefined, gid) as Promise<Task[]>,
      ]);
      const tasksById = new Map<number, Task>(calTasks.map((t) => [t.id, t]));
      return {
        filteredUserId: uid,
        items: filterCalendarItems(rawItems, tasksById, uid),
        availability: uid === null ? rawAvailability : rawAvailability.filter((a) => a.userId === uid),
      };
    },
  },
  {
    name: "create_calendar_event",
    description: "Create a one-off, ordinary (routine), or repeating calendar event.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        date: { type: "string", description: "Start date YYYY-MM-DD." },
        endDate: { type: ["string", "null"], description: "Inclusive end date YYYY-MM-DD (one-off only)." },
        startTime: { type: ["string", "null"], description: "HH:MM." },
        endTime: { type: ["string", "null"], description: "HH:MM." },
        kind: { type: "string", enum: ["meet", "guest", "out", "busy", "other"], description: "Default: other." },
        ordinary: { type: "boolean", description: "Set true for an ordinary daily activity (no SP)." },
        status: { type: "string", enum: ["planned", "done", "missed"], description: "Optional initial status." },
        note: { type: "string" },
        attendeeIds: { type: "array", items: { type: "integer" }, description: "Default: [current user]." },
        sp: SP_SCHEMA,
        groupId: GROUP_ID_SCHEMA,
        repeat: {
          type: "object",
          properties: {
            freq: { type: "string", enum: ["daily", "weekdays", "weekly"] },
            weekdaysMask: { type: "integer", minimum: 0, maximum: 127 },
          },
          required: ["freq"],
          additionalProperties: false,
        },
      },
      required: ["title", "date"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const gid = optGroupId(args);
      return call(
        "POST",
        "/calendar-events",
        pick(args, [
          "title",
          "date",
          "endDate",
          "startTime",
          "endTime",
          "kind",
          "ordinary",
          "status",
          "note",
          "attendeeIds",
          "sp",
          "groupId",
          "repeat",
        ]),
        gid,
      );
    },
  },
  {
    name: "update_calendar_event",
    description: "Update a calendar event or mark its status (planned, done, missed).",
    inputSchema: {
      type: "object",
      properties: {
        eventId: { type: "integer" },
        title: { type: "string" },
        note: { type: "string" },
        kind: { type: "string", enum: ["meet", "guest", "out", "busy", "other"] },
        date: { type: "string" },
        endDate: { type: ["string", "null"] },
        startTime: { type: ["string", "null"] },
        endTime: { type: ["string", "null"] },
        attendeeIds: { type: "array", items: { type: "integer" } },
        status: { type: "string", enum: ["planned", "done", "missed"] },
        sp: SP_SCHEMA,
      },
      required: ["eventId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "eventId");
      return call(
        "PATCH",
        `/calendar-events/${id}`,
        pick(args, ["title", "note", "kind", "date", "endDate", "startTime", "endTime", "attendeeIds", "status", "sp"]),
      );
    },
  },
  {
    name: "set_availability",
    description: "Set or clear a user's availability for a date (off, half, or null to clear).",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "YYYY-MM-DD." },
        kind: { type: ["string", "null"], enum: ["off", "half", null] },
        note: { type: "string" },
        userId: { type: "integer", description: "Optional user ID (default: current user)." },
      },
      required: ["date", "kind"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("PUT", "/availability", pick(args, ["date", "kind", "note", "userId"]));
    },
  },
  {
    name: "list_ordinary_presets",
    description: "List ordinary daily activity presets visible in the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("GET", "/ordinary-presets", undefined, optGroupId(args));
    },
  },
  {
    name: "list_birthdays",
    description: "List birthdays visible in the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("GET", "/birthdays", undefined, optGroupId(args));
    },
  },
  {
    name: "create_birthday",
    description: "Add a birthday entry to the workspace calendar.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Person name (max 80 chars)." },
        month: { type: "integer", minimum: 1, maximum: 12 },
        day: { type: "integer", minimum: 1, maximum: 31 },
        year: { type: ["integer", "null"], minimum: 1900, maximum: 2100 },
        note: { type: "string", description: "Optional note (max 200 chars)." },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["name", "month", "day"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("POST", "/birthdays", pick(args, ["name", "month", "day", "year", "note"]), optGroupId(args));
    },
  },
  {
    name: "update_birthday",
    description: "Update an existing birthday entry.",
    inputSchema: {
      type: "object",
      properties: {
        birthdayId: { type: "integer" },
        name: { type: "string" },
        month: { type: "integer", minimum: 1, maximum: 12 },
        day: { type: "integer", minimum: 1, maximum: 31 },
        year: { type: ["integer", "null"], minimum: 1900, maximum: 2100 },
        note: { type: "string" },
      },
      required: ["birthdayId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "birthdayId");
      return call("PATCH", `/birthdays/${id}`, pick(args, ["name", "month", "day", "year", "note"]));
    },
  },

  // --- Habits (7) ---
  {
    name: "list_habits",
    description: "List good and bad habits visible in the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        includeArchived: { type: "boolean", description: "Include archived habits (default: false)." },
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { call }) {
      const list = (await call("GET", "/habits", undefined, optGroupId(args))) as { archivedAt: string | null }[];
      return args.includeArchived ? list : list.filter((h) => !h.archivedAt);
    },
  },
  {
    name: "create_habit",
    description: "Create a good or bad habit in a workspace.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Habit name (max 60 chars)." },
        kind: { type: "string", enum: ["good", "bad"], description: "Habit kind (default: bad)." },
        color: { type: "string", description: "Hex color." },
        counter: { type: "boolean", description: "Enable counter-based quantity logging." },
        targetPeriod: { type: "string", enum: ["day", "week", "month"], description: "Target period." },
        targetCount: { type: ["integer", "null"], minimum: 0, description: "Target count or limit." },
        targetUnit: { type: "string", enum: ["count", "minutes"], description: "Target unit." },
        memberIds: { type: "array", items: { type: "integer" }, description: "Member user IDs (default: [current user])." },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["name"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const gid = optGroupId(args);
      return call(
        "POST",
        "/habits",
        pick(args, ["name", "kind", "color", "counter", "targetPeriod", "targetCount", "targetUnit", "memberIds", "groupId"]),
        gid,
      );
    },
  },
  {
    name: "update_habit",
    description: "Update a habit's name, kind, color, counter mode, default SP, or archive state.",
    inputSchema: {
      type: "object",
      properties: {
        habitId: { type: "integer" },
        name: { type: "string" },
        kind: { type: "string", enum: ["good", "bad"] },
        color: { type: "string" },
        archived: { type: "boolean" },
        sp: SP_SCHEMA,
        counter: { type: "boolean" },
      },
      required: ["habitId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "habitId");
      return call("PATCH", `/habits/${id}`, pick(args, ["name", "kind", "color", "archived", "sp", "counter"]));
    },
  },
  {
    name: "set_habit_member",
    description: "Join a habit or update a member's personal target (period, count, unit).",
    inputSchema: {
      type: "object",
      properties: {
        habitId: { type: "integer" },
        userId: { type: "integer", description: "Optional user ID (default: current user)." },
        targetPeriod: { type: "string", enum: ["day", "week", "month"] },
        targetCount: { type: ["integer", "null"], minimum: 0 },
        targetUnit: { type: "string", enum: ["count", "minutes"] },
      },
      required: ["habitId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "habitId");
      return call("PUT", `/habits/${id}/member`, pick(args, ["userId", "targetPeriod", "targetCount", "targetUnit"]));
    },
  },
  {
    name: "get_habit_stats",
    description:
      "Get habit streaks and statistics. Defaults to the authenticated user. Pass userId for another user or allUsers: true for the whole group.",
    inputSchema: {
      type: "object",
      properties: {
        userId: { type: "integer", description: "Optional user ID filter (defaults to the authenticated user)." },
        allUsers: { type: "boolean", description: "Set true to include all users (default: false)." },
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { user, call }) {
      const uid = targetUser(args, user.id, "userId");
      const q = uid !== null ? qs({ userId: uid }) : "";
      return call("GET", `/habit-stats${q}`, undefined, optGroupId(args));
    },
  },
  {
    name: "log_habit",
    description: "Log an occurrence of a good or bad habit on a date.",
    inputSchema: {
      type: "object",
      properties: {
        habitId: { type: "integer" },
        date: { type: "string", description: "YYYY-MM-DD (default: today)." },
        userId: { type: "integer", description: "Optional user ID (default: current user)." },
        startTime: { type: ["string", "null"] },
        endTime: { type: ["string", "null"] },
        note: { type: "string" },
        status: { type: "string", enum: ["planned", "done", "missed"], description: "Default: done. Bad habits only allow done." },
        sp: SP_SCHEMA,
        quantity: { type: "integer", minimum: 1, description: "Quantity for counter-based habits (default: 1)." },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["habitId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const payload = pick(args, ["habitId", "date", "userId", "startTime", "endTime", "note", "status", "sp", "quantity"]);
      if (!payload.date) payload.date = today();
      return call("POST", "/habit-logs", payload, optGroupId(args));
    },
  },
  {
    name: "update_habit_log",
    description: "Update an existing habit log entry.",
    inputSchema: {
      type: "object",
      properties: {
        logId: { type: "integer" },
        date: { type: "string" },
        userId: { type: "integer" },
        startTime: { type: ["string", "null"] },
        endTime: { type: ["string", "null"] },
        note: { type: "string" },
        status: { type: "string", enum: ["planned", "done", "missed"] },
        sp: SP_SCHEMA,
        quantity: { type: "integer", minimum: 1 },
      },
      required: ["logId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "logId");
      return call("PATCH", `/habit-logs/${id}`, pick(args, ["date", "userId", "startTime", "endTime", "note", "status", "sp", "quantity"]));
    },
  },

  // --- Sprints, Epics, Retro & Metrics (9) ---
  {
    name: "list_weeks",
    description: "List the workspace's current week and all existing future weeks, ordered by startDate.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("GET", "/weeks", undefined, optGroupId(args));
    },
  },
  {
    name: "list_sprints",
    description: "List all sprints in a workspace with member targets and SP statistics.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("GET", "/sprints", undefined, optGroupId(args));
    },
  },
  {
    name: "get_sprint_report",
    description:
      "Get a detailed report for a sprint: stats, burndown, open tasks, missed items, and habits. Defaults to the authenticated user. Pass userId for another user or allUsers: true for everyone.",
    inputSchema: {
      type: "object",
      properties: {
        sprintId: { type: "integer" },
        userId: { type: "integer", description: "Optional user ID filter (defaults to the authenticated user)." },
        allUsers: { type: "boolean", description: "Set true to include all users (default: false)." },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["sprintId"],
      additionalProperties: false,
    },
    async run(args, { user, call }) {
      const id = reqInt(args, "sprintId");
      const uid = targetUser(args, user.id, "userId");
      const q = uid !== null ? qs({ userId: uid }) : "";
      return call("GET", `/sprints/${id}/report${q}`, undefined, optGroupId(args));
    },
  },
  {
    name: "get_metrics",
    description:
      "Get dashboard metrics (velocity, hit rate, category breakdown, habits). Defaults to the authenticated user. Pass userId for another user or allUsers: true for everyone.",
    inputSchema: {
      type: "object",
      properties: {
        userId: { type: "integer", description: "Optional user ID filter (defaults to the authenticated user)." },
        allUsers: { type: "boolean", description: "Set true to include all users (default: false)." },
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { user, call }) {
      const uid = targetUser(args, user.id, "userId");
      const q = uid !== null ? qs({ userId: uid }) : "";
      return call("GET", `/metrics${q}`, undefined, optGroupId(args));
    },
  },
  {
    name: "list_retro_items",
    description: "List retrospective items for a sprint.",
    inputSchema: {
      type: "object",
      properties: {
        sprintId: { type: "integer" },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["sprintId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("GET", `/retro/${reqInt(args, "sprintId")}`, undefined, optGroupId(args));
    },
  },
  {
    name: "add_retro_item",
    description: "Add a retrospective note (good, bad, or try) to a sprint.",
    inputSchema: {
      type: "object",
      properties: {
        sprintId: { type: "integer" },
        kind: { type: "string", enum: ["good", "bad", "try"] },
        text: { type: "string" },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["sprintId", "kind", "text"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("POST", `/retro/${reqInt(args, "sprintId")}`, pick(args, ["kind", "text"]), optGroupId(args));
    },
  },
  {
    name: "list_epics",
    description: "List all epics in a workspace with task and story point progress.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("GET", "/epics", undefined, optGroupId(args));
    },
  },
  {
    name: "create_epic",
    description: "Create a new epic in a workspace.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        color: { type: "string", description: "Hex color like #6366f1." },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["title"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const gid = optGroupId(args);
      return call("POST", "/epics", pick(args, ["title", "description", "color", "groupId"]), gid);
    },
  },
  {
    name: "update_epic",
    description: "Update an epic's title, description, color, or status (open/done).",
    inputSchema: {
      type: "object",
      properties: {
        epicId: { type: "integer" },
        title: { type: "string" },
        description: { type: "string" },
        color: { type: "string" },
        status: { type: "string", enum: ["open", "done"] },
      },
      required: ["epicId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("PATCH", `/epics/${reqInt(args, "epicId")}`, pick(args, ["title", "description", "color", "status"]));
    },
  },

  // --- Vision Board (3) ---
  {
    name: "list_vision_items",
    description: "List vision board items (notes, images, epic cards) in a workspace.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("GET", "/vision", undefined, optGroupId(args));
    },
  },
  {
    name: "create_vision_item",
    description: "Add a note or epic card to a workspace vision board.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["note", "epic"], description: "Item kind: note or epic." },
        title: { type: "string", description: "Card title (max 200 chars)." },
        body: { type: "string", description: "Note body text (max 10000 chars)." },
        color: { type: "string", description: "Optional color token or hex." },
        epicId: { type: "integer", description: "Epic ID (required when kind is epic)." },
        x: { type: "number", description: "Canvas X coordinate (default: 0)." },
        y: { type: "number", description: "Canvas Y coordinate (default: 0)." },
        w: { type: "number", description: "Card width (140-1600)." },
        h: { type: "number", description: "Card height (80-1600)." },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["kind"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call(
        "POST",
        "/vision/items",
        pick(args, ["kind", "title", "body", "color", "epicId", "x", "y", "w", "h"]),
        optGroupId(args),
      );
    },
  },
  {
    name: "update_vision_item",
    description: "Update a vision board item's text, color, epic link, or canvas geometry.",
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "integer" },
        title: { type: "string" },
        body: { type: "string" },
        color: { type: "string" },
        epicId: { type: ["integer", "null"] },
        x: { type: "number" },
        y: { type: "number" },
        w: { type: "number" },
        h: { type: "number" },
        zIndex: { type: "integer", minimum: 0 },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["itemId"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      const id = reqInt(args, "itemId");
      return call(
        "PATCH",
        `/vision/items/${id}`,
        pick(args, ["title", "body", "color", "epicId", "x", "y", "w", "h", "zIndex"]),
        optGroupId(args),
      );
    },
  },

  // --- Focus Sessions (3) ---
  {
    name: "get_focus_current",
    description: "Get the authenticated user's currently running focus session, or null if none is active.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run(_args, { call }) {
      return call("GET", "/focus/current");
    },
  },
  {
    name: "get_focus_stats",
    description: "Get focus session statistics for a user over a date range (default: last 28 days, max 180 days).",
    inputSchema: {
      type: "object",
      properties: {
        userId: { type: "integer", description: "Optional user ID (defaults to the authenticated user)." },
        from: { type: "string", description: "Optional start date YYYY-MM-DD." },
        to: { type: "string", description: "Optional end date YYYY-MM-DD." },
      },
      additionalProperties: false,
    },
    async run(args, { user, call }) {
      const uid = typeof args.userId === "number" && Number.isInteger(args.userId) && args.userId > 0 ? args.userId : user.id;
      const q = qs({
        userId: uid,
        from: typeof args.from === "string" ? args.from : undefined,
        to: typeof args.to === "string" ? args.to : undefined,
      });
      return call("GET", `/focus/stats${q}`);
    },
  },
  {
    name: "list_focus_range",
    description: "List the authenticated user's daily focus totals and sessions in a date range (max 62 days).",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date YYYY-MM-DD (default: today)." },
        to: { type: "string", description: "End date YYYY-MM-DD (default: from)." },
      },
      additionalProperties: false,
    },
    async run(args, { call }) {
      const q = qs({
        from: typeof args.from === "string" ? args.from : undefined,
        to: typeof args.to === "string" ? args.to : undefined,
      });
      return call("GET", `/focus/range${q}`);
    },
  },

  // --- Recurring Rules & Categories (4) ---
  {
    name: "list_recurring_rules",
    description:
      "List recurring task rules. Defaults to the authenticated user's rules. Pass assigneeId for another user or allUsers: true for everyone.",
    inputSchema: {
      type: "object",
      properties: {
        assigneeId: { type: "integer", description: "Optional assignee user ID (defaults to the authenticated user)." },
        allUsers: { type: "boolean", description: "Set true to include all users' rules (default: false)." },
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { user, call }) {
      const rules = (await call("GET", "/recurring", undefined, optGroupId(args))) as RecurringRule[];
      const uid = targetUser(args, user.id, "assigneeId");
      return uid === null ? rules : rules.filter((r) => r.assigneeIds.includes(uid));
    },
  },
  {
    name: "create_recurring_rule",
    description: "Create a new recurring task rule.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        categoryId: { type: ["integer", "null"] },
        freq: { type: "string", enum: ["daily", "weekdays", "weekly"] },
        weekdaysMask: { type: "integer", minimum: 0, maximum: 127, description: "Bit 0=Mon .. Bit 6=Sun (for weekly)." },
        timesPerWeek: { type: ["integer", "null"], minimum: 1, maximum: 7 },
        dayOfMonth: { type: ["integer", "null"], minimum: 1, maximum: 31 },
        startTime: { type: ["string", "null"] },
        endTime: { type: ["string", "null"] },
        defaultSp: SP_SCHEMA,
        assigneeIds: { type: "array", items: { type: "integer" }, description: "Default: [current user]." },
        active: { type: "boolean", description: "Default: true." },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["title", "freq"],
      additionalProperties: false,
    },
    async run(args, { user, call }) {
      const gid = optGroupId(args);
      const payload = pick(args, [
        "title",
        "description",
        "categoryId",
        "freq",
        "weekdaysMask",
        "timesPerWeek",
        "dayOfMonth",
        "startTime",
        "endTime",
        "defaultSp",
        "assigneeIds",
        "active",
        "groupId",
      ]);
      if (!payload.assigneeIds) payload.assigneeIds = [user.id];
      return call("POST", "/recurring", payload, gid);
    },
  },
  {
    name: "list_categories",
    description: "List all task categories in a workspace.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: GROUP_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("GET", "/categories", undefined, optGroupId(args));
    },
  },
  {
    name: "create_category",
    description: "Create a new task category in a workspace.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Category name (max 40 chars)." },
        color: { type: "string", description: "Hex color like #64748b." },
        groupId: GROUP_ID_SCHEMA,
      },
      required: ["name"],
      additionalProperties: false,
    },
    async run(args, { call }) {
      return call("POST", "/categories", pick(args, ["name", "color"]), optGroupId(args));
    },
  },
];

export const TOOL_BY_NAME = new Map<string, McpTool>(MCP_TOOLS.map((t) => [t.name, t]));
