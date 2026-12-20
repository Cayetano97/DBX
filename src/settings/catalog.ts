import { LANGUAGES, type LanguageSetting } from '../shared/language.ts';
import { tr } from '../shared/translate.ts';
// The settings hub's catalogue: every `dbx.*` setting the page edits, in the order it shows them.
// Pure (no `vscode` import) so the unit tests can hold it against `package.json`: a setting declared
// there but missing here would be invisible in the hub, and one listed here but not there could not
// be saved at all. Two keys are not fields — `dbx.connections` and `dbx.mcp.connections` are edited
// as lists (connection cards, the MCP share picker) — and the catalogue test accounts for them.

export type SettingSectionId =
  | 'connections'
  | 'appearance'
  | 'sql'
  | 'tables'
  | 'export'
  | 'explorer'
  | 'queries'
  | 'mcp'
  | 'support';

export interface SettingSectionDef {
  id: SettingSectionId;
  /** English label; the page translates it with `t()`. */
  label: string;
  /** A codicon name. */
  icon: string;
  blurb: string;
  keywords: string;
}

export const SETTING_SECTIONS: readonly SettingSectionDef[] = [
  { id: 'connections', label: 'Connections', icon: 'database', blurb: 'The servers you connect to, their safeguards, and how long DBX waits for them.', keywords: 'connection server host ssh ssl tls password group production staging' },
  { id: 'appearance', label: 'Appearance', icon: 'symbol-color', blurb: 'Colors and language of DBX pages and tree icons. The editor theme itself is never changed.', keywords: 'theme color language locale high contrast appearance' },
  { id: 'sql', label: 'SQL Editor', icon: 'terminal', blurb: 'Running queries, their results, completion, formatting and history.', keywords: 'sql query timeout rows transaction parameter intellisense format history completion' },
  { id: 'tables', label: 'Tables and Charts', icon: 'table', blurb: 'How much of a cell is read, the most a chart draws, and the auto-save warning.', keywords: 'table cell characters chart rows autosave' },
  { id: 'export', label: 'Export', icon: 'export', blurb: 'How CSV files are written unless the export page chooses otherwise.', keywords: 'export csv header null newline delimiter file' },
  { id: 'explorer', label: 'Explorer', icon: 'folder-opened', blurb: 'What the DBX view shows, and how long it remembers what it read.', keywords: 'explorer tree schema system cache refresh' },
  { id: 'queries', label: 'Saved Queries', icon: 'folder', blurb: 'Where saved .sql files are kept.', keywords: 'saved queries folder library snippets sql files' },
  { id: 'mcp', label: 'MCP Server', icon: 'plug', blurb: 'The read-only server an AI client can use, on this computer only. Off unless you turn it on.', keywords: 'mcp ai claude token server share connections model' },
  { id: 'support', label: 'Support', icon: 'wrench', blurb: 'The log, a diagnostics copy for a bug report, and the raw settings file.', keywords: 'log diagnostics support help version settings json' },
];

export type SettingControl = 'boolean' | 'number' | 'text' | 'select' | 'segments' | 'theme';

export interface SettingOption {
  value: string;
  label: string;
}

export interface SettingDef {
  /** Full setting key, as in `package.json`. */
  key: string;
  section: SettingSectionId;
  label: string;
  help: string;
  keywords: string;
  control: SettingControl;
  options?: readonly SettingOption[];
  min?: number;
  max?: number;
  step?: number;
  /** Whole numbers only (the readers floor the rest, but a fraction here is a typing slip). */
  integer?: boolean;
  unit?: string;
  /** Declared `application` in the manifest: user settings only, a workspace cannot set it. */
  appOnly?: boolean;
  /** Editable in the hub, but always written to user settings (the theme pickers have always done so). */
  globalOnly?: boolean;
}

const LANGUAGE_LABELS: Record<LanguageSetting, string> = {
  auto: 'Auto (VS Code language)',
  en: 'English',
  de: 'Deutsch',
  es: 'Español',
  fr: 'Français',
  it: 'Italiano',
  ja: '日本語',
  ko: '한국어',
  ru: 'Русский',
  'zh-cn': '简体中文',
};

