// DTO types shared by the server and the web client.

export type TaskStatus = "todo" | "in_progress" | "done";
export type SprintStatus = "planned" | "active" | "closed";
export type PlanningStep = "retro" | "grooming" | "estimation" | "start";
export type RecurringFreq = "daily" | "weekdays" | "weekly";
export type RetroKind = "good" | "bad" | "try";
export type AvailabilityKind = "off" | "half";
export type MarkStatus = "planned" | "done" | "missed";
export type EventKind = "meet" | "guest" | "out" | "busy" | "other";
export type EpicStatus = "open" | "done";

/** One calendar part of a task. A task can have many parts. */
export interface TaskBlock {
  id: number;
  taskId: number;
  date: string;
  /** Multi-day part (inclusive last day, no times). Null for a one-day part. */
  endDate: string | null;
  startTime: string | null;
  endTime: string | null;
  status: MarkStatus;
}

export interface CalendarEvent {
  id: number;
  title: string;
  note: string;
  kind: EventKind;
  date: string;
  /** Multi-day event (inclusive last day, no times). Null for a one-day event. */
  endDate: string | null;
  startTime: string | null;
  endTime: string | null;
  status: MarkStatus;
  ruleId: number | null;
  attendeeIds: number[];
  /** Story points: counted for each attendee (an event takes time from the sprint). */
  sp: number | null;
  /** Ordinary daily activity ("Günlük iş"): always zero SP, excluded from busy hours and metrics. */
  ordinary: boolean;
  groupId?: number | null;
  updatedAt: string;
}

/**
 * One item of the calendar (schema v17: one calendar_items row plus its detail). GET /api/items returns these.
 * A part carries its task id; the task itself comes from the task list.
 */
export type CalendarItem =
  | { type: "part"; taskId: number; block: TaskBlock }
  | { type: "event"; event: CalendarEvent }
  | { type: "habit"; log: HabitLog };

export interface EventRule {
  id: number;
  title: string;
  note: string;
  kind: EventKind;
  freq: RecurringFreq;
  weekdaysMask: number;
  startTime: string | null;
  endTime: string | null;
  startDate: string;
  active: boolean;
  attendeeIds: number[];
  /** Default SP of each new occurrence. */
  sp: number | null;
  ordinary: boolean;
  groupId?: number | null;
}

/** Reusable preset name for ordinary daily activities ("Günlük iş"). */
export interface OrdinaryPreset {
  id: number;
  name: string;
  archived: boolean;
}

/** A person's birthday managed in Settings and shown on the calendar. */
export interface Birthday {
  id: number;
  name: string;
  month: number;
  day: number;
  year: number | null;
  note: string;
}

export type HabitKind = "bad" | "good";
export type HabitPeriod = "day" | "week" | "month";
export type HabitTargetUnit = "count" | "minutes";

/** Per-person membership and goal for a habit. */
export interface HabitMember {
  userId: number;
  targetPeriod: HabitPeriod;
  /** Good habit: minimum times or minutes per period. Bad habit: maximum allowed per period (0 = avoid). */
  targetCount: number;
  /** "count" (times per period) or "minutes" (logged duration per period). */
  targetUnit: HabitTargetUnit;
  /** Local date (YYYY-MM-DD) the user started tracking this habit. */
  joinedDate: string;
}

/**
 * A habit definition. "bad": something to do less (for example smoking). "good": something to do often (for example reading).
 * Each member tracks it independently with their own target. Archived habits keep their logs and stats.
 */
export interface BadHabit {
  id: number;
  name: string;
  color: string;
  kind: HabitKind;
  archived: boolean;
  /** Local date the habit was added (fallback start of the clean-day count). */
  createdDate: string;
  /** Default SP of a new log. */
  sp: number | null;
  /** True when each log tracks a quantity/counter (e.g. cigarettes smoked, glasses of water). */
  counter: boolean;
  /** People tracking this habit, each with their own target. */
  members: HabitMember[];
  /** Log counts per userId (all statuses), used to rank most-used habits. */
  logCounts?: Record<number, number>;
  groupId?: number | null;
}

