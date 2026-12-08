# Changelog

All notable changes to DBX are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-08

### Added

- The extension speaks German, Italian, French, Russian, Simplified Chinese, Japanese and Korean. The manifest (`package.nls.*.json`) and the runtime strings (`l10n/bundle.l10n.*.json`) follow VS Code's display language, and English is the fallback for anything not translated (see docs/LOCALIZATION.md).

## [0.1.0] - 2026-12-07

First public release.

### Added

- Connections to PostgreSQL, SQL Server, MySQL / MariaDB, SQLite, Oracle, Redis and MongoDB, with passwords kept in the system keychain, SSL, SSH tunnels, read-only mode and per-connection limits.
- Object explorer that loads objects on demand, caches metadata and lets you pin the tables you use most.
- Windowed table viewer and editor: sort, filter, hide and reorder columns, jump to a row, edit cells in place and save pending changes in one transaction that refuses to overwrite rows changed by someone else.
- SQL editor that runs a selection, the statement at the cursor or the whole script, with streaming results, one connection per editor, query history, `:name` parameters and automatic or manual transactions.
- IntelliSense for tables, columns, functions and keywords, join suggestions from foreign keys, hover information, parameter help and a SQL formatter.
- Explain plans as a costed tree, Explain Analyze with real rows and times, and charts of any result set.
- Table designer and DDL scripting (CREATE, DROP, SELECT, INSERT, UPDATE, DELETE, EXECUTE), with Open Definition and Apply.
- Import of CSV, TSV, JSON and JSON Lines, and export of data, structure or both as CSV, TSV, JSON, JSON Lines or SQL.
- ER diagrams with keys and foreign keys, saved as SVG or copied as Mermaid.
- Redis and MongoDB browsers and consoles, with read-only mode and a confirmation before anything changes.
- An MCP server for AI clients: off by default, bound to 127.0.0.1 and protected by a token.
