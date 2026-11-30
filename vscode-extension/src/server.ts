import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import * as vscode from "vscode";

export interface ServerInfo {
  /** Base URL, e.g. http://127.0.0.1:41234 */
  url: string;
  port: number;
  /** True when this extension instance spawned (and therefore may kill) the process. */
  owned: boolean;
  /** True when an existing verified server was adopted instead of spawning one. */
  reused: boolean;
  /** OS process id of the server (for lifecycle assertions); null if unknown. */
  pid: number | null;
}

interface SpawnedServer {
  child: ChildProcess;
  pgid: number;
  info: ServerInfo;
}

const SPAWN_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 1_500;

let current: SpawnedServer | null = null;
let adopted: ServerInfo | null = null;
let starting: Promise<ServerInfo> | null = null;
let output: vscode.OutputChannel | null = null;

function log(message: string): void {
  if (!output) output = vscode.window.createOutputChannel("French");
  output.appendLine(`${new Date().toISOString()}  ${message}`);
}

/** Reveal the extension log (used by error notifications). */
export function showServerLog(): void {
  if (!output) output = vscode.window.createOutputChannel("French");
  output.show(true);
}

/** Resolve the French project root (the folder containing package.json). */
export function resolveProjectPath(config: vscode.WorkspaceConfiguration): string {
  const configured = (config.get<string>("projectPath") ?? "").trim();
  if (configured !== "") return path.resolve(configured);
  const folders = vscode.workspace.workspaceFolders;
  const first = folders && folders.length > 0 ? folders[0] : undefined;
  if (!first) {
    throw new Error(
      "No workspace folder open: open the French project folder (or set french.projectPath).",
    );
  }
  return path.resolve(first.uri.fsPath);
}

function expectedDatabasePath(projectPath: string): string {
  const override = (process.env["FRENCH_DB"] ?? "").trim();
  if (override !== "") return path.resolve(override);
  return path.join(projectPath, "data", "learning.db");
}

async function probeFrenchServer(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${url}/api/plan`, { signal: controller.signal });
    const body = (await res.json()) as { ok?: unknown } | null;
    return res.ok === true && body !== null && body.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Identify the process listening on `port` and verify that it serves the
 * expected project and database.
 *
 * Only Linux (/proc) can be verified reliably without an API change; every
 * other case (missing tools, permission denied, other platform, mismatch)
 * returns null so the caller starts an isolated instance instead.
 */
async function verifiedForeignServer(
  port: number,
  projectPath: string,
): Promise<{ url: string; pid: number } | null> {
  if (process.platform !== "linux" || port <= 0) return null;
  const pid = await listenPid(port);
  if (pid === null) return null;
  try {
    const canonical = (value: string): string => {
      try {
        return fs.realpathSync(value);
      } catch {
        return path.resolve(value);
      }
    };
    const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
    if (canonical(cwd) !== canonical(projectPath)) return null;

    const environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
    const remoteDb = readEnvField(environ, "FRENCH_DB") ?? "";
    const expected = expectedDatabasePath(projectPath);
    const remoteResolved =
      remoteDb.trim() === ""
        ? path.join(projectPath, "data", "learning.db")
        : path.resolve(remoteDb);
    if (remoteResolved !== expected) return null;
  } catch {
    return null;
  }
  return { url: `http://127.0.0.1:${port}`, pid };
}

function readEnvField(environ: string, key: string): string | null {
  for (const entry of environ.split("\0")) {
    if (entry.startsWith(`${key}=`)) return entry.slice(key.length + 1);
  }
  return null;
}

async function listenPid(port: number): Promise<number | null> {
  const lsof = await runCollect("lsof", [
    "-nP",
    `-iTCP:${port}`,
    "-sTCP:LISTEN",
    "-t",
  ]);
  const fromLsof = firstPid(lsof);
  if (fromLsof !== null) return fromLsof;

  const ss = await runCollect("ss", ["-ltnpH", `sport = :${port}`]);
  const match = /pid=(\d+)/.exec(ss);
  const parsed = match && match[1] ? Number.parseInt(match[1], 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function firstPid(output: string): number | null {
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const value = Number.parseInt(trimmed, 10);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return null;
}

function runCollect(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    let out = "";
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(out));
  });
}

