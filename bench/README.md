# Tests, benchmarks and the development databases

`bench/` is the test harness: the integration, UI and accessibility suites, the benchmarks and the CI scripts. Nothing here is shipped in the VSIX.

Requires Node 24, Docker and the VS Code installed locally. Test databases use their own containers (`dbx-spike-pg`, `dbx-spike-mssql`) on `127.0.0.1:55432` and `127.0.0.1:41433`, so existing instances are left alone.

```bash
npm install
cp dev/.env.example dev/.env        # then set DBX_PG_PASSWORD / DBX_MSSQL_PASSWORD (and DBX_ACCEPT_EULA=Y to accept the SQL Server EULA)
npm run db:up                       # postgres:16
docker compose -f dev/docker-compose.yml --env-file dev/.env --profile mssql up -d mssql
```

Seed 10M rows (about 85 s on Postgres, a few minutes on SQL Server):

```bash
docker exec -i dbx-spike-pg psql -U dbx -d dbx -v rows=10000000 -f - < dev/sql/pg-seed.sql
MSYS_NO_PATHCONV=1 docker cp dev/sql/mssql-seed.sql dbx-spike-mssql:/tmp/seed.sql
MSYS_NO_PATHCONV=1 docker exec -e SQLCMDPASSWORD=<mssql password> dbx-spike-mssql /opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -b -v rows=10000000 -i /tmp/seed.sql
```

Large catalog for the object explorer (5,000 tables and 500 views in a `scale` schema; a few minutes on SQL Server):

```bash
docker exec -i dbx-spike-pg psql -U dbx -d dbx -f - < dev/sql/pg-catalog-scale.sql
MSYS_NO_PATHCONV=1 docker cp dev/sql/mssql-catalog-scale.sql dbx-spike-mssql:/tmp/scale.sql
MSYS_NO_PATHCONV=1 docker exec -e SQLCMDPASSWORD=<mssql password> dbx-spike-mssql /opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -b -i /tmp/scale.sql
```

Phase 1 checks (they need both databases, the 10M-row table and the catalog above; run `npm run build -- --production` first):

| Command | What it does |
|---|---|
| `npm run test:integration` | 79 checks inside a real VS Code: settings and secrets, tree levels, cache, errors, reconnect, commands; metrics in `bench/results/phase1.json` |
| `node bench/ui-smoke.mjs [out=<dir>]` | Playwright over CDP drives the real UI: add a PostgreSQL connection, browse it, add a SQL Server one with a wrong password and an untrusted certificate, edit it and recover; screenshots go to `out` |
| `node bench/mssql-catalog-variants.ts` | timing of the SQL Server catalog query variants |

Phase 2 (table viewer) additionally needs the edge-case tables (composite and text keys, gaps, no key, every type, huge values, 100 columns; about a minute to load):

```bash
docker exec -i dbx-spike-pg psql -U dbx -d dbx -f - < dev/sql/pg-edge-cases.sql
MSYS_NO_PATHCONV=1 docker cp dev/sql/mssql-edge-cases.sql dbx-spike-mssql:/tmp/edge.sql
MSYS_NO_PATHCONV=1 docker exec -e SQLCMDPASSWORD=<mssql password> dbx-spike-mssql /opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -b -i /tmp/edge.sql
```

| Command | What it does |
|---|---|
| `npm test` | unit tests: codec, profiles, wizard, tree model, SQL builders, window store, formatting and copy, row counter, table address, change set, validation, write SQL |
| `npm run test:db` | the engines against both databases: windows at any position, composite/text/gappy keys, keyless tables, types, long values, concurrency (36 tests) |
| `npm run test:viewer` | the viewer inside a real VS Code against both engines (run `npm run build -- --production` first); metrics in `bench/results/phase2.json`. `node bench/run-vscode.mjs suite=phase2 out=x.json only=pg,flows` runs part of it (engines `pg`, `mssql`; sections `big`, `edge`, `flows`, `zoom`, `wiring`) |
| `node bench/ui-viewer.mjs [out=<dir>]` | Playwright over CDP drives the real viewer: open from the tree, wheel scrolling (fps), go to row, selection, copy, resize, value panel, light/dark/high-contrast screenshots |

