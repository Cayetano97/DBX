import * as vscode from 'vscode';

const config = () => vscode.workspace.getConfiguration('dbx');

export const showSystemSchemas = (): boolean => config().get<boolean>('explorer.showSystemSchemas', false);
export const cacheMs = (): number => Math.max(0, config().get<number>('explorer.cacheSeconds', 300)) * 1000;
export const connectTimeoutMs = (): number => Math.max(1, config().get<number>('connection.timeoutSeconds', 15)) * 1000;
export const maxCellChars = (): number => Math.min(1_000_000, Math.max(64, Math.floor(config().get<number>('table.maxCellChars', 4096))));

/** How a CSV file is written, besides what the format that was picked decides (the delimiter and the byte order mark). */
export const csvSettings = (): { header: boolean; nullText: string; newline: '\r\n' | '\n' } => ({
  header: config().get<boolean>('export.header', true),
  nullText: config().get<string>('export.nullText', ''),
  newline: config().get<string>('export.newline', 'crlf') === 'lf' ? '\n' : '\r\n',
});

/** The colour theme of DBX's own pages and tree icons: `default` follows the editor's theme, any other value is a built-in or a custom theme's name. */
export const colorThemeName = (): string => config().get<string>('theme', 'default').trim() || 'default';
export const colorThemeMode = (): 'system' | 'dark' | 'light' => {
  const value = config().get<string>('themeMode', 'system');
  return value === 'dark' || value === 'light' ? value : 'system';
};

export const sqlMaxRows =(): number => Math.max(1, Math.floor(config().get<number>('sql.maxRows', 1_000_000)));
export const sqlMaxResultBytes = (): number => Math.max(16, config().get<number>('sql.maxResultMB', 512)) * 1_048_576;
/** The limits that apply to a connection: what it sets itself (`limits` in its entry), the settings above where it does not. */
export function limitsOf(own: { maxRows?: number; maxResultMB?: number; maxCellChars?: number } | undefined): { maxRows: number; maxBytes: number; maxCellChars: number } {
  return {
    maxRows: own?.maxRows ?? sqlMaxRows(),
    maxBytes: own?.maxResultMB ? own.maxResultMB * 1_048_576 : sqlMaxResultBytes(),
    maxCellChars: own?.maxCellChars ? Math.min(1_000_000, Math.max(64, own.maxCellChars)) : maxCellChars(),
  };
}
/** How long a query in a SQL editor may run before it is stopped, in ms: what the connection says, else the setting; 0 is no limit. */
export const queryTimeoutMs = (own?: { queryTimeoutSeconds?: number }): number => Math.max(0, Math.floor(own?.queryTimeoutSeconds ?? config().get<number>('sql.timeoutSeconds', 0))) * 1000;
/** A run that took at least this many seconds and ended while the window was in the background is announced; 0 never announces. */
export const notifyAfterMs = (): number => Math.max(0, Math.floor(config().get<number>('sql.notifyAfterSeconds', 10))) * 1000;
/** How SQL editors commit when their connection does not say: `auto` (each statement as it ends) or `manual` (a transaction stays open until committed). */
export const defaultTransactionMode = (): 'auto' | 'manual' => (config().get<string>('sql.transactionMode', 'auto') === 'manual' ? 'manual' : 'auto');
/** `:name` and `@name` in a query are parameters whose values are asked for when it runs. */
export const parametersEnabled = (): boolean => config().get<boolean>('sql.parameters', true);
/** The most rows of a result that a chart reads: past this the first rows are drawn and the chart says so. */
export const chartMaxRows = (): number => Math.min(500_000, Math.max(1000, Math.floor(config().get<number>('chart.maxRows', 50_000))));
export const sqlHistorySize = (): number => Math.max(0, Math.floor(config().get<number>('sql.historySize', 500)));

export const intellisenseEnabled = (): boolean => config().get<boolean>('sql.intellisense.enabled', true);
export const completionKeywordCase = (): 'auto' | 'upper' | 'lower' => {
  const value = config().get<string>('sql.completion.keywordCase', 'auto');
  return value === 'upper' || value === 'lower' ? value : 'auto';
};

export const formatKeywordCase = (): 'preserve' | 'upper' | 'lower' => {
  const value = config().get<string>('sql.format.keywordCase', 'preserve');
  return value === 'upper' || value === 'lower' ? value : 'preserve';
};
export const formatWidth = (): number => Math.min(400, Math.max(30, Math.floor(config().get<number>('sql.format.lineWidth', 100))));
