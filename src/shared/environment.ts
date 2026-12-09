// What a page needs to show which server it is working on: the label, the color and the guards of the connection. A person who
// edits a table must be able to tell, at a glance, a production server from a test one.
import type { ProfileColor } from '../core/profiles.ts';

export interface EnvironmentTag {
  /** `production`, `staging`… as the person named it. */
  environment?: string;
  color?: ProfileColor;
  /** Nothing can be changed. */
  readOnly?: boolean;
  /** Anything that changes data is asked about first. */
  confirmWrites?: boolean;
}

/** The tag of a connection; `undefined` when there is nothing to show (no label, no color, no guard). */
export function tagOf(profile: EnvironmentTag | undefined): EnvironmentTag | undefined {
  if (!profile) return undefined;
  const tag: EnvironmentTag = {};
  if (profile.environment) tag.environment = profile.environment;
  if (profile.color) tag.color = profile.color;
  if (profile.readOnly) tag.readOnly = true;
  if (profile.confirmWrites) tag.confirmWrites = true;
  return Object.keys(tag).length > 0 ? tag : undefined;
}

/** What the badge says: the label, with the guard when there is one. Plain English keys (the page translates them). */
export function tagParts(tag: EnvironmentTag): { label: string; guard: 'read only' | 'asks first' | undefined } {
  return { label: tag.environment ?? '', guard: tag.readOnly ? 'read only' : tag.confirmWrites ? 'asks first' : undefined };
}

/** The status bar's color for a connection: an error color for red, a warning color for orange and yellow, none otherwise. */
export function statusSeverity(color: ProfileColor | undefined): 'error' | 'warning' | undefined {
  return color === 'red' ? 'error' : color === 'orange' || color === 'yellow' ? 'warning' : undefined;
}

/** What the status bar shows for the connection of a SQL editor: an icon, the text, and how loudly it is drawn. */
export function statusView(p: EnvironmentTag & { name: string; engine: string; database: string }): { icon: 'lock' | 'shield' | 'database'; text: string; severity: 'error' | 'warning' | undefined } {
  // A file is its own name; for a server the database is part of where the queries go (and it is not the connection's name again).
  const database = p.engine !== 'sqlite' && p.database !== '' && p.database !== p.name ? ` · ${p.database}` : '';
  const text = `${p.name}${p.environment ? ` [${p.environment}]` : ''}${database}`;
  const severity = statusSeverity(p.color) ?? (p.confirmWrites ? 'warning' : undefined);
  return { icon: p.readOnly ? 'lock' : p.confirmWrites ? 'shield' : 'database', text, severity };
}