Phase 2b (sorting, filtering, columns and CSV) needs the same databases, `bench_rows` and the `edge` schema; its tests build their own `sandbox` schema (dropped when they finish), and the DB tests the schemas `viewt` and `exportt`. The 10M-row section sorts the table with no index (the server then writes the whole order down in the background for a minute) and writes files of millions of rows: give the Docker VM a few GB to spare (stop other database containers first if it is short: three more SQL Servers next to the test ones starve it and the checks crawl).

| Command | What it does |
|---|---|
| `npm test` / `npm run test:db` | now include the view helpers (filter check, ORDER BY qualified with the table, sortable types), the view controller driven by a fake engine, the CSV writer, the paced row queue and the page's layout, sort and filter modules (360 unit tests), and 16 view cases and 7 export cases per engine (297 DB tests in all, 3 of them skipped) |
| `npm run test:view` | sorting, filtering, columns and CSV inside a real VS Code against both engines (about 95 checks per engine, plus 24 for the 10M-row table): header clicks, Shift and Alt+arrows, menus, the filter box and its errors, filtering from a cell, hiding and moving columns, what lasts (Refresh, hiding and showing the tab, an edit saved in a sorted table), the export with VS Code's dialogs replaced, and the performance gate; metrics in `bench/results/phase2b.json`. `node bench/run-vscode.mjs suite=phase2b out=x.json only=pg,sorting` runs part of it (engines `pg`, `mssql`; sections `sorting`, `bigger`, `filtering`, `columns`, `lasting`, `export`, `big`) |
| `node bench/ui-theme.mjs [out=<dir>] [pg=1]` | Playwright over CDP: the color themes (without a database, using an offline connection; with `pg=1` it adds the Pinned section against PostgreSQL). The connection icon is its engine logo in brand colours, desaturated while disconnected and unchanged by a DBX theme; a page opens with the theme's stylesheet already in it; picking a theme, the theme following the editor between its light and dark colors, a theme with one set of colors keeping it, a custom theme from the folder (edited while it is on, and a broken file beside it) and going back to the editor's colors all change an open page without reloading it; axe-core over the results page in a light and a dark theme. With `pg=1`: no section while nothing is pinned, *Pin* in a table's menu, a **Pinned** row below the last schema with `public · ~10M rows`, *Unpin* and the other entries on a pinned table, and the section gone when the last pin is |
| `node bench/ui-settings.mjs [out=<dir>]` | Playwright over CDP: the DBX Settings hub (no database server needed; the connections are offline cards). Opens with **DBX: Open Settings**, checks the section nav and the connection cards (production badges), the “overridden in this connection” note on a setting a connection replaces, searching, every catalogued field set and restored through the page (an out-of-range number and a forbidden NULL text refused in place), a workspace-scope write landing in the workspace file, application settings disabled in that scope, the connection card actions (duplicate, remove, rename, group, change database, connect to an unreachable server, edit/add cancelled, edit JSON), a theme picked and previewed from the gallery, the MCP server turned on, connections shared, token/command/config copied, the token rotated (and cancelled), the support actions and the saved-queries folder buttons, switching the DBX language to Spanish and back to auto (title, sections, host notice and tab title follow it), the reflow at ~620px and ~340px panel widths and at a short panel height (no sideways scrolling), and axe-core over the page |
| `node bench/ui-view.mjs [out=<dir>]` | Playwright over CDP with real keyboard and mouse against PostgreSQL (58 checks): clicking and Shift+clicking headers, Alt+Down, the header and cell menus with the arrow keys, Ctrl+F and the filter box (error beside it, empty result, Clear, Escape), dragging a header with a mark where it lands, the columns list, headers staying over their columns, writing a CSV through VS Code's own file dialog, what is still there after the window is reloaded, and axe-core over eight states (four of them, and each theme) |

Phase 3 (editing) needs the same databases; its tests build their own `sandbox` schema (and a read-only `dbx_ro` login for the permission checks) and drop the schema when they finish, so nothing else in the databases is touched.

