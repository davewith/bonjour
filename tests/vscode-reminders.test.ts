import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addDaysToDateKey,
  countAttemptsToday,
  defaultReminderState,
  evaluate,
  isGoalComplete,
  localDateKey,
  mostRecentSlot,
  nextSlotAfter,
  normalizeReminderSettings,
  parseStoredState,
  reminderMessage,
  windowBounds,
  type ReminderSettings,
  type ReminderState,
} from "../vscode-extension/src/reminders.js";

const ORIGINAL_TZ = process.env["TZ"];

function setTz(tz: string): void {
  process.env["TZ"] = tz;
}

beforeAll(() => {
  setTz("Europe/Paris");
});

afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env["TZ"];
  else process.env["TZ"] = ORIGINAL_TZ;
});

function settings(overrides: Record<string, unknown> = {}): ReminderSettings {
  const result = normalizeReminderSettings({
    enabled: true,
    intervalMinutes: 60,
    startHour: 9,
    endHour: 18,
    snoozeMinutes: 60,
    goalAware: true,
    dailyAttemptTarget: 0,
    ...overrides,
  });
  expect(result).not.toBeNull();
  return result!;
}

function state(overrides: Partial<ReminderState> = {}): ReminderState {
  return { ...defaultReminderState(), ...overrides };
}

/** Local wall-clock instant helper (tests run under Europe/Paris). */
function local(y: number, m: number, d: number, h: number, min = 0): number {
  return new Date(y, m - 1, d, h, min).getTime();
}

describe("normalizeReminderSettings", () => {
  it("applies defaults for an empty configuration", () => {
    const s = normalizeReminderSettings({});
    expect(s).toEqual({
      enabled: true,
      intervalMinutes: 60,
      startHour: 9,
      endHour: 18,
      snoozeMinutes: 60,
      goalAware: true,
      dailyAttemptTarget: 0,
    });
  });

  it("rejects an empty working window", () => {
    expect(normalizeReminderSettings({ startHour: 18, endHour: 18 })).toBeNull();
    expect(normalizeReminderSettings({ startHour: 20, endHour: 9 })).toBeNull();
  });

  it("rejects an interval longer than the working window", () => {
    expect(
      normalizeReminderSettings({ startHour: 9, endHour: 10, intervalMinutes: 60 }),
    ).toBeNull();
  });

  it("clamps out-of-range values", () => {
    const s = normalizeReminderSettings({
      intervalMinutes: 1,
      startHour: -3,
      endHour: 99,
      snoozeMinutes: 0,
      dailyAttemptTarget: -5,
    })!;
    expect(s.intervalMinutes).toBe(5);
    expect(s.startHour).toBe(0);
    expect(s.endHour).toBe(24);
    expect(s.snoozeMinutes).toBe(1);
    expect(s.dailyAttemptTarget).toBe(0);
  });

  it("returns a disabled settings object (not null) when disabled", () => {
    const s = normalizeReminderSettings({ enabled: false, startHour: 18, endHour: 9 });
    expect(s).not.toBeNull();
    expect(s!.enabled).toBe(false);
  });
});

