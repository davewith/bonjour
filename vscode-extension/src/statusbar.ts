import * as vscode from "vscode";
import type { FrenchSnapshot } from "./data.js";

/**
 * Compact, clickable status bar item:
 *   $(check) FR: Done today   — today's learning goal is complete
 *   $(book) FR: 5 due         — reviews are waiting
 *   $(book) FR                — neutral
 *
 * Data comes from the CLI snapshot (never the HTTP server).
 */
export class StatusBarController {
  private readonly item: vscode.StatusBarItem;
  private snapshot: FrenchSnapshot | null = null;
  private paused = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private loading = false;
  private disposed = false;

  constructor(
    private readonly load: (force?: boolean) => Promise<FrenchSnapshot | null>,
    context: vscode.ExtensionContext,
  ) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = "french.openLesson";
    this.item.text = "$(book) FR";
    this.item.tooltip = "French lessons";
    this.item.show();
    context.subscriptions.push(this.item);

    // First load shortly after activation so activation itself stays cheap.
    this.timer = setTimeout(() => this.refresh(), 1_200);
    // Refresh periodically while the window is focused.
    const interval = setInterval(() => {
      if (vscode.window.state.focused) void this.refresh();
    }, 60_000);
    context.subscriptions.push({ dispose: () => clearInterval(interval) });
  }

  /** Apply a snapshot produced elsewhere (e.g. the reminder check) — no extra CLI call. */
  applySnapshot(snapshot: FrenchSnapshot): void {
    this.snapshot = snapshot;
    this.render();
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.render();
  }

  async refresh(force = false): Promise<void> {
    if (this.disposed || this.loading) return;
    this.loading = true;
    try {
      const snapshot = await this.load(force);
      if (snapshot && !this.disposed) {
        this.snapshot = snapshot;
        this.render();
      }
    } catch {
      /* keep the previous text; the next refresh retries */
    } finally {
      this.loading = false;
    }
  }

  private render(): void {
    const snap = this.snapshot;
    if (!snap) {
      this.item.text = "$(book) FR";
      this.item.tooltip = this.paused ? "French — reminders paused" : "French lessons";
      return;
    }
    if (snap.goalComplete) {
      this.item.text = "$(check) FR: Done today";
    } else if (snap.dueCount > 0) {
      this.item.text = `$(book) FR: ${snap.dueCount} due`;
    } else {
      this.item.text = "$(book) FR";
    }
    const lines = [
      `${snap.dueCount} review${snap.dueCount === 1 ? "" : "s"} due`,
      `${snap.openMistakes} open mistake${snap.openMistakes === 1 ? "" : "s"}`,
      `${snap.attemptsToday} attempt${snap.attemptsToday === 1 ? "" : "s"} today`,
      snap.goalComplete
        ? "Today's learning goal: complete"
        : "Today's learning goal: not yet",
    ];
    if (this.paused) lines.push("Reminders paused");
    lines.push("", "Click to open the lesson panel");
    this.item.tooltip = lines.join("\n");
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
  }
}
