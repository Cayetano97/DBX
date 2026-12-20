import { tr } from '../shared/translate.ts';
// Folders for the connection list. A connection has an optional `group`: a name, or a path of names separated by `/` for a folder inside a
// folder (`Clients/Acme`). Nothing here knows about VS Code, so it runs the same under a test. Pure.

export const GROUP_SEPARATOR = '/';
export const MAX_GROUP_LENGTH = 80;

/** A group as it is kept: the parts trimmed, the empty ones dropped (`" a // b "` is `a/b`). `undefined` when nothing is left. */
export function normalizeGroup(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const parts = raw
    .split(GROUP_SEPARATOR)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const path = parts.join(GROUP_SEPARATOR);
  return path === '' ? undefined : path;
}

/** The name of the folder itself: the last part of its path. */
export const groupName = (path: string): string => path.slice(path.lastIndexOf(GROUP_SEPARATOR) + 1);

/** The folder that holds this one; `undefined` at the top. */
export const parentGroup = (path: string): string | undefined => {
  const at = path.lastIndexOf(GROUP_SEPARATOR);
  return at < 0 ? undefined : path.slice(0, at);
};

/** `child` is `ancestor` or is somewhere inside it. */
export const isWithin = (child: string, ancestor: string): boolean => child === ancestor || child.startsWith(ancestor + GROUP_SEPARATOR);

/** The folders directly inside `parent` (the top ones when it is `undefined`) that hold, at any depth, any of the given groups. */
export function childGroups(groups: Iterable<string | undefined>, parent: string | undefined): string[] {
  const out = new Set<string>();
  const prefix = parent === undefined ? '' : parent + GROUP_SEPARATOR;
  for (const group of groups) {
    if (group === undefined || !group.startsWith(prefix) || group === parent) continue;
    const rest = group.slice(prefix.length);
    const first = rest.split(GROUP_SEPARATOR)[0];
    out.add(prefix + first);
  }
  return [...out];
}

/** Where a group goes when the folder `from` is renamed or moved to `to` (`undefined` is the top): the group itself, or one inside it. `undefined` result for the top. */
export function moveGroup(group: string | undefined, from: string, to: string | undefined): string | undefined {
  if (group === undefined || !isWithin(group, from)) return group;
  const rest = group.slice(from.length); // '' or '/inner/path'
  const head = to ?? '';
  return normalizeGroup(head + rest);
}

/** How many of the groups are the folder or are inside it. */
export const countWithin = (groups: Iterable<string | undefined>, path: string): number => {
  let n = 0;
  for (const group of groups) if (group !== undefined && isWithin(group, path)) n++;
  return n;
};

/** Every folder that exists, with the ones that only hold other folders: `a/b` also makes `a`. Sorted. */
export function allGroups(groups: Iterable<string | undefined>): string[] {
  const out = new Set<string>();
  for (const group of groups) {
    if (group === undefined) continue;
    const parts = group.split(GROUP_SEPARATOR);
    for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join(GROUP_SEPARATOR));
  }
  return [...out].sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));
}

/** Why a folder name cannot be used, if it cannot. A name is one level: the `/` is what nests them. */
export function validateGroupName(name: string): string | undefined {
  if (name.trim() === '') return tr('A name is required');
  if (name.includes(GROUP_SEPARATOR)) return tr('The name cannot contain "/"');
  if (name.trim().length > MAX_GROUP_LENGTH) return tr('The name is too long');
  return undefined;
}
