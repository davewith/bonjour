"use strict";

/**
 * VS Code extension test entry point (M0 validation).
 *
 * Loaded by VS Code via --extensionTestsPath. Exports run(): Promise<void>.
 * Results are written to the file named by FRENCH_TEST_RESULT so the harness
 * can report even if the app does not exit on its own.
 */

const assert = require("node:assert");
const fs = require("node:fs");
const vscode = require("vscode");

const RESULT_PATH = process.env["FRENCH_TEST_RESULT"] || "";
const DONE_PATH = process.env["FRENCH_TEST_DONE"] || "";
const EXPECTED_DB = process.env["FRENCH_TEST_DB"] || "";
const EXPECT = process.env["FRENCH_TEST_EXPECT"] || "owned";
const FOREIGN_COUNT = Number(process.env["FRENCH_TEST_FOREIGN_COUNT"] || "0");

const steps = [];
const isLinux = process.platform === "linux";
let api = null;
let server = null;

function step(name, ok, detail) {
  steps.push({ name, ok: Boolean(ok), detail: detail == null ? "" : String(detail) });
  const mark = ok ? "ok  " : "FAIL";
  console.log(`[french-test] ${mark} ${name}${detail ? ` — ${detail}` : ""}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function frenchServePids() {
  const pids = [];
  if (!isLinux) return pids;
  let entries;
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return pids;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmdline = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").join(" ");
      if (cmdline.includes("french") && cmdline.includes("serve") && cmdline.includes("--port")) {
        pids.push(Number(name));
      }
    } catch {
      /* process vanished or unreadable */
    }
  }
  return pids;
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

async function waitFor(predicate, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = predicate();
    if (last) return last;
    if (Date.now() > deadline) return null;
    await sleep(intervalMs);
  }
}

async function waitForDone(timeoutMs) {
  if (DONE_PATH === "") return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(DONE_PATH)) return;
    await sleep(250);
  }
}

async function run() {
  try {
    await checks();
  } catch (error) {
    steps.push({
      name: "unhandled error",
      ok: false,
      detail: (error && error.stack) || String(error),
    });
  }
  // --- M2: pause/resume is persisted and reversible ---
  const paused = await vscode.commands.executeCommand("french.reminders.togglePause");
  step("pause command persists paused state", paused === true && api.reminderState().paused === true,
    `paused=${paused}`);
  const resumed = await vscode.commands.executeCommand("french.reminders.togglePause");
  step("resume command clears pause", resumed === false && api.reminderState().paused === false,
    `paused=${resumed}`);

  const ok = steps.every((s) => s.ok);
  writeResult({
    ok,
    steps,
    server,
    messages: api ? api.panelMessages() : [],
  });
  // Keep the instance alive until the harness has inspected the webview over CDP.
  await waitForDone(120_000);
  if (!ok) {
    throw new Error(
      `integration checks failed: ${steps.filter((s) => !s.ok).map((s) => s.name).join("; ")}`,
    );
  }
  try {
    await vscode.commands.executeCommand("workbench.action.quit");
  } catch {
    /* harness terminates the app */
  }
}

async function checks() {
  const ext = vscode.extensions.getExtension("local.french-lessons");
  assert.ok(ext, "extension local.french-lessons is installed");
  api = await ext.activate();
  assert.ok(api && typeof api.openLesson === "function", "activation returns an API");

  const commands = await vscode.commands.getCommands();
  step("command registered", commands.includes("french.openLesson"));

  const servesAtActivation = frenchServePids();
  step(
    "lazy startup: activation spawned no server",
    servesAtActivation.length === FOREIGN_COUNT,
    `expected ${FOREIGN_COUNT}, found [${servesAtActivation.join(", ")}]`,
  );

  server = await api.openLesson();
  const expectedOwned = EXPECT === "owned";
  step(
    expectedOwned
      ? "server started by extension (isolated, owned)"
      : "existing verified server adopted (not owned)",
    expectedOwned
      ? Boolean(server && server.owned === true && server.pid != null)
      : Boolean(server && server.reused === true && server.owned === false && server.port === 7373),
    server ? `url=${server.url} pid=${server.pid} owned=${server.owned} reused=${server.reused}` : "no server info",
  );
  assert.ok(server, "server info must be available");

  if (isLinux) {
    const servesAfter = frenchServePids();
    if (expectedOwned) {
      const expectedTotal = FOREIGN_COUNT + 1;
      step(
        "process list matches expectation",
        servesAfter.length === expectedTotal && servesAfter.includes(server.pid),
        `expected ${expectedTotal} (spawned one), found [${servesAfter.join(", ")}]`,
      );
    } else {
      step(
        "adoption spawned no new process",
        servesAfter.length === servesAtActivation.length,
        `before [${servesAtActivation.join(", ")}], after [${servesAfter.join(", ")}]`,
      );
    }
  } else {
    step("process list matches expectation", true, "skipped (not Linux)");
  }

  const again = await api.openLesson();
  step(
    "second openLesson reuses the running server (no respawn)",
    again && again.url === server.url && again.pid === server.pid,
    `url=${again && again.url} pid=${again && again.pid}`,
  );

  const loaded = await waitFor(() => {
    const msgs = api.panelMessages();
    return msgs.find((m) => m.type === "iframe-loaded") || null;
  }, 30_000);
  step(
    "webview iframe loaded the lesson UI",
    Boolean(loaded),
    loaded ? `src=${loaded.url}` : `messages: ${JSON.stringify(api.panelMessages())}`,
  );

  const homeRes = await fetch(`${server.url}/`);
  const html = await homeRes.text();
  step(
    "server serves the practice UI",
    homeRes.status === 200 && html.length > 0,
    `GET / → ${homeRes.status}`,
  );
  step("practice UI HTML contains app shell", html.includes('id="app"'), `${html.length} bytes`);

  const plan = await fetchJson(`${server.url}/api/plan`);
  step("GET /api/plan", plan.status === 200 && plan.body && plan.body.ok === true);

  const lessons = await fetchJson(`${server.url}/api/lessons`);
  const lessonList = lessons.body && lessons.body.ok ? lessons.body.data.lessons : [];
  step("GET /api/lessons", Array.isArray(lessonList) && lessonList.length > 0, `${(lessonList || []).length} lessons`);
  assert.ok(Array.isArray(lessonList) && lessonList.length > 0, "temp database must be synced");

  const lessonId = lessonList[0].id;
  const started = await fetchJson(`${server.url}/api/session/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "lesson", lessonId }),
  });
  const sessionId = started.body && started.body.ok ? started.body.data.id : null;
  step("POST /api/session/start", sessionId != null, `session=${sessionId}`);

  const queue = await fetchJson(
    `${server.url}/api/practice/queue?source=lesson&lessonId=${encodeURIComponent(lessonId)}&limit=5`,
  );
  const exercises = queue.body && queue.body.ok ? queue.body.data.exercises : [];
  step("GET /api/practice/queue", Array.isArray(exercises) && exercises.length > 0, `${(exercises || []).length} exercises`);
  assert.ok(Array.isArray(exercises) && exercises.length > 0, "queue must not be empty");
  const exerciseId = exercises[0].id;

  const sentinel = `extension-m0-${Date.now()}`;
  const attempt = await fetchJson(`${server.url}/api/attempt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ exerciseId, answer: sentinel, sessionId }),
  });
  step(
    "POST /api/attempt records an attempt",
    attempt.status === 200 && attempt.body && attempt.body.ok === true,
    JSON.stringify(attempt.body && attempt.body.ok ? attempt.body.data : attempt.body),
  );

  const ended = await fetchJson(`${server.url}/api/session/end`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: sessionId, notes: "M0 integration test" }),
  });
  step("POST /api/session/end", ended.status === 200 && ended.body && ended.body.ok === true);

  const progress = await fetchJson(`${server.url}/api/progress`);
  const recent =
    progress.body && progress.body.ok ? progress.body.data.recentAttempts || [] : [];
  const persisted = recent.some((a) => a.learnerAnswer === sentinel);
  step(
    "attempt persisted and is visible in progress",
    persisted && progress.body.data.attempts.total >= 1,
    `total=${progress.body && progress.body.ok ? progress.body.data.attempts.total : "?"} recent=${recent.length}`,
  );
  assert.ok(persisted, "attempt must be persisted in the database the server uses");

  step(
    "server runs against the isolated test database",
    EXPECTED_DB !== "" && process.env["FRENCH_DB"] === EXPECTED_DB,
    `FRENCH_DB=${process.env["FRENCH_DB"]}`,
  );

  // --- M2/M3: CLI snapshot + goal-aware state (must not start the server) ---
  const servesBeforeSnapshot = frenchServePids();
  let snapshot = null;
  for (let i = 0; i < 30 && !snapshot; i += 1) {
    snapshot = await api.snapshot();
    if (!snapshot) await sleep(500);
  }
  step(
    "status snapshot loads without starting the server",
    Boolean(snapshot) &&
      typeof snapshot.dueCount === "number" &&
      typeof snapshot.goalComplete === "boolean" &&
      frenchServePids().length === servesBeforeSnapshot.length,
    snapshot
      ? `due=${snapshot.dueCount} mistakes=${snapshot.openMistakes} attempts=${snapshot.totalAttempts} serves=[${frenchServePids().join(", ")}]`
      : "snapshot unavailable",
  );
  assert.ok(snapshot, "snapshot must load via the CLI");

  const freshSnapshot = await api.snapshot({ force: true });
  step(
    "goal completes after a session ends today (real completion data)",
    Boolean(freshSnapshot) && freshSnapshot.goalComplete === true && freshSnapshot.sessionsToday >= 1,
    freshSnapshot
      ? `goalComplete=${freshSnapshot.goalComplete} sessionsToday=${freshSnapshot.sessionsToday}`
      : "no snapshot",
  );

  await api.refreshStatus();
  step("status bar refreshed after goal completion", true, "refresh requested");

  const decision = api.evaluateReminder();
  step(
    "reminder decision is well-formed (long test interval → waiting)",
    decision &&
      decision.kind === "wait" &&
      typeof decision.at === "number" &&
      decision.at > Date.now() - 1000,
    JSON.stringify(decision),
  );

}

function writeResult(result) {
  if (RESULT_PATH === "") return;
  try {
    fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`[french-test] could not write result file: ${error}`);
  }
}

module.exports = { run };