| Command | What it does |
|---|---|
| `npm run test:db` | now includes the write path: 18 cases per engine (updates, inserts, deletes, conflicts, rollback, every type, generated and identity columns, permissions, lock timeouts); 74 tests in all |
| `npm run test:edit` | editing inside a real VS Code against both engines (183 checks); metrics in `bench/results/phase3.json`. `node bench/run-vscode.mjs suite=phase3 out=x.json only=pg,cells` runs part of it (engines `pg`, `mssql`; sections `access`, `cells`, `failures`, `rows`, `keys`, `generated`, `lifecycle`, `autosave`, `scrolling`) |
| `node bench/ui-edit.mjs [out=<dir>]` | Playwright over CDP with real keyboard and mouse input against PostgreSQL: typing over cells, Enter/F2/Tab/Escape/Delete, rows, Ctrl+S / Ctrl+Z / Ctrl+Y / Ctrl+C / Ctrl+V, the key-change dialog, a conflicting save, and light/dark/high-contrast screenshots (49 checks) |

Phase 4 (SQL) needs the same databases and the 10M-row `bench_rows` table (the streaming and size checks read from it); its tests work in temporary tables, so nothing else in the databases is touched.

| Command | What it does |
|---|---|
| `npm test` / `npm run test:db` | now include the tokenizer and script splitter, the result spool, types and value formatting, the run model and the history (169 unit tests), and 22 query cases per engine (120 DB tests in all) |
| `npm run test:sql` | SQL inside a real VS Code against both engines (149 checks): statements and scripts, failures and messages, session state, streaming, Cancel, the row limit, panel state, connection lifecycle, editors side by side and the performance gate with 1M rows of 3 and of 20 columns; metrics in `bench/results/phase4.json`. `node bench/run-vscode.mjs suite=phase4 out=x.json only=pg,streaming` runs part of it (engines `pg`, `mssql`; sections `basics`, `text`, `failing`, `messages`, `state`, `streaming`, `limit`, `lifecycle`, `concurrent`, `gate`) |
| `node bench/ui-sql.mjs [out=<dir>]` | Playwright over CDP with real keyboard and mouse against PostgreSQL: New Query from the tree, Ctrl+Enter / Ctrl+Shift+Enter, result tabs, the error mark in the editor, streaming and Cancel, the value panel, the status bar connection picker, history search, and light/dark/high-contrast screenshots (23 checks) |

Phase 5 (IntelliSense) needs the same databases, `bench_rows`, the `edge` schema and the 5,500-object `scale` schema from the Phase 1 catalog script; its tests build their own `sandbox` schema (and drop it) and the DB tests an `isense` schema.

