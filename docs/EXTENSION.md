# French Lessons — VS Code extension

A local-first companion to the French learning engine: hourly lesson reminders,
a clickable status bar, and the practice UI in a VS Code panel. No marketplace,
no network calls — everything runs against this repository's CLI and SQLite
database.

## Installation

The extension ships as a VSIX built from this repository (it is not published
to the Marketplace).

```sh
cd vscode-extension
pnpm exec tsc -p tsconfig.json          # compile
pnpm exec vsce package --no-dependencies --allow-missing-repository
code --install-extension french-lessons-0.0.1.vsix
```

Then reload VS Code. The extension activates the first time you run one of its
commands or click the status bar item (it stays idle until then — no server,
no timers, no processes).

## Development

- **F5 debugging**: open this repository in VS Code and run the
  `Run French Extension` launch configuration (`.vscode/launch.json`). It
  compiles `vscode-extension/` first and opens an Extension Development Host
  with the extension loaded from source.
- **Compile only**: `pnpm -C vscode-extension compile` (or `pnpm exec tsc -p
  vscode-extension/tsconfig.json` from the repository root).
- The extension is written as ESM TypeScript (`"type": "module"`), compiled
  with `module: NodeNext` to `vscode-extension/out/`.

### Layout

| Path | Purpose |
| --- | --- |
| `src/reminders.ts` | Pure reminder scheduling (injected clock, no VS Code imports) |
| `src/scheduler.ts` | Timer, focus handling, notifications, persisted state |
| `src/data.ts` | CLI-backed learner snapshot (`progress` + `sessions`) |
| `src/statusbar.ts` | Status bar item |
| `src/server.ts` | `french serve` lifecycle (lazy start, identity checks) |
| `src/panel.ts` | Webview panel hosting the practice UI |
| `tests/suite.cjs` | In-VS Code integration test entry |
| `scripts/integration.mjs` | Harness: launches an isolated VS Code, runs the suite |
| `scripts/verify-notifications.mjs` | Notification/button verification (CDP-driven) |

## Settings

All settings are under `french.*`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `french.projectPath` | first workspace folder | Repository root used for CLI calls |
| `french.serverPort` | `7373` | Port checked for an existing French server (identity must verify) |
| `french.reminders.enabled` | `true` | Master switch for reminders |
| `french.reminders.intervalMinutes` | `60` | Minutes between reminder slots (5–360) |
| `french.reminders.startHour` | `9` | Working hours start (local time, inclusive) |
| `french.reminders.endHour` | `18` | Working hours end (local time, exclusive) |
| `french.reminders.snoozeMinutes` | `60` | How long **Snooze** postpones the next reminder |
| `french.reminders.goalAware` | `true` | Suppress reminders once today's goal is complete |
| `french.reminders.dailyAttemptTarget` | `0` | Attempts that also count towards the goal (0 = only completed sessions count) |

If `endHour <= startHour`, or the interval is longer than the working window,
reminders are treated as disabled (misconfiguration never throws).

## Commands

| Command | ID |
| --- | --- |
| French: Open Lesson | `french.openLesson` |
| French: Toggle Reminder Pause | `french.reminders.togglePause` |

## How reminders work

- Reminders fire on **wall-clock slots**: `startHour + k × interval`, inside
  working hours only (e.g. 9:00, 10:00 … 17:00 with the defaults).
- The first evaluation after activation marks everything up to "now" as
  handled (persisted once), so opening VS Code never produces an immediate
  notification and no backlog accrues.
- **Focus**: if a slot comes due while the VS Code window is unfocused, the
  notification is deferred — at most one appears when you return, never a
  backlog.
- **Goal-aware**: when a session was completed today (or `dailyAttemptTarget`
  attempts were recorded), further reminders are suppressed until the next
  working day. Status bar shows `FR: Done today`.
- **Snooze** postpones by `snoozeMinutes` (absolute timestamp — survives
  restarts, and can fire outside working hours, since you asked for it).
- **Skip today** suppresses reminders until the next day's `startHour`
  (stored as a local date, so it survives restarts).
- **Pause/Resume** (command palette) persists across restarts.
- Notifications are contextual, built from real data:
  `French: 5 reviews due · 2 open mistakes — 3 attempts today`, with actions
  **Start lesson**, **Snooze**, **Skip today**.

### Timezone and DST behaviour

