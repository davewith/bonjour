#!/usr/bin/env node
/**
 * Manual-equivalent verification of reminder notifications (M4).
 *
 * Phase A (fresh database, goal incomplete):
 *   - extension activates via the command palette (no server started)
 *   - a reminder toast renders with Start lesson / Snooze / Skip today
 *   - Start lesson opens the panel and only then starts the server
 *   - Snooze postpones; the reminder returns ~1 minute later
 *   - Skip today suppresses further reminders for the rest of the day
 *   - clicking the status bar item opens the lesson panel
 *
 * Phase B (session completed today, goal complete):
 *   - no reminder toast appears across a full slot boundary (goal suppression)
 *   - status bar shows "Done today"
 *   - no HTTP server is ever started by reminders or the status bar
 *
 * Usage: node scripts/verify-notifications.mjs [a|b|all]
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const extensionRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(extensionRoot, "..");
const VSIX = path.join(extensionRoot, "french-lessons-0.0.1.vsix");
const PHASE = (process.argv[2] || "all").toLowerCase();

const results = [];
let failed = false;

function log(message) {
  process.stdout.write(`[verify] ${message}\n`);
}

function step(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  if (!ok) failed = true;
  log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, timeoutMs, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(intervalMs);
  }
}

function runSync(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  return result;
}

function compile() {
  log("compiling extension…");
  const result = runSync("pnpm", ["exec", "tsc", "-p", "tsconfig.json"], {
    cwd: extensionRoot,
  });
  if (result.status !== 0) {
    process.stderr.write(`${result.stdout}${result.stderr}`);
    throw new Error("tsc failed");
  }
}

function findCodeBinary() {
  if (process.env["VSCODE_EXECUTABLE"]) return process.env["VSCODE_EXECUTABLE"];
  for (const candidate of [
    "/usr/share/code/code",
    "/usr/share/code-insiders/code-insiders",
    "/usr/lib/code/code",
  ]) {
    if (!fs.existsSync(candidate)) continue;
    const fd = fs.openSync(candidate, "r");
    const header = Buffer.alloc(4);
    fs.readSync(fd, header, 0, 4, 0);
    fs.closeSync(fd);
    if (header[0] === 0x7f && header[1] === 0x45) return candidate;
  }
  throw new Error("VS Code executable not found (set VSCODE_EXECUTABLE)");
}

function findCodeCli() {
  if (process.env["VSCODE_CLI"]) return process.env["VSCODE_CLI"];
  for (const candidate of ["/usr/bin/code", "/usr/local/bin/code"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return findCodeBinary();
}

function frenchServePids() {
  const pids = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmdline = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").join(" ");
      if (cmdline.includes("french") && cmdline.includes("serve")) pids.push(Number(name));
    } catch {
      /* vanished */
    }
  }
  return pids;
}

function parseCliJson(stdout) {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  }
  throw new Error(`no JSON in CLI output: ${stdout.slice(0, 200)}`);
}

function french(args, env) {
  const result = runSync("pnpm", ["french", ...args], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
  if (result.status !== 0) {
    throw new Error(`french ${args[0]} failed: ${result.stderr || result.stdout}`);
  }
  return parseCliJson(result.stdout);
}

function writeSettings(profileDir, reminders) {
  const file = path.join(profileDir, "User", "settings.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        "security.workspace.trust.enabled": false,
        "security.workspace.trust.startupPrompt": "never",
        "update.mode": "none",
        "extensions.autoUpdate": false,
        "workbench.startupEditor": "none",
        "telemetry.telemetryLevel": "off",
        "french.reminders.enabled": true,
        "french.reminders.intervalMinutes": 5,
        "french.reminders.startHour": 0,
        "french.reminders.endHour": 24,
        "french.reminders.snoozeMinutes": 1,
        "french.reminders.goalAware": true,
        "french.reminders.dailyAttemptTarget": 0,
        ...reminders,
      },
      null,
      2,
    ),
  );
}

