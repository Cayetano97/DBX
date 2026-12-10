# Contributing to DBX

Thanks for your interest in DBX. Bug reports, ideas, documentation fixes and code are all welcome. This guide gets you from clone to pull request quickly.

## Ways to contribute

- **Report a bug or suggest an idea:** open an issue. For a bug, include the DBX version, the database engine and version, the steps to reproduce, what you expected and what happened.
- **Improve the docs:** fixes to `README.md` or this guide go through a pull request like any other change.
- **Send code:** for anything bigger than a small fix, open an issue first so we can agree on the approach before you invest time.

## Getting started

Requirements: Node.js and VS Code. Docker is only needed to run the database tests.

```bash
npm install
npm run build
```

Press **F5** in VS Code (*Run Extension*), open the **DBX** view in the activity bar and choose **Add Connection**. Use `npm run watch` to rebuild on save.

## Workflow

1. Create a branch from `main` (`fix/short-name` or `feat/short-name`).
2. Make one focused change per pull request.
3. Add or update tests for what you changed.
4. Write commit messages as a short sentence in the imperative, for example `Fix sorting on nullable columns`.
5. Run the checks below, then open the pull request.

## Checks before you open a PR

```bash
npm run typecheck   # types
npm test            # unit tests, no database needed
npm run test:sqlite # the SQLite driver, no server and no setup
npm run ci:fast     # everything that does not need a database server
```

If you touched database code, also run `npm run test:db`. It needs the test databases (`npm run db:up`, details in `bench/README.md`) and skips itself when they are down. `npm run ci` runs everything and starts the databases if needed. The MySQL, MariaDB and Oracle containers have their own compose profiles (`docker compose -f dev/docker-compose.yml --env-file dev/.env --profile mysql --profile mariadb --profile oracle up -d`; Oracle takes a few minutes to be healthy and its image is large), and the SQLite tests need nothing: `npm run test:sqlite` builds a database file in the temporary folder. CI runs the unit tests and the SQLite driver on Linux, the engine suites against seeded containers (the `db` job: a suite that runs no tests because its server is down fails the job, because the suites skip themselves when a target is missing) and the phase suites inside a real VS Code under Xvfb (the `integration` job). `docs/TESTING.md` maps every suite to where it runs and what is still missing. `npm run test:engines` runs the four newer engines inside a real VS Code.

A new SQL engine is a driver in `src/worker/<engine>Connection.ts` (with `<engine>Query.ts`, `<engine>Ddl.ts` and, when its SQL facts need helpers of their own, `<engine>Sql.ts`), an entry in `src/sql/dialect.ts` (the facts about its SQL), its place in the worker's engine table (`src/worker/dataWorker.ts`), the profile and wizard, and a target in `test/db/targets/` for the shared fixtures. Redis and MongoDB are not SQL engines: they live in `src/redis/` and `src/mongo/`.

If you changed source, media or `package.json`, rebuild the package:

```bash
npm run package
```

It writes `dist/dbx.vsix` and copies it to `./dbx.vsix`. The file is git-ignored: do not commit it. To try it: `code --install-extension dbx.vsix`.

## Pull request checklist

- [ ] The change is focused and explained (what and why, and how you tested it)
- [ ] Tests added or updated, and `npm test` passes
- [ ] `npm run typecheck` passes
- [ ] Screenshots included if the UI changed

## Project layout

| Folder | Contents |
|---|---|
| `src/` | Extension source: core, explorer, SQL, DDL, webview and worker |
| `test/` | Unit tests; `test/db/` holds the engine tests |
| `bench/` | Integration, UI and accessibility tests, benchmarks and CI scripts |
| `docs/` | Screenshots used by the README, and the release and localization guides; they are not packaged in the VSIX |
| `dev/` | Docker setup and seed data for the test databases |
| `media/` | Icons and the extension's icon |

The full list of scripts is in `package.json`.
