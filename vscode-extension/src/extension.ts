import * as vscode from "vscode";
import {
  ensureServer,
  resolveProjectPath,
  showServerLog,
  shutdownServer,
  type ServerInfo,
} from "./server.js";
import { createOrShowPanel, panelMessages } from "./panel.js";
import { loadSnapshot, type FrenchSnapshot } from "./data.js";
import { ReminderScheduler } from "./scheduler.js";
import { StatusBarController } from "./statusbar.js";
import type { ReminderDecision, ReminderState } from "./reminders.js";

export interface ExtensionApi {
  /** Lazily start (or adopt) the server and open the lesson panel. */
  openLesson(): Promise<ServerInfo>;
  /** Messages posted by the panel webview (iframe load handshake). */
  panelMessages(): ReturnType<typeof panelMessages>;
  /** CLI-backed learner snapshot (never starts the HTTP server). */
  snapshot(options?: { force?: boolean }): Promise<FrenchSnapshot | null>;
  /** Pure reminder decision using current state/settings (for tests). */
  evaluateReminder(overrides?: {
    now?: number;
    focused?: boolean;
    goalComplete?: boolean | null;
  }): ReminderDecision;
  /** Persisted reminder state (pause/snooze/skip/last slot). */
  reminderState(): ReminderState;
  /** Force a status bar data refresh (tests). */
  refreshStatus(): Promise<void>;
}

export async function openLesson(): Promise<ServerInfo> {
  const config = vscode.workspace.getConfiguration("french");
  try {
    const server = await ensureServer(config);
    createOrShowPanel(server);
    return server;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    void vscode.window
      .showErrorMessage(`French: could not open the lesson panel — ${detail}`, "Show Output")
      .then((choice) => {
        if (choice === "Show Output") showServerLog();
      });
    throw error;
  }
}

async function loadStatusSnapshot(force?: boolean): Promise<FrenchSnapshot | null> {
  try {
    const config = vscode.workspace.getConfiguration("french");
    const projectPath = resolveProjectPath(config);
    const dailyAttemptTarget = config.get<number>("reminders.dailyAttemptTarget") ?? 0;
    return await loadSnapshot({ projectPath, dailyAttemptTarget, force });
  } catch {
    return null;
  }
}

export function activate(context: vscode.ExtensionContext): ExtensionApi {
  const statusBar = new StatusBarController(loadStatusSnapshot, context);
  const scheduler = new ReminderScheduler(context, {
    projectPath: () => resolveProjectPath(vscode.workspace.getConfiguration("french")),
    openLesson: () => {
      void openLesson().catch(() => undefined);
    },
    onSnapshot: (snapshot) => statusBar.applySnapshot(snapshot),
  });
  statusBar.setPaused(scheduler.getState().paused);
  scheduler.start();

  context.subscriptions.push(
    vscode.commands.registerCommand("french.openLesson", () =>
      openLesson().catch(() => undefined),
    ),
    vscode.commands.registerCommand("french.reminders.togglePause", async () => {
      const paused = await scheduler.togglePause();
      statusBar.setPaused(paused);
      return paused;
    }),
    vscode.window.onDidChangeWindowState((event) => {
      scheduler.wake();
      if (event.focused) void statusBar.refresh();
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("french")) {
        scheduler.reloadSettings();
        scheduler.wake();
        void statusBar.refresh();
      }
    }),
    { dispose: () => scheduler.dispose() },
    { dispose: () => statusBar.dispose() },
  );

  return {
    openLesson,
    panelMessages,
    snapshot: (options) => loadStatusSnapshot(options?.force),
    evaluateReminder: (overrides) => scheduler.evaluateDebug(overrides),
    reminderState: () => scheduler.getState(),
    refreshStatus: () => statusBar.refresh(true),
  };
}

export function deactivate(): void {
  shutdownServer();
}
