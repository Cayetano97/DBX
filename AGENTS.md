# Agent Instructions for DBX

VS Code extension for PostgreSQL, SQL Server, MySQL/MariaDB, SQLite, Oracle, Redis and MongoDB. 
TypeScript bundled by `esbuild.mjs`; tests are plain `node:test` files plus the harness in `bench/`. 
All webview pages are served by `viewerHtml` in `src/table/html.ts` with a nonce CSP; their code is plain DOM/TypeScript and CSS (the React and grid packages are only benchmark adapters in `bench/grid/`).

## Docs map

Read only what the task touches; do not duplicate these docs here:

- `CONTRIBUTING.md` — workflow, project layout, adding a SQL engine, checks before a PR
- `docs/RELEASING.md` — versioning, tags, GitHub Release, Marketplace and Open VSX publishing
- `docs/TESTING.md` — suites, CI jobs and known gaps
- `docs/LOCALIZATION.md` — language files and how to add strings

## Rules

- Any user-facing change (feature, behavior change, fix) adds an entry to `CHANGELOG.md` under `[Unreleased]` in Keep a Changelog format (`Added`, `Changed`, `Fixed`) in the same change. If it changes commands, settings or visible behavior, keep `README.md` and the relevant `docs/` in sync too.
- Commands, views and settings must exist in both `package.json` and `src/`; `test/manifest.test.ts` keeps them in sync.
- New UI string: add it to the English file and every locale — `package.nls.*.json` for manifest strings, `l10n/bundle.l10n.*.json` for code and webviews. `test/i18n.test.ts` enforces parity and placeholders.
- Every change that adds, changes or removes visible text must be in every language: update the English source and all eight locale files (`package.nls.*.json` for manifest strings, `l10n/bundle.l10n.*.json` for code, webviews, worker errors and tooltips) in the same change. Never leave a language out or add a string only in English.
- Do not bump the version in `package.json`, create tags or publish releases except as part of a release following `docs/RELEASING.md`.
- Never edit or commit `dist/` or `*.vsix`; `npm run package` builds the VSIX. `bench/check-vsix.mjs` enforces an 1800 KB budget (the package already sits near it), so check size before adding dependencies or bundles.
- Commit messages: short and imperative with a conventional prefix (`fix:`, `feat:`, `chore:`). No AI attribution or `Co-Authored-By`.

## Checks

- `npm run typecheck` (the only static gate; there is no linter) and `npm test` for any code change.
- `npm run ci:fast` before handoff — typecheck, unit tests, SQLite driver, production build, package and VSIX checks; no database server needed.
- Webview or UI changes: run the relevant `bench/ui-*.mjs` suite (`docs/TESTING.md` maps them).
- Driver or database changes: `npm run test:sqlite` needs no server; `npm run test:db` needs `npm run db:up` and skips suites silently when a database is down, so a green run without containers proves nothing.
