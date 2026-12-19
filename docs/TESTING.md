# Testing DBX: what runs where, and what was missing

This map was audited in December 2026 by reading the workflows, the suites and the comparable
extensions below, then running the new jobs in GitHub until they were green (run 48523109340:
all seven jobs, 1,413 phase checks with 0 failures, every `test/db` suite against seeded
containers). The `ui` job joined later and is green as well (run 49232688177: all eight jobs,
the 13 UI suites under Xvfb against a downloaded VS Code stable; one suite needed its single
retry after a transient console fetch error). It describes the state after the CI overhaul that added the `db` and `integration`
jobs: before it, GitHub checked types, the build, the unit tests, the SQLite driver and the VSIX
contents — and nothing that needs a database server or a VS Code window ever ran in CI.

## The suites

| Suite | Where it lives | Needs | Ran in GitHub CI before | Runs now |
| --- | --- | --- | --- | --- |
| Unit tests | `test/*.test.ts` (79 files, ~900 tests) | nothing | yes (Windows + Linux) | yes, plus a coverage report on Linux |
| SQLite driver | `test/db/sqlite-all.test.ts` | a temp file | yes | yes |
| Engine suites | `test/db/*.test.ts` (26 files) | seeded containers (`dev/sql`) | **no** (SQLite only) | yes: `db` matrix, one job per engine group |
| In-host phases | `src/test/phase1–8.ts` via `bench/run-vscode.mjs` | a real VS Code window + seeded PostgreSQL/SQL Server | **no** | yes: `integration` job under Xvfb |
| UI suites | `bench/ui-*.mjs` (14 scripts, Playwright over CDP) | a real VS Code window, containers | no, and 4 of them not even in local `ci` | yes: the `ui` job under Xvfb (downloaded VS Code); critical four on push/PR (the other ten run only locally via `npm run ci`) |
| VSIX contents | `bench/check-vsix.mjs` | the built package | yes | yes |
| Manifest contract | `test/manifest.test.ts` | nothing | (did not exist) | yes, with the unit tests |

Two suites were not even wired into the local full run (`node bench/ci.mjs profile=full`):
phase 8 (MCP server, explain plan page, manual transactions) and the UI scripts
`ui-improvements`, `ui-theme`, `ui-redis` and `ui-mongo`. The full profile now lists every phase
(1, 2, 2b, 3–8) and every UI script, and starts the Redis and MongoDB containers they need.

## Why so little ran in CI: the harness only spoke Windows

Every bench entry point resolved VS Code with `execFileSync('where', ['code'])`, built the path to
`Code.exe` from it, and killed the window with `taskkill`. On Linux or macOS the harness crashed
before launching anything, so the phases could not have run on a GitHub Linux runner even if
someone had added them. `bench/codeExe.mjs` now owns that knowledge in one place:
`$VSCODE_EXE` first, then the local install (Windows `where` lookup, macOS `.app` binary), then
nothing — and "nothing" is what `@vscode/test-electron` wants in CI, where it downloads a build
(`DBX_VSCODE_VERSION`, now used by the integration job). `killTree` keeps the Windows
`taskkill /T` (graceful without `/F`, which `ui-vsix` relies on so VS Code writes the saved
password before dying) and uses signals elsewhere.