| Command | What it does |
|---|---|
| `npm test` / `npm run test:db` | now include the context analyzer, the completion engine over an in-memory catalog, hover, parameter help and the formatter (249 unit tests; `DBX_FUZZ=60000 npm test` runs the formatter's generated-text properties on 60,000 cases each, and `test/intelliFuzz.test.ts`, which puts the cursor at every position of generated and non-SQL text, on 7,500 texts; the default is a few seconds), and 8 catalog tests per run of the databases (128 DB tests in all) |
| `npm run test:intellisense` | completion, hover, parameter help and formatting inside a real VS Code against both engines (132 checks), the connection rules and the performance gate with the 5,500-object schema and a 20,000-statement script; metrics in `bench/results/phase5.json`. `node bench/run-vscode.mjs suite=phase5 out=x.json only=pg,gate` runs part of it (engines `pg`, `mssql`; sections `completion`, `hover`, `format`, `connection`, `gate`) |
| `node bench/ui-intellisense.mjs [out=<dir>]` | Playwright over CDP with real keyboard and mouse against PostgreSQL: letters typed one by one open the suggestions, Enter accepts, the foreign-key join, parameter help, hover, Shift+Alt+F and one Ctrl+Z, a schema of 5,500 objects and light/dark/high-contrast screenshots (21 checks) |

Phase 6 (DDL) needs the same databases, `bench_rows`, the `edge` schema (every table in it is scripted, run again in another schema and compared) and the 5,500-object `scale` schema; its tests build their own schemas (`ddlrt`, `ddlrt2`, `ddldef`, `ddlalt`, `ddlalt3` and `ddlfz` in the DB tests, `ui_design` in the UI script) and drop them when they finish. A schema that a killed run leaves behind makes the Phase 1 check of the schema list fail on SQL Server: drop it.

| Command | What it does |
|---|---|
| `npm test` / `npm run test:db` | now include the script generator, the type rules, the alter planner and the designer's edits (297 unit tests), and the catalog round trips, definitions, designer plans applied to both engines and random sequences of edits (251 DB tests in all, 3 of them skipped because they are one engine's). `DBX_FUZZ=N npm run test:db` runs N/8 random sequences of 6 edits on each engine (the default, 240, is 30; `DBX_FUZZ=8000` is 1,000 per engine); the seed of a failing sequence is in its name |
| `npm run test:ddl` | the DDL features inside a real VS Code against both engines (165 checks): the tree with routines and triggers, every Script as command, definitions opened and applied, the designer (open, plan, problems, apply, the question before what can lose data, the server's refusal, reload, rename, new table, read-only connections, close), lazy loading and the performance gate; metrics in `bench/results/phase6.json`. `node bench/run-vscode.mjs suite=phase6 out=x.json only=pg,designer` runs part of it (engines `pg`, `mssql`; sections `tree`, `scripts`, `definitions`, `designer`, `gate`) |
| `node bench/ui-designer.mjs [out=<dir>]` | Playwright over CDP with real keyboard and mouse against PostgreSQL: Design Table from the tree, Tab through the form, the SQL following every change, new and changed rows marked, a name that is taken refused, Apply, the question before dropping a column, the server's refusal, New Table (with the button held down right after typing the name) and light/dark/high-contrast screenshots (28 checks) |

If VS Code cannot start (an update in progress says `Code is currently being updated`) or the containers are down, the integration suites do not write a new result file and the old one stays: look at its timestamp. After Docker restarts, the databases take a while to answer on their ports.

Phase 7 (polish) needs the same databases and nothing else of its own: `ui-a11y` and `ui-vsix` make a schema of theirs (`ui_a11y`, `ui_vsix`) and drop it when they finish. Do not edit `package.json` or rebuild while a UI script runs: an extension under development that changes reloads its window, and the script dies with "Target page, context or browser has been closed".

| Command | What it does |
|---|---|
| `node bench/ui-viewer.mjs` / `ui-view.mjs` / `ui-edit.mjs` / `ui-sql.mjs` / `ui-designer.mjs` | now also run axe-core (`bench/axe.mjs`) over the page they are showing in each of the four kinds of theme (and, in the designer, with changes, with a problem and with the server's refusal) and fail on any finding: 19 audits, and 8 more in `ui-view` with its menus, filter box and columns list open (WCAG 2.0, 2.1 and 2.2 A and AA, and best practices, without the rules about a whole page: a webview is a part of VS Code's window). The one finding that is let through is in `bench/axe.mjs`, with its reason |
| `npm run test:a11y` (`node bench/ui-a11y.mjs [out=<dir>]`) | Playwright over CDP, keyboard first, against PostgreSQL (36 checks): what the tree says to a screen reader, the order of Tab in the three pages (and in the viewer with the filter box and the columns list open) and a visible focus in four themes, the accessibility tree of each page (saved in `bench/results/ui-a11y/*.aria.yml`), the active cell, what is said about edited, deleted and new rows, what the designer announces as its plan changes, reduced motion and screen reader mode |
| `npm run check:vsix` | looks inside `dist/dbx.vsix`: everything the extension loads is there, nothing of the source tree, the tests or the dev setup is, no native module and no password of the dev containers, the files `package.json` points to exist, the version, and the size (700 KB for the package, 1.3 MB for the worker) |
| `npm run test:vsix` (`node bench/ui-vsix.mjs [vsix=<file>]`) | installs the package in a clean profile with VS Code's own command line and uses it with nothing of the source tree around (12 checks): the first connection, the viewer, the results, a suggestion, the designer; then opens the same profile on a folder whose settings bring connections of their own and sees that they are not believed and that the saved password is not sent to the folder's server (a server of its own is listening) |
| `npm run ci:fast` / `npm run ci` (`node bench/ci.mjs [profile=fast\|full] [only=a,b] [skip=a,b] [keep=1] [bail=1]`) | `fast` needs no database server: types, build, unit tests, the SQLite driver, package and what is inside it. `full` also starts the databases if they are down (and stops them again if it started them, unless `keep=1`; the big table is read once, because a database that has just started takes too long for the first deep jump of the viewer), and runs the databases' tests, the seven integration suites and the nine UI scripts (25 steps; the minutes are in the last run's `ci.json`). What each step printed is in `bench/results/ci/<step>.log` and the summary in `bench/results/ci.json`; a suite that cannot start does not pass with the result file of the last run (it is deleted first) |
| `node bench/make-icon.mjs` | draws `media/icon.png` from `bench/icon.svg` with the Edge on the machine |
| `node bench/make-screenshots.mjs [out=<dir>]` | draws the README screenshots (`docs/screenshots`) from a SQLite database it makes: no server and no Docker |

