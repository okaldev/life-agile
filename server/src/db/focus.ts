import type { FocusLive, FocusRange, FocusReminder, FocusRound, FocusSegment, FocusSession } from "../../../shared/types.ts";
import type { PushPayload } from "../jobs/push.ts";
import {
  blockEnd,
  breakEnd,
  dayList,
  splitByDay,
  breakState,
  checkAt,
  checkState,
  needsCheck,
  REVIEW_NUDGE_MIN,
  roundWorkMs,
  totals,
} from "../domain/focus.ts";
import { addDays, localToUtc, today } from "../domain/time.ts";
import type { DB } from "./db.ts";

type Row = Record<string, any>;

export function mapSegment(r: Row): FocusSegment {
  return {
    id: r.id,
    roundId: r.round_id,
    kind: r.kind,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    taskId: r.task_id,
    reason: r.reason,
    breakCategory: r.break_category,
    breakActivityId: r.break_activity_id,
    note: r.note,
  };
}

function segmentsOf(db: DB, sessionId: number): FocusSegment[] {
  return (db.prepare("SELECT * FROM focus_segments WHERE session_id = ? ORDER BY started_at, id").all(sessionId) as Row[]).map(mapSegment);
}

function roundsOf(db: DB, sessionId: number): FocusRound[] {
  const rows = db.prepare("SELECT * FROM focus_rounds WHERE session_id = ? ORDER BY idx").all(sessionId) as Row[];
  const results = db
    .prepare("SELECT r.* FROM focus_task_results r JOIN focus_rounds o ON o.id = r.round_id WHERE o.session_id = ?")
    .all(sessionId) as Row[];
  return rows.map((r) => ({
    id: r.id,
    idx: r.idx,
    workMin: r.work_min,
    breakMin: r.break_min,
    extraMin: r.extra_min,
    lostMin: r.lost_min,
    note: r.note,
    results: results.filter((x) => x.round_id === r.id).map((x) => ({ taskId: x.task_id, outcome: x.outcome, note: x.note })),
  }));
}

function remindersOf(db: DB, sessionId: number): FocusReminder[] {
  return (db.prepare("SELECT * FROM focus_reminders WHERE session_id = ? ORDER BY remind_at").all(sessionId) as Row[]).map((r) => ({
    id: r.id,
    remindAt: r.remind_at,
    note: r.note,
    sentAt: r.sent_at,
  }));
}

export function checkMin(db: DB, userId: number): number {
  return (db.prepare("SELECT check_min FROM focus_prefs WHERE user_id = ?").get(userId) as Row | undefined)?.check_min ?? 120;
}

export function sessionRow(db: DB, id: number): Row | undefined {
  return db.prepare("SELECT * FROM focus_sessions WHERE id = ?").get(id) as Row | undefined;
}

export function activeRow(db: DB, userId: number): Row | undefined {
  return db.prepare("SELECT * FROM focus_sessions WHERE user_id = ? AND status = 'active'").get(userId) as Row | undefined;
}

export function loadSession(db: DB, r: Row, now = Date.now()): FocusSession {
  const segments = segmentsOf(db, r.id);
  const rounds = roundsOf(db, r.id);
  const lost = rounds.reduce((s, x) => s + x.lostMin, 0);
  const t = totals(segments, lost, now);
  const taskIds = (db.prepare("SELECT task_id FROM focus_session_tasks WHERE session_id = ? ORDER BY rowid").all(r.id) as Row[]).map(
    (x) => x.task_id,
  );
  return {
    id: r.id,
    userId: r.user_id,
    mode: r.mode,
    status: r.status,
    phase: r.phase,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    expectedMin: r.expected_min,
    blockId: r.block_id,
    cancelReason: r.cancel_reason,
    note: r.note,
    taskIds,
    rounds,
    segments,
    reminders: remindersOf(db, r.id),
    lastConfirmedAt: r.last_confirmed_at,
    ...t,
  };
}

