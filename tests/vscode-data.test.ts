import { describe, expect, it } from "vitest";
import {
  buildSnapshot,
  parseCliJson,
  parseCliPayload,
} from "../vscode-extension/src/data.js";

describe("parseCliJson", () => {
  it("skips the pnpm command echo and parses the payload", () => {
    const stdout = '$ tsx src/cli/index.ts progress --json\n{"ok":true,"data":{"dueNow":3}}\n';
    expect(parseCliJson(stdout)).toEqual({ ok: true, data: { dueNow: 3 } });
  });

  it("parses output without a preamble", () => {
    expect(parseCliJson('{"ok":true}\n')).toEqual({ ok: true });
  });

  it("throws when there is no JSON object", () => {
    expect(() => parseCliJson("no json here\n")).toThrow(/no JSON object/);
  });
});

describe("parseCliPayload", () => {
  it("unwraps the {ok, data} envelope", () => {
    const stdout = '$ tsx src/cli/index.ts progress --json\n{"ok":true,"data":{"dueNow":7}}\n';
    expect(parseCliPayload(stdout)).toEqual({ dueNow: 7 });
  });

  it("throws when the envelope reports failure", () => {
    expect(() => parseCliPayload('{"ok":false,"error":"boom"}\n')).toThrow("boom");
    expect(() => parseCliPayload('{"ok":false}\n')).toThrow(/ok:false/);
  });

  it("passes through payloads without an envelope", () => {
    expect(parseCliPayload('{"dueNow":1}\n')).toEqual({ dueNow: 1 });
  });
});

describe("buildSnapshot", () => {
  const now = new Date(2026, 5, 17, 18, 0).getTime(); // local evening
  const todayIso = new Date(now).toISOString();
  const yesterdayIso = new Date(now - 86_400_000).toISOString();

  const progress = {
    generatedAt: todayIso,
    dueNow: 5,
    attempts: { total: 42 },
    mistakes: { open: 2 },
    recentAttempts: [
      { createdAt: todayIso },
      { createdAt: yesterdayIso },
      { createdAt: todayIso },
    ],
  };

  const sessions = {
    sessions: [{ ended_at: todayIso }, { ended_at: yesterdayIso }, { ended_at: null }],
  };

  it("combines progress and sessions into a snapshot", () => {
    const snap = buildSnapshot(progress, sessions, now, 0);
    expect(snap).toEqual({
      dueCount: 5,
      openMistakes: 2,
      attemptsToday: 2,
      totalAttempts: 42,
      sessionsToday: 1,
      goalComplete: true,
      generatedAt: todayIso,
    });
  });

  it("reports the goal as incomplete without a session today", () => {
    const snap = buildSnapshot(
      progress,
      { sessions: [{ ended_at: yesterdayIso }, { ended_at: null }] },
      now,
      0,
    );
    expect(snap.sessionsToday).toBe(0);
    expect(snap.goalComplete).toBe(false);
  });

  it("tolerates missing optional fields", () => {
    const snap = buildSnapshot({}, {}, now, 0);
    expect(snap).toMatchObject({
      dueCount: 0,
      openMistakes: 0,
      attemptsToday: 0,
      totalAttempts: 0,
      sessionsToday: 0,
      goalComplete: false,
    });
    expect(Number.isFinite(Date.parse(snap.generatedAt))).toBe(true);
  });
});
