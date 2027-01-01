import { Hono } from "hono";
import type { BreakActivity, BreakCategory, FocusPlanRound, FocusRange, FocusSession, InterruptReason } from "../../../shared/types.ts";
import type { AppEnv } from "../auth/auth.ts";
import type { DB } from "../db/db.ts";
import { nowIso, tx } from "../db/db.ts";
import { activeRow, checkMin, currentRound, firstFocusDate, focusRange, sharesStats, lastTaskId, liveOf, loadSession, nextRound, openSegment, sessionRow, settle } from "../db/focus.ts";
import { getTask } from "../db/repo.ts";
import { canAccessRecord } from "../domain/authz.ts";
import { minutesLost } from "../domain/focus.ts";
import { computeFocusStats } from "../domain/focusStats.ts";
import { addDays, localToUtc, today } from "../domain/time.ts";
import { taskViewerGroups, userGroupIds } from "../domain/visibility.ts";
import { broadcast } from "../realtime/hub.ts";
import { body, HttpError, idParam, logActivity, shortTitle, v, type C } from "./common.ts";

const REASONS: InterruptReason[] = ["phone", "person", "urgent", "other"];
const CATEGORIES: BreakCategory[] = ["move", "rest", "food", "screen", "hobby", "social", "other"];
const MAX_ROUNDS = 12;
const MAX_SPAN_MS = 16 * 3_600_000;

type Row = Record<string, any>;

export function emitFocus(
  userId: number,
  live: unknown,
  by: number | null,
  clientId: string | null,
  groupIds?: number[],
): void {
  broadcast("focus.changed", { userId, live }, by, clientId, groupIds);
}

function taskIdOrNull(db: DB, userId: number, x: unknown): number | null {
  if (x === null || x === undefined) return null;
  const id = v.int(x, "taskId", 1, 1e12, false)!;
  if (!canAccessRecord(db, userId, "task", id)) throw new HttpError(400, "unknown task");
  return id;
}

function addSessionTask(db: DB, sessionId: number, taskId: number | null): void {
  if (taskId) db.prepare("INSERT OR IGNORE INTO focus_session_tasks (session_id, task_id) VALUES (?, ?)").run(sessionId, taskId);
}

function openWork(db: DB, s: FocusSession, roundId: number, taskId: number | null, at: string): void {
  db.prepare("INSERT INTO focus_segments (session_id, round_id, kind, started_at, task_id) VALUES (?, ?, 'work', ?, ?)").run(
    s.id,
    roundId,
    at,
    taskId,
  );
}

function closeOpen(db: DB, s: FocusSession, at: string): void {
  db.prepare("UPDATE focus_segments SET ended_at = ? WHERE session_id = ? AND ended_at IS NULL").run(at, s.id);
}

function setPhase(db: DB, s: FocusSession, phase: string | null, at: string): void {
  db.prepare("UPDATE focus_sessions SET phase = ?, updated_at = ? WHERE id = ?").run(phase, at, s.id);
}

function workMinutes(x: unknown): number {
  return v.int(x, "minutes", 1, 600, false)!;
}

function planRounds(x: unknown): FocusPlanRound[] {
  if (!Array.isArray(x) || x.length === 0 || x.length > MAX_ROUNDS) throw new HttpError(400, `rounds must have 1 to ${MAX_ROUNDS} items`);
  return x.map((r, i) => ({
    workMin: v.int(r?.workMin, "workMin", 1, 600, false)!,
    breakMin: i === x.length - 1 && (r?.breakMin === null || r?.breakMin === undefined) ? null : v.int(r?.breakMin, "breakMin", 1, 240, false)!,
  }));
}

type RoundAnswer = {
  note: string;
  results: { taskId: number; outcome: "done" | "progress"; note: string | null }[];
  lostMin: number;
  overtimeMin: number;
};

function roundAnswer(db: DB, userId: number, b: Record<string, any>): RoundAnswer {
  const note = b.note === undefined || b.note === null ? "" : v.str(b.note, "note", 2000);
  const results: RoundAnswer["results"] = [];
  if (b.results !== undefined) {
    if (!Array.isArray(b.results)) throw new HttpError(400, "results must be a list");
    for (const r of b.results) {
      const taskId = taskIdOrNull(db, userId, r?.taskId);
      if (!taskId) throw new HttpError(400, "result needs a task");
      if (r.outcome !== "done" && r.outcome !== "progress") throw new HttpError(400, "outcome must be done or progress");
      results.push({ taskId, outcome: r.outcome, note: r.note ? v.str(r.note, "note", 500) : null });
    }
  }
  if (!note && results.length === 0) throw new HttpError(400, "write what you did in this block");
  const lostMin = b.lostMin === undefined ? 0 : v.int(b.lostMin, "lostMin", 0, 600, false)!;
  const overtimeMin = b.overtimeMin === undefined ? 0 : v.int(b.overtimeMin, "overtimeMin", 0, 600, false)!;
  return { note, results, lostMin, overtimeMin };
}