export function currentRound(s: FocusSession): FocusRound {
  const last = s.segments[s.segments.length - 1];
  return s.rounds.find((r) => r.id === last?.roundId) ?? s.rounds[0];
}

export function nextRound(s: FocusSession): FocusRound | undefined {
  const cur = currentRound(s);
  return s.rounds.find((r) => r.idx === cur.idx + 1);
}

function firstCheckMin(db: DB, s: FocusSession): number {
  return s.expectedMin ?? checkMin(db, s.userId);
}

function breakEndOf(s: FocusSession): number | null {
  const open = openSegment(s);
  if (s.phase !== "break" || open?.kind !== "break") return null;
  const min = currentRound(s).breakMin;
  return min === null ? null : breakEnd(open.startedAt, min);
}

export function openSegment(s: FocusSession): FocusSegment | undefined {
  return s.segments.find((x) => x.endedAt === null);
}

export function lastTaskId(s: FocusSession): number | null {
  const work = s.segments.filter((x) => x.kind === "work");
  return work.length ? work[work.length - 1].taskId : null;
}

export function liveOf(db: DB, userId: number, now = Date.now()): FocusLive | null {
  const r = activeRow(db, userId);
  if (!r) return null;
  const s = loadSession(db, r, now);
  const open = openSegment(s);
  const round = currentRound(s);
  const last = s.segments[s.segments.length - 1];
  let blockEndsAt: string | null = null;
  if (s.mode === "timed" && open?.kind === "work" && round.workMin !== null) {
    const closed = roundWorkMs(
      s.segments.filter((x) => x.endedAt !== null),
      round.id,
      now,
    );
    blockEndsAt = new Date(blockEnd(round.workMin + round.extraMin, closed, open.startedAt)).toISOString();
  }
  const breakEndsAt = breakEndOf(s);
  const check = needsCheck(s.mode, s.phase) ? checkAt(s.startedAt, s.lastConfirmedAt, firstCheckMin(db, s)) : null;
  const reminder = s.reminders.find((x) => x.sentAt === null);
  return {
    userId,
    sessionId: s.id,
    mode: s.mode,
    phase: s.phase!,
    startedAt: s.startedAt,
    taskId: open?.kind === "work" ? open.taskId : lastTaskId(s),
    phaseStartedAt: open?.startedAt ?? last?.endedAt ?? s.startedAt,
    blockEndsAt,
    breakEndsAt: breakEndsAt === null ? null : new Date(breakEndsAt).toISOString(),
    checkAt: check === null ? null : new Date(check).toISOString(),
    nextReminderAt: reminder?.remindAt ?? null,
    roundIdx: round.idx,
    roundCount: s.rounds.length,
    workMs: s.workMs,
    at: new Date(now).toISOString(),
  };
}

export function listLive(db: DB, now = Date.now()): FocusLive[] {
  const users = db.prepare("SELECT user_id FROM focus_sessions WHERE status = 'active'").all() as Row[];
  return users.map((u) => liveOf(db, u.user_id, now)).filter((x): x is FocusLive => x !== null);
}

export function settle(db: DB, userId: number, now = Date.now()): boolean {
  const r = activeRow(db, userId);
  if (!r || r.mode !== "timed" || r.phase !== "work") return false;
  const s = loadSession(db, r, now);
  const open = openSegment(s);
  const round = currentRound(s);
  if (!open || open.kind !== "work" || round.workMin === null) return false;
  const closed = roundWorkMs(
    s.segments.filter((x) => x.endedAt !== null),
    round.id,
    now,
  );
  const end = blockEnd(round.workMin + round.extraMin, closed, open.startedAt);
  if (end > now) return false;
  const iso = new Date(end).toISOString();
  db.prepare("UPDATE focus_segments SET ended_at = ? WHERE id = ?").run(iso, open.id);
  db.prepare("UPDATE focus_sessions SET phase = 'review', updated_at = ? WHERE id = ?").run(new Date(now).toISOString(), r.id);
  return true;
}