/**
 * One habit log. "done": it happened (all bad habit logs, and good habits done). A good habit can also be planned
 * ("planned", like a task part) and then marked done or missed. Only done logs count in the stats.
 */
export interface HabitLog {
  id: number;
  habitId: number;
  /** Who did it (or will do it). */
  userId: number;
  date: string;
  endDate: string | null;
  startTime: string | null;
  endTime: string | null;
  note: string;
  /** Count/amount for counter habits (default 1). */
  quantity: number;
  status: MarkStatus;
  /** Story points, counted for the person who did it. */
  sp: number | null;
  updatedAt: string;
}

export interface HabitStats {
  habitId: number;
  name: string;
  color: string;
  kind: HabitKind;
  thisWeek: number;
  lastWeek: number;
  /** Logs of last week from Monday to the same weekday as today (a fair compare with this week). */
  lastWeekToDate: number;
  /** Logged minutes (logs with start and end time) this week and last week to the same weekday. */
  thisWeekMinutes: number;
  lastWeekToDateMinutes: number;
  last30: number;
  /** Last 8 weeks, oldest first; the last one is the current week. */
  weekly: { weekStart: string; count: number }[];
  /** Days since the last log (0 = logged today). Without logs: days since the habit was added, plus one. */
  cleanDays: number;
  /** Longest run of days without a log in the last 90 days (from the day the habit was added). */
  longestClean90: number;
  /** True when the habit has at least one log (up to today). */
  everLogged: boolean;
  /** Days with a log in the last 30 days. */
  activeDays30: number;
  /** Goal period (day, week, month), target value, and unit ("count" or "minutes") for this person. */
  targetPeriod: HabitPeriod;
  targetCount: number;
  targetUnit: HabitTargetUnit;
  /** Done logs (count) or logged minutes in the current period (today, this week, or this month). */
  periodDone: number;
  /** True when the current period meets the goal (good: >= targetCount; bad: <= targetCount). */
  periodMet: boolean;
  /** Consecutive periods (days/weeks/months) meeting the goal, up to the current or previous period. */
  streak: number;
  /** True when today already has a log. */
  loggedToday: boolean;
  /** Longest streak in the recent window (90 days, 13 weeks, or 12 months). */
  longestStreak90: number;
  dailyFrom: string;
  daily: number[];
  startDate: string;
  totalDone: number;
  missedPeriods: number;
}

/** A short motivation line for the Bugün and Takvim pages. `id` changes when the message changes. */
export interface MotivationMessage {
  id: string;
  habitId: number;
  kind: HabitKind;
  text: string;
}

export interface User {
  id: number;
  email: string;
  name: string;
  avatarUrl: string | null;
  color: string;
  isAdmin: boolean;
}

export interface Invite {
  id: number;
  email: string;
  name: string;
  expiresAt: string;
  createdAt: string;
}

export interface Category {
  id: number;
  name: string;
  color: string;
  archived: boolean;
}

/** A big goal that groups tasks (any sprint or the backlog). */
export interface Epic {
  id: number;
  title: string;
  description: string;
  color: string;
  status: EpicStatus;
  rank: number;
  createdAt: string;
  updatedAt: string;
}

/** Epic with task counts over all its tasks (closed sprints too). Cancelled tasks are not counted. */
export interface EpicSummary extends Epic {
  taskCount: number;
  doneCount: number;
  totalSp: number;
  doneSp: number;
}

