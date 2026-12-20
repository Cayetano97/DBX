// Reads the language bundle of an explicit language choice from the extension folder. Pure Node (no vscode), so the
// unit tests can load every locale and check the files the extension ships.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LanguageSetting } from '../shared/language.ts';

/** The bundle file of a setting: none for auto (VS Code's own bundle) or English (the keys themselves). */
export const languageBundleFile = (setting: LanguageSetting): string | undefined =>
  setting === 'auto' || setting === 'en' ? undefined : `bundle.l10n.${setting}.json`;

/** The translations of `setting`, or undefined for auto/English (or a file that cannot be read or parsed). */
export function loadLanguageBundle(extensionPath: string, setting: LanguageSetting): Record<string, unknown> | undefined {
  const file = languageBundleFile(setting);
  if (!file) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(extensionPath, 'l10n', file), 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