export function settleAll(db: DB, now = Date.now()): number[] {
  const users = db.prepare("SELECT user_id FROM focus_sessions WHERE status = 'active' AND mode = 'timed' AND phase = 'work'").all() as Row[];
  return users.map((u) => u.user_id as number).filter((id) => settle(db, id, now));
}

export function autoStop(db: DB, sessionId: number, endAt: string, limitAt: string | null, now = Date.now()): void {
  db.prepare("DELETE FROM focus_segments WHERE session_id = ? AND started_at > ?").run(sessionId, endAt);
  db.prepare("UPDATE focus_segments SET ended_at = ? WHERE session_id = ? AND (ended_at IS NULL OR ended_at > ?)").run(endAt, sessionId, endAt);
  db.prepare(
    `UPDATE focus_sessions SET status = 'auto_stopped', phase = NULL, ended_at = ?, stop_limit_at = ?, stop_resolved = ?, updated_at = ?
     WHERE id = ?`,
  ).run(endAt, limitAt, limitAt ? 0 : 1, new Date(now).toISOString(), sessionId);
}

export interface FocusPush {
  key: string;
  userId: number;
  payload: PushPayload;
}

const MIN = 60_000;

export function focusTick(db: DB, now = Date.now()): { changed: Set<number>; pushes: FocusPush[] } {
  const changed = new Set<number>();
  const pushes: FocusPush[] = [];
  const iso = (ms: number) => new Date(ms).toISOString();
  for (const userId of settleAll(db, now)) {
    changed.add(userId);
    const s = loadSession(db, activeRow(db, userId)!, now);
    const round = currentRound(s);
    pushes.push({
      key: `focus-block:${round.id}:${round.extraMin}`,
      userId,
      payload: { title: "Blok bitti", body: "Bu blokta ne yaptın? Yaz, sonra araya geç.", url: "/zaman", tag: "focus" },
    });
  }
  const rows = db.prepare("SELECT * FROM focus_sessions WHERE status = 'active'").all() as Row[];
  for (const r of rows) {
    const s = loadSession(db, r, now);
    const userId = s.userId;
    if (s.phase === "break") {
      const end = breakEndOf(s);
      if (end === null) continue;
      const st = breakState(end, now);
      if (st === "over")
        pushes.push({
          key: `focus-break:${openSegment(s)!.id}`,
          userId,
          payload: { title: "Ara bitti", body: "Arada ne yaptın? Yaz ve sonraki tura başla.", url: "/zaman", tag: "focus" },
        });
      if (st === "stop") {
        autoStop(db, s.id, iso(end), null, now);
        changed.add(userId);
        pushes.push({
          key: `focus-auto:${s.id}`,
          userId,
          payload: { title: "Oturum kapandı", body: "Ara çok uzadığı için oturum aranın sonunda kapandı.", url: "/zaman", tag: "focus" },
        });
      }
      continue;
    }
    if (needsCheck(s.mode, s.phase)) {
      const at = checkAt(s.startedAt, s.lastConfirmedAt, firstCheckMin(db, s));
      const st = checkState(at, now);
      if (st === "ask")
        pushes.push({
          key: `focus-check:${s.id}:${at}`,
          userId,
          payload: {
            title: s.phase === "interrupted" ? "Kesinti uzun sürdü" : "Hâlâ çalışıyor musun?",
            body: "15 dakika içinde cevap gelmezse oturum son onay anında kapanır.",
            url: "/zaman",
            tag: "focus",
          },
        });
      if (st === "stop") {
        autoStop(db, s.id, s.lastConfirmedAt ?? s.startedAt, iso(at), now);
        changed.add(userId);
        pushes.push({
          key: `focus-auto:${s.id}`,
          userId,
          payload: { title: "Oturum kapandı", body: "Cevap gelmedi. Ne zaman bitirdiğini uygulamada yaz.", url: "/zaman", tag: "focus" },
        });
      }
    }
    if (s.phase === "review") {
      const last = s.segments[s.segments.length - 1];
      const since = Date.parse(last?.endedAt ?? s.startedAt);
      if (now - since >= REVIEW_NUDGE_MIN * MIN)
        pushes.push({
          key: `focus-review:${currentRound(s).id}`,
          userId,
          payload: { title: "Blok değerlendirmesi bekliyor", body: "Bu blokta ne yaptın?", url: "/zaman", tag: "focus" },
        });
    }
    for (const rem of s.reminders) {
      if (rem.sentAt !== null || Date.parse(rem.remindAt) > now) continue;
      db.prepare("UPDATE focus_reminders SET sent_at = ? WHERE id = ?").run(iso(now), rem.id);
      changed.add(userId);
      pushes.push({
        key: `focus-remind:${rem.id}`,
        userId,
        payload: { title: "Hatırlatma", body: rem.note || "İstediğin saat geldi.", url: "/zaman", tag: "focus-remind" },
      });
    }
  }
  return { changed, pushes };
}