function saveRound(db: DB, s: FocusSession, a: RoundAnswer, at: string): void {
  const round = currentRound(s);
  closeOpen(db, s, at);
  if (a.overtimeMin > 0) {
    const fresh = loadSession(db, sessionRow(db, s.id)!);
    const work = fresh.segments.filter((x) => x.kind === "work");
    const last = work[work.length - 1];
    if (last?.endedAt) {
      const end = Math.min(Date.parse(last.endedAt) + a.overtimeMin * 60_000, Date.parse(at));
      const later = fresh.segments.some((x) => x.id !== last.id && Date.parse(x.startedAt) >= Date.parse(last.endedAt!));
      if (!later) db.prepare("UPDATE focus_segments SET ended_at = ? WHERE id = ?").run(new Date(end).toISOString(), last.id);
    }
  }
  db.prepare("UPDATE focus_rounds SET note = ?, lost_min = lost_min + ? WHERE id = ?").run(a.note || null, a.lostMin, round.id);
  for (const r of a.results) {
    addSessionTask(db, s.id, r.taskId);
    db.prepare("INSERT OR REPLACE INTO focus_task_results (round_id, task_id, outcome, note) VALUES (?, ?, ?, ?)").run(
      round.id,
      r.taskId,
      r.outcome,
      r.note,
    );
  }
}

type BreakAnswer = { category: BreakCategory; activityId: number | null; note: string | null };

function breakAnswer(db: DB, userId: number, b: Record<string, any>, required: boolean): BreakAnswer | null {
  if (!b.breakCategory && !required) return null;
  const category = b.breakCategory as BreakCategory;
  if (!CATEGORIES.includes(category)) throw new HttpError(400, "tell what you did in the break");
  let activityId: number | null = null;
  if (b.breakActivityId !== undefined && b.breakActivityId !== null) {
    activityId = v.int(b.breakActivityId, "breakActivityId", 1, 1e12, false)!;
    const a = db.prepare("SELECT * FROM break_activities WHERE id = ? AND user_id = ?").get(activityId, userId) as Row | undefined;
    if (!a || a.category !== category) throw new HttpError(400, "unknown break activity");
  }
  return { category, activityId, note: b.note ? v.str(b.note, "note", 500) : null };
}

function saveBreak(db: DB, s: FocusSession, a: BreakAnswer | null, at: string): void {
  const open = openSegment(s);
  closeOpen(db, s, at);
  if (a && open?.kind === "break")
    db.prepare("UPDATE focus_segments SET break_category = ?, break_activity_id = ?, note = ? WHERE id = ?").run(
      a.category,
      a.activityId,
      a.note,
      open.id,
    );
}

function mapActivity(r: Row): BreakActivity {
  return { id: r.id, category: r.category, name: r.name, habitId: r.habit_id, archived: !!r.archived, lastUsedAt: r.last_used_at ?? null };
}

function dropUnusedRounds(db: DB, sessionId: number): void {
  db.prepare("DELETE FROM focus_rounds WHERE session_id = ? AND id NOT IN (SELECT round_id FROM focus_segments WHERE session_id = ?)").run(
    sessionId,
    sessionId,
  );
}

function ownFinished(db: DB, c: C, id: number): Row {
  const r = sessionRow(db, id);
  if (!r || r.user_id !== c.get("user").id) throw new HttpError(404, "not found");
  if (r.status === "active") throw new HttpError(409, "session is running");
  return r;
}