Benchmarks (results land in `bench/results/*.json`):

| Command | What it measures |
|---|---|
| `npm run bench:db:pg` / `npm run bench:db:mssql` | window strategies (OFFSET, keyset, checkpoints), counts, streaming throughput |
| `node bench/transport.ts` | cost of moving row windows between threads (JSON, structured clone, RowBlock) |
| `node bench/worker-smoke.ts` | the real data worker against both databases |
| `node bench/run-grid.mjs [uncapped=1]` | custom vs Glide vs AG Grid in headless Edge (needs `npm run build -- --production` first) |
| `node bench/run-vscode.mjs [only=transport,e2e,grids]` | everything above inside a real, isolated VS Code window (opens a window for a few minutes) |

`node bench/serve.mjs` serves `bench/grid/index.html` on `http://127.0.0.1:5177/?grid=custom|glide|ag&autorun=1` for manual poking. Windows reserves some port ranges for Hyper-V/WinNAT; if a container cannot bind, pick a port outside `netsh interface ipv4 show excludedportrange protocol=tcp`.

Stop the containers with `docker compose -f dev/docker-compose.yml --env-file dev/.env --profile mssql stop`; data lives in the `dbx-spike_pgdata` and `dbx-spike_mssqldata` volumes.

## The newer engines (MySQL, MariaDB, SQLite, Oracle)

Their containers are in `dev/docker-compose.yml` under the profiles `mysql`, `mariadb` and `oracle` (names `dbx-spike-mysql`, `dbx-spike-mariadb`, `dbx-spike-oracle`), on `127.0.0.1:43306`, `127.0.0.1:43307` and `127.0.0.1:41521`; passwords are `DBX_MYSQL_PASSWORD` and `DBX_ORACLE_PASSWORD` in `dev/.env` (see `dev/.env.example`). SQLite has no container: its tests build a database file in the temporary folder.

```bash
docker compose -f dev/docker-compose.yml --env-file dev/.env --profile mysql --profile mariadb --profile oracle up -d
node --test test/db/mysql-*.test.ts test/db/sqlite-all.test.ts test/db/oracle-all.test.ts
npm run test:engines
```

| Command | What it does |
|---|---|
| `node --test test/db/mysql-*.test.ts` | the MySQL driver against MySQL 8.4 and MariaDB 11.4: catalog, windows at any position, keys, sorting and filtering, CSV, writes, queries and Cancel, definitions and DDL (about 150 tests; the fixtures are made in the `edge`, `sandbox` and `dbx` databases the first time) |
| `node --test test/db/sqlite-all.test.ts` | the SQLite driver (28 tests) on a file made from `dev/sql/sqlite-*.sql` |
| `node --test test/db/oracle-all.test.ts` | the Oracle driver against Oracle Free (39 tests); the users `EDGE`, `SANDBOX` and `DBX_RO` and the fixtures are made through `SYSTEM` the first time, and `DBX` is given the `ANY` privileges: it is a development login in a throwaway container |
| `npm run test:engines` | the four engines through the whole extension inside a real VS Code (`src/test/phase7.ts`, 129 checks): tree, table viewer with sorting and filtering, writes and conflicts, SQL with Cancel, *Script as…*; `only=sqlite,mysql,mariadb,oracle` narrows it |

Oracle's thin driver does not hear a break while the server is busy, so a cancelled statement may keep running on the server for a while (the tests use a 15-second sleep, and the Oracle fixture ends the stale sessions before it drops its user).