Getting the new jobs green took several runs; each failure was a wiring, seeding or budget
problem that a warm developer machine hides, and each fix is in the commit history: SQL Server
seeded edge-before-database (`USE dbx` on a missing database), a MongoDB healthcheck whose
password Compose interpolated to empty (it needs `$$`, as MySQL's does), an
`ABS(CHECKSUM(NEWID()))` overflow in the SQL Server seed that failed ~4 % of runs, the manifest
contract test's Windows path separators, a latent Oracle rollback test that never opened a manual
transaction, and timing budgets that only hold on an uncontended machine. The suites themselves
were sound; they had simply never run anywhere but a developer's machine.

## The coverage number that flatters us

`node --experimental-test-coverage --test "test/*.test.ts"` reports 91.6 % lines — but only over
the 119 files the unit tests actually load. The 62 source files that import `vscode`
(15,180 of 53,978 lines) cannot be loaded outside the extension host at all, so they are absent,
not zero. The honest unit-only figure is lower, and the in-host phases are what covers that code —
which is exactly why they must run in CI. Within the loaded files the low spots are the per-engine
connection layers (`mysqlConnection` 24 %, `sqliteQuery` 17 %, `dataWorker` 60 % of lines), which
the engine suites cover against real servers — again, only locally until now.

The Linux job uploads the coverage text as an artifact. There is no gate yet: a threshold on
loaded-files-only coverage would be measurable but misleading, and a meaningful gate needs the
in-host coverage merged in, the way the MSSQL extension merges unit and E2E coverage before
uploading to Codecov. That is the next step, not this one.

## The skip trap

Every engine suite skips itself when its target is missing: with no `dev/.env` and no containers,
`node --test test/db/engine.test.ts` reports "1 test, skipped 1" and exits 0. A CI job that just
ran `npm run test:db` without seeds would be green while testing nothing but SQLite (the local
`ci.mjs` mitigates this only with a `pass > 0` check on the total, which SQLite alone satisfies).
The `db` matrix therefore asserts per file that at least one test passed, and fails loudly naming
the file. If you add a suite there, keep it in that list: an unlisted file is an unrun file, and
nothing will tell you.

Seeding is part of the job, not a fixture the suites create: the classic PostgreSQL/SQL Server
suites expect the `edge` schema and a 10,000,000-row `bench_rows` (`engine.test.ts` jumps to row
9,000,000), seeded from `dev/sql` exactly as `bench/README.md` describes for a developer machine.
MySQL, MariaDB, Oracle and SQLite targets build their own fixtures when missing
(`test/db/targets/`), so those jobs only start containers. `tls.test.ts` stays manual: it needs an
external PostgreSQL with TLS and a private CA (`DBX_TLS_DIR`), which no job provisions yet.

## What the comparable extensions do

| Extension | CI shape | Lesson for DBX |
| --- | --- | --- |
| **microsoft/vscode-mssql** (official SQL Server extension) | Unit tests run *inside* VS Code (`vscode-test --coverage`, `version: insiders`) so vscode-dependent code is testable with sinon stubs; Playwright E2E against a real Docker SQL Server under Xvfb; screenshots/videos uploaded on failure; JUnit reports to the PR; unit+E2E coverage merged to Codecov; nightly schedule; VSIX-size and localization gates | In-host tests are the norm for extension-host code, not a luxury. Failure artifacts matter as much as the run. |
| **prisma/language-tools** | 3-OS matrix (Ubuntu/macOS/Windows) for unit, VS Code E2E under Xvfb and Playwright UI tests; Codecov per OS; Playwright report uploaded on failure, kept 30 days | Cross-OS is cheap insurance for path and window behaviour; UI failure reports are worth keeping. |
| **microsoft/vscode-python** | OS × test-suite matrix; packaged-VSIX compatibility runs against candidate VS Code builds; workspaces with spaces in the path | Extensions break on VS Code version drift: test more than one version (DBX declares `engines.vscode ^1.105.0` and tested only "whatever is installed"). |
| **cweijan/vscode-database-client** (the closest indie peer: same multi-engine scope) | No tests at all; CI compiles with Node 14 and two ancient action versions | Calibrating to the peer would be a race to the bottom. DBX's unit and phase suites were already far ahead; the gap was CI wiring, not test writing. |
| VS Code docs (`continuous-integration.md`) | GitHub Actions matrix over macOS/Ubuntu/Windows, `xvfb-run -a` on Linux, `@vscode/test-electron` `runTests` with no executable path (it downloads VS Code), `vscode-test --coverage` for extension coverage | The integration job follows this recipe; our harness now supports the download path it prescribes. |

## What a database extension should test, against that yardstick

- **Manifest contract** — every contributed command/view/setting/context key exists in code and
  vice versa. Was spot-checked for 13 of 88 commands inside phase 8; now `test/manifest.test.ts`
  checks all of it in the unit run (it caught a deliberate bogus command during the audit).
- **Pure logic** — SQL builders per dialect, splitting/analysing, transforms/exports, the tree
  model, settings, secrets-adjacent stores. Covered well (~900 unit tests); the remaining
  `vscode`-importing files (providers, controllers, wizards) are covered only by the phases.
- **Engines against real servers** — catalog, window positioning, writes, transactions, DDL
  round-trips per engine. Covered by `test/db`; now gated in CI. Version coverage is still
  whatever `dev/docker-compose.yml` pins (plus the unused `legacy` profiles).
- **In-host behaviour** — activation, tree levels, editors, webviews, commands, reconnect.
  Covered by phases 1–8; now gated in CI under Xvfb. Phase 7's Oracle section skips itself in CI
  (no Oracle container in the integration job; the driver is covered by the `db` oracle job).
- **Safety surface** — read-only enforcement, write confirmation, SSH host keys, MCP allow-list,
  where secrets are stored. The pure parts have unit tests (allow-list, guards, profiles); the
  end-to-end behaviour is phase 8 and the UI suites.
- **The package** — `check-vsix` runs in CI; `ui-vsix` (install into a clean profile and use it)
  runs in the `ui` job.
- **Accessibility** — `ui-a11y` (axe-core over the viewer, plus the designer/results tab sweeps)
  runs in the `ui` job.

## Gaps that remain, in priority order

1. **UI suites in CI — flake hardening (done; keep watching).** The `ui` job runs the critical four
   (`ui-smoke`, `ui-viewer`, `ui-a11y`, `ui-vsix`) on push and pull_request — those four are the only UI suites that run in CI; the other ten run locally via `npm run ci` — under Xvfb with a downloaded VS Code (`VSCODE_EXE` from
   `@vscode/test-electron`'s `downloadVSCode`), and uploads the screenshots and logs. Getting them
   reliably green meant hardening the harness
   against current VS Code, not widening budgets: the palette helpers match the renamed
   "Focus on … View" commands and click the exact row (typing the old "View: Show …" label filters
   the new row out entirely, and blind Enter runs the highlighted row, not necessarily the waited
   one); turning `editor.accessibilitySupport` on pops a restart-required workbench modal whose
   buttons trap Tab, so the suite dismisses it with Cancel (the screen-reader class is already
   applied); tab sweeps enter the page by a real Tab from the body — a script-seeded first stop
   never matches `:focus-visible` and reads as unseen — with a click-in retry and a frame-target
   Tab fallback; the viewer clicks a *visible* cell after letting the virtual grid settle; and
   waits scale via `DBX_BENCH_TIMEOUT_SCALE=3` on shared runners. Each suite still gets one retry
   in the job, and a first-try flake that passes on retry is visible in the log, not hidden. If a
   suite goes deterministic-red again, triage from the `ui-results` artefact (logs and
   screenshots) before touching any budget.
2. **Lint.** There is no linter configured at all (no ESLint config or script); `typecheck` is the
   only static gate. Adding one will surface a backlog — do it as its own change.
3. **Publish gate.** `publish.yml` re-runs only the fast profile before shipping. Making the
   release require the `db` and `integration` jobs (same workflow, `needs:`) protects releases
   more than PRs, but restructure that workflow carefully: its OIDC trusted-publishing setup
   depends on the file staying exactly as the Marketplace policy expects.
4. **VS Code versions.** Run the integration job at the declared minimum (`1.105.0`) and at
   stable (`DBX_VSCODE_VERSION` already plumbs through). There is no scheduled run to catch stable
   drift; the minimum is never tested today.
5. **Coverage gate, honestly computed.** Merge unit coverage with in-host coverage (the MSSQL
   recipe) before setting a threshold; until then the uploaded report is a baseline, not a gate.
6. **Seed size.** The classic suites hardcode a 10M-row `bench_rows` (row 9,000,000 jumps), so CI
   pays minutes of seeding per job. Parameterising the size through the fixtures
   (`bench/env.ts` already centralises `TOTAL_ROWS` for the phases) would let PR jobs seed less
   and local full runs seed fully.
7. **`tls.test.ts` in CI.** Needs a TLS PostgreSQL fixture with a private CA generated in the
   job; today it only runs by hand.

## Running everything locally

```bash
npm run typecheck && npm test && npm run test:sqlite   # no server, no window
npm run ci:fast                                         # + build, package, VSIX checks
npm run ci                                              # everything: containers, db suites, phases, UI

# Roots and versions for the in-host suites (bench/codeExe.mjs):
VSCODE_EXE=/path/to/Code              # use a specific VS Code build
DBX_VSCODE_VERSION=insiders           # or let @vscode/test-electron download one (CI does this)
xvfb-run -a node bench/run-vscode.mjs suite=phase1 out=phase1.json   # Linux headless
```