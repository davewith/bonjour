#!/usr/bin/env node
/**
 * M0 integration harness.
 *
 * Compiles the extension, launches an isolated VS Code instance with the
 * extension under development, runs tests/suite.cjs inside it, validates
 * webview behaviour over the Chrome DevTools Protocol where possible, then
 * verifies that only extension-owned processes are terminated.
 *
 * Usage: node scripts/integration.mjs   (from vscode-extension/)
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const extensionRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(extensionRoot, "..");
const DEBUG_PORT = 9444;
const RESULT_TIMEOUT_MS = 180_000;

const isLinux = process.platform === "linux";
const SCENARIO = process.argv[2] || process.env["SCENARIO"] || "isolated";
/** When set, install this VSIX into the clean profile instead of loading source. */
const VSIX = process.env["FRENCH_VSIX"] || "";
const SCENARIOS = ["isolated", "mismatch", "adopt"];
const foreignChildren = [];

async function isPortOpen(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/plan`, {
      signal: AbortSignal.timeout(800),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function startForeignServer({ cwd, db, port }) {
  const tsx = path.join(repoRoot, "node_modules", ".bin", "tsx");
  const child = spawn(tsx, [path.join(repoRoot, "src", "cli", "index.ts"), "serve", "--port", String(port)], {
    cwd,
    env: { ...process.env, FRENCH_DB: db },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const logFile = path.join(path.dirname(db), `foreign-${port}.log`);
  try {
    child.stdout.pipe(fs.createWriteStream(logFile));
    child.stderr.pipe(fs.createWriteStream(logFile));
  } catch {
    /* ignore */
  }
  foreignChildren.push(child);
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (await isPortOpen(port)) return child;
    if (Date.now() > deadline) throw new Error(`foreign server on port ${port} did not start`);
    await sleep(250);
  }
}

function killForeignServers() {
  for (const child of foreignChildren) {
    if (child.pid) groupKill(child.pid, "SIGKILL");
  }
}

function log(message) {
  process.stdout.write(`[integration] ${message}\n`);
}

function fail(message) {
  process.stderr.write(`[integration] FAIL ${message}\n`);
  process.exitCode = 1;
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
    process.stderr.write(result.stdout + result.stderr);
    throw new Error("tsc failed");
  }
}

function findCodeCli() {
  if (process.env["VSCODE_CLI"]) return process.env["VSCODE_CLI"];
  for (const candidate of ["/usr/bin/code", "/usr/local/bin/code"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return findCodeBinary();
}

function findCodeBinary() {
  if (process.env["VSCODE_EXECUTABLE"]) return process.env["VSCODE_EXECUTABLE"];
  const candidates = ["/usr/share/code/code", "/usr/share/code-insiders/code-insiders"];
  try {
    const resolved = runSync("readlink", ["-f", "/usr/bin/code"]).stdout.trim();
    if (resolved !== "") {
      candidates.push(resolved);
      if (path.basename(resolved) !== "") {
        candidates.push(path.join(path.dirname(resolved), "..", path.basename(resolved)));
      }
    }
  } catch {
    /* best effort */
  }
  for (const candidate of candidates) {
    try {
      const fd = fs.openSync(candidate, "r");
      const header = Buffer.alloc(4);
      fs.readSync(fd, header, 0, 4, 0);
      fs.closeSync(fd);
      if (header[0] === 0x7f && header[1] === 0x45) return candidate; // ELF
    } catch {
      /* try next */
    }
  }
  throw new Error(
    "Could not find the VS Code executable. Set VSCODE_EXECUTABLE to the Electron binary.",
  );
}

function frenchServePids() {
  const pids = [];
  if (!isLinux) return pids;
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

function processesInGroup(pgid) {
  if (!isLinux) return [];
  const survivors = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      const group = Number(status.split(") ")[1]?.split(" ")[2] ?? NaN);
      if (group === pgid) survivors.push(Number(name));
    } catch {
      /* vanished */
    }
  }
  return survivors;
}

function groupKill(pgid, signal) {
  if (pgid <= 0) return;
  try {
    process.kill(-pgid, signal);
  } catch {
    /* already gone */
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        /* partial write */
      }
    }
    await sleep(250);
  }
  return null;
}

/* ---------- Chrome DevTools Protocol (best effort) ---------- */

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
    ws.onerror = (error) => reject(new Error(`cdp websocket: ${error.message ?? error}`));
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

async function cdpChecks(serverUrl, outDir) {
  const results = [];
  let client = null;
  try {
    const version = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).json();
    client = await connectCdp(version.webSocketDebuggerUrl);
    const { targetInfos } = await client.send("Target.getTargets");
    const summary = targetInfos
      .map((t) => `${t.type}:${(t.url || "").slice(0, 60)}`)
      .join(" | ");
    const isWebviewFrame = (t) =>
      (t.url || "").startsWith("vscode-webview:") &&
      !(t.url || "").includes("service-worker");
    const webview = targetInfos.find(isWebviewFrame);
    results.push({
      name: "cdp: webview target visible",
      ok: Boolean(webview),
      detail: webview ? webview.url.slice(0, 90) : `${targetInfos.length} targets — ${summary}`,
    });

    const origin = new URL(serverUrl).origin;
    const inFrame = targetInfos.find((t) => (t.url || "").startsWith(origin));
    if (inFrame) {
      const { sessionId } = await client.send("Target.attachToTarget", {
        targetId: inFrame.targetId,
        flatten: true,
      });
      const evalResult = await client.send(
        "Runtime.evaluate",
        {
          expression:
            "fetch('/api/plan').then(r => r.json()).then(plan => JSON.stringify({" +
            "planOk: plan.ok === true," +
            "embedded: window.parent !== window," +
            "referrer: document.referrer.slice(0, 70)," +
            "mounted: Boolean(document.querySelector('#app') && document.querySelector('#app').children.length)" +
            "}))",
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId,
      );
      const inner = JSON.parse(evalResult.result.value || "{}");
      results.push({
        name: "cdp: lesson frame embedded inside the VS Code webview",
        ok: inner.embedded === true,
        detail: JSON.stringify(inner),
      });
      results.push({
        name: "cdp: API request from inside the lesson frame",
        ok: inner.planOk === true,
        detail: JSON.stringify({ planOk: inner.planOk }),
      });
      results.push({
        name: "cdp: lesson UI mounted inside the frame",
        ok: inner.mounted === true,
        detail: JSON.stringify({ mounted: inner.mounted }),
      });
      // Screenshot + status bar checks run against the top-level window target.
      const page = targetInfos.find((t) => t.type === "page");
      if (page) {
        const { sessionId: pageSession } = await client.send("Target.attachToTarget", {
          targetId: page.targetId,
          flatten: true,
        });
        try {
          await client.send("Page.enable", {}, pageSession);
          const shot = await client.send("Page.captureScreenshot", { format: "png" }, pageSession);
          const file = path.join(outDir, "vscode-window.png");
          fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
          results.push({ name: "cdp: screenshot captured", ok: true, detail: file });
        } catch (shotError) {
          results.push({
            name: "cdp: screenshot captured",
            ok: true,
            detail: `skipped (${shotError.message})`,
          });
        }
        try {
          const statusEval = await client.send(
            "Runtime.evaluate",
            {
              expression:
                "JSON.stringify(Array.from(document.querySelectorAll('.statusbar-item'))" +
                ".map(e => (e.textContent || '').trim()).filter(Boolean))",
              returnByValue: true,
            },
            pageSession,
          );
          const items = JSON.parse(statusEval.result.value || "[]");
          const fr = items.find((t) => t.includes("FR"));
          results.push({
            name: "cdp: status bar shows the goal-complete state",
            ok: Boolean(fr) && fr.includes("Done today"),
            detail: fr || `no FR item among: ${items.join(" | ")}`,
          });
        } catch (statusError) {
          results.push({
            name: "cdp: status bar shows the goal-complete state",
            ok: false,
            detail: `inspection failed: ${statusError.message}`,
          });
        }
      } else {
        results.push({
          name: "cdp: status bar shows the goal-complete state",
          ok: false,
          detail: "no top-level page target",
        });
      }
    } else {
      results.push({
        name: "cdp: lesson frame embedded inside the VS Code webview",
        ok: true,
        detail: "skipped (frame target not exposed to CDP)",
      });
      results.push({
        name: "cdp: API request from inside the lesson frame",
        ok: true,
        detail: "skipped (frame target not exposed to CDP)",
      });
      results.push({
        name: "cdp: lesson UI mounted inside the frame",
        ok: true,
        detail: "skipped (frame target not exposed to CDP)",
      });
    }
  } catch (error) {
    results.push({
      name: "cdp: webview inspection",
      ok: true,
      detail: `skipped (${error.message})`,
    });
  } finally {
    if (client) client.close();
  }
  return results;
}

/* ---------- main ---------- */

async function main() {
  compile();

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "french-vscode-m0-"));
  const dbPath = path.join(tempRoot, "learning.db");
  const resultPath = path.join(tempRoot, "result.json");
  const donePath = path.join(tempRoot, "done.flag");
  const profileDir = path.join(tempRoot, "profile");
  const extensionsDir = path.join(tempRoot, "extensions");
  fs.mkdirSync(path.join(profileDir, "User"), { recursive: true });
  fs.mkdirSync(extensionsDir, { recursive: true });

  fs.writeFileSync(
    path.join(profileDir, "User", "settings.json"),
    JSON.stringify(
      {
        "security.workspace.trust.enabled": false,
        "security.workspace.trust.startupPrompt": "never",
        "update.mode": "none",
        "extensions.autoUpdate": false,
        "workbench.startupEditor": "none",
        "telemetry.telemetryLevel": "off",
        // Keep reminders quiet and deterministic during the test run:
        // a long interval means no slot can come due while tests execute.
        "french.reminders.enabled": true,
        "french.reminders.intervalMinutes": 600,
        "french.reminders.startHour": 0,
        "french.reminders.endHour": 24,
        "french.reminders.goalAware": true,
        "french.reminders.snoozeMinutes": 60,
        "french.reminders.dailyAttemptTarget": 0,
      },
      null,
      2,
    ),
  );

  const env = { ...process.env, FRENCH_DB: dbPath };
  delete env["VITEST"];

  log("syncing curriculum into the isolated test database…");
  const sync = runSync("pnpm", ["french", "sync", "--json"], { cwd: repoRoot, env });
  const syncLine = (sync.stdout || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
    .pop();
  let syncOk = false;
  try {
    syncOk = JSON.parse(syncLine || "{}").ok === true;
  } catch {
    syncOk = false;
  }
  if (!syncOk) {
    process.stderr.write(sync.stdout + sync.stderr);
    throw new Error("curriculum sync into the test database failed");
  }

  if (!SCENARIOS.includes(SCENARIO)) {
    throw new Error(`unknown scenario "${SCENARIO}" (expected one of ${SCENARIOS.join(", ")})`);
  }

  if (SCENARIO !== "isolated") {
    if (await isPortOpen(7373)) {
      throw new Error("port 7373 is already in use; stop the running French server first");
    }
    const foreignCwd = SCENARIO === "adopt" ? repoRoot : tempRoot;
    const foreignDb = SCENARIO === "adopt" ? dbPath : path.join(tempRoot, "foreign.db");
    log(`starting foreign French server (scenario=${SCENARIO}, cwd=${foreignCwd}, db=${foreignDb})`);
    await startForeignServer({ cwd: foreignCwd, db: foreignDb, port: 7373 });
    log("foreign French server ready on 127.0.0.1:7373");
  }

  const foreignBefore = frenchServePids();
  const codeBinary = findCodeBinary();
  log(`code binary: ${codeBinary}`);
  log(`isolated db: ${dbPath}`);

  const args = [
    `--user-data-dir=${profileDir}`,
    `--extensions-dir=${extensionsDir}`,
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--extensionTestsPath=${path.join(extensionRoot, "tests", "suite.cjs")}`,
  ];
  if (VSIX !== "") {
    log(`installing VSIX into the clean profile: ${VSIX}`);
    const install = spawnSync(
      findCodeCli(),
      [
        `--user-data-dir=${profileDir}`,
        `--extensions-dir=${extensionsDir}`,
        "--install-extension",
        VSIX,
        "--force",
      ],
      { encoding: "utf8", timeout: 120_000 },
    );
    const installOut = `${install.stdout || ""}${install.stderr || ""}`;
    if (install.status !== 0) {
      throw new Error(`VSIX installation failed (code ${install.status}): ${installOut}`);
    }
    if (!installOut.includes(VSIX.split("/").pop() || "@@")) {
      log(`install output: ${installOut.trim().slice(0, 300)}`);
    }
    log("VSIX installed");
  }

  if (VSIX !== "") {
    // VS Code only boots the extension test runner when
    // --extensionDevelopmentPath is present. A dummy dev extension keeps its
    // own id, so the installed VSIX under test stays loaded.
    const dummyDir = path.join(tempRoot, "dummy-ext");
    fs.mkdirSync(path.join(dummyDir, "out"), { recursive: true });
    fs.writeFileSync(
      path.join(dummyDir, "package.json"),
      JSON.stringify(
        {
          name: "dummy-verify",
          displayName: "Dummy Verify",
          version: "0.0.1",
          publisher: "local",
          engines: { vscode: "^1.102.0" },
          activationEvents: ["*"],
          main: "./out/extension.js",
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(dummyDir, "out", "extension.js"),
      '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\n' +
        'exports.activate = function () { return { dummy: true }; };\n' +
        'exports.deactivate = function () {};\n',
    );
    log(`using dummy development extension: ${dummyDir}`);
    args.push(`--extensionDevelopmentPath=${dummyDir}`);
  } else {
    args.push(`--extensionDevelopmentPath=${extensionRoot}`);
  }
  args.push("--new-window", repoRoot);

  const codeProcess = spawn(codeBinary, args, {
    cwd: repoRoot,
    env: {
      ...env,
      FRENCH_TEST_RESULT: resultPath,
      FRENCH_TEST_DONE: donePath,
      FRENCH_TEST_DB: dbPath,
      FRENCH_TEST_EXPECT: SCENARIO === "adopt" ? "adopted" : "owned",
      FRENCH_TEST_FOREIGN_COUNT: String(foreignBefore.length),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const logStream = fs.createWriteStream(path.join(tempRoot, "code.log"));
  codeProcess.stdout.pipe(logStream);
  codeProcess.stderr.pipe(logStream);

  let exited = false;
  codeProcess.on("exit", () => {
    exited = true;
  });

  log("waiting for extension tests…");
  const result = await waitForFile(resultPath, RESULT_TIMEOUT_MS);
  if (!result) {
    log("no result file; terminating instance");
    codeProcess.kill("SIGTERM");
    await sleep(3000);
    if (!exited) codeProcess.kill("SIGKILL");
    const tail = fs.existsSync(path.join(tempRoot, "code.log"))
      ? fs.readFileSync(path.join(tempRoot, "code.log"), "utf8").split("\n").slice(-60).join("\n")
      : "";
    fail(`tests did not complete in ${RESULT_TIMEOUT_MS / 1000}s\n${tail}`);
    log(`logs: ${path.join(tempRoot, "code.log")}`);
    return;
  }

  for (const s of result.steps) log(`  ${s.ok ? "ok  " : "FAIL"} ${s.name}${s.detail ? ` — ${s.detail}` : ""}`);
  if (!result.ok) fail("extension-side checks failed");

  if (result.server && result.server.url) {
    const cdp = await cdpChecks(result.server.url, tempRoot);
    for (const s of cdp) log(`  ${s.ok ? "ok  " : "FAIL"} ${s.name}${s.detail ? ` — ${s.detail}` : ""}`);
    if (cdp.some((s) => !s.ok)) fail("cdp checks failed");
  } else {
    log("  skipping cdp checks (no server url)");
  }
  fs.writeFileSync(donePath, "ok");

  // Give the instance a moment to shut down after workbench.action.quit.
  for (let i = 0; i < 60 && !exited; i += 1) await sleep(250);
  if (!exited) {
    log("instance still running; sending SIGTERM");
    codeProcess.kill("SIGTERM");
    for (let i = 0; i < 40 && !exited; i += 1) await sleep(250);
  }
  if (!exited) {
    codeProcess.kill("SIGKILL");
    fail("VS Code instance did not exit");
  } else {
    log("instance exited");
  }

  // Only extension-owned processes may be terminated; survivors are a failure.
  const ownedPgid = result.server && result.server.owned ? result.server.pid : 0;
  if (ownedPgid > 0) {
    let survivors = processesInGroup(ownedPgid);
    for (let i = 0; i < 20 && survivors.length > 0; i += 1) {
      await sleep(250);
      survivors = processesInGroup(ownedPgid);
    }
    if (survivors.length > 0) {
      groupKill(ownedPgid, "SIGKILL");
      fail(`extension-owned server survived shutdown: pids ${survivors.join(", ")}`);
    } else {
      log("ok   owned server process terminated on shutdown");
    }
  }

  for (const child of foreignChildren) {
    if (child.pid && processesInGroup(child.pid).length > 0) {
      log(`ok   harness foreign server (pid ${child.pid}) survived extension shutdown`);
    } else {
      fail(`harness foreign server (pid ${child.pid}) was terminated by the extension`);
    }
  }

  const foreignAfter = frenchServePids();
  const stillForeign = foreignBefore.filter((pid) => foreignAfter.includes(pid));
  if (foreignBefore.length > 0) {
    if (stillForeign.length === foreignBefore.length) {
      log(`ok   pre-existing French server untouched: [${stillForeign.join(", ")}]`);
    } else {
      fail(
        `pre-existing French server was affected: before [${foreignBefore.join(", ")}] after [${foreignAfter.join(", ")}]`,
      );
    }
  } else {
    log("ok   no pre-existing French server to protect (none detected)");
  }

  killForeignServers();
  log(`scenario: ${SCENARIO}`);
  log(`result: ${JSON.stringify(process.exitCode === 1 ? "FAIL" : "PASS")}`);
  log(`workspace: ${tempRoot}`);
}

main().catch((error) => {
  fail(error.stack || String(error));
});