- All working-hour boundaries are derived from the **current** local timezone
  at each evaluation, so changing the machine timezone (or crossing DST)
  shifts subsequent slots automatically; DST gaps/overlaps are resolved by
  normal local-time construction.
- `skipDate` is a local calendar date: if you change timezones after pressing
  *Skip today*, the skip applies to the date in the new timezone.

## Status bar

| State | Text |
| --- | --- |
| Goal complete | `FR: Done today` |
| Reviews due | `FR: 5 due` |
| Otherwise | `FR` |

The tooltip lists due reviews, open mistakes, attempts today and goal status.
Clicking the item runs **French: Open Lesson**. Data is refreshed ~1.2 s after
activation, on window focus, every 60 s while focused, and from reminder
checks — always via the CLI (`pnpm french progress/sessions --json`), never by
starting the HTTP server.

## Server lifecycle and coexistence with `pnpm french serve`

- The HTTP server (`french serve`, which powers the panel UI) starts **lazily**
  — only when you open the lesson panel. Reminders and the status bar never
  start it.
- Before touching a server on `french.serverPort`, the extension verifies its
  identity out-of-band (Linux `/proc`: process working directory **and**
  `FRENCH_DB` must match this project and database). A verified server is
  **adopted** (and never terminated by the extension); anything unverifiable
  — including all non-Linux platforms — results in an **isolated** instance on
  an ephemeral port.
- Only processes the extension spawned are terminated, on deactivation, via
  process-group signal. A manually started `pnpm french serve` keeps running.
- Running `pnpm french serve` yourself while the extension is active is fine:
  both can share `data/learning.db` (SQLite WAL), but note the extension will
  adopt it only if it was started from this project path with the same
  `FRENCH_DB`.

## Remote workspaces

The webview is created with `portMapping` (`webviewPort` → `extensionHostPort`),
so localhost framing is expected to work when the extension runs in a remote
(SSH/dev container) host while the webview renders locally. **This has been
implemented but not yet verified** against a real remote workspace.

## Known limitations

- **`dailyAttemptTarget` counts at most the 10 most recent attempts** (the
  engine's `progress` feed is capped at 10). Session-based goal completion is
  unaffected. Targets above 10 may undercount.
- The engine has no server endpoint that reports which database a running
  server uses; identity verification therefore relies on `/proc` (Linux only).
- Notifications themselves cannot be queried through the VS Code API; they are
  verified by driving the UI over the Chrome DevTools Protocol
  (`scripts/verify-notifications.mjs`), which is a manual-equivalent check
  rather than a unit test.
- Reminder precision is bounded by the scheduler's re-check (exact slot
  timing, with a ≤5-minute safety re-check for clock/timezone changes).

## Testing

| Command | Scope |
| --- | --- |
| `pnpm test` (repo root) | Engine + extension unit tests (reminders, snapshot parsing, …) |
| `pnpm -C vscode-extension test isolated\|mismatch\|adopt` | Full integration suite inside an isolated VS Code (server identity scenarios) |
| `FRENCH_VSIX=vscode-extension/french-lessons-0.0.1.vsix pnpm -C vscode-extension test isolated` | Same suite against the **installed VSIX** in a clean profile |
| `pnpm -C vscode-extension exec node scripts/verify-notifications.mjs a\|b\|all` | Notification rendering, Start/Snooze/Skip buttons, status bar click, goal suppression (≈10–25 min, uses CDP) |

Integration tests always use a temporary database (`FRENCH_DB`) — the live
`data/learning.db` is never opened by tests.

## Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| No reminder ever appears | Window unfocused (they defer), outside working hours, paused (`French: Toggle Reminder Pause`), goal complete, or `french.reminders.enabled: false` |
| "could not open the lesson panel" | pnpm/Node problem or wrong `french.projectPath` — choose **Show Output** in the error toast for the `French` output channel |
| Status bar shows plain `FR` but you expect data | First snapshot is still loading (~1–2 s); check the `French` output channel if it never updates |
| Panel is blank | The spawned `french serve` failed — see the `French` output channel; the extension only adopts servers it can verify |
| VSIX install fails | Ensure the VSIX was built (`vsce package`) and install with `code --install-extension <path>.vsix` |
| Duplicate servers running | A manually started `pnpm french serve` on 7373 with a different `FRENCH_DB` cannot be adopted (by design); stop it or align `FRENCH_DB` |
