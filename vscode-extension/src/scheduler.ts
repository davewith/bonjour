import * as vscode from "vscode";
import {
  evaluate,
  localDateKey,
  normalizeReminderSettings,
  parseStoredState,
  reminderMessage,
  type ReminderDecision,
  type ReminderSettings,
  type ReminderState,
} from "./reminders.js";
import { loadSnapshot, type FrenchSnapshot } from "./data.js";

const STATE_KEY = "french.reminderState.v1";
const MAX_SLEEP_MS = 300_000;
const UNFOCUSED_POLL_MS = 30_000;

function readSettings(): ReminderSettings | null {
  const config = vscode.workspace.getConfiguration("french");
  return normalizeReminderSettings({
    enabled: config.get("reminders.enabled"),
    intervalMinutes: config.get("reminders.intervalMinutes"),
    startHour: config.get("reminders.startHour"),
    endHour: config.get("reminders.endHour"),
    snoozeMinutes: config.get("reminders.snoozeMinutes"),
    goalAware: config.get("reminders.goalAware"),
    dailyAttemptTarget: config.get("reminders.dailyAttemptTarget"),
  });
}

function loadState(memento: vscode.Memento): ReminderState {
  return parseStoredState(memento.get<unknown>(STATE_KEY));
}

export interface SchedulerDeps {
  /** Resolve the project root for CLI calls; may throw. */
  projectPath(): string;
  /** Open the lesson panel (notification action). */
  openLesson(): void;
  /** Status bar hook so one snapshot serves both features. */
  onSnapshot(snapshot: FrenchSnapshot): void;
}

/**
 * Impure reminder engine: owns the timer, focus handling, notifications and
 * persisted state. All scheduling decisions come from the pure `evaluate`.
 */
