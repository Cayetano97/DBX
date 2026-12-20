import { tr } from '../shared/translate.ts';
// Which connections the person shared with MCP. The list is kept by id: a name can be changed, and an access that vanishes when
// a connection is renamed would be a silent surprise. Names written by hand or by an older version still work, and are turned into ids.
export interface Nameable {
  id: string;
  name: string;
}

/** The ids the list stands for; an entry that is an id wins over one that is a name. Entries that match nothing are ignored. */
export function allowedIds(stored: readonly string[], profiles: readonly Nameable[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of stored) {
    const profile = profiles.find((p) => p.id === entry) ?? profiles.find((p) => p.name === entry);
    if (profile) ids.add(profile.id);
  }
  return ids;
}

/**
 * The list with every name replaced by the id of its connection, or `undefined` when it is already in ids. An entry that matches
 * no connection stays as it is (it may be one the person has not added yet) and nothing is lost by the change.
 */
export function migratedList(stored: readonly string[], profiles: readonly Nameable[]): string[] | undefined {
  let changed = false;
  const out: string[] = [];
  for (const entry of stored) {
    const byId = profiles.find((p) => p.id === entry);
    const byName = byId ? undefined : profiles.find((p) => p.name === entry);
    const next = byName ? byName.id : entry;
    if (next !== entry) changed = true;
    if (!out.includes(next)) out.push(next);
    else changed = true;
  }
  return changed ? out : undefined;
}

/**
 * The .mcp.json of a project with DBX's entry in it, or the text unchanged when the entry is already right. Written into the
 * project (not a global config) so a team can share it: the token is never in it, only the place where the client reads it
 * from the DBX_MCP_TOKEN environment variable. Other servers and keys of the file are kept as they are.
 */
export function projectMcpConfig(existing: string | undefined, url: string): { text: string; changed: boolean } {
  const entry = { type: 'http', url, headers: { Authorization: 'Bearer ${DBX_MCP_TOKEN}' } };
  let root: Record<string, unknown> = {};
  if (existing !== undefined && existing.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      throw new Error(tr('The existing .mcp.json is not valid JSON; fix it or remove it first.'));
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(tr('The existing .mcp.json is not a JSON object; fix it or remove it first.'));
    root = parsed as Record<string, unknown>;
  }
  const servers = root.mcpServers;
  if (servers !== undefined && (typeof servers !== 'object' || servers === null || Array.isArray(servers)))
    throw new Error(tr('The "mcpServers" of the existing .mcp.json is not an object; fix it or remove it first.'));
  const current = (servers as Record<string, unknown> | undefined)?.dbx;
  if (JSON.stringify(current) === JSON.stringify(entry)) return { text: existing ?? '', changed: false };
  root.mcpServers = { ...(servers as Record<string, unknown> | undefined), dbx: entry };
  return { text: JSON.stringify(root, null, 2) + '\n', changed: true };
}