/* ---------- CDP ---------- */

function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let nextId = 0;
    const pending = new Map();
    const client = {
      send(method, params = {}, sessionId) {
        return new Promise((res, rej) => {
          const id = ++nextId;
          pending.set(id, { res, rej });
          const payload = { id, method, params };
          if (sessionId) payload.sessionId = sessionId;
          ws.send(JSON.stringify(payload));
        });
      },
      close() {
        ws.close();
      },
    };
    ws.onopen = () => resolve(client);
    ws.onerror = (error) => reject(new Error(`cdp: ${error.message ?? error}`));
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        const { res, rej } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) rej(new Error(message.error.message));
        else res(message.result);
      }
    };
  });
}

async function attachPage(port) {
  const version = await waitUntil(
    async () => {
      try {
        return await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      } catch {
        return null;
      }
    },
    60_000,
    500,
  );
  if (!version) throw new Error("CDP endpoint never came up");
  const client = await connectCdp(version.webSocketDebuggerUrl);
  const targets = await waitUntil(async () => {
    const { targetInfos } = await client.send("Target.getTargets");
    return targetInfos.find((t) => t.type === "page") || null;
  }, 30_000, 500);
  if (!targets) throw new Error("no page target");
  const { sessionId } = await client.send("Target.attachToTarget", {
    targetId: targets.targetId,
    flatten: true,
  });
  await client.send("Runtime.enable", {}, sessionId);
  return { client, sessionId };
}

async function evaluate(sessionId, expression) {
  const response = await clientFor(sessionId).send(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    sessionId,
  );
  if (response.exceptionDetails) {
    throw new Error(`evaluate failed: ${JSON.stringify(response.exceptionDetails).slice(0, 200)}`);
  }
  return response.result?.value;
}

// The active client is set per phase (single client per phase).
let activeClient = null;
function clientFor() {
  if (!activeClient) throw new Error("no active CDP client");
  return activeClient;
}

const TOASTS_EXPR =
  "JSON.stringify(Array.from(document.querySelectorAll('.notifications-toasts .notification-toast'))" +
  ".map(t => ({ text: (t.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200)," +
  " buttons: Array.from(t.querySelectorAll('button, .monaco-button')).map(b => (b.textContent || '').trim()) })))";

function isPracticeToast(toast) {
  return /French practice time|^French: /.test(toast.text) && !/reminders/.test(toast.text);
}

async function getToasts(sessionId) {
  return JSON.parse((await evaluate(sessionId, TOASTS_EXPR)) || "[]");
}

async function waitForPracticeToast(sessionId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let focused = await evaluate(sessionId, "document.hasFocus()");
  for (;;) {
    if (!focused) focused = await ensureFocus(sessionId);
    const toasts = await getToasts(sessionId);
    const toast = toasts.find(isPracticeToast);
    if (toast) return { toast, focused, toasts };
    if (Date.now() > deadline) {
      return { timeout: true, focused, toasts, seen: toasts.map((t) => t.text) };
    }
    await sleep(1000);
    focused = await evaluate(sessionId, "document.hasFocus()");
  }
}

async function clickToastButton(sessionId, buttonLabel) {
  const expression = `(() => {
    const toasts = Array.from(document.querySelectorAll('.notifications-toasts .notification-toast'));
    const toast = toasts.find(t => {
      const text = (t.textContent || '').replace(/\\s+/g, ' ').trim();
      return /French practice time|^French: /.test(text) && !/reminders/.test(text);
    });
    if (!toast) return 'no-toast';
    const buttons = Array.from(toast.querySelectorAll('button, .monaco-button'));
    const button = buttons.find(b => (b.textContent || '').trim() === ${JSON.stringify(buttonLabel)});
    if (!button) return 'no-button:' + buttons.map(b => (b.textContent || '').trim()).join('|');
    button.click();
    return 'clicked';
  })()`;
  return evaluate(sessionId, expression);
}

