import { spawn } from "node:child_process";
import {
  countAttemptsToday,
  isGoalComplete,
} from "./reminders.js";

export interface FrenchSnapshot {
  /** Reviews due right now (engine: progress.dueNow). */
  dueCount: number;
  openMistakes: number;
  attemptsToday: number;
  totalAttempts: number;
  sessionsToday: number;
  goalComplete: boolean;
  generatedAt: string;
}

interface ProgressData {
  generatedAt?: string;
  dueNow?: number;
  attempts?: { total?: number };
  mistakes?: { open?: number };
  recentAttempts?: Array<{ createdAt: string }>;
}

interface SessionsData {
  sessions?: Array<{ ended_at: string | null }>;
}

/** Extract the single-line JSON object from CLI stdout (pnpm echoes the command). */
export function parseCliJson(stdout: string): unknown {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  }
  throw new Error("no JSON object found in CLI output");
}

/**
 * Parse CLI stdout and unwrap the {"ok":true,"data":...} envelope.
 * Throws on a failed envelope so callers can fall back safely.
 */
export function parseCliPayload(stdout: string): unknown {
  const parsed = parseCliJson(stdout) as { ok?: unknown; data?: unknown } | null;
  if (parsed && typeof parsed === "object" && "ok" in parsed) {
    if (parsed.ok !== true) {
      const message =
        typeof (parsed as { error?: unknown }).error === "string"
          ? (parsed as { error: string }).error
          : "CLI returned ok:false";
      throw new Error(message);
    }
    return parsed.data;
  }
  return parsed;
}

/** Build a snapshot from parsed CLI payloads (pure; unit-tested). */
export function buildSnapshot(
  progress: ProgressData,
  sessions: SessionsData,
  now: number,
  dailyAttemptTarget: number,
): FrenchSnapshot {
  const recent = Array.isArray(progress.recentAttempts) ? progress.recentAttempts : [];
  const rows = Array.isArray(sessions.sessions) ? sessions.sessions : [];
  const attemptsToday = countAttemptsToday(recent, now);
  const sessionsToday = rows.filter((row) => {
    if (!row.ended_at) return false;
    const parsed = Date.parse(row.ended_at);
    return Number.isFinite(parsed) && sameLocalDay(parsed, now);
  }).length;
  return {
    dueCount: typeof progress.dueNow === "number" ? progress.dueNow : 0,
    openMistakes:
      progress.mistakes && typeof progress.mistakes.open === "number"
        ? progress.mistakes.open
        : 0,
    attemptsToday,
    totalAttempts:
      progress.attempts && typeof progress.attempts.total === "number"
        ? progress.attempts.total
        : 0,
    sessionsToday,
    goalComplete: isGoalComplete({
      sessions: rows.map((row) => ({ endedAt: row.ended_at })),
      attemptsToday,
      now,
      dailyAttemptTarget,
    }),
    generatedAt:
      typeof progress.generatedAt === "string"
        ? progress.generatedAt
        : new Date(now).toISOString(),
  };
}

function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

function runCli(projectPath: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const useShell = process.platform === "win32";
    const child = spawn(useShell ? "pnpm.cmd" : "pnpm", ["french", ...args], {
      cwd: projectPath,
      env: env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: useShell,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => reject(error));
    child.on("exit", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`french ${args[0]} exited ${code}: ${stderr.trim() || stdout.trim()}`));
    });
  });
}

interface CacheEntry {
  at: number;
  value: FrenchSnapshot;
}

let cache: CacheEntry | null = null;

export interface LoadSnapshotOptions {
  projectPath: string;
  dailyAttemptTarget: number;
  /** Snapshots younger than this are reused (default 30s). */
  maxAgeMs?: number;
  /** Bypass the cache. */
  force?: boolean;
}

/**
 * Load learner status by calling the CLI directly — deliberately NOT the
 * HTTP server, so reminders and the status bar never start it.
 */
export async function loadSnapshot(options: LoadSnapshotOptions): Promise<FrenchSnapshot> {
  const maxAgeMs = options.maxAgeMs ?? 30_000;
  const now = Date.now();
  if (!options.force && cache && now - cache.at < maxAgeMs) return cache.value;

  const [progressRaw, sessionsRaw] = await Promise.all([
    runCli(options.projectPath, ["progress", "--json"]),
    runCli(options.projectPath, ["sessions", "--json"]),
  ]);
  const value = buildSnapshot(
    parseCliPayload(progressRaw) as ProgressData,
    parseCliPayload(sessionsRaw) as SessionsData,
    Date.now(),
    options.dailyAttemptTarget,
  );
  cache = { at: Date.now(), value };
  return value;
}

/** Drop the cached snapshot (tests). */
export function clearSnapshotCache(): void {
  cache = null;
}
