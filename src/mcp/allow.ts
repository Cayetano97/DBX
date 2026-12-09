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