async function waitForNoPracticeToast(sessionId, timeoutMs) {
  const result = await waitUntil(
    async () => {
      const toasts = await getToasts(sessionId);
      return toasts.some(isPracticeToast) ? null : { remaining: toasts };
    },
    timeoutMs,
    1000,
  );
  return Boolean(result);
}

async function tabTexts(sessionId) {
  return JSON.parse(
    (await evaluate(
      sessionId,
      "JSON.stringify(Array.from(document.querySelectorAll('.tab')).map(t => (t.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)))",
    )) || "[]",
  );
}

async function closeFrenchTab(sessionId) {
  return evaluate(
    sessionId,
    `(() => {
      const tab = Array.from(document.querySelectorAll('.tab')).find(t => (t.textContent || '').includes('French Lesson'));
      if (!tab) return 'no-tab';
      const close = tab.querySelector('.tab-close') || Array.from(tab.querySelectorAll('[class*="close"]')).pop();
      if (!close) return 'no-close-button';
      close.click();
      return 'closed';
    })()`,
  );
}

async function clickStatusBarFr(sessionId) {
  return evaluate(
    sessionId,
    `(() => {
      const item = Array.from(document.querySelectorAll('.statusbar-item')).find(e => (e.textContent || '').includes('FR'));
      if (!item) return 'no-item';
      // The command handler lives on the inner label anchor, not the wrapper.
      const target = item.querySelector('.statusbar-item-label') || item;
      target.click();
      return 'clicked:' + (item.textContent || '').replace(/\\s+/g, ' ').trim();
    })()`,
  );
}

async function statusBarTexts(sessionId) {
  return JSON.parse(
    (await evaluate(
      sessionId,
      "JSON.stringify(Array.from(document.querySelectorAll('.statusbar-item')).map(e => (e.textContent || '').replace(/\\s+/g, ' ').trim()).filter(Boolean))",
    )) || "[]",
  );
}

async function runPaletteCommand(sessionId, title) {
  await clientFor().send(
    "Input.dispatchKeyEvent",
    {
      type: "keyDown",
      key: "P",
      code: "KeyP",
      modifiers: 10, // Ctrl + Shift
      windowsVirtualKeyCode: 80,
      nativeVirtualKeyCode: 80,
    },
    sessionId,
  );
  await clientFor().send(
    "Input.dispatchKeyEvent",
    {
      type: "keyUp",
      key: "P",
      code: "KeyP",
      modifiers: 10,
      windowsVirtualKeyCode: 80,
      nativeVirtualKeyCode: 80,
    },
    sessionId,
  );
  const opened = await waitUntil(
    async () =>
      evaluate(
        sessionId,
        "(() => { const w = document.querySelector('.quick-input-widget'); return w && getComputedStyle(w).display !== 'none'; })()",
      ),
    5_000,
    200,
  );
  if (!opened) return { ok: false, reason: "command palette did not open" };

  await clientFor().send("Input.insertText", { text: title }, sessionId);
  const firstItem = await waitUntil(
    async () =>
      evaluate(
        sessionId,
        `(() => {
          const rows = Array.from(document.querySelectorAll('.quick-input-list .monaco-list-row, .quick-input-list .quick-pick-item'));
          const row = rows.find(r => (r.textContent || '').includes(${JSON.stringify(title)}));
          return row ? (row.textContent || '').trim().slice(0, 120) : null;
        })()`,
      ),
    4_000,
    200,
  );
  await clientFor().send(
    "Input.dispatchKeyEvent",
    {
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    },
    sessionId,
  );
  await clientFor().send(
    "Input.dispatchKeyEvent",
    {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    },
    sessionId,
  );
  await sleep(900);
  return { ok: true, firstItem };
}

async function ensureFocus(sessionId) {
  try {
    await clientFor().send("Page.bringToFront", {}, sessionId);
  } catch {
    /* best effort */
  }
  try {
    await evaluate(sessionId, "(() => { window.focus(); return true; })()");
  } catch {
    /* best effort */
  }
  await sleep(200);
  return evaluate(sessionId, "document.hasFocus()");
}