function localSpan(b: Record<string, any>): { start: string; end: string } {
  const date = v.date(b.date, "date");
  const startTime = v.time(b.startTime, "startTime");
  const endTime = v.time(b.endTime, "endTime");
  if (!date || !startTime || !endTime) throw new HttpError(400, "date, startTime and endTime required");
  const start = localToUtc(date, startTime).getTime();
  let end = localToUtc(date, endTime).getTime();
  if (end <= start) end = localToUtc(addDays(date, 1), endTime).getTime();
  if (end - start > MAX_SPAN_MS) throw new HttpError(400, "a segment can last at most 16 hours");
  if (end > Date.now()) throw new HttpError(400, "a segment cannot end in the future");
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

function refreshBounds(db: DB, sessionId: number): void {
  db.prepare(
    `UPDATE focus_sessions SET
       started_at = coalesce((SELECT min(started_at) FROM focus_segments WHERE session_id = ?1), started_at),
       ended_at = coalesce((SELECT max(ended_at) FROM focus_segments WHERE session_id = ?1), ended_at),
       updated_at = ?2
     WHERE id = ?1`,
  ).run(sessionId, nowIso());
}

export function focusRoutes(db: DB): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  const me = (c: C) => c.get("user").id;
  const current = (c: C): FocusSession => {
    settle(db, me(c));
    const r = activeRow(db, me(c));
    if (!r) throw new HttpError(404, "no running session");
    return loadSession(db, r);
  };
  const notifyFocus = (userId: number, live: unknown, by: number | null, clientId: string | null) =>
    emitFocus(userId, live, by, clientId, userGroupIds(db, userId));
  const changed = (c: C) => {
    const live = liveOf(db, me(c));
    notifyFocus(me(c), live, me(c), c.get("clientId"));
    const r = activeRow(db, me(c));
    return r ? loadSession(db, r) : null;
  };

  app.get("/focus/current", (c) => {
    const moved = settle(db, me(c));
    if (moved) notifyFocus(me(c), liveOf(db, me(c)), me(c), null);
    const r = activeRow(db, me(c));
    return c.json(r ? loadSession(db, r) : null);
  });

  app.post("/focus/start", async (c) => {
    const b = await body(c);
    if (activeRow(db, me(c))) throw new HttpError(409, "a session is already running");
    const mode = b.mode === "timed" ? "timed" : b.mode === "open" || b.mode === undefined ? "open" : null;
    if (!mode) throw new HttpError(400, "mode must be open or timed");
    const rounds: FocusPlanRound[] =
      mode === "timed"
        ? b.rounds !== undefined
          ? planRounds(b.rounds)
          : [{ workMin: workMinutes(b.workMin), breakMin: null }]
        : [{ workMin: 0, breakMin: b.breakMin ? v.int(b.breakMin, "breakMin", 1, 240, false)! : null }];
    const expectedMin =
      mode === "open" && b.expectedMin !== undefined && b.expectedMin !== null ? v.int(b.expectedMin, "expectedMin", 15, 960, false)! : null;
    const taskIds = b.taskIds === undefined ? [] : v.ids(b.taskIds, "taskIds");
    for (const id of taskIds) if (!canAccessRecord(db, me(c), "task", id)) throw new HttpError(400, "unknown task");
    const activeTaskId = b.activeTaskId === undefined ? (taskIds[0] ?? null) : taskIdOrNull(db, me(c), b.activeTaskId);
    const note = b.note === undefined ? "" : v.str(b.note, "note", 2000);
    let blockId: number | null = null;
    if (b.blockId !== undefined && b.blockId !== null) {
      blockId = v.int(b.blockId, "blockId", 1, 1e12, false)!;
      if (!canAccessRecord(db, me(c), "block", blockId)) throw new HttpError(400, "unknown block");
    }
    const at = nowIso();
    const id = tx(db, () => {
      const res = db
        .prepare(
          `INSERT INTO focus_sessions (user_id, mode, phase, started_at, last_confirmed_at, expected_min, block_id, note)
           VALUES (?, ?, 'work', ?, ?, ?, ?, ?)`,
        )
        .run(me(c), mode, at, at, expectedMin, blockId, note);
      const sid = Number(res.lastInsertRowid);
      const ids = rounds.map((r, i) =>
        Number(
          db
            .prepare("INSERT INTO focus_rounds (session_id, idx, work_min, break_min) VALUES (?, ?, ?, ?)")
            .run(sid, i, mode === "timed" ? r.workMin : null, r.breakMin).lastInsertRowid,
        ),
      );
      const round = { lastInsertRowid: ids[0] };
      for (const t of taskIds) addSessionTask(db, sid, t);
      addSessionTask(db, sid, activeTaskId);
      db.prepare("INSERT INTO focus_segments (session_id, round_id, kind, started_at, task_id) VALUES (?, ?, 'work', ?, ?)").run(
        sid,
        Number(round.lastInsertRowid),
        at,
        activeTaskId,
      );
      return sid;
    });
    const task = activeTaskId ? getTask(db, activeTaskId) : null;
    const focusViewers = task ? taskViewerGroups(db, task) : userGroupIds(db, c.get("user").id);
    logActivity(db, c, "focus.start", "focus", id, task ? `"${shortTitle(task)}" için odak oturumu başlattı` : "odak oturumu başlattı", task?.groupId ?? c.get("groupId"), focusViewers);
    return c.json(changed(c), 201);
  });

  app.post("/focus/current/switch", async (c) => {
    const b = await body(c);
    const s = current(c);
    if (s.phase !== "work") throw new HttpError(409, "switch only while working");
    const taskId = taskIdOrNull(db, me(c), b.taskId);
    const open = openSegment(s);
    if (open?.taskId === taskId) return c.json(s);
    const at = nowIso();
    tx(db, () => {
      closeOpen(db, s, at);
      addSessionTask(db, s.id, taskId);
      openWork(db, s, currentRound(s).id, taskId, at);
    });
    return c.json(changed(c));
  });

  app.post("/focus/current/tasks", async (c) => {
    const b = await body(c);
    const s = current(c);
    addSessionTask(db, s.id, taskIdOrNull(db, me(c), b.taskId));
    return c.json(changed(c));
  });

  app.delete("/focus/current/tasks/:taskId", (c) => {
    const s = current(c);
    db.prepare("DELETE FROM focus_session_tasks WHERE session_id = ? AND task_id = ?").run(s.id, idParam(c, "taskId"));
    return c.json(changed(c));
  });

  app.post("/focus/current/interrupt", async (c) => {
    const b = await body(c);
    const s = current(c);
    if (s.phase !== "work") throw new HttpError(409, "interrupt only while working");
    const reason = b.reason as InterruptReason;
    if (!REASONS.includes(reason)) throw new HttpError(400, "bad reason");
    const note = b.note ? v.str(b.note, "note", 500) : null;
    const at = nowIso();
    tx(db, () => {
      closeOpen(db, s, at);
      db.prepare(
        "INSERT INTO focus_segments (session_id, round_id, kind, started_at, reason, note) VALUES (?, ?, 'interruption', ?, ?, ?)",
      ).run(s.id, currentRound(s).id, at, reason, note);
      setPhase(db, s, "interrupted", at);
    });
    return c.json(changed(c));
  });

  app.post("/focus/current/resume", async (c) => {
    const b = await body(c);
    const s = current(c);
    if (s.phase !== "interrupted") throw new HttpError(409, "not interrupted");
    const open = openSegment(s);
    const at = nowIso();
    const round = currentRound(s);
    tx(db, () => {
      closeOpen(db, s, at);
      if (b.extend === true && s.mode === "timed" && open) {
        const lost = minutesLost(Date.parse(at) - Date.parse(open.startedAt));
        db.prepare("UPDATE focus_rounds SET extra_min = extra_min + ? WHERE id = ?").run(lost, round.id);
      }
      openWork(db, s, round.id, lastTaskId(s), at);
      setPhase(db, s, "work", at);
      db.prepare("UPDATE focus_sessions SET last_confirmed_at = ? WHERE id = ?").run(at, s.id);
    });
    return c.json(changed(c));
  });

  app.post("/focus/current/stop", (c) => {
    const s = current(c);
    if (s.phase === "review") return c.json(s);
    const at = nowIso();
    tx(db, () => {
      closeOpen(db, s, at);
      setPhase(db, s, "review", at);
    });
    return c.json(changed(c));
  });

  app.post("/focus/current/extend", async (c) => {
    const b = await body(c);
    const s = current(c);
    if (s.mode !== "timed") throw new HttpError(409, "only a timed session can be extended");
    if (s.phase !== "work" && s.phase !== "review") throw new HttpError(409, "extend only while working or in review");
    const minutes = v.int(b.minutes, "minutes", 1, 240, false)!;
    const at = nowIso();
    const round = currentRound(s);
    tx(db, () => {
      db.prepare("UPDATE focus_rounds SET extra_min = extra_min + ? WHERE id = ?").run(minutes, round.id);
      if (s.phase === "review") {
        openWork(db, s, round.id, lastTaskId(s), at);
        setPhase(db, s, "work", at);
      }
    });
    return c.json(changed(c));
  });

  app.post("/focus/current/finish", async (c) => {
    const b = await body(c);
    const s = current(c);
    const inBreak = s.phase === "break";
    const answer = inBreak ? null : roundAnswer(db, me(c), b);
    const brk = inBreak ? breakAnswer(db, me(c), b, false) : null;
    const at = nowIso();
    tx(db, () => {
      if (inBreak) saveBreak(db, s, brk, at);
      else saveRound(db, s, answer!, at);
      dropUnusedRounds(db, s.id);
      db.prepare("DELETE FROM focus_reminders WHERE session_id = ? AND sent_at IS NULL").run(s.id);
      db.prepare("UPDATE focus_sessions SET status = 'finished', phase = NULL, ended_at = ?, updated_at = ? WHERE id = ?").run(at, at, s.id);
      refreshBounds(db, s.id);
    });
    const done = loadSession(db, sessionRow(db, s.id)!);
    logActivity(db, c, "focus.finish", "focus", s.id, `${Math.round(done.workMs / 60_000)} dk odaklandı`);
    notifyFocus(me(c), null, me(c), c.get("clientId"));
    return c.json(done);
  });

  app.post("/focus/current/cancel", async (c) => {
    const b = await body(c);
    const s = current(c);
    const reason = v.str(b.reason ?? "", "reason", 500);
    if (!reason) throw new HttpError(400, "reason required");
    const at = nowIso();
    tx(db, () => {
      closeOpen(db, s, at);
      dropUnusedRounds(db, s.id);
      db.prepare("DELETE FROM focus_reminders WHERE session_id = ? AND sent_at IS NULL").run(s.id);
      db.prepare(
        "UPDATE focus_sessions SET status = 'cancelled', phase = NULL, cancel_reason = ?, ended_at = ?, updated_at = ? WHERE id = ?",
      ).run(reason, at, at, s.id);
    });
    logActivity(db, c, "focus.cancel", "focus", s.id, "odak oturumunu iptal etti");
    notifyFocus(me(c), null, me(c), c.get("clientId"));
    return c.json(loadSession(db, sessionRow(db, s.id)!));
  });

  app.post("/focus/current/break", async (c) => {
    const b = await body(c);
    const s = current(c);
    if (s.phase !== "review") throw new HttpError(409, "answer the block first");
    const answer = roundAnswer(db, me(c), b);
    const round = currentRound(s);
    const minutes = b.breakMin !== undefined && b.breakMin !== null ? v.int(b.breakMin, "breakMin", 1, 240, false)! : round.breakMin;
    if (!minutes) throw new HttpError(400, "breakMin required");
    const at = nowIso();
    tx(db, () => {
      saveRound(db, s, answer, at);
      db.prepare("UPDATE focus_rounds SET break_min = ? WHERE id = ?").run(minutes, round.id);
      db.prepare("INSERT INTO focus_segments (session_id, round_id, kind, started_at) VALUES (?, ?, 'break', ?)").run(s.id, round.id, at);
      setPhase(db, s, "break", at);
    });
    return c.json(changed(c));
  });

  app.post("/focus/current/next", async (c) => {
    const b = await body(c);
    const s = current(c);
    if (s.phase !== "break") throw new HttpError(409, "not in a break");
    const brk = breakAnswer(db, me(c), b, true);
    const cur = currentRound(s);
    const at = nowIso();
    tx(db, () => {
      saveBreak(db, s, brk, at);
      let next = nextRound(s);
      if (!next) {
        const workMin = s.mode === "timed" ? (b.workMin !== undefined ? workMinutes(b.workMin) : cur.workMin) : null;
        const res = db
          .prepare("INSERT INTO focus_rounds (session_id, idx, work_min, break_min) VALUES (?, ?, ?, ?)")
          .run(s.id, cur.idx + 1, workMin, cur.breakMin);
        next = { ...cur, id: Number(res.lastInsertRowid), idx: cur.idx + 1 };
      }
      openWork(db, s, next.id, lastTaskId(s), at);
      setPhase(db, s, "work", at);
      db.prepare("UPDATE focus_sessions SET last_confirmed_at = ? WHERE id = ?").run(at, s.id);
    });
    return c.json(changed(c));
  });

  app.put("/focus/current/plan", async (c) => {
    const b = await body(c);
    const s = current(c);
    if (s.mode !== "timed") throw new HttpError(409, "only a timed session has a plan");
    const cur = currentRound(s);
    const breakMin = b.breakMin === undefined ? cur.breakMin : b.breakMin === null ? null : v.int(b.breakMin, "breakMin", 1, 240, false)!;
    const later = b.rounds === undefined ? null : Array.isArray(b.rounds) && b.rounds.length === 0 ? [] : planRounds(b.rounds);
    if (later && cur.idx + 1 + later.length > MAX_ROUNDS) throw new HttpError(400, "too many rounds");
    tx(db, () => {
      db.prepare("UPDATE focus_rounds SET break_min = ? WHERE id = ?").run(breakMin, cur.id);
      if (later) {
        db.prepare("DELETE FROM focus_rounds WHERE session_id = ? AND idx > ?").run(s.id, cur.idx);
        later.forEach((r, i) =>
          db
            .prepare("INSERT INTO focus_rounds (session_id, idx, work_min, break_min) VALUES (?, ?, ?, ?)")
            .run(s.id, cur.idx + 1 + i, r.workMin, r.breakMin),
        );
      }
    });
    return c.json(changed(c));
  });

  app.post("/focus/current/confirm", (c) => {
    const s = current(c);
    db.prepare("UPDATE focus_sessions SET last_confirmed_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), s.id);
    return c.json(changed(c));
  });

  app.post("/focus/current/reminders", async (c) => {
    const b = await body(c);
    const s = current(c);
    let at: number;
    if (b.minutes !== undefined) at = Date.now() + v.int(b.minutes, "minutes", 1, 720, false)! * 60_000;
    else {
      const time = v.time(b.time, "time");
      if (!time) throw new HttpError(400, "time or minutes required");
      at = localToUtc(today(), time).getTime();
      if (at <= Date.now()) at = localToUtc(addDays(today(), 1), time).getTime();
    }
    const note = b.note ? v.str(b.note, "note", 200) : null;
    db.prepare("INSERT INTO focus_reminders (session_id, remind_at, note) VALUES (?, ?, ?)").run(s.id, new Date(at).toISOString(), note);
    return c.json(changed(c), 201);
  });

  app.delete("/focus/reminders/:id", (c) => {
    const r = db
      .prepare("SELECT r.id FROM focus_reminders r JOIN focus_sessions s ON s.id = r.session_id WHERE r.id = ? AND s.user_id = ?")
      .get(idParam(c), me(c)) as Row | undefined;
    if (!r) throw new HttpError(404, "not found");
    db.prepare("DELETE FROM focus_reminders WHERE id = ?").run(r.id);
    return c.json(changed(c) ?? { ok: true });
  });

  app.get("/focus/stopped", (c) => {
    const r = db
      .prepare("SELECT * FROM focus_sessions WHERE user_id = ? AND status = 'auto_stopped' AND stop_resolved = 0 ORDER BY started_at DESC LIMIT 1")
      .get(me(c)) as Row | undefined;
    return c.json(r ? { session: loadSession(db, r), limitAt: r.stop_limit_at } : null);
  });

  app.post("/focus/sessions/:id/resolve", async (c) => {
    const id = idParam(c);
    const r = sessionRow(db, id);
    if (!r || r.user_id !== me(c) || r.status !== "auto_stopped") throw new HttpError(404, "not found");
    const b = await body(c);
    tx(db, () => {
      if (b.endedAt !== undefined && b.endedAt !== null) {
        const want = Date.parse(String(b.endedAt));
        if (Number.isNaN(want)) throw new HttpError(400, "bad endedAt");
        const s = loadSession(db, r);
        const work = s.segments.filter((x) => x.kind === "work");
        const last = work[work.length - 1];
        const limit = Date.parse(r.stop_limit_at ?? r.ended_at);
        if (last && want > Date.parse(last.endedAt ?? last.startedAt)) {
          const end = new Date(Math.min(want, limit)).toISOString();
          db.prepare("UPDATE focus_segments SET ended_at = ? WHERE id = ?").run(end, last.id);
          db.prepare("UPDATE focus_sessions SET ended_at = ? WHERE id = ?").run(end, id);
        }
      }
      if (b.note) db.prepare("UPDATE focus_rounds SET note = coalesce(note || char(10), '') || ? WHERE session_id = ? AND idx = (SELECT max(idx) FROM focus_rounds WHERE session_id = ?)").run(v.str(b.note, "note", 2000), id, id);
      db.prepare("UPDATE focus_sessions SET stop_resolved = 1, updated_at = ? WHERE id = ?").run(nowIso(), id);
      dropUnusedRounds(db, id);
    });
    notifyFocus(me(c), liveOf(db, me(c)), me(c), c.get("clientId"));
    return c.json(loadSession(db, sessionRow(db, id)!));
  });

  app.get("/focus/activities", (c) => {
    const rows = db
      .prepare(
        `SELECT a.*, (SELECT max(started_at) FROM focus_segments g WHERE g.break_activity_id = a.id) AS last_used_at
         FROM break_activities a WHERE a.user_id = ? ORDER BY a.category, a.name`,
      )
      .all(me(c)) as Row[];
    return c.json(rows.map(mapActivity));
  });

  const habitOrNull = (userId: number, x: unknown): number | null => {
    if (x === null || x === undefined) return null;
    const id = v.int(x, "habitId", 1, 1e12, false)!;
    if (!canAccessRecord(db, userId, "habit", id)) throw new HttpError(400, "unknown habit");
    return id;
  };

  app.post("/focus/activities", async (c) => {
    const b = await body(c);
    const category = b.category as BreakCategory;
    if (!CATEGORIES.includes(category)) throw new HttpError(400, "bad category");
    const name = v.str(b.name ?? "", "name", 60);
    if (!name) throw new HttpError(400, "name required");
    const res = db
      .prepare("INSERT INTO break_activities (user_id, category, name, habit_id) VALUES (?, ?, ?, ?)")
      .run(me(c), category, name, habitOrNull(me(c), b.habitId));
    broadcast("focus.changed", { userId: me(c), live: liveOf(db, me(c)), activities: true }, me(c), c.get("clientId"), userGroupIds(db, me(c)));
    return c.json(mapActivity(db.prepare("SELECT * FROM break_activities WHERE id = ?").get(Number(res.lastInsertRowid)) as Row), 201);
  });

  app.patch("/focus/activities/:id", async (c) => {
    const id = idParam(c);
    const r = db.prepare("SELECT * FROM break_activities WHERE id = ? AND user_id = ?").get(id, me(c)) as Row | undefined;
    if (!r) throw new HttpError(404, "not found");
    const b = await body(c);
    if ("name" in b) {
      const name = v.str(b.name ?? "", "name", 60);
      if (!name) throw new HttpError(400, "name required");
      db.prepare("UPDATE break_activities SET name = ? WHERE id = ?").run(name, id);
    }
    if ("habitId" in b) db.prepare("UPDATE break_activities SET habit_id = ? WHERE id = ?").run(habitOrNull(me(c), b.habitId), id);
    if ("archived" in b) db.prepare("UPDATE break_activities SET archived = ? WHERE id = ?").run(b.archived ? 1 : 0, id);
    broadcast("focus.changed", { userId: me(c), live: liveOf(db, me(c)), activities: true }, me(c), c.get("clientId"), userGroupIds(db, me(c)));
    return c.json(mapActivity(db.prepare("SELECT * FROM break_activities WHERE id = ?").get(id) as Row));
  });

  app.delete("/focus/activities/:id", (c) => {
    const id = idParam(c);
    const r = db.prepare("SELECT * FROM break_activities WHERE id = ? AND user_id = ?").get(id, me(c)) as Row | undefined;
    if (!r) throw new HttpError(404, "not found");
    const used = db.prepare("SELECT 1 FROM focus_segments WHERE break_activity_id = ? LIMIT 1").get(id);
    if (used) db.prepare("UPDATE break_activities SET archived = 1 WHERE id = ?").run(id);
    else db.prepare("DELETE FROM break_activities WHERE id = ?").run(id);
    broadcast("focus.changed", { userId: me(c), live: liveOf(db, me(c)), activities: true }, me(c), c.get("clientId"), userGroupIds(db, me(c)));
    return c.json({ ok: true, archived: !!used });
  });

  app.get("/focus/recent-plans", (c) => {
    const rows = db
      .prepare(
        `SELECT s.id, r.work_min, r.break_min FROM focus_sessions s JOIN focus_rounds r ON r.session_id = s.id
         WHERE s.user_id = ? AND s.mode = 'timed' AND s.id IN (SELECT id FROM focus_sessions WHERE user_id = ? AND mode = 'timed' ORDER BY started_at DESC LIMIT 30)
         ORDER BY s.started_at DESC, r.idx`,
      )
      .all(me(c), me(c)) as Row[];
    const plans = new Map<number, FocusPlanRound[]>();
    for (const r of rows) {
      const list = plans.get(r.id) ?? [];
      list.push({ workMin: r.work_min, breakMin: r.break_min });
      plans.set(r.id, list);
    }
    const seen = new Set<string>();
    const out: FocusPlanRound[][] = [];
    for (const p of plans.values()) {
      if (p.length > 0) p[p.length - 1] = { ...p[p.length - 1], breakMin: null };
      const key = JSON.stringify(p);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(p);
      if (out.length === 5) break;
    }
    return c.json(out);
  });

  app.get("/focus/prefs", (c) => {
    const r = db.prepare("SELECT * FROM focus_prefs WHERE user_id = ?").get(me(c)) as Row | undefined;
    return c.json({ shareStats: true, checkMin: r?.check_min ?? checkMin(db, me(c)) });
  });

  app.patch("/focus/prefs", async (c) => {
    const b = await body(c);
    db.prepare("INSERT OR IGNORE INTO focus_prefs (user_id) VALUES (?)").run(me(c));
    if ("checkMin" in b) db.prepare("UPDATE focus_prefs SET check_min = ? WHERE user_id = ?").run(v.int(b.checkMin, "checkMin", 30, 480, false), me(c));
    const r = db.prepare("SELECT * FROM focus_prefs WHERE user_id = ?").get(me(c)) as Row;
    notifyFocus(me(c), liveOf(db, me(c)), me(c), c.get("clientId"));
    return c.json({ shareStats: true, checkMin: r.check_min });
  });

  app.get("/focus/stats", (c) => {
    const userId = c.req.query("userId") ? v.int(Number(c.req.query("userId")), "userId", 1, 1e9, false)! : me(c);
    const to = v.date(c.req.query("to"), "to") ?? today();
    const from = v.date(c.req.query("from"), "from") ?? addDays(to, -27);
    if (to < from) throw new HttpError(400, "to before from");
    if (Date.parse(to) - Date.parse(from) > 180 * 86_400_000) throw new HttpError(400, "range too long");
    const now = Date.now();
    const range = focusRange(db, userId, from, to, now);
    const stats = computeFocusStats(range.sessions, range.days, { from, to, firstDate: firstFocusDate(db, userId), now });
    const names = new Map(
      (db.prepare("SELECT id, name FROM break_activities WHERE user_id = ?").all(userId) as Row[]).map((r) => [r.id as number, r.name as string]),
    );
    for (const k of stats.breakKinds) k.name = k.activityId ? (names.get(k.activityId) ?? null) : null;
    return c.json(stats);
  });

  app.get("/focus/sharing", (c) => {
    const rows = db.prepare("SELECT id FROM users ORDER BY id").all() as Row[];
    return c.json(rows.map((r) => r.id as number));
  });

  app.get("/focus/range", (c) => {
    const from = v.date(c.req.query("from"), "from") ?? today();
    const to = v.date(c.req.query("to"), "to") ?? from;
    if (to < from) throw new HttpError(400, "to before from");
    if (Date.parse(to) - Date.parse(from) > 62 * 86_400_000) throw new HttpError(400, "range too long");
    if (settle(db, me(c))) notifyFocus(me(c), liveOf(db, me(c)), me(c), null);
    const out: FocusRange = focusRange(db, me(c), from, to);
    return c.json(out);
  });

  app.post("/focus/sessions", async (c) => {
    const b = await body(c);
    const { start, end } = localSpan(b);
    const taskId = taskIdOrNull(db, me(c), b.taskId);
    const note = b.note ? v.str(b.note, "note", 2000) : null;
    const id = tx(db, () => {
      const res = db
        .prepare("INSERT INTO focus_sessions (user_id, mode, status, started_at, ended_at) VALUES (?, 'open', 'finished', ?, ?)")
        .run(me(c), start, end);
      const sid = Number(res.lastInsertRowid);
      const round = db.prepare("INSERT INTO focus_rounds (session_id, idx, note) VALUES (?, 0, ?)").run(sid, note);
      db.prepare("INSERT INTO focus_segments (session_id, round_id, kind, started_at, ended_at, task_id) VALUES (?, ?, 'work', ?, ?, ?)").run(
        sid,
        Number(round.lastInsertRowid),
        start,
        end,
        taskId,
      );
      addSessionTask(db, sid, taskId);
      return sid;
    });
    logActivity(db, c, "focus.add", "focus", id, "çalışma süresi ekledi");
    notifyFocus(me(c), liveOf(db, me(c)), me(c), c.get("clientId"));
    return c.json(loadSession(db, sessionRow(db, id)!), 201);
  });

  app.patch("/focus/segments/:id", async (c) => {
    const id = idParam(c);
    const seg = db.prepare("SELECT * FROM focus_segments WHERE id = ?").get(id) as Row | undefined;
    if (!seg) throw new HttpError(404, "not found");
    ownFinished(db, c, seg.session_id);
    const b = await body(c);
    tx(db, () => {
      if ("date" in b || "startTime" in b || "endTime" in b) {
        const { start, end } = localSpan(b);
        db.prepare("UPDATE focus_segments SET started_at = ?, ended_at = ? WHERE id = ?").run(start, end, id);
      }
      if ("taskId" in b) {
        if (seg.kind !== "work") throw new HttpError(400, "only work time has a task");
        const taskId = taskIdOrNull(db, me(c), b.taskId);
        db.prepare("UPDATE focus_segments SET task_id = ? WHERE id = ?").run(taskId, id);
        addSessionTask(db, seg.session_id, taskId);
      }
      refreshBounds(db, seg.session_id);
    });
    notifyFocus(me(c), liveOf(db, me(c)), me(c), c.get("clientId"));
    return c.json(loadSession(db, sessionRow(db, seg.session_id)!));
  });

  app.delete("/focus/segments/:id", (c) => {
    const id = idParam(c);
    const seg = db.prepare("SELECT * FROM focus_segments WHERE id = ?").get(id) as Row | undefined;
    if (!seg) throw new HttpError(404, "not found");
    ownFinished(db, c, seg.session_id);
    const left = (db.prepare("SELECT count(*) AS n FROM focus_segments WHERE session_id = ?").get(seg.session_id) as Row).n;
    if (left <= 1) throw new HttpError(409, "delete the session instead");
    tx(db, () => {
      db.prepare("DELETE FROM focus_segments WHERE id = ?").run(id);
      refreshBounds(db, seg.session_id);
    });
    notifyFocus(me(c), liveOf(db, me(c)), me(c), c.get("clientId"));
    return c.json(loadSession(db, sessionRow(db, seg.session_id)!));
  });

  app.patch("/focus/rounds/:id", async (c) => {
    const id = idParam(c);
    const round = db.prepare("SELECT * FROM focus_rounds WHERE id = ?").get(id) as Row | undefined;
    if (!round) throw new HttpError(404, "not found");
    ownFinished(db, c, round.session_id);
    const b = await body(c);
    if ("note" in b) db.prepare("UPDATE focus_rounds SET note = ? WHERE id = ?").run(v.str(b.note ?? "", "note", 2000) || null, id);
    if ("lostMin" in b) db.prepare("UPDATE focus_rounds SET lost_min = ? WHERE id = ?").run(v.int(b.lostMin, "lostMin", 0, 600, false), id);
    notifyFocus(me(c), liveOf(db, me(c)), me(c), c.get("clientId"));
    return c.json(loadSession(db, sessionRow(db, round.session_id)!));
  });

  app.delete("/focus/sessions/:id", (c) => {
    const id = idParam(c);
    ownFinished(db, c, id);
    db.prepare("DELETE FROM focus_sessions WHERE id = ?").run(id);
    logActivity(db, c, "focus.delete", "focus", id, "bir çalışma kaydını sildi");
    notifyFocus(me(c), liveOf(db, me(c)), me(c), c.get("clientId"));
    return c.json({ ok: true });
  });

  return app;
}