describe("date helpers", () => {
  it("builds local date keys", () => {
    expect(localDateKey(local(2026, 6, 17, 23, 30))).toBe("2026-06-17");
    expect(localDateKey(local(2026, 6, 18, 0, 5))).toBe("2026-06-18");
  });

  it("adds days across month and year boundaries", () => {
    expect(addDaysToDateKey("2026-01-31", 1)).toBe("2026-02-01");
    expect(addDaysToDateKey("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDaysToDateKey("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("rejects malformed date keys", () => {
    expect(() => addDaysToDateKey("nope", 1)).toThrow();
  });
});

describe("slot math", () => {
  const s = settings();

  it("finds the most recent slot inside the window", () => {
    expect(mostRecentSlot(local(2026, 6, 17, 10, 30), s)).toBe(local(2026, 6, 17, 10, 0));
    expect(mostRecentSlot(local(2026, 6, 17, 9, 0), s)).toBe(local(2026, 6, 17, 9, 0));
  });

  it("returns null before the window opens", () => {
    expect(mostRecentSlot(local(2026, 6, 17, 8, 59), s)).toBeNull();
  });

  it("honours non-hourly intervals", () => {
    const half = settings({ intervalMinutes: 30 });
    expect(mostRecentSlot(local(2026, 6, 17, 10, 45), half)).toBe(
      local(2026, 6, 17, 10, 30),
    );
  });

  it("computes the next slot, rolling to tomorrow after the window", () => {
    expect(nextSlotAfter(local(2026, 6, 17, 10, 30), s)).toBe(local(2026, 6, 17, 11, 0));
    expect(nextSlotAfter(local(2026, 6, 17, 17, 30), s)).toBe(local(2026, 6, 18, 9, 0));
  });
});

describe("evaluate: idle and window boundaries", () => {
  const s = settings();

  it("is idle when disabled", () => {
    const disabled = normalizeReminderSettings({ enabled: false })!;
    const decision = evaluate({
      now: local(2026, 6, 17, 12, 0),
      state: state(),
      settings: disabled,
      focused: true,
      goalComplete: false,
    });
    expect(decision).toEqual({ kind: "idle", reason: "disabled" });
  });

  it("is idle when paused (persisted pause survives restarts)", () => {
    const decision = evaluate({
      now: local(2026, 6, 17, 12, 0),
      state: state({ paused: true }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(decision).toEqual({ kind: "idle", reason: "paused" });
  });

  it("waits until the window opens in the morning", () => {
    const now = local(2026, 6, 17, 7, 0);
    const decision = evaluate({
      now,
      state: state(),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(decision).toMatchObject({
      kind: "wait",
      reason: "outside-hours",
      at: local(2026, 6, 17, 9, 0),
    });
  });

  it("waits until tomorrow once the window closes", () => {
    const now = local(2026, 6, 17, 19, 0);
    const decision = evaluate({
      now,
      state: state(),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(decision).toMatchObject({
      kind: "wait",
      reason: "outside-hours",
      at: local(2026, 6, 18, 9, 0),
    });
  });

  it("does not fire immediately after a fresh start (no backlog)", () => {
    const now = local(2026, 6, 17, 10, 30);
    const decision = evaluate({
      now,
      state: state({ lastHandledSlot: null }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(decision).toMatchObject({
      kind: "wait",
      reason: "waiting-for-slot",
      at: local(2026, 6, 17, 11, 0),
    });
  });

  it("initialises the handled slot once, then fires on the next slot", () => {
    // Regression: with a fresh state every evaluation used to compare the
    // slot against "now", so a reminder could never fire after activation.
    const activation = local(2026, 6, 17, 10, 30);
    const first = evaluate({
      now: activation,
      state: state({ lastHandledSlot: null }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(first).toMatchObject({ kind: "wait", reason: "waiting-for-slot" });
    expect(first).toHaveProperty("effects.setLastHandled", activation);

    // Caller persists the init effect…
    const initialised = state({ lastHandledSlot: activation });
    const nextSlot = evaluate({
      now: local(2026, 6, 17, 11, 0) + 5_000,
      state: initialised,
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(nextSlot).toMatchObject({
      kind: "fire",
      slot: local(2026, 6, 17, 11, 0),
    });

    // …and a later evaluation without the effect still waits (idempotent).
    const stillFresh = evaluate({
      now: local(2026, 6, 17, 11, 0) + 5_000,
      state: state({ lastHandledSlot: null }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(stillFresh).toMatchObject({ kind: "wait" });
    expect(stillFresh).toHaveProperty("effects.setLastHandled");
  });

  it("waits when the current slot was already handled", () => {
    const now = local(2026, 6, 17, 10, 5);
    const decision = evaluate({
      now,
      state: state({ lastHandledSlot: local(2026, 6, 17, 10, 0) }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(decision).toMatchObject({ kind: "wait", reason: "waiting-for-slot" });
  });
});

describe("evaluate: due slots, goal awareness and focus", () => {
  const s = settings();
  const handled = local(2026, 6, 17, 9, 0);
  const now = local(2026, 6, 17, 10, 5);

  it("checks goal data when a slot is due", () => {
    const decision = evaluate({
      now,
      state: state({ lastHandledSlot: handled }),
      settings: s,
      focused: true,
      goalComplete: null,
    });
    expect(decision).toEqual({ kind: "check", reason: "due" });
  });

  it("fires when the goal is not complete", () => {
    const decision = evaluate({
      now,
      state: state({ lastHandledSlot: handled }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(decision).toMatchObject({
      kind: "fire",
      reason: "slot-due",
      slot: local(2026, 6, 17, 10, 0),
    });
  });

  it("suppresses the rest of the day once the goal is complete", () => {
    const decision = evaluate({
      now,
      state: state({ lastHandledSlot: handled }),
      settings: s,
      focused: true,
      goalComplete: true,
    });
    expect(decision).toMatchObject({
      kind: "wait",
      reason: "goal-complete",
      at: local(2026, 6, 18, 9, 0),
    });
  });

  it("ignores goal completion when goalAware is off", () => {
    const decision = evaluate({
      now,
      state: state({ lastHandledSlot: handled }),
      settings: settings({ goalAware: false }),
      focused: true,
      goalComplete: true,
    });
    expect(decision).toMatchObject({ kind: "fire", reason: "slot-due" });
  });

  it("defers while unfocused without needing data (no backlog on return)", () => {
    const decision = evaluate({
      now,
      state: state({ lastHandledSlot: handled }),
      settings: s,
      focused: false,
      goalComplete: null,
    });
    expect(decision).toMatchObject({ kind: "wait", reason: "unfocused" });
    // Three slots may have passed; only the newest is ever reported once.
    const focusedBack = evaluate({
      now: local(2026, 6, 17, 13, 20),
      state: state({ lastHandledSlot: handled }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(focusedBack).toMatchObject({
      kind: "fire",
      slot: local(2026, 6, 17, 13, 0),
    });
    // …and after handling it, the next decision only waits for the next slot.
    const afterHandle = evaluate({
      now: local(2026, 6, 17, 13, 21),
      state: state({ lastHandledSlot: local(2026, 6, 17, 13, 0) }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(afterHandle).toMatchObject({
      kind: "wait",
      at: local(2026, 6, 17, 14, 0),
    });
  });
});

describe("evaluate: snooze", () => {
  const s = settings();

  it("snoozes until the requested instant", () => {
    const now = local(2026, 6, 17, 10, 5);
    const until = now + 30 * 60_000;
    const decision = evaluate({
      now,
      state: state({ snoozeUntil: until, lastHandledSlot: local(2026, 6, 17, 10, 0) }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(decision).toMatchObject({ kind: "wait", reason: "snoozed", at: until });
  });

  it("keeps a snooze that expires outside working hours until the window opens", () => {
    const evening = local(2026, 6, 17, 19, 0);
    const decision = evaluate({
      now: evening,
      state: state({ snoozeUntil: evening - 5 * 60_000 }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(decision).toMatchObject({
      kind: "wait",
      reason: "outside-hours",
      at: local(2026, 6, 18, 9, 0),
    });
    // The expired snooze is retained (no clearSnooze effect on this path).
    expect(decision).not.toHaveProperty("effects.clearSnooze");

    // Next morning it fires even if the slot itself was already handled.
    const morning = evaluate({
      now: local(2026, 6, 18, 9, 5),
      state: state({
        snoozeUntil: evening - 5 * 60_000,
        lastHandledSlot: local(2026, 6, 18, 9, 0),
      }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(morning).toMatchObject({ kind: "fire", reason: "snooze-expired" });
    expect(morning).toHaveProperty("effects.clearSnooze", true);
  });

  it("clears the snooze when it fires and when the goal suppresses it", () => {
    const now = local(2026, 6, 17, 10, 5);
    const past = now - 60_000;
    const fired = evaluate({
      now,
      state: state({ snoozeUntil: past, lastHandledSlot: local(2026, 6, 17, 10, 0) }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(fired).toMatchObject({ kind: "fire", reason: "snooze-expired" });
    expect(fired).toHaveProperty("effects.clearSnooze", true);

    const suppressed = evaluate({
      now,
      state: state({ snoozeUntil: past, lastHandledSlot: local(2026, 6, 17, 10, 0) }),
      settings: s,
      focused: true,
      goalComplete: true,
    });
    expect(suppressed).toMatchObject({ kind: "wait", reason: "goal-complete" });
    expect(suppressed).toHaveProperty("effects.clearSnooze", true);
  });

  it("defers an expired snooze while unfocused without clearing it", () => {
    const now = local(2026, 6, 17, 10, 5);
    const decision = evaluate({
      now,
      state: state({ snoozeUntil: now - 60_000, lastHandledSlot: local(2026, 6, 17, 10, 0) }),
      settings: s,
      focused: false,
      goalComplete: null,
    });
    expect(decision).toMatchObject({ kind: "wait", reason: "unfocused" });
    expect(decision).not.toHaveProperty("effects.clearSnooze");
  });
});

describe("evaluate: skip today", () => {
  const s = settings();

  it("suppresses the rest of the local day", () => {
    const now = local(2026, 6, 17, 10, 5);
    const decision = evaluate({
      now,
      state: state({ skipDate: "2026-06-17" }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(decision).toMatchObject({
      kind: "wait",
      reason: "skip-today",
      at: local(2026, 6, 18, 9, 0),
    });
  });

  it("clears a stale skip date from a previous day", () => {
    const now = local(2026, 6, 17, 10, 5);
    const decision = evaluate({
      now,
      state: state({ skipDate: "2026-06-16", lastHandledSlot: local(2026, 6, 17, 9, 0) }),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    expect(decision).toMatchObject({ kind: "fire" });
    expect(decision).toHaveProperty("effects.clearSkip", true);
  });
});

describe("evaluate: timezone changes", () => {
  const s = settings();
  const epoch = Date.UTC(2026, 5, 17, 5, 0); // 07:00 Paris / 14:00 Tokyo

  it("derives window boundaries from the current timezone", () => {
    setTz("Europe/Paris");
    const paris = windowBounds(epoch, s);
    expect(paris.start).toBe(Date.UTC(2026, 5, 17, 7, 0)); // 09:00 CEST
    expect(new Date(paris.start).getHours()).toBe(9);

    setTz("Asia/Tokyo");
    const tokyo = windowBounds(epoch, s);
    expect(tokyo.start).toBe(Date.UTC(2026, 5, 17, 0, 0)); // 09:00 JST
    expect(new Date(tokyo.start).getHours()).toBe(9);
    expect(tokyo.start).not.toBe(paris.start);

    // The same instant yields different decisions per timezone.
    setTz("Europe/Paris");
    const parisDecision = evaluate({
      now: epoch,
      state: state(),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    const parisAt = local(2026, 6, 17, 9, 0);

    setTz("Asia/Tokyo");
    const tokyoDecision = evaluate({
      now: epoch,
      state: state(),
      settings: s,
      focused: true,
      goalComplete: false,
    });
    const tokyoAt = local(2026, 6, 17, 15, 0); // 14:00 JST is mid-window → next slot 15:00

    setTz("Europe/Paris");
    expect(parisDecision).toMatchObject({ kind: "wait", at: parisAt });
    expect(tokyoDecision).toMatchObject({ kind: "wait", at: tokyoAt });
    expect(tokyoAt).not.toBe(parisAt);
  });
});

describe("evaluate: DST boundaries (Europe/Paris)", () => {
  const s = settings({ startHour: 1, endHour: 6, intervalMinutes: 60 });

  it("keeps local hours correct across the spring-forward transition", () => {
    const day = local(2026, 3, 29, 12, 0);
    const bounds = windowBounds(day, s);
    expect(new Date(bounds.start).getHours()).toBe(1);
    expect(new Date(bounds.end).getHours()).toBe(6);
    // The 02:00→03:00 jump makes the window one epoch hour shorter.
    expect(bounds.end - bounds.start).toBe(4 * 3_600_000);
  });

  it("keeps local hours correct across the fall-back transition", () => {
    const day = local(2026, 10, 25, 12, 0);
    const bounds = windowBounds(day, s);
    expect(new Date(bounds.start).getHours()).toBe(1);
    expect(new Date(bounds.end).getHours()).toBe(6);
    // The repeated hour makes the window one epoch hour longer.
    expect(bounds.end - bounds.start).toBe(6 * 3_600_000);
  });

  it("produces a slot on a DST-transition day", () => {
    const now = local(2026, 3, 29, 4, 20);
    const slot = mostRecentSlot(now, s);
    expect(slot).not.toBeNull();
    expect(slot!).toBeLessThanOrEqual(now);
    expect(new Date(slot!).getHours()).toBe(4);
  });
});

describe("goal completion", () => {
  const now = local(2026, 6, 17, 18, 0);
  const todayIso = new Date(now).toISOString();
  const yesterdayIso = new Date(now - 86_400_000).toISOString();

  it("is complete when a session ended today", () => {
    expect(
      isGoalComplete({
        sessions: [{ endedAt: todayIso }, { endedAt: yesterdayIso }],
        attemptsToday: 0,
        now,
        dailyAttemptTarget: 0,
      }),
    ).toBe(true);
  });

  it("is not complete with only yesterday's sessions or open sessions", () => {
    expect(
      isGoalComplete({
        sessions: [{ endedAt: yesterdayIso }, { endedAt: null }],
        attemptsToday: 3,
        now,
        dailyAttemptTarget: 0,
      }),
    ).toBe(false);
  });

  it("uses the attempts target only when configured", () => {
    const input = {
      sessions: [{ endedAt: null }],
      attemptsToday: 5,
      now,
      dailyAttemptTarget: 0,
    };
    expect(isGoalComplete(input)).toBe(false);
    expect(isGoalComplete({ ...input, dailyAttemptTarget: 5 })).toBe(true);
    expect(isGoalComplete({ ...input, dailyAttemptTarget: 6 })).toBe(false);
  });

  it("counts only attempts from the local day", () => {
    expect(
      countAttemptsToday(
        [
          { createdAt: todayIso },
          { createdAt: todayIso },
          { createdAt: yesterdayIso },
        ],
        now,
      ),
    ).toBe(2);
  });
});

describe("reminderMessage", () => {
  it("summarises due reviews, mistakes and attempts", () => {
    expect(
      reminderMessage({ dueCount: 5, openMistakes: 2, attemptsToday: 3 }),
    ).toBe("French: 5 reviews due · 2 open mistakes — 3 attempts today");
    expect(
      reminderMessage({ dueCount: 1, openMistakes: 1, attemptsToday: 0 }),
    ).toBe("French: 1 review due · 1 open mistake — 0 attempts today");
  });

  it("encourages when there is nothing due but attempts were made", () => {
    expect(reminderMessage({ dueCount: 0, openMistakes: 0, attemptsToday: 4 })).toBe(
      "French: 4 attempts today — keep it going",
    );
  });

  it("falls back to a generic nudge", () => {
    expect(reminderMessage(null)).toBe("French practice time");
    expect(reminderMessage({ dueCount: 0, openMistakes: 0, attemptsToday: 0 })).toBe(
      "French practice time",
    );
  });
});

describe("parseStoredState", () => {
  it("restores a full persisted state", () => {
    const stored = {
      paused: true,
      snoozeUntil: 12345,
      skipDate: "2026-06-17",
      lastHandledSlot: 555,
    };
    expect(parseStoredState(stored)).toEqual(stored);
  });

  it("falls back to defaults for missing or corrupt data", () => {
    expect(parseStoredState(undefined)).toEqual(defaultReminderState());
    expect(parseStoredState("junk")).toEqual(defaultReminderState());
    expect(
      parseStoredState({
        paused: "yes",
        snoozeUntil: NaN,
        skipDate: "not-a-date",
        lastHandledSlot: Infinity,
      }),
    ).toEqual(defaultReminderState());
  });
});