async function spawnServer(projectPath: string): Promise<SpawnedServer> {
  const useShell = process.platform === "win32";
  const command = useShell ? "pnpm.cmd" : "pnpm";
  const child = spawn(command, ["french", "serve", "--port", "0"], {
    cwd: projectPath,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    shell: useShell,
    detached: true,
  });

  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
    if (stderr.length > 8_000) stderr = stderr.slice(-8_000);
  });
  child.stdout?.resume();

  const pgid = child.pid ?? 0;
  const url = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const deadline = Date.now() + SPAWN_TIMEOUT_MS;
    let match = "";
    child.stderr?.on("data", () => {
      const found = /French UI:\s*(\S+)/.exec(stderr);
      if (found && found[1]) match = found[1];
    });

    child.on("error", (error) =>
      fail(
        new Error(
          `Could not run pnpm French server (${error.message}). ` +
            "Is pnpm installed and Node >= 24?",
        ),
      ),
    );
    child.on("exit", (code, signal) => {
      fail(
        new Error(
          `French server exited during startup (code ${code ?? "null"}, signal ${
            signal ?? "null"
          }): ${stderr.trim() || "no output"}`,
        ),
      );
    });

    const poll = async (): Promise<void> => {
      if (settled) return;
      if (match !== "" && (await probeFrenchServer(match))) {
        settled = true;
        resolve(match);
        return;
      }
      if (Date.now() > deadline) {
        fail(
          new Error(
            `French server did not become ready in ${SPAWN_TIMEOUT_MS / 1000}s: ${stderr.trim() || "no output"}`,
          ),
        );
        return;
      }
      setTimeout(() => void poll(), 250);
    };
    void poll();
  });

  const port = portFromUrl(url);
  return {
    child,
    pgid,
    info: { url, port, owned: true, reused: false, pid: child.pid ?? null },
  };
}

function portFromUrl(url: string): number {
  try {
    const parsed = new URL(url);
    return Number.parseInt(parsed.port || "0", 10);
  } catch {
    return 0;
  }
}

/** Start (or adopt) the French server. Lazy: never called at activation. */
export async function ensureServer(
  config: vscode.WorkspaceConfiguration,
): Promise<ServerInfo> {
  if (starting) return starting;
  starting = (async () => {
    if (current && (await probeFrenchServer(current.info.url))) {
      return current.info;
    }
    if (adopted && (await probeFrenchServer(adopted.url))) return adopted;

    const projectPath = resolveProjectPath(config);
    const configuredPort = config.get<number>("serverPort") ?? 7373;
    const foreign = await verifiedForeignServer(configuredPort, projectPath);
    if (foreign !== null) {
      log(`adopting verified server on port ${configuredPort} (pid ${foreign.pid}): ${foreign.url}`);
      adopted = {
        url: foreign.url,
        port: configuredPort,
        owned: false,
        reused: true,
        pid: foreign.pid,
      };
      return adopted;
    }

    log(`starting isolated French server in ${projectPath} (port ${configuredPort} did not match or was free)`);
    current = await spawnServer(projectPath);
    log(`French server ready: ${current.info.url} (pid ${current.info.pid})`);
    return current.info;
  })().finally(() => {
    starting = null;
  });
  return starting;
}

/** True when the server process belongs to this extension instance. */
export function ownedServerUrl(): string | null {
  return current ? current.info.url : null;
}

/** Terminate only processes this extension spawned. */
export function shutdownServer(): void {
  const spawned = current;
  current = null;
  adopted = null;
  if (!spawned || spawned.pgid <= 0) return;
  log(`terminating owned French server (pid ${spawned.info.pid})`);
  try {
    process.kill(-spawned.pgid, "SIGTERM");
  } catch {
    try {
      spawned.child.kill("SIGTERM");
    } catch {
      /* already gone */
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-spawned.pgid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }, 3_000);
  timer.unref();
}