export class ReminderScheduler {
  private state: ReminderState;
  private settings: ReminderSettings | null;
  private lastSnapshot: FrenchSnapshot | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private evaluating = false;
  private rerun = false;
  private disposed = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly deps: SchedulerDeps,
  ) {
    this.state = loadState(context.globalState);
    this.settings = readSettings();
  }

  start(): void {
    this.wake();
  }

  getState(): ReminderState {
    return this.state;
  }

  getSettings(): ReminderSettings | null {
    return this.settings;
  }

  getSnapshot(): FrenchSnapshot | null {
    return this.lastSnapshot;
  }

  reloadSettings(): void {
    this.settings = readSettings();
  }

  /** Re-evaluate promptly (focus change, settings change, user action). */
  wake(): void {
    if (this.disposed) return;
    if (this.evaluating) {
      this.rerun = true;
      return;
    }
    void this.step();
  }

  /** Toggle pause/resume (persisted; survives restarts). */
  async togglePause(): Promise<boolean> {
    this.state = { ...this.state, paused: !this.state.paused };
    await this.persist();
    void vscode.window.showInformationMessage(
      this.state.paused ? "French reminders paused" : "French reminders resumed",
    );
    this.wake();
    return this.state.paused;
  }

  snooze(): void {
    const settings = this.settings;
    const minutes = settings ? settings.snoozeMinutes : 60;
    this.state = { ...this.state, snoozeUntil: Date.now() + minutes * 60_000 };
    void this.persist();
    this.wake();
  }

  skipToday(): void {
    this.state = { ...this.state, skipDate: localDateKey(Date.now()) };
    void this.persist();
    this.wake();
  }

  /**
   * Pure-ish evaluation for tests and debugging: no side effects, uses the
   * current state/settings and the last loaded snapshot (unless overridden).
   */
  evaluateDebug(overrides?: {
    now?: number;
    focused?: boolean;
    goalComplete?: boolean | null;
  }): ReminderDecision {
    const settings =
      this.settings ?? normalizeReminderSettings({ enabled: false })!;
    const goalComplete =
      overrides && "goalComplete" in overrides
        ? overrides.goalComplete!
        : this.lastSnapshot
          ? this.lastSnapshot.goalComplete
          : null;
    return evaluate({
      now: overrides?.now ?? Date.now(),
      state: this.state,
      settings,
      focused: overrides?.focused ?? vscode.window.state.focused,
      goalComplete,
    });
  }

  private async step(): Promise<void> {
    if (this.disposed) return;
    this.evaluating = true;
    try {
      await this.runOnce();
    } catch (error) {
      console.error(`[french] reminder step failed: ${error}`);
      this.scheduleIn(UNFOCUSED_POLL_MS);
    } finally {
      this.evaluating = false;
      if (this.rerun) {
        this.rerun = false;
        void this.step();
      }
    }
  }

  private async runOnce(): Promise<void> {
    const settings = this.settings ?? readSettings();
    this.settings = settings;
    if (!settings) {
      // Misconfigured: stay quiet but keep watching for a settings fix.
      this.scheduleIn(UNFOCUSED_POLL_MS);
      return;
    }

    let decision = evaluate({
      now: Date.now(),
      state: this.state,
      settings,
      focused: vscode.window.state.focused,
      goalComplete: null,
    });

    if (decision.kind === "check") {
      const snapshot = await this.loadSnapshotSafe(settings);
      if (snapshot) {
        this.lastSnapshot = snapshot;
        this.deps.onSnapshot(snapshot);
      }
      decision = evaluate({
        now: Date.now(),
        state: this.state,
        settings,
        focused: vscode.window.state.focused,
        // Data unavailable → treat as not complete so learners still get nudged.
        goalComplete: snapshot ? snapshot.goalComplete : false,
      });
    }

    await this.applyDecision(decision, settings);
  }

  private async applyDecision(
    decision: ReminderDecision,
    settings: ReminderSettings,
  ): Promise<void> {
    switch (decision.kind) {
      case "idle":
        // Resume happens via the pause command or a settings change.
        return;

      case "check":
        // Should not recur (goal data is fetched above); retry shortly.
        this.scheduleIn(5_000);
        return;

      case "wait": {
        this.applyEffects(decision.effects);
        if (decision.reason === "unfocused") {
          this.scheduleIn(UNFOCUSED_POLL_MS);
        } else {
          this.scheduleAt(decision.at);
        }
        return;
      }

      case "fire": {
        this.applyEffects(decision.effects);
        this.state = { ...this.state, lastHandledSlot: decision.slot };
        await this.persist();

        const message = reminderMessage(this.lastSnapshot);
        const shown = vscode.window.showInformationMessage(
          message,
          "Start lesson",
          "Snooze",
          "Skip today",
        );
        void shown.then((choice) => {
          if (choice === "Start lesson") this.deps.openLesson();
          else if (choice === "Snooze") this.snooze();
          else if (choice === "Skip today") this.skipToday();
        });

        // Reschedule immediately; a snooze/skip action calls wake() again.
        this.wake();
        return;
      }
    }
  }

  private applyEffects(effects?: {
    clearSkip?: boolean;
    clearSnooze?: boolean;
    setLastHandled?: number;
  }): void {
    if (
      !effects ||
      (!effects.clearSkip && !effects.clearSnooze && effects.setLastHandled === undefined)
    ) {
      return;
    }
    const next: ReminderState = { ...this.state };
    if (effects.clearSkip) next.skipDate = null;
    if (effects.clearSnooze) next.snoozeUntil = null;
    if (effects.setLastHandled !== undefined) next.lastHandledSlot = effects.setLastHandled;
    this.state = next;
    void this.persist();
  }

  private async loadSnapshotSafe(
    settings: ReminderSettings,
  ): Promise<FrenchSnapshot | null> {
    try {
      const projectPath = this.deps.projectPath();
      return await loadSnapshot({
        projectPath,
        dailyAttemptTarget: settings.dailyAttemptTarget,
      });
    } catch {
      return null;
    }
  }

  private scheduleAt(at: number): void {
    const delay = Math.max(1_000, Math.min(at - Date.now(), MAX_SLEEP_MS));
    this.scheduleIn(delay);
  }

  private scheduleIn(delayMs: number): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.wake(), delayMs);
  }

  private async persist(): Promise<void> {
    await this.context.globalState.update(STATE_KEY, this.state);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
  }
}