async function screenshot(sessionId, file) {
  try {
    const shot = await clientFor().send(
      "Page.captureScreenshot",
      { format: "png" },
      sessionId,
    );
    fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
    return file;
  } catch (error) {
    return `skipped (${error.message})`;
  }
}

/* ---------- phase plumbing ---------- */

function sleepUntilSlotBoundary(leadMs) {
  const stepMs = 5 * 60_000;
  let wait = stepMs - (Date.now() % stepMs) - leadMs;
  if (wait < 3_000) wait += stepMs;
  log(`waiting ${Math.round(wait / 1000)}s to launch just before a slot boundary`);
  return sleep(wait);
}

function installVsix(profileDir, extensionsDir) {
  const result = runSync(
    findCodeCli(),
    [
      `--user-data-dir=${profileDir}`,
      `--extensions-dir=${extensionsDir}`,
      "--install-extension",
      VSIX,
      "--force",
    ],
    { timeout: 120_000 },
  );
  const out = `${result.stdout || ""}${result.stderr || ""}`;
  if (result.status !== 0 || !out.includes("successfully installed")) {
    throw new Error(`VSIX install failed: ${out.slice(0, 400)}`);
  }
}

function launch(profileDir, extensionsDir, port, dbPath) {
  const child = spawn(
    findCodeBinary(),
    [
      `--user-data-dir=${profileDir}`,
      `--extensions-dir=${extensionsDir}`,
      `--remote-debugging-port=${port}`,
      "--new-window",
      repoRoot,
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, FRENCH_DB: dbPath },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return child;
}

async function shutdown(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  for (let i = 0; i < 80 && child.exitCode === null; i += 1) await sleep(250);
  if (child.exitCode === null) child.kill("SIGKILL");
  await sleep(500);
}

async function withPhase(label, port, setupDb, body) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `french-verify-${label}-`));
  const profileDir = path.join(temp, "profile");
  const extensionsDir = path.join(temp, "extensions");
  const dbPath = path.join(temp, "learning.db");
  fs.mkdirSync(path.join(profileDir, "User"), { recursive: true });
  fs.mkdirSync(extensionsDir, { recursive: true });
  writeSettings(profileDir, {});

  log(`[${label}] syncing curriculum into ${dbPath}`);
  french(["sync", "--json"], { FRENCH_DB: dbPath });
  if (setupDb) await setupDb(dbPath);

  installVsix(profileDir, extensionsDir);
  const pidsBefore = frenchServePids();

  const child = launch(profileDir, extensionsDir, port, dbPath);
  const logFile = path.join(temp, "code.log");
  const stream = fs.createWriteStream(logFile);
  child.stdout.pipe(stream);
  child.stderr.pipe(stream);

  activeClient = null;
  currentTemp = temp;
  try {
    const attached = await attachPage(port);
    activeClient = attached.client;
    await body({
      sessionId: attached.sessionId,
      temp,
      dbPath,
      pidsBefore,
      label,
    });
  } finally {
    await shutdown(child);
    activeClient?.close();
    activeClient = null;
    const after = frenchServePids();
    const spawned = after.filter((pid) => !pidsBefore.includes(pid));
    const survivors = spawned.filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    step(
      `[${label}] no stray French server after shutdown`,
      survivors.length === 0,
      `spawned=[${spawned.join(", ")}] survivors=[${survivors.join(", ")}]`,
    );
    // Post-mortem: persisted reminder state (also proves restart-safe storage).
    try {
      const stateDb = path.join(profileDir, "User", "globalStorage", "state.vscdb");
      if (fs.existsSync(stateDb)) {
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(stateDb, { readOnly: true });
        const rows = db
          .prepare("SELECT key, value FROM ItemTable WHERE key LIKE '%french%'")
          .all();
        db.close();
        const entry = rows.find((r) => String(r.value).includes("reminderState"));
        let state = null;
        if (entry) {
          const outer = typeof entry.value === "string" ? JSON.parse(entry.value) : entry.value;
          const inner = outer["french.reminderState.v1"];
          state = typeof inner === "string" ? JSON.parse(inner) : inner;
        }
        step(
          `[${label}] reminder state persisted (pause/snooze/slot)`,
          Boolean(state) && state.paused === false && typeof state.lastHandledSlot === "number",
          state ? JSON.stringify(state) : `no state among ${rows.map((r) => r.key).join(", ")}`,
        );
      } else {
        step(`[${label}] reminder state persisted (pause/snooze/slot)`, false, "state.vscdb missing");
      }
    } catch (error) {
      step(`[${label}] reminder state persisted (pause/snooze/slot)`, false, error.message);
    }
    log(`[${label}] workspace: ${temp}`);
  }
}

