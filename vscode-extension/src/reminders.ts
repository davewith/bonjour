/**
 * Pure reminder scheduling logic — no VS Code imports, no I/O, clock injected.
 *
 * Model: reminders fire on wall-clock "slots" (startHour + k × interval) while
 * inside working hours. Persisted state records the last handled slot, so
 * missed slots never accumulate: at most one notification is ever pending.
 * All local-time boundaries are derived from the current timezone at each
 * evaluation, so timezone changes and DST transitions are handled naturally.
 */

export interface ReminderSettings {
  enabled: boolean;
  /** Minutes between slots; clamped to [5, 360]. */
  intervalMinutes: number;
  /** Working window start, local hour, inclusive (0-23). */
  startHour: number;
  /** Working window end, local hour, exclusive (1-24). */
  endHour: number;
  /** Snooze duration in minutes. */
  snoozeMinutes: number;
  /** Suppress reminders once today's goal is complete. */
  goalAware: boolean;
  /** Attempts needed today to count as done (0 = attempts do not count). */
  dailyAttemptTarget: number;
}

export interface ReminderState {
  paused: boolean;
  /** Epoch ms until which reminders are snoozed, or null. */
  snoozeUntil: number | null;
  /** Local date (YYYY-MM-DD) the learner chose to skip, or null. */
  skipDate: string | null;
  /** Epoch ms of the last slot a notification was shown for, or null. */
  lastHandledSlot: number | null;
}

export interface EvaluateInput {
  now: number;
  state: ReminderState;
  settings: ReminderSettings;
  /** Whether the VS Code window is focused (deferred notifications). */
  focused: boolean;
  /**
   * Today's goal completion, or null when data has not been fetched yet.
   * A due reminder with unknown goal status returns `check` so the caller can
   * load data once and re-evaluate.
   */
  goalComplete: boolean | null;
}

export interface DecisionEffects {
  clearSkip?: boolean;
  clearSnooze?: boolean;
  /** One-time init: persist that everything up to this instant is handled. */
  setLastHandled?: number;
}

export type IdleReason = "disabled" | "paused";

export type WaitReason =
  | "outside-hours"
  | "snoozed"
  | "skip-today"
  | "goal-complete"
  | "unfocused"
  | "waiting-for-slot";

