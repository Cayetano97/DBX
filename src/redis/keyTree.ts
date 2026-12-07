// The keys of a Redis database drawn as folders: `user:42:name` is `name` in `42` in `user`, when `:` splits keys. A level is made from the keys that start
// with its prefix: the part of each key after the prefix, up to the next delimiter, is a folder (and counts every key under it); a key with no delimiter left
// is a key. Pure.

export interface KeyFolder {
  /** What is shown: the part between the delimiters. */
  name: string;
  /** What the keys under it start with, delimiter included: the prefix of the next level. */
  prefix: string;
  /** How many of the keys read are under it. */
  count: number;
}

export interface Level {
  folders: KeyFolder[];
  /** Keys at this level, whole. */
  keys: string[];
}

const natural = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);

/**
 * The folders and keys of one level. `keys` are all the keys read that start with `prefix` (the ones that do not are ignored). A key that is exactly
 * a prefix plus the delimiter (`user:`) is a key of its own, shown at the level it is in.
 */
export function levelOf(keys: readonly string[], prefix: string, delimiter: string): Level {
  const folders = new Map<string, KeyFolder>();
  const leaves: string[] = [];
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    // the key that is the prefix itself was shown a level up (as a key named like the folder), not again inside it
    if (rest === '' && prefix !== '') continue;
    const at = delimiter === '' ? -1 : rest.indexOf(delimiter);
    // a key that is the delimiter and nothing after it is a key, not a folder with nothing in it
    if (at < 0 || at + delimiter.length === rest.length) {
      leaves.push(key);
      continue;
    }
    const name = rest.slice(0, at);
    const folder = folders.get(name) ?? { name, prefix: `${prefix}${name}${delimiter}`, count: 0 };
    folder.count++;
    folders.set(name, folder);
  }
  return { folders: [...folders.values()].sort((a, b) => natural(a.name, b.name)), keys: leaves.sort(natural) };
}

/** The pattern that finds the keys under a prefix: `*` `?` `[` `]` and `\` in the prefix are escaped. */
export const prefixPattern = (prefix: string): string => `${prefix.replace(/[\\*?[\]]/g, '\\$&')}*`;

/** The text of a key with the prefix of its level taken off, for a label. */
export const shortName = (key: string, prefix: string): string => (key.startsWith(prefix) && key.length > prefix.length ? key.slice(prefix.length) : key);