/* ---------- Phase A ---------- */

async function phaseA() {
  log("=== Phase A: reminder actions (goal incomplete) ===");
  await withPhase("A", 9444, null, async ({ sessionId, pidsBefore }) => {
    await sleepUntilSlotBoundary(12_000);

    const workbenchReady = await waitUntil(
      async () => evaluate(sessionId, "Boolean(document.querySelector('.part.statusbar'))"),
      30_000,
      500,
    );
    step("A: workbench ready", Boolean(workbenchReady));
    let focused = false;
    for (let i = 0; i < 15 && !focused; i += 1) focused = await ensureFocus(sessionId);
    step("A: workbench window is focused", focused === true, `hasFocus=${focused}`);
    if (!focused) throw new Error("could not focus the VS Code window");

    // Activate via the command palette (pause → resume leaves us running).
    const first = await runPaletteCommand(sessionId, "French: Toggle Reminder Pause");
    step(
      "A: command palette opens and matches the French command",
      first.ok && Boolean(first.firstItem),
      JSON.stringify(first),
    );
    const pauseToast = await waitUntil(
      async () => {
        const toasts = await getToasts(sessionId);
        return toasts.find((t) => /French reminders paused/.test(t.text)) || null;
      },
      8_000,
      500,
    );
    step("A: notification system renders (pause toast visible)", Boolean(pauseToast),
      pauseToast ? pauseToast.text : "no pause toast");

    const secondToggle = await runPaletteCommand(sessionId, "French: Toggle Reminder Pause");
    step(
      "A: resume command runs",
      secondToggle.ok && Boolean(secondToggle.firstItem),
      JSON.stringify(secondToggle),
    );

    const frItem = await waitUntil(
      async () => {
        const texts = await statusBarTexts(sessionId);
        return texts.find((t) => t.includes("FR")) || null;
      },
      10_000,
      500,
    );
    step("A: activation created the status bar item", Boolean(frItem), frItem || "missing");

    const servesAfterActivation = frenchServePids();
    step(
      "A: activation and status refresh started no server",
      servesAfterActivation.length === pidsBefore.length,
      `before=[${pidsBefore.join(", ")}] after=[${servesAfterActivation.join(", ")}]`,
    );

    // First reminder toast.
    const first1 = await waitForPracticeToast(sessionId, 8 * 60_000);
    step(
      "A: reminder toast renders with contextual message and buttons",
      Boolean(first1 && first1.toast),
      first1 && first1.toast
        ? `text="${first1.toast.text}" buttons=[${first1.toast.buttons.join(" | ")}] focused=${first1.focused}`
        : `no practice toast within 8 min (focused=${first1?.focused}, seen=${JSON.stringify(first1?.seen ?? [])})`,
    );
    if (!first1 || !first1.toast) throw new Error("no first toast — aborting phase A");
    const buttons = first1.toast.buttons;
    step(
      "A: toast offers Start lesson, Snooze and Skip today",
      ["Start lesson", "Snooze", "Skip today"].every((b) => buttons.includes(b)),
      buttons.join(" | "),
    );

    // Start lesson → panel + server (user-initiated).
    const click1 = await clickToastButton(sessionId, "Start lesson");
    const tabShown = await waitUntil(
      async () => {
        const tabs = await tabTexts(sessionId);
        return tabs.some((t) => t.includes("French Lesson")) ? tabs : null;
      },
      20_000,
      500,
    );
    const servesAfterStart = frenchServePids();
    step(
      "A: Start lesson opens the panel and starts the server",
      click1 === "clicked" && Boolean(tabShown) && servesAfterStart.length > servesAfterActivation.length,
      `click=${click1} serves=${servesAfterStart.length} (was ${servesAfterActivation.length})`,
    );

    const closed = await closeFrenchTab(sessionId);
    const tabsAfterClose = await waitUntil(
      async () => {
        const tabs = await tabTexts(sessionId);
        return tabs.some((t) => t.includes("French Lesson")) ? null : tabs;
      },
      10_000,
      500,
    );
    step(
      "A: lesson panel can be closed again",
      closed === "closed" && Boolean(tabsAfterClose),
      `close=${closed}`,
    );

    // Next slot → toast #2 → Snooze.
    const second = await waitForPracticeToast(sessionId, 8 * 60_000);
    step(
      "A: next slot produces another reminder",
      Boolean(second && second.toast),
      second && second.toast
        ? `text="${second.toast.text}"`
        : `no toast within 8 min (seen=${JSON.stringify(second?.seen ?? [])})`,
    );
    if (!second || !second.toast) throw new Error("no second toast — aborting phase A");

    const snoozeClick = await clickToastButton(sessionId, "Snooze");
    const dismissed = await waitForNoPracticeToast(sessionId, 5_000);
    step(
      "A: Snooze dismisses the toast",
      snoozeClick === "clicked" && dismissed,
      `click=${snoozeClick} dismissed=${dismissed}`,
    );

    const quiet = await waitForNoPracticeToast(sessionId, 20_000);
    step("A: no reminder immediately after snoozing", quiet);

    const third = await waitForPracticeToast(sessionId, 110_000);
    step(
      "A: snoozed reminder returns about a minute later",
      Boolean(third && third.toast),
      third && third.toast
        ? `text="${third.toast.text}"`
        : `no toast within 110s (seen=${JSON.stringify(third?.seen ?? [])})`,
    );
    if (!third || !third.toast) throw new Error("snooze expiry toast missing — aborting phase A");

    // Skip today → suppressed for the rest of the day.
    const skipClick = await clickToastButton(sessionId, "Skip today");
    const skipDismissed = await waitForNoPracticeToast(sessionId, 5_000);
    step(
      "A: Skip today dismisses the toast",
      skipClick === "clicked" && skipDismissed,
      `click=${skipClick} dismissed=${skipDismissed}`,
    );

    const seenDuringSkip = await waitUntil(
      async () => {
        const toasts = await getToasts(sessionId);
        return toasts.find(isPracticeToast) || null;
      },
      5.5 * 60_000,
      2_000,
    );
    step(
      "A: no further reminders for the rest of the day after Skip today",
      !seenDuringSkip,
      seenDuringSkip ? `unexpected toast: "${seenDuringSkip.text}"` : "silent for 5.5 min",
    );

    // Status bar click.
    const sbClick = await clickStatusBarFr(sessionId);
    const tabAgain = await waitUntil(
      async () => {
        const tabs = await tabTexts(sessionId);
        return tabs.some((t) => t.includes("French Lesson")) ? tabs : null;
      },
      15_000,
      500,
    );
    step(
      "A: clicking the status bar item opens the lesson panel",
      sbClick.startsWith("clicked") && Boolean(tabAgain),
      `click=${sbClick}`,
    );

    const shot = await screenshot(sessionId, path.join(currentTemp, "phase-a.png"));
    log(`A screenshot: ${shot}`);
  });
}