export type ReminderDecision =
  | { kind: "idle"; reason: IdleReason }
  | { kind: "wait"; at: number; reason: WaitReason; effects?: DecisionEffects }
  | { kind: "check"; reason: "due" }
  | {
      kind: "fire";
      at: number;
      slot: number;
      reason: "slot-due" | "snooze-expired";
      effects?: DecisionEffects;
    };

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Local calendar date key (YYYY-MM-DD) for an epoch instant. */
export function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Shift a YYYY-MM-DD key by whole days (day arithmetic in UTC, DST-safe). */
export function addDaysToDateKey(key: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) throw new Error(`invalid date key: ${key}`);
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const shifted = new Date(Date.UTC(y, m - 1, d + days));
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(
    shifted.getUTCDate(),
  )}`;
}

/** Epoch ms of a local wall-clock time (V8 normalises DST gaps/overlaps). */
export function atLocal(
  year: number,
  monthIndex: number,
  day: number,
  hour: number,
  minute = 0,
): number {
  return new Date(year, monthIndex, day, hour, minute, 0, 0).getTime();
}

export interface WindowBounds {
  /** Start of today's working window (local). */
  start: number;
  /** End of today's working window (exclusive, local). */
  end: number;
  /** Start of tomorrow's working window (local). */
  tomorrowStart: number;
}

export function windowBounds(now: number, settings: ReminderSettings): WindowBounds {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = d.getMonth();
  const day = d.getDate();
  return {
    start: atLocal(y, m, day, settings.startHour),
    end: atLocal(y, m, day, settings.endHour),
    tomorrowStart: atLocal(y, m, day + 1, settings.startHour),
  };
}

/** Most recent slot at or before `now`, or null if none exists today. */
export function mostRecentSlot(now: number, settings: ReminderSettings): number | null {
  const d = new Date(now);
  const minutesOfDay = d.getHours() * 60 + d.getMinutes();
  const startMinutes = settings.startHour * 60;
  if (minutesOfDay < startMinutes) return null;
  const elapsed = minutesOfDay - startMinutes;
  const index = Math.floor(elapsed / settings.intervalMinutes);
  const slotMinutes = startMinutes + index * settings.intervalMinutes;
  if (slotMinutes >= settings.endHour * 60) return null;
  let slot = atLocal(
    d.getFullYear(),
    d.getMonth(),
    d.getDate(),
    Math.floor(slotMinutes / 60),
    slotMinutes % 60,
  );
  if (slot > now) {
    // DST overlap can map a wall-clock slot slightly after `now`; step back.
    const previous = slotMinutes - settings.intervalMinutes;
    if (previous < startMinutes) return null;
    slot = atLocal(
      d.getFullYear(),
      d.getMonth(),
      d.getDate(),
      Math.floor(previous / 60),
      previous % 60,
    );
    if (slot > now) return null;
  }
  return slot;
}

/**
 * Next slot strictly after `now` inside today's window, otherwise the start
 * of tomorrow's window.
 */
export function nextSlotAfter(now: number, settings: ReminderSettings): number {
  const bounds = windowBounds(now, settings);
  const slot = mostRecentSlot(now, settings);
  if (slot === null) return bounds.start;
  const slotDate = new Date(slot);
  const slotMinutes = slotDate.getHours() * 60 + slotDate.getMinutes();
  const nextMinutes = slotMinutes + settings.intervalMinutes;
  if (nextMinutes < settings.endHour * 60) {
    const d = new Date(now);
    const candidate = atLocal(
      d.getFullYear(),
      d.getMonth(),
      d.getDate(),
      Math.floor(nextMinutes / 60),
      nextMinutes % 60,
    );
    if (candidate > now && candidate < bounds.end) return candidate;
  }
  return bounds.tomorrowStart;
}

/**
 * Validate/normalise raw settings. Returns null when the configuration is
 * unusable (callers treat that as "reminders disabled").
 */
export function normalizeReminderSettings(raw: {
  enabled?: unknown;
  intervalMinutes?: unknown;
  startHour?: unknown;
  endHour?: unknown;
  snoozeMinutes?: unknown;
  goalAware?: unknown;
  dailyAttemptTarget?: unknown;
}): ReminderSettings | null {
  const num = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const bool = (value: unknown, fallback: boolean): boolean =>
    typeof value === "boolean" ? value : fallback;

  const settings: ReminderSettings = {
    enabled: bool(raw.enabled, true),
    intervalMinutes: Math.min(360, Math.max(5, Math.round(num(raw.intervalMinutes, 60)))),
    startHour: Math.min(23, Math.max(0, Math.round(num(raw.startHour, 9)))),
    endHour: Math.min(24, Math.max(1, Math.round(num(raw.endHour, 18)))),
    snoozeMinutes: Math.min(1440, Math.max(1, Math.round(num(raw.snoozeMinutes, 60)))),
    goalAware: bool(raw.goalAware, true),
    dailyAttemptTarget: Math.max(0, Math.round(num(raw.dailyAttemptTarget, 0))),
  };
  if (!settings.enabled) return settings;
  if (settings.endHour <= settings.startHour) return null;
  if (settings.intervalMinutes >= (settings.endHour - settings.startHour) * 60) {
    // Interval longer than the working window would never produce a slot.
    return null;
  }
  return settings;
}

/**
 * Robustly rehydrate persisted state (survives restarts; ignores corrupt
 * fields rather than failing).
 */
export function parseStoredState(raw: unknown): ReminderState {
  if (!raw || typeof raw !== "object") return defaultReminderState();
  const record = raw as Record<string, unknown>;
  return {
    paused: record["paused"] === true,
    snoozeUntil:
      typeof record["snoozeUntil"] === "number" && Number.isFinite(record["snoozeUntil"])
        ? record["snoozeUntil"]
        : null,
    skipDate:
      typeof record["skipDate"] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(record["skipDate"])
        ? record["skipDate"]
        : null,
    lastHandledSlot:
      typeof record["lastHandledSlot"] === "number" &&
      Number.isFinite(record["lastHandledSlot"])
        ? record["lastHandledSlot"]
        : null,
  };
}

export function defaultReminderState(): ReminderState {
  return {
    paused: false,
    snoozeUntil: null,
    skipDate: null,
    lastHandledSlot: null,
  };
}

/** Count attempts created on the local date of `now` (capped by feed size). */
export function countAttemptsToday(
  recentAttempts: Array<{ createdAt: string }>,
  now: number,
): number {
  const today = localDateKey(now);
  let count = 0;
  for (const attempt of recentAttempts) {
    const parsed = Date.parse(attempt.createdAt);
    if (Number.isFinite(parsed) && localDateKey(parsed) === today) count += 1;
  }
  return count;
}

export interface GoalInput {
  /** Recent sessions (newest first); only `endedAt` matters. */
  sessions: Array<{ endedAt: string | null }>;
  attemptsToday: number;
  now: number;
  dailyAttemptTarget: number;
}

/**
 * Today's learning goal is complete when a session was completed today, or
 * (optionally) when enough attempts were recorded today.
 */
export function isGoalComplete(input: GoalInput): boolean {
  const today = localDateKey(input.now);
  for (const session of input.sessions) {
    if (!session.endedAt) continue;
    const parsed = Date.parse(session.endedAt);
    if (Number.isFinite(parsed) && localDateKey(parsed) === today) return true;
  }
  if (input.dailyAttemptTarget > 0 && input.attemptsToday >= input.dailyAttemptTarget) {
    return true;
  }
  return false;
}

export interface ReminderMessageData {
  dueCount: number;
  openMistakes: number;
  attemptsToday: number;
}

/** Contextual notification text built from real learner data. */
export function reminderMessage(snapshot: ReminderMessageData | null): string {
  if (!snapshot) return "French practice time";
  const parts: string[] = [];
  if (snapshot.dueCount > 0) {
    parts.push(`${snapshot.dueCount} review${snapshot.dueCount === 1 ? "" : "s"} due`);
  }
  if (snapshot.openMistakes > 0) {
    parts.push(
      `${snapshot.openMistakes} open mistake${snapshot.openMistakes === 1 ? "" : "s"}`,
    );
  }
  const attempts = `${snapshot.attemptsToday} attempt${snapshot.attemptsToday === 1 ? "" : "s"} today`;
  if (parts.length > 0) return `French: ${parts.join(" · ")} — ${attempts}`;
  if (snapshot.attemptsToday > 0) return `French: ${attempts} — keep it going`;
  return "French practice time";
}

/**
 * Decide what the scheduler should do at `now`.
 *
 * The caller applies `effects` to the persisted state after acting on a
 * decision; the function itself never mutates its inputs.
 *
 * On a fresh state (lastHandledSlot === null) the decision carries
 * `setLastHandled: now` so the caller persists "everything before activation
 * is handled" exactly once — the first slot *after* activation then fires,
 * and no startup backlog can accrue.
 */
export function evaluate(input: EvaluateInput): ReminderDecision {
  const decision = evaluateInner(input);
  // `idle` has nothing to persist; `check` re-evaluates with the same state
  // and the follow-up decision carries the init effect.
  if (decision.kind === "idle" || decision.kind === "check") return decision;
  if (input.state.lastHandledSlot !== null) return decision;
  return {
    ...decision,
    effects: { ...(decision.effects ?? {}), setLastHandled: input.now },
  };
}

function evaluateInner(input: EvaluateInput): ReminderDecision {
  const { now, state, settings, focused } = input;
  if (!settings.enabled) return { kind: "idle", reason: "disabled" };
  if (state.paused) return { kind: "idle", reason: "paused" };

  const effects: DecisionEffects = {};
  if (state.skipDate !== null) {
    const today = localDateKey(now);
    if (state.skipDate >= today) {
      const until = atLocalDateKeyHour(addDaysToDateKey(state.skipDate, 1), settings.startHour);
      return { kind: "wait", at: until, reason: "skip-today", effects };
    }
    effects.clearSkip = true;
  }

  if (state.snoozeUntil !== null && now < state.snoozeUntil) {
    return { kind: "wait", at: state.snoozeUntil, reason: "snoozed", effects };
  }

  const bounds = windowBounds(now, settings);
  if (now < bounds.start) {
    return { kind: "wait", at: bounds.start, reason: "outside-hours", effects };
  }
  if (now >= bounds.end) {
    return { kind: "wait", at: bounds.tomorrowStart, reason: "outside-hours", effects };
  }

  // Inside the working window.
  const snoozed = state.snoozeUntil !== null && now >= state.snoozeUntil;
  const slot = mostRecentSlot(now, settings);
  const handled = state.lastHandledSlot ?? now;
  const slotDue = slot !== null && slot > handled;

  if (!snoozed && !slotDue) {
    return {
      kind: "wait",
      at: nextSlotAfter(now, settings),
      reason: "waiting-for-slot",
      effects,
    };
  }

  // Something is due: defer while unfocused (never accumulate a backlog).
  if (!focused) {
    return { kind: "wait", at: now, reason: "unfocused", effects };
  }

  if (input.goalComplete === null) {
    return { kind: "check", reason: "due" };
  }

  const withSnoozeEffect: DecisionEffects = { ...effects };
  if (snoozed) withSnoozeEffect.clearSnooze = true;

  if (settings.goalAware && input.goalComplete) {
    return {
      kind: "wait",
      at: bounds.tomorrowStart,
      reason: "goal-complete",
      effects: withSnoozeEffect,
    };
  }

  return {
    kind: "fire",
    at: now,
    slot: slot ?? handled,
    reason: snoozed && !slotDue ? "snooze-expired" : "slot-due",
    effects: withSnoozeEffect,
  };
}

function atLocalDateKeyHour(dateKey: string, hour: number): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) throw new Error(`invalid date key: ${dateKey}`);
  return atLocal(Number(match[1]), Number(match[2]) - 1, Number(match[3]), hour);
}
