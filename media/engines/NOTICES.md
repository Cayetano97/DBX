# Engine logos — sources and licenses

Every file in this folder is a database engine's logo, reduced to one
`currentColor` fill where the source allows it (PostgreSQL keeps its two
colours) and recoloured at runtime by `src/core/engineIcons.ts`: brand
colours when connected, the same hues desaturated when not, with the
connection's own colour as
a small corner badge. They identify which engine a DBX connection talks
to; they are never DBX's own branding.

| File | Source | License | Brand colour |
| --- | --- | --- | --- |
| `pg.svg` | Devicon `postgresql-original` (viewBox tightened to the artwork) | MIT (below) | `#336791` |
| `mysql.svg` | Devicon `mysql-original` (the dolphin alone; the wordmark is illegible at icon size) | MIT (below) | `#00618A` |
| `sqlite.svg` | Simple Icons `sqlite` | CC0 1.0 | `#003B57` |
| `redis.svg` | Simple Icons `redis` | CC0 1.0 | `#FF4438` |
| `mongodb.svg` | Simple Icons `mongodb` | CC0 1.0 | `#47A248` |
| `oracle.svg` | Devicon `oracle-original`, cropped to the initial `O` (the full wordmark is illegible at icon size) | MIT (below) | `#EA1B22` |
| `mssql.svg` | Original DBX glyph: a banded cylinder in SQL Server red, its path adapted from the VS Code codicon `database` (MIT, © Microsoft Corporation) — not Microsoft artwork | MIT (codicon) | `#EE352C` |

Why these: every source was rendered at 16 px (the tree) and 32–64 px and
compared against the icons SQLTools and Database Client ship. The filled
PostgreSQL elephant, the dolphin without its wordmark and a plain banded
cylinder read best at the sizes VS Code actually shows; the ribbon in
Microsoft's own logo and Oracle's wordmark turn to scribbles at 16 px and
were replaced accordingly.

Simple Icons is published under CC0 1.0 Universal
(https://github.com/simple-icons/simple-icons/blob/develop/LICENSE.md): the
marks below are used as-is, without attribution requirement.

Devicon is published under the MIT License:

Copyright (c) 2015 konpa

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

## Trademarks

PostgreSQL, MySQL, MariaDB, SQLite, Microsoft SQL Server, Oracle, Redis and
MongoDB are trademarks of their respective owners. DBX is an independent
open-source project; it is not affiliated with, sponsored by, or endorsed by
any of those owners. The logos appear only to identify the database engine a
connection uses.