let currentTemp = null;

/* ---------- Phase B ---------- */

async function phaseB() {
  log("=== Phase B: goal completion suppresses reminders ===");
  const setupDb = async (dbPath) => {
    const started = french(
      ["session", "start", "--kind", "lesson", "--lesson", "a1-01-greetings", "--json"],
      { FRENCH_DB: dbPath },
    );
    const id = started.data?.id;
    if (!id) throw new Error("could not start test session");
    french(
      ["session", "end", "--id", String(id), "--notes", "verify goal suppression", "--json"],
      { FRENCH_DB: dbPath },
    );
    log(`[${"B"}] session ${id} completed (goal complete)`);
  };

  await withPhase("B", 9445, setupDb, async ({ sessionId, pidsBefore }) => {
    await sleepUntilSlotBoundary(12_000);

    const workbenchReady = await waitUntil(
      async () => evaluate(sessionId, "Boolean(document.querySelector('.part.statusbar'))"),
      30_000,
      500,
    );
    step("B: workbench ready", Boolean(workbenchReady));
    let focused = false;
    for (let i = 0; i < 15 && !focused; i += 1) focused = await ensureFocus(sessionId);
    step("B: workbench window is focused", focused === true, `hasFocus=${focused}`);
    if (!focused) throw new Error("could not focus the VS Code window");

    const first = await runPaletteCommand(sessionId, "French: Toggle Reminder Pause");
    step(
      "B: command palette opens and matches the French command",
      first.ok && Boolean(first.firstItem),
      JSON.stringify(first),
    );
    const secondToggle = await runPaletteCommand(sessionId, "French: Toggle Reminder Pause");
    step(
      "B: resume command runs (reminders active, not paused)",
      secondToggle.ok && Boolean(secondToggle.firstItem),
      JSON.stringify(secondToggle),
    );

    const doneItem = await waitUntil(
      async () => {
        const texts = await statusBarTexts(sessionId);
        return texts.find((t) => t.includes("Done today")) || null;
      },
      15_000,
      500,
    );
    step("B: status bar shows 'Done today'", Boolean(doneItem), doneItem || "missing");

    const servesThroughout = frenchServePids();
    step(
      "B: no server started by reminders or the status bar",
      servesThroughout.length === pidsBefore.length,
      `before=[${pidsBefore.join(", ")}] now=[${servesThroughout.join(", ")}]`,
    );

    const unexpected = await waitUntil(
      async () => {
        const toasts = await getToasts(sessionId);
        return toasts.find(isPracticeToast) || null;
      },
      6.5 * 60_000,
      2_000,
    );
    step(
      "B: goal completion suppresses the slot reminder (silent 6.5 min)",
      !unexpected,
      unexpected ? `unexpected toast: "${unexpected.text}"` : "no reminder toast",
    );

    const servesEnd = frenchServePids();
    step(
      "B: still no server after the suppressed slot",
      servesEnd.length === pidsBefore.length,
      `now=[${servesEnd.join(", ")}]`,
    );

    const shot = await screenshot(sessionId, path.join(currentTemp || os.tmpdir(), "phase-b.png"));
    log(`B screenshot: ${shot}`);
  });
}

/* ---------- main ---------- */

async function main() {
  if (!fs.existsSync(VSIX)) {
    throw new Error(`VSIX not found at ${VSIX} — run vsce package first`);
  }
  compile();

  if (PHASE === "a" || PHASE === "all") await phaseA();
  if (PHASE === "b" || PHASE === "all") await phaseB();

  log("---- summary ----");
  for (const r of results) {
    log(`${r.ok ? "ok  " : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  log(`result: ${failed ? "FAIL" : "PASS"} (${results.filter((r) => r.ok).length}/${results.length})`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
  process.stderr.write(`[verify] ERROR ${error.stack || error}\n`);
  process.exitCode = 1;
});