export const SETTINGS_CATALOG: readonly SettingDef[] = [
  // Connections: only the wait for a connection to open is a setting; the servers themselves are cards.
  { key: 'dbx.connection.timeoutSeconds', section: 'connections', label: 'Connection timeout', help: 'Seconds to wait for a connection to open. Not the time a query may run.', keywords: 'connect wait open timeout seconds', control: 'number', min: 1, step: 1, integer: true, unit: 's' },

  { key: 'dbx.theme', section: 'appearance', label: 'Color theme', help: 'Colors of DBX pages and icons. “Editor colors” follows the editor theme.', keywords: 'theme colors editor default custom', control: 'theme', globalOnly: true },
  { key: 'dbx.language', section: 'appearance', label: 'Language', help: 'Language of DBX pages, dialogs and messages. Auto follows the display language of VS Code; command palette titles and native settings text still follow VS Code.', keywords: 'language locale idioma lenguaje sprache langue lingua язык 语言 言語 언어', control: 'select', options: LANGUAGES.map((value) => ({ value, label: LANGUAGE_LABELS[value] })), appOnly: true },

  { key: 'dbx.sql.transactionMode', section: 'sql', label: 'Commit mode', help: 'Auto commits each statement as it ends. Manual keeps a transaction open until you commit or roll back.', keywords: 'commit transaction auto manual', control: 'select', options: [
    { value: 'auto', label: 'Auto-commit' },
    { value: 'manual', label: 'Manual commit' },
  ] },
  { key: 'dbx.sql.timeoutSeconds', section: 'sql', label: 'Query timeout', help: 'Seconds a query in a SQL editor may run before DBX stops it. 0 means no limit.', keywords: 'query timeout limit cancel seconds', control: 'number', min: 0, step: 1, integer: true, unit: 's' },
  { key: 'dbx.sql.notifyAfterSeconds', section: 'sql', label: 'Notify after long queries', help: 'A query that ran at least this long and ended while VS Code was in the background is announced when you return. 0 turns the notice off.', keywords: 'notify notification background finished seconds', control: 'number', min: 0, step: 1, integer: true, unit: 's' },
  { key: 'dbx.sql.parameters', section: 'sql', label: 'Query parameters', help: 'Treat :name (and @name in SQL Server) as a parameter whose value is asked for when the query runs.', keywords: 'parameters named values prompt', control: 'boolean' },
  { key: 'dbx.sql.maxRows', section: 'sql', label: 'Rows per result', help: 'Rows kept for each result set. A query is stopped when a result reaches this.', keywords: 'max rows result limit memory', control: 'number', min: 1, step: 1000, integer: true },
  { key: 'dbx.sql.maxResultMB', section: 'sql', label: 'Result memory', help: 'Memory one result set may take. A query is stopped when a result reaches this.', keywords: 'max memory mb result limit', control: 'number', min: 16, step: 16, integer: true, unit: 'MB' },
  { key: 'dbx.sql.intellisense.enabled', section: 'sql', label: 'IntelliSense', help: 'Completion, hovers and parameter help in SQL editors bound to a DBX connection. Turn it off if another SQL extension should do it.', keywords: 'completion autocomplete hover suggestions intellisense', control: 'boolean' },
  { key: 'dbx.sql.completion.keywordCase', section: 'sql', label: 'Completion keyword case', help: 'The case of keywords offered in completion: auto follows what is written around the cursor.', keywords: 'uppercase lowercase keywords completion case', control: 'select', options: [
    { value: 'auto', label: 'Auto' },
    { value: 'upper', label: 'UPPERCASE' },
    { value: 'lower', label: 'lowercase' },
  ] },
  { key: 'dbx.sql.format.keywordCase', section: 'sql', label: 'Formatter keyword case', help: 'The case DBX writes SQL keywords in when it formats: preserve leaves them as they are.', keywords: 'format uppercase lowercase keywords case formatter', control: 'select', options: [
    { value: 'preserve', label: 'Preserve' },
    { value: 'upper', label: 'UPPERCASE' },
    { value: 'lower', label: 'lowercase' },
  ] },
  { key: 'dbx.sql.format.lineWidth', section: 'sql', label: 'Formatter line width', help: 'Lists that do not fit in this many columns are formatted one item per line.', keywords: 'format width columns line wrap', control: 'number', min: 30, max: 400, step: 10, integer: true },
  { key: 'dbx.sql.historySize', section: 'sql', label: 'Query history', help: 'Queries kept in the history (DBX: Query History). 0 turns the history off.', keywords: 'history keep queries clear', control: 'number', min: 0, step: 10, integer: true },

  { key: 'dbx.table.maxCellChars', section: 'tables', label: 'Characters per cell', help: 'Characters read per cell when a table is shown. Longer values are cut in the grid and read in full in the value panel.', keywords: 'cell characters long text truncated value', control: 'number', min: 64, max: 1000000, step: 256, integer: true },
  { key: 'dbx.chart.maxRows', section: 'tables', label: 'Rows a chart reads', help: 'The most rows of a result that a chart reads. With more, the chart is drawn from the first rows and says so.', keywords: 'chart graph rows limit', control: 'number', min: 1000, max: 500000, step: 1000, integer: true },
  { key: 'dbx.table.warnAutoSave', section: 'tables', label: 'Warn about auto save', help: 'Warn once per session, when a table is first edited, that VS Code auto save would write changes to the database without Save being pressed.', keywords: 'autosave warning files save once', control: 'boolean', appOnly: true },

  { key: 'dbx.export.header', section: 'export', label: 'CSV header row', help: 'Write the column names in the first line of an exported CSV file.', keywords: 'csv header column names first line', control: 'boolean' },
  { key: 'dbx.export.nullText', section: 'export', label: 'NULL written as', help: 'What NULL is written as in an exported CSV. Empty writes nothing, and an empty string is then written as "" so the two stay apart.', keywords: 'csv null empty text nothing', control: 'text' },
  { key: 'dbx.export.newline', section: 'export', label: 'Line endings', help: 'How lines end in an exported CSV: CRLF is what the CSV standard and Excel expect.', keywords: 'csv crlf lf line endings newline', control: 'select', options: [
    { value: 'crlf', label: 'CRLF (Excel)' },
    { value: 'lf', label: 'LF' },
  ] },

  { key: 'dbx.explorer.showSystemSchemas', section: 'explorer', label: 'System schemas', help: 'Show system schemas (pg_catalog, sys, …) in the DBX view.', keywords: 'system schemas pg_catalog sys catalog show', control: 'boolean' },
  { key: 'dbx.explorer.cacheSeconds', section: 'explorer', label: 'Memory cache', help: 'Seconds an object list is served from memory before it is refreshed in the background. 0 turns the cache off.', keywords: 'cache seconds memory refresh ttl', control: 'number', min: 0, step: 30, unit: 's' },

  { key: 'dbx.savedQueries.folder', section: 'queries', label: 'Saved queries folder', help: 'Folder where saved queries are kept, as .sql files. Empty uses a folder of DBX’s own. ~ is your home folder.', keywords: 'folder path directory saved queries location', control: 'text', appOnly: true },

  { key: 'dbx.mcp.enabled', section: 'mcp', label: 'MCP server', help: 'Run a read-only MCP server on 127.0.0.1 so an AI client such as Claude Code can look at the connections you share. Nothing listens while this is off.', keywords: 'mcp server ai claude enabled on off token', control: 'boolean', appOnly: true },
  { key: 'dbx.mcp.port', section: 'mcp', label: 'MCP port', help: 'Port of the MCP server on 127.0.0.1. A client is set up with it, so keep it the same between runs.', keywords: 'mcp port number localhost listen', control: 'number', min: 1024, max: 65535, step: 1, integer: true, appOnly: true },
  { key: 'dbx.mcp.maxRows', section: 'mcp', label: 'Most rows returned', help: 'Most rows a query through MCP may return, however many the client asks for.', keywords: 'mcp max rows limit client', control: 'number', min: 1, max: 5000, step: 100, integer: true, appOnly: true },
  { key: 'dbx.mcp.defaultRows', section: 'mcp', label: 'Rows by default', help: 'Rows a query through MCP returns when the client does not say.', keywords: 'mcp default rows client', control: 'number', min: 1, max: 1000, step: 10, integer: true, appOnly: true },
  { key: 'dbx.mcp.timeoutSeconds', section: 'mcp', label: 'MCP query timeout', help: 'A query through MCP that takes longer than this is stopped.', keywords: 'mcp timeout seconds limit client', control: 'number', min: 1, step: 5, integer: true, unit: 's', appOnly: true },
];