export interface Task {
  id: number;
  title: string;
  description: string;
  categoryId: number | null;
  epicId: number | null;
  sprintId: number | null;
  status: TaskStatus;
  sp: number | null;
  priority: number;
  dueDate: string | null;
  date: string | null;
  startTime: string | null;
  endTime: string | null;
  backlogRank: number;
  recurringRuleId: number | null;
  occurrenceDate: string | null;
  carriedFromSprintId: number | null;
  startedAt: string | null;
  doneAt: string | null;
  createdBy: number | null;
  createdAt: string;
  updatedAt: string;
  assigneeIds: number[];
  checklistTotal: number;
  checklistDone: number;
  commentCount: number;
  /** Calendar parts, ordered by date and time. date/startTime/endTime above mirror the first part. */
  blocks: TaskBlock[];
  /** 0-100. Manual value if set, else computed from parts, checklist or status. */
  progress: number;
  progressManual: number | null;
  missedAt: string | null;
  /** Set when the task was added to an already running sprint (change request). */
  unplannedAt: string | null;
  /** Cancelled: not needed any more. Not done, not carried, not counted. */
  cancelledAt: string | null;
  groupId?: number | null;
}

/** One change of a task. field: a Task field name, or created / part.add / part.remove / part.status / checklist.add / checklist.done / comment / comment.edit / comment.remove. */
export interface TaskHistoryEntry {
  id: number;
  taskId: number;
  userId: number | null;
  field: string;
  oldValue: unknown;
  newValue: unknown;
  createdAt: string;
}

export interface ChecklistItem {
  id: number;
  taskId: number;
  text: string;
  done: boolean;
  rank: number;
}

export interface Comment {
  id: number;
  taskId: number;
  userId: number;
  body: string;
  createdAt: string;
  editedAt?: string | null;
}

export interface CommentListItem extends Comment {
  authorName: string | null;
  edited: boolean;
}

