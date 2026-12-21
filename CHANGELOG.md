# Changelog

All notable changes to DBX are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.4] - 2026-12-21

### Added

- Each connection now carries its engine's logo: PostgreSQL, SQL Server, MySQL / MariaDB, SQLite, Oracle, Redis and MongoDB, in its own colours in the connections tree, the engine picker and its Settings card, with the connection's colour as a small corner badge when it has one (a production server in red still reads as production, and as PostgreSQL); disconnected connections show the logo desaturated, connecting and failed ones keep the editor's spinner and error icons. The logos come from Simple Icons (CC0) and Devicon (MIT), with SQL Server drawn by DBX, credited in `media/engines/NOTICES.md`, where the trademark notice also lives.
- A tooltip beside **Open custom themes folder** explains the JSON format of a custom DBX theme.
- A new **DBX: Language** setting in DBX Settings → Appearance (also `dbx.language` in `settings.json`) lets DBX pages, dialogs, messages and workers use English or any of the eight translated languages (German, Spanish, French, Italian, Japanese, Korean, Russian or Simplified Chinese), while `auto` keeps following VS Code's display language. Changing it refreshes the DBX pages; command palette titles and native VS Code settings text still follow VS Code's display language.
- The MCP server now declares itself like any other MCP server: it registers with the editor's MCP discovery (so VS Code and Copilot can offer it without a configuration file), **DBX: MCP: Copy the Command for Claude Code (All Projects)** and **(This Project)** add the `--scope user` and `--scope project` variants (the project one keeps the token in the `DBX_MCP_TOKEN` environment variable, never in the shared `.mcp.json`), and **DBX: MCP: Write a .mcp.json Entry in This Project** writes or merges that entry into the project root without touching other servers. The same actions are in Settings → MCP Server.
- Settings number fields now size their box to the field's own digits, so a short value (100 rows, a 30 s timeout) stays attached to its steppers instead of floating in a wide empty box.

### Changed

- Shortened the MCP busy-port banner in Settings to say the port is already in use.
- There is no longer a separate light/dark choice for DBX themes: the `dbx.themeMode` setting, the Theme mode control in Settings → Appearance and the **DBX: Select Color Theme Mode** command are gone, and choosing a color theme is the only choice left. A theme that has dark and light colors now follows the editor's theme automatically, and a theme with one set of colors keeps it under any editor theme. A `dbx.themeMode` value left in settings is ignored.
- The theme gallery in Settings → Appearance no longer labels themes "Follows the editor theme": a theme that has dark and light colors still takes the variant that matches the editor theme, as before.
- The theme gallery cards in Settings → Appearance are now compact one-line cards (they only carry a name, so the old two-line height was empty space), and the selected theme is marked with a check and the accent border instead of a “Current” label.
- The Settings section navigation no longer shows a count next to each section.
- Number fields in Settings no longer use the browser's native spin buttons, which rendered as a light box over dark inputs and covered short values: they now have the page's own up/down stepper buttons inside the field, with the arrow keys working as before.

### Removed

- Removed the Matrix and Zenburn built-in color themes.

### Fixed

- Texts that still appeared in English under another display language — worker, DDL and session errors, designer, import and export dialogs, quick pick placeholders and validation messages — are now translated in every language, and the worker threads receive the language bundle.
- Picking a color theme in Settings → Appearance flashed the old theme and repainted repeatedly — the preview was cleared before the choice was saved, and the page's own re-renders generated fresh leave/enter events on the theme cards — which could also swallow the next click. Saving a theme now ends its preview in the same step, re-render and scroll artefacts no longer preview, and moving from one card to the next no longer repaints the saved theme in between.

## [0.2.3] - 2026-12-20

### Fixed

The DBX Settings page opened blank in the installed extension: `settings.js`/`settings.css` were not whitelisted in `.vscodeignore`, so they were left out of the package and the webview never loaded its script. The package check now requires every webview bundle.

## [0.2.2] - 2026-12-19

### Added

