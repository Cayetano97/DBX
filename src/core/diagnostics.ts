// What a person pastes into a bug report: versions, system and settings, with nothing in it that is theirs (no connection names,
// hosts, users, databases, paths or passwords). Pure, so that what it leaves out can be tested.

export interface DiagnosticsInput {
  extensionVersion: string;
  vscodeVersion: string;
  platform: string;
  arch: string;
  node: string;
  language: string;
  /** `wsl`, `ssh-remote`, `dev-container`…; empty on a local window. */
  remote: string;
  /** One entry per connection: its engine and how it is now. Never its name. */
  connections: { engine: string; state: string; serverVersion?: string }[];
  /** The `dbx.*` settings the person changed, by name. */
  settings: Record<string, unknown>;
}

/** Settings that hold what is the person's own (connections, folders): what they say is not for a report, only that they are set. */
const PRIVATE = /^dbx\.(connections|mcp\.connections|savedQueries\.folder)$/;

export function buildDiagnostics(input: DiagnosticsInput): string {
  const lines = [
    `DBX ${input.extensionVersion}`,
    `VS Code ${input.vscodeVersion}${input.remote ? ` (${input.remote})` : ''}`,
    `${input.platform} ${input.arch}, Node ${input.node}`,
    `Display language: ${input.language}`,
    '',
    `Connections: ${input.connections.length}`,
  ];
  const counted = new Map<string, number>();
  for (const c of input.connections) {
    const key = `${c.engine} · ${c.state}${c.serverVersion ? ` · ${c.serverVersion}` : ''}`;
    counted.set(key, (counted.get(key) ?? 0) + 1);
  }
  for (const [key, count] of [...counted].sort(([a], [b]) => a.localeCompare(b))) lines.push(`  ${count} × ${key}`);
  lines.push('', 'Changed settings:');
  const names = Object.keys(input.settings).sort();
  if (names.length === 0) lines.push('  (none)');
  for (const name of names) lines.push(`  ${name}: ${PRIVATE.test(name) ? '(set)' : JSON.stringify(input.settings[name])}`);
  return lines.join('\n');
}