export const SETTING_BY_KEY: ReadonlyMap<string, SettingDef> = new Map(SETTINGS_CATALOG.map((d) => [d.key, d]));

/** Settings a single connection can replace for itself (`limits` in its entry, or `transactions`). */
export const CONNECTION_OVERRIDES: Readonly<Record<string, string>> = {
  'dbx.connection.timeoutSeconds': 'timeoutSeconds',
  'dbx.sql.timeoutSeconds': 'queryTimeoutSeconds',
  'dbx.sql.maxRows': 'maxRows',
  'dbx.sql.maxResultMB': 'maxResultMB',
  'dbx.table.maxCellChars': 'maxCellChars',
  'dbx.sql.transactionMode': 'transactions',
};

/** Why `value` cannot be saved for `def`, in the page's language; `undefined` when it can. */
export function validateSettingValue(def: SettingDef, value: unknown): string | undefined {
  switch (def.control) {
    case 'boolean':
      return typeof value === 'boolean' ? undefined : tr('Expected on or off');
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return tr('Enter a number');
      if (def.integer === true && !Number.isInteger(value)) return tr('Enter a whole number');
      if (def.min !== undefined && value < def.min) return def.unit ? tr('Must be at least {0} {1}', def.min, def.unit) : tr('Must be at least {0}', def.min);
      if (def.max !== undefined && value > def.max) return def.unit ? tr('Must be at most {0} {1}', def.max, def.unit) : tr('Must be at most {0}', def.max);
      return undefined;
    }
    case 'select':
    case 'segments':
      return typeof value === 'string' && (def.options ?? []).some((o) => o.value === value) ? undefined : tr('Choose one of the options');
    case 'theme':
      return typeof value === 'string' && value.trim() !== '' ? undefined : tr('Choose a theme');
    case 'text': {
      if (typeof value !== 'string') return tr('Expected text');
      if (def.key === 'dbx.export.nullText' && /["\r\n]/.test(value)) return tr('NULL text cannot contain quotes or line breaks');
      return undefined;
    }
  }
}