- Foreign key cells in the table viewer show a link icon and open the referenced row with a click on it (or Ctrl+Click anywhere in the cell); the right-click menu still lists the keys in both directions.
- A settings hub: **DBX: Open Settings** (or the gear in the DBX view heading) opens one page with every setting and the actions that belong with it — connection cards with their safeguards, the theme gallery, the SQL editor, tables, export, the explorer, saved queries, the MCP server's live state and support — searchable, with a User/Workspace switch, immediate saves, and a note wherever a connection overrides a global value. It writes the same dbx.* keys as the native Settings editor. The DBX view heading keeps only Add, Refresh and Settings; the theme, log and diagnostics commands remain in the palette. It adapts from a full-width editor down to a narrow split panel (stacked fields, a horizontal section strip, no sideways scrolling), to short panels and to touch pointers.

### Fixed

- Following a foreign key to a table that is already open in another tab applies the new filter when that tab is shown again.

## [0.2.1] - 2026-12-17

### Added

- The value panel at the foot of the table viewer and the results grid can be resized: drag its top edge, double-click to reset it, or use the arrow keys, Page Up, Page Down, Home and End when the edge has focus. The table viewer remembers the height per table.

### Changed

- Adding a connection now starts with a single list of every kind — PostgreSQL, SQL Server, MySQL / MariaDB, SQLite, Oracle, Redis and MongoDB — and each kind then asks its own questions. The empty view and the view menu no longer carry separate Redis and MongoDB entries ahead of the SQL ones. The `DBX: Add Redis Connection` and `DBX: Add MongoDB Connection` commands still exist in the palette.

### Fixed

- A binary value shown as text (XML or JSON in a binary column, for example) now opens formatted in the value panel when activated instead of entering hexadecimal edit; switch the column to hexadecimal to edit it.
- Escape closes the value panel in the table viewer and the results grid.
- Saving an ER diagram as SVG wrote a file no XML parser could open: the table ids the page draws with carry a NUL separator, and it went into the file verbatim. The internal attributes are left out of the saved diagram, the drawing is serialized as XML, and the characters XML 1.0 cannot carry are dropped (chart SVGs get the same treatment).

## [0.2.0] - 2026-12-09

### Added

- Environment presets (Production, Production read only, Staging, Development) that set the label, the color and the guards of a connection together. The environment shows as a banner in the table viewer and the designer, and in the status bar of SQL editors, together with the database and the read-only and ask-before-writing guards.
- A query timeout: `dbx.sql.timeoutSeconds`, and `limits.queryTimeoutSeconds` per connection. It is enforced for every engine (SQL Server used to run with none). A notification tells you when a long query ends while the window is not in focus (`dbx.sql.notifyAfterSeconds`).
- A way out of a failed connection: Retry, Re-enter Password, Trust Certificate, Edit and Show Log from the tree and from the error message. New commands **DBX: Show Log** and **DBX: Copy Diagnostics**.
- Sorting, filtering and searching inside a result set, on the data that is already there.
- The table viewer remembers each table's column widths, hidden and moved columns, sort and filter after it is closed.
- Foreign keys can be followed from a cell: the row it refers to, and the rows that refer to the row.
- Frozen columns in the table viewer.
- Connections: duplicate, rename with `F2`, edit one part (name, server, database, user and password, security, environment and limits) instead of every step, and groups (`group`, nestable with `/`) with Move to Group, Rename Group and Remove Group.
- `dbx.mcp.enabled` turns the MCP server on and off, and the server now starts with the window (`onStartupFinished`) instead of waiting for a SQL file.

### Changed

- The MCP list of allowed connections is kept by id, not by name: renaming a connection no longer revokes its access.
- A password is saved only after the server has accepted it (it used to be stored before it was checked).
- Changing something that does not affect how the server is reached (name, label, color, guards, limits, group) no longer tests the connection again.

### Fixed

- A saved query follows its connection when the connection is renamed, including a query that is open with unsaved text.
- A chart or an export of a filtered or sorted result uses the rows and the order the page shows.
- The MCP server still starts when its allowed-connection list cannot be rewritten; a failure to save a password or an SSH secret in the keychain does not fail a connection that works.
- A damaged remembered table state, or a group path longer than 80 characters, no longer breaks or silently changes the tree.
- Oracle disconnects are recognized; Redis and MongoDB offer Re-enter Password and Show Log like SQL connections; a cancelled connection test no longer races the next attempt.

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