export interface CommentPage {
  items: CommentListItem[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface TaskDetail extends Task {
  checklist: ChecklistItem[];
  comments: Comment[];
}

export interface SprintMember {
  userId: number;
  targetSp: number;
  doneSpSnapshot: number | null;
}

export interface Sprint {
  id: number;
  number: number;
  startDate: string;
  endDate: string;
  status: SprintStatus;
  goal: string;
  planningStep: PlanningStep | null;
  groomedAt: string | null;
  /** Set when the planned sprint waits to start by itself at 00:00 of startDate. */
  scheduledAt: string | null;
  closedAt: string | null;
  members: SprintMember[];
}

export interface WeekSummary {
  id: number;
  number: number;
  startDate: string;
  endDate: string;
  status: SprintStatus;
}

export interface RecurringRule {
  id: number;
  title: string;
  description: string;
  categoryId: number | null;
  freq: RecurringFreq;
  weekdaysMask: number;
  /** "N times a week" without fixed days: N undated occurrences per sprint (freq is "weekly", mask 0). */
  timesPerWeek: number | null;
  /** Monthly rule: day of the month (1..31; clamps to the last day of shorter months). */
  dayOfMonth: number | null;
  startTime: string | null;
  endTime: string | null;
  defaultSp: number | null;
  active: boolean;
  assigneeIds: number[];
  groupId?: number | null;
}

export interface RetroItem {
  id: number;
  sprintId: number;
  userId: number;
  kind: RetroKind;
  text: string;
  /** Action ("try") turned into a backlog task. */
  taskId: number | null;
  createdAt: string;
}

export interface Availability {
  userId: number;
  date: string;
  kind: AvailabilityKind;
  note: string;
}

export interface Presence {
  userId: number;
  page: string | null;
  taskId: number | null;
  /** What the user points at now: "task:12", "event:3" or null. Shared with a short delay. */
  hover: string | null;
  online: boolean;
  at: string;
}

export interface Activity {
  id: number;
  userId: number | null;
  action: string;
  entity: string;
  entityId: number | null;
  summary: string;
  createdAt: string;
}

export interface NotificationPrefs {
  planningReminder: boolean;
  dailySummary: boolean;
  taskReminderMin: number;
  partnerChanges: boolean;
  nudges: boolean; // idle and "did you do it?" reminders
  bedtime: string | null; // HH:MM, evening review 30 min before; null = off
}

/** Per-user UI-only feature visibility toggles (never hides teammates' items on shared calendars). */
export interface UiFeatures {
  focus: boolean;
  habits: boolean;
  recurring: boolean;
  ordinary: boolean;
  birthdays: boolean;
}

export const DEFAULT_UI_FEATURES: UiFeatures = {
  focus: true,
  habits: true,
  recurring: true,
  ordinary: true,
  birthdays: true,
};

export type GroupKind = "private" | "shared";
export type GroupRole = "owner" | "member";

export const MAX_WORKSPACES = 5;

/** Per-member type-level sync flags between a source workspace and a target workspace. */
export interface GroupSyncFlags {
  tasks: boolean;
  habits: boolean;
  recurring: boolean;
  ordinary: boolean;
  birthdays: boolean;
}

export interface GroupSummary {
  id: number;
  name: string;
  kind: GroupKind;
  isPersonal: boolean;
  icon: string | null;
  color: string | null;
  role: GroupRole;
  /** Legacy summary (Personal -> this workspace). Use incomingSync for multi-workspace rules. */
  sync: GroupSyncFlags;
  /** Per-source-workspace visibility rules configured by the current user for this target workspace. */
  incomingSync: Record<number, GroupSyncFlags>;
  memberCount: number;
}

export interface GroupInviteInfo {
  groupId: number;
  groupName: string;
  members: string[];
  expiresAt: string;
}

export interface Bootstrap {
  me: User;
  users: User[];
  categories: Category[];
  epics: Epic[];
  /** All bad habits, archived ones too (their logs still show). */
  habits: BadHabit[];
  /** Reusable presets for ordinary daily activities ("Günlük iş"). */
  ordinaryPresets: OrdinaryPreset[];
  /** Birthdays shown on the calendar and managed in Settings. */
  birthdays: Birthday[];
  activeSprint: Sprint | null;
  plannedSprint: Sprint | null;
  /** Active sprint IDs whose tasks belong to the current week (includes shared groups' active sprints in Kişisel). */
  activeSprintIds?: number[];
  /** Current week and existing future weeks of the active workspace, ordered by startDate. */
  weeks?: WeekSummary[];
  tasks: Task[];
  recurringRules: RecurringRule[];
  presence: Presence[];
  vapidPublicKey: string | null;
  today: string;
  /** IANA time zone of all day logic (APP_TIMEZONE). */
  timeZone: string;
  /** Source code link (AGPL-3.0). */
  sourceUrl: string;
  /** Public holidays country ("TR") or null. */
  holidays: string | null;
  focus: FocusLive[];
  /** Per-user UI feature visibility toggles. */
  uiFeatures: UiFeatures;
  /** True once the user has completed or dismissed the first-run onboarding tutorial. */
  onboarded: boolean;
  /** True when the user's email is in PREMIUM_EMAILS (enables LLM AI features; vector search is free for all). */
  isPremium: boolean;
  /** Admin-only read-only view of .env whitelists (source of truth). */
  envAccess?: { allowedEmails: string[]; premiumEmails: string[] };
  /** Groups (workspaces) this user belongs to (max 2: 1 private + 1 shared). */
  groups: GroupSummary[];
  /** Currently active workspace group id. */
  activeGroupId: number;
}

export type SpSource = "task" | "event" | "habit";
/** Planned and done SP per source (planned excludes missed events and habit logs). */
export type SpSplit = Record<SpSource, { planned: number; done: number }>;

export interface SprintStats {
  sprint: Sprint;
  totalPlannedSp: number;
  totalDoneSp: number;
  /** Opportunity-cost SP of bad-habit logs in the sprint dates (excluded from planned/done SP). */
  badHabitSp: number;
  /** Totals of tasks, events and good-habit logs (an event or shared task counts once). */
  perUser: { userId: number; plannedSp: number; doneSp: number; badHabitSp: number; targetSp: number; bySource: SpSplit }[];
  /** SP by source for the whole sprint (habit includes only good habits). */
  bySource: SpSplit;
  taskCount: number;
  doneCount: number;
  carriedInCount: number;
  unplannedCount: number;
  unplannedSp: number;
  unplannedDoneSp: number;
}

export type MissedKind = "task" | "recurring" | "habit" | "event";

/** Aggregated summary of missed items in a sprint. */
export interface MissedSummary {
  totalCount: number;
  totalSp: number;
  byKind: { kind: MissedKind; count: number; items: number; sp: number }[];
  byCategory: { categoryId: number | null; count: number; items: number; sp: number }[];
}

/** One sprint's numbers for its retro and the dashboard (GET /api/sprints/:id/report). See openwiki/metrics.md. */
export interface SprintReport {
  stats: SprintStats;
  burndown: Metrics["burndown"];
  /** Tasks not done (not recurring): they go back to the backlog at close. */
  open: {
    count: number;
    sp: number;
    tasks: { id: number; title: string; sp: number | null; status: TaskStatus; categoryId: number | null; assigneeIds: number[] }[];
  };
  /** Parts, events and habit logs marked missed in the sprint dates. */
  missed: { id: number; type: "part" | "event" | "habit"; title: string; date: string; userIds: number[] }[];
  /** Aggregated missed counts and SP by kind and task category. */
  missedSummary: MissedSummary;
  /** Planned items of past days that nobody marked. */
  unmarked: number;
  /** Habit logs in the sprint dates (done only; a missed planned good habit counts in `missed`). */
  habits: { habitId: number; name: string; color: string; kind: HabitKind; done: number; missed: number }[];
  focus?: SprintFocus;
}

export interface Metrics {
  sprints: SprintStats[];
  burndown: { date: string; remaining: number | null; ideal: number }[];
  hitRate: { userId: number | null; hit: number; total: number }[];
  /** Per sprint (from the second one): carried tasks / (tasks of the previous sprint + carried). */
  carryOver: { sprintId: number; number: number; rate: number; carried: number; base: number }[];
  recurring: {
    ruleId: number;
    title: string;
    done: number;
    missed: number;
    total: number;
    streak: number;
    daysFrom: string;
    days: { done: number; total: number }[];
    firstDate: string | null;
    allDone: number;
    allMissed: number;
  }[];
  categories: { categoryId: number | null; recentSp: number; allSp: number }[];
  estimateAccuracy: { sp: number; medianHours: number; count: number }[];
  habits: HabitStats[];
}

export type VisionItemKind = "note" | "image" | "epic";

export interface VisionItem {
  id: number;
  groupId: number;
  kind: VisionItemKind;
  x: number;
  y: number;
  w: number;
  h: number;
  zIndex: number;
  title: string;
  body: string;
  color: string;
  imageUrl: string | null;
  epicId: number | null;
  createdBy: number | null;
  updatedAt: string;
}

export type ServerEventType =
  | "task.upsert"
  | "task.delete"
  | "sprint.changed"
  | "planning.changed"
  | "retro.upsert"
  | "retro.delete"
  | "category.changed"
  | "epic.upsert"
  | "epic.delete"
  | "habit.changed"
  | "habitLog.upsert"
  | "habitLog.delete"
  | "recurring.changed"
  | "availability.changed"
  | "presence"
  | "activity"
  | "calendarEvent.upsert"
  | "calendarEvent.delete"
  | "eventRules.changed"
  | "ordinaryPresets.changed"
  | "birthdays.changed"
  | "users.changed"
  | "focus.changed"
  | "vision.upsert"
  | "vision.delete";

export interface ServerEvent<T = unknown> {
  type: ServerEventType;
  data: T;
  by: number | null;
  clientId: string | null;
}

export type FocusMode = "open" | "timed";
export type FocusSessionStatus = "active" | "finished" | "cancelled" | "auto_stopped";
export type FocusPhase = "work" | "break" | "interrupted" | "review";
export type FocusSegmentKind = "work" | "break" | "interruption";
export type InterruptReason = "phone" | "person" | "urgent" | "other";
export type BreakCategory = "move" | "rest" | "food" | "screen" | "hobby" | "social" | "other";
export type FocusOutcome = "done" | "progress";

export interface FocusSegment {
  id: number;
  roundId: number;
  kind: FocusSegmentKind;
  startedAt: string;
  endedAt: string | null;
  taskId: number | null;
  reason: InterruptReason | null;
  breakCategory: BreakCategory | null;
  breakActivityId: number | null;
  note: string | null;
}

export interface FocusTaskResult {
  taskId: number;
  outcome: FocusOutcome;
  note: string | null;
}

export interface FocusRound {
  id: number;
  idx: number;
  workMin: number | null;
  breakMin: number | null;
  extraMin: number;
  lostMin: number;
  note: string | null;
  results: FocusTaskResult[];
}

export interface FocusSession {
  id: number;
  userId: number;
  mode: FocusMode;
  status: FocusSessionStatus;
  phase: FocusPhase | null;
  startedAt: string;
  endedAt: string | null;
  expectedMin: number | null;
  blockId: number | null;
  cancelReason: string | null;
  note: string;
  taskIds: number[];
  rounds: FocusRound[];
  segments: FocusSegment[];
  reminders: FocusReminder[];
  lastConfirmedAt: string | null;
  workMs: number;
  breakMs: number;
  interruptionMs: number;
}

export interface FocusLive {
  userId: number;
  sessionId: number;
  mode: FocusMode;
  phase: FocusPhase;
  startedAt: string;
  taskId: number | null;
  phaseStartedAt: string;
  blockEndsAt: string | null;
  breakEndsAt: string | null;
  checkAt: string | null;
  nextReminderAt: string | null;
  roundIdx: number;
  roundCount: number;
  workMs: number;
  at: string;
}

export interface FocusReminder {
  id: number;
  remindAt: string;
  note: string | null;
  sentAt: string | null;
}

export interface FocusPlanRound {
  workMin: number;
  breakMin: number | null;
}

export interface FocusStats {
  from: string;
  to: string;
  firstDate: string | null;
  days: FocusDay[];
  totals: {
    workMs: number;
    breakMs: number;
    interruptionMs: number;
    sessions: number;
    finished: number;
    cancelled: number;
    autoStopped: number;
    activeDays: number;
    avgSessionMs: number;
  };
  byHour: number[];
  byWeekday: number[];
  plan: { rounds: number; onPlan: number; plannedMs: number; workMs: number };
  interruptions: { reason: InterruptReason; count: number; ms: number }[];
  cancels: { startedAt: string; reason: string; workMs: number }[];
  breaks: { count: number; overrun: number; planned: number; avgMs: number; avgPlannedMs: number };
  breakKinds: {
    category: BreakCategory;
    activityId: number | null;
    name?: string | null;
    count: number;
    avgMs: number;
    nextCount: number;
    nextAvgWorkMs: number | null;
    nextAvgInterruptions: number | null;
  }[];
  tasks: { taskId: number; ms: number }[];
}

export interface SprintFocus {
  users: { userId: number; workMs: number | null; doneSp: number; spPerHour: number | null }[];
}

export interface BreakActivity {
  id: number;
  category: BreakCategory;
  name: string;
  habitId: number | null;
  archived: boolean;
  lastUsedAt: string | null;
}

export interface FocusDay {
  date: string;
  workMs: number;
  breakMs: number;
  interruptionMs: number;
}

export interface FocusRange {
  days: FocusDay[];
  sessions: FocusSession[];
}

export interface ApiToken {
  id: number;
  name: string;
  prefix: string;
  lastUsedAt: string | null;
  createdAt: string;
}