export function sessionsBetween(db: DB, userId: number, from: string, to: string, now = Date.now()): FocusSession[] {
  const startIso = localToUtc(from, "00:00").toISOString();
  const endIso = localToUtc(addDays(to, 1), "00:00").toISOString();
  const rows = db
    .prepare(
      `SELECT * FROM focus_sessions WHERE user_id = ? AND started_at < ? AND (ended_at IS NULL OR ended_at >= ?)
       ORDER BY started_at`,
    )
    .all(userId, endIso, startIso) as Row[];
  return rows.map((r) => loadSession(db, r, now));
}

export function focusRange(db: DB, userId: number, from: string, to: string, now = Date.now()): FocusRange {
  const sessions = sessionsBetween(db, userId, from, to, now);
  const byDay = splitByDay(
    sessions.flatMap((s) => s.segments),
    now,
  );
  for (const s of sessions)
    for (const round of s.rounds) {
      if (!round.lostMin) continue;
      const work = s.segments.filter((x) => x.kind === "work" && x.roundId === round.id);
      const last = work[work.length - 1];
      if (!last) continue;
      const day = today(new Date(last.endedAt ?? now));
      const t = byDay.get(day);
      if (t) t.workMs = Math.max(0, t.workMs - round.lostMin * MIN);
    }
  return { days: dayList(byDay, from, to), sessions };
}

export function sprintFocus(db: DB, viewerId: number, from: string, to: string, perUser: { userId: number; doneSp: number }[], now = Date.now()) {
  const all = (db.prepare("SELECT id FROM users ORDER BY id").all() as Row[]).map((r) => ({
    userId: r.id as number,
    doneSp: perUser.find((p) => p.userId === r.id)?.doneSp ?? 0,
  }));
  return {
    users: all.map((p) => {
      if (p.userId !== viewerId && !sharesStats(db, p.userId)) return { userId: p.userId, workMs: null, doneSp: p.doneSp, spPerHour: null };
      const end = today(new Date(now)) < to ? today(new Date(now)) : to;
      const workMs = end < from ? 0 : focusRange(db, p.userId, from, end, now).days.reduce((s, d) => s + d.workMs, 0);
      const hours = workMs / 3_600_000;
      return { userId: p.userId, workMs, doneSp: p.doneSp, spPerHour: hours >= 0.5 ? Math.round((p.doneSp / hours) * 100) / 100 : null };
    }),
  };
}

export function sharesStats(db: DB, userId: number): boolean {
  return !!(db.prepare("SELECT share_stats FROM focus_prefs WHERE user_id = ?").get(userId) as Row | undefined)?.share_stats;
}

export function firstFocusDate(db: DB, userId: number): string | null {
  const r = db.prepare("SELECT min(started_at) AS at FROM focus_sessions WHERE user_id = ?").get(userId) as Row | undefined;
  return r?.at ? today(new Date(r.at)) : null;
}
