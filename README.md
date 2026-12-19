<p align="center">
  <img src="https://raw.githubusercontent.com/Cayetano97/DBX/main/media/icon.png" alt="DBX logo" width="128" />
</p>

# DBX

**Fast data browser and editor for VS Code.** Connect to PostgreSQL, SQL Server, MySQL / MariaDB, SQLite, Oracle, Redis and MongoDB, browse their objects, open tables with millions of rows, edit data, run queries and design tables without leaving the editor.

[![CI](https://github.com/Cayetano97/DBX/actions/workflows/ci.yml/badge.svg)](https://github.com/Cayetano97/DBX/actions/workflows/ci.yml)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue)](https://github.com/Cayetano97/DBX/blob/main/LICENSE)
[![VS Code 1.105+](https://img.shields.io/badge/VS%20Code-1.105%2B-007ACC?logo=visualstudiocode&logoColor=white)](https://code.visualstudio.com/)
[![VS Code Marketplace downloads](https://vsmarketplacebadges.dev/downloads-short/CayetanoLopez.dbx.svg?label=VS%20Code%20Marketplace%20downloads&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0iI2ZmZiIgZD0iTTIzLjE1IDIuNTg3TDE4LjIxLjIxYTEuNDk0IDEuNDk0IDAgMCAwLTEuNzA1LjI5bC05LjQ2IDguNjMtNC4xMi0zLjEyOGEuOTk5Ljk5OSAwIDAgMC0xLjI3Ni4wNTdMLjMyNyA3LjI2MUExIDEgMCAwIDAgLjMyNiA4Ljc0TDMuODk5IDEyIC4zMjYgMTUuMjZhMSAxIDAgMCAwIC4wMDEgMS40NzlMMS42NSAxNy45NGEuOTk5Ljk5OSAwIDAgMCAxLjI3Ni4wNTdsNC4xMi0zLjEyOCA5LjQ2IDguNjNhMS40OTIgMS40OTIgMCAwIDAgMS43MDQuMjlsNC45NDItMi4zNzdBMS41IDEuNSAwIDAgMCAyNCAyMC4wNlYzLjkzOWExLjUgMS41IDAgMCAwLS44NS0xLjM1MnptLTUuMTQ2IDE0Ljg2MUwxMC44MjYgMTJsNy4xNzgtNS40NDh2MTAuODk2eiIvPjwvc3ZnPg%3D%3D&color=007ACC)](https://marketplace.visualstudio.com/items?itemName=CayetanoLopez.dbx)
[![Open VSX downloads](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fopen-vsx.org%2Fapi%2FCayetanoLopez%2Fdbx&query=%24.downloadCount&label=Open%20VSX%20downloads&logo=eclipseide&logoColor=white&color=007ACC)](https://open-vsx.org/extension/CayetanoLopez/dbx)


![The table viewer: rows read in windows, edited in place](docs/screenshots/table.png)

![The SQL editor: a query and its results](docs/screenshots/sql.png)

![The ER diagram: tables, keys and relations](docs/screenshots/er.png)

![DBX Settings: connections, appearance, the SQL editor, tables, export, the explorer, saved queries, the MCP server and support in one page](docs/screenshots/settings.png)

## Features

- **Connections.** Add, edit and remove connections from the DBX view, or paste a connection string. Passwords go to the system keychain, never to settings.
  Rename with `F2`, duplicate, change a single field without going through every step again, and keep them in groups (folders, which can be nested).
  Mark a server as Production (or Production, read only), Staging or Development in one step: its label, color and guards go together, and the label shows in the table viewer, the designer and the SQL editor.
  A connection that fails offers Retry, Re-enter password, Edit and Show Log, and **DBX: Copy Diagnostics** gathers what a bug report needs (with no passwords).
- **Object explorer.** Schemas, tables, views, functions, procedures and triggers load on demand, with a metadata cache that keeps repeat expansions instant. Pin the tables you use most.
- **Table viewer and editor.** Rows are read in small windows, so a 10-million-row table opens as fast as a small one.
  Sort, filter, hide, reorder and freeze columns, jump to a row, and edit cells in place: changes stay pending until you save them
  in one transaction that refuses to overwrite rows changed by someone else. A table comes back as you left it (widths, columns, sort, filter),
  and a cell that holds a foreign key shows a link icon that opens the referenced row (or Ctrl+click the cell, or right-click for both directions).
- **SQL editor.** Run a selection, the statement at the cursor or the whole script, with streaming results, a connection per editor, query history, `:name` parameters and automatic or manual transactions.
  Sort and filter inside a result, set a query timeout, and get a notification when a long query ends while the window is not in focus.
- **IntelliSense and formatting.** Completion for tables, columns, functions and keywords, join suggestions from foreign keys, hover information, parameter help and a SQL formatter.
- **Query plans and charts.** Explain a statement as a costed tree (or run it with Explain Analyze and see real rows and times), and draw any result as bars, lines, area, scatter or pie.
- **Table designer and DDL.** Script as (CREATE, DROP, SELECT, INSERT, UPDATE, DELETE, EXECUTE), Open Definition with Apply, and a designer that shows the SQL for every change before it runs.
- **Import and export.** Load CSV, TSV, JSON or JSON Lines into a table (or into a new one), and export data, structure or both as CSV, TSV, JSON, JSON Lines or SQL, from a column to a whole database.
- **ER diagrams.** Draw the tables of a schema with their keys and the foreign keys between them; save as SVG or copy as Mermaid.
- **Redis and MongoDB.** Browse keys and collections, view and edit values and documents, and use a console that reads commands as data, with read-only and ask-before-changing guards.
- **MCP server for AI clients.** Off by default (turn it on with `dbx.mcp.enabled`, and off again to remove it altogether): it lets Claude Code or another MCP client read the catalog and run read-only SELECTs on the connections you choose, behind a token and on 127.0.0.1 only. The connections it may use are remembered by id, so renaming one does not take its access away.


## Supported databases

| Engine | `engine` | Tested with |
|---|---|---|
| PostgreSQL | `pg` | 16 |
| SQL Server | `mssql` | 2022 |
| MySQL / MariaDB | `mysql` | MySQL 8.4, MariaDB 11.4 |
| SQLite | `sqlite` | 3.51 (VS Code's built-in Node) |
| Oracle | `oracle` | Oracle Free 23ai (12.1 or later should work) |
| Redis | `redis` | 7.4 |
| MongoDB | `mongodb` | 7.0 |

## Getting started

1. Open the **DBX** view in the activity bar.
2. Choose **Add Connection** (`+`), pick the kind of database (PostgreSQL, SQL Server, MySQL / MariaDB, SQLite, Oracle, Redis or MongoDB) and answer the questions that follow: host, user, password and database.
3. Expand the connection: schemas and objects load as you open them.
4. Click a table to preview its rows; double-click the tab (or use **Open Table Data**) to keep it open.

Connections can also be written in your **user** settings:

```json
"dbx.connections": [
  { "name": "Local PostgreSQL", "engine": "pg", "host": "localhost", "port": 5432, "database": "shop", "user": "postgres", "ssl": "disable" },
  { "name": "Notes", "engine": "sqlite", "database": "C:/data/notes.db" },
  { "name": "Cache", "engine": "redis", "host": "localhost", "port": 6379, "database": 0 }
]
```

> Connections are read from user settings only. A folder you open cannot add or change them, so a project cannot point a saved password at another server.

## Connection options

The wizard's last step, and the settings file, accept these per connection:

| Field | Meaning |
|---|---|
| `host`, `port`, `user` | Server address and login. Default ports: 5432, 1433, 3306, 1521, 6379, 27017. |
| `database` | Database name; for SQLite the file path; for Oracle the service name; for Redis the database number; for MongoDB the starting database. |
| `ssl` | `disable`, `verify` or `no-verify` (PostgreSQL, MySQL / MariaDB, Oracle, Redis). |
| `encrypt`, `trustServerCertificate` | SQL Server only. `encrypt` defaults to `true`. |
| `sslCa`, `sslCert`, `sslKey` | Paths of PEM files (server CA, client certificate and key). `~` is your home folder. |
| `ssh` | Tunnel through an SSH server: `{ "host", "port" (22), "user", "privateKey" }`. |
| `environment`, `color` | A label such as `production`, and an icon color (`red`, `orange`, `yellow`, `green`, `blue`, `purple`). The wizard offers Production, Production read only, Staging and Development presets that set both and the guards below. |
| `group` | A folder of the connection list. `Clients/Acme` is a folder inside `Clients`. |
| `confirmWrites` | Ask before anything that changes data or structure. |
| `readOnly` | Browse only: no edits, no writes. |
| `transactions` | `auto` or `manual` commit for SQL editors. |
| `limits` | For this connection only: `timeoutSeconds` (how long to wait for the connection to open), `queryTimeoutSeconds` (how long a query may run), `maxRows`, `maxResultMB`, `maxCellChars`. |
| `srv`, `authSource`, `replicaSet`, `pageSize` | MongoDB only: `host` is the DNS name of a cluster (TLS on), the database that holds the user, the replica set name, and the documents read per page. |
| `keyDelimiter`, `scanLimit` | Redis only: what splits a key into folders (`user:42:name` is `name` in `42` in `user`), and the most keys read to draw the tree. |

## Settings

Open them all from the gear in the DBX view heading, or with **DBX: Open Settings**: one page with the connections, appearance (with the theme gallery), the SQL editor, tables, export, the explorer, saved queries, the MCP server and support — searchable, with a User/Workspace switch, and a note wherever a connection replaces a global value for itself. The most used ones (every setting is also described in **Settings → DBX**):

| Setting | Default | Purpose |
|---|---|---|
| `dbx.theme` | `"default"` | Color theme of DBX pages and icons (`default` follows the editor). |
| `dbx.themeMode` | `"system"` | `system`, `dark` or `light`. |
| `dbx.explorer.showSystemSchemas` | `false` | Show `pg_catalog`, `sys`... in the tree. |
| `dbx.connection.timeoutSeconds` | `15` | Seconds to wait for a connection to open (not for a query to run). |
| `dbx.sql.timeoutSeconds` | `0` | Seconds a query may run before it is cancelled (`0`: no limit). |
| `dbx.sql.notifyAfterSeconds` | `10` | Tell me when a query that ran longer than this ends while the window is not in focus (`0`: never). |
| `dbx.sql.maxRows` | `1000000` | Rows kept per result set. |
| `dbx.sql.maxResultMB` | `512` | Memory one result set may take. |
| `dbx.sql.parameters` | `true` | Ask for `:name` / `@name` values when a query runs. |
| `dbx.sql.transactionMode` | `"auto"` | `auto` or `manual` commit. |
| `dbx.export.header` | `true` | Write column names in CSV exports. |
| `dbx.mcp.enabled` | `false` | Run the MCP server (it starts with the window, and nothing listens while this is off). |

## Keyboard shortcuts

| Shortcut | Where | Action |
|---|---|---|
| `Ctrl+Enter` | SQL editor | Run the selection or the statement at the cursor |
| `Ctrl+Shift+Enter` | SQL editor | Run all statements |
| `Ctrl+Alt+E` | SQL editor | Explain the statement |
| `Ctrl+F` | Table viewer | Filter rows |
| `Ctrl+G` | Table viewer | Go to row |
| `Ctrl+S` | Table viewer, designer | Save changes |
| `Ctrl+C` / `Ctrl+Shift+C` | Table viewer, results | Copy with or without column names |
| `Alt+Enter` | Table viewer | Show the full value of a cell |
| `Ctrl+Click` | Table viewer | Open the row a foreign key cell refers to (or click its link icon) |
| `F2` | DBX view | Rename the connection or group |

## Known limitations

- `COPY` to or from the client is not supported in SQL editors (PostgreSQL).
- Only the most recent run of each SQL editor is kept.
- IntelliSense does not report unknown names, does not offer go-to-definition, and does not complete inside `$$` bodies or T-SQL procedural code. It does not cross SQL Server databases.
- The table designer does not ask for confirmation when you close it with unapplied changes.

## Contributing

Issues, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to build the extension and run its test suites.

## License

[GPL-3.0](LICENSE): use it, study it, share it and change it freely. If you distribute a modified version, it has to stay under the same license, so nobody can turn it into a closed product.
