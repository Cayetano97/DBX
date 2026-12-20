// Switches DBX's runtime language between VS Code's display language (auto) and an explicit language bundle.
// Every host string goes through tr() (shared/translate.ts), and the active bundle is what webviews and workers receive.
import * as vscode from 'vscode';
import { isLanguageSetting, type LanguageSetting } from '../shared/language.ts';
import { bundleTranslator, setBundle, setLocale, setTranslator } from '../shared/translate.ts';
import { loadLanguageBundle } from './languageBundle.ts';

export interface AppliedLanguage {
  setting: LanguageSetting;
  /** The translations for webviews and workers; undefined for English or when VS Code has no bundle. */
  bundle: Record<string, unknown> | undefined;
  /** The language code pages declare in <html lang> and that the error messages use. */
  locale: string;
}

export function languageSetting(): LanguageSetting {
  const raw = vscode.workspace.getConfiguration('dbx').get<unknown>('language', 'auto');
  return isLanguageSetting(raw) ? raw : 'auto';
}

/** Makes `setting` the active language of the host, webviews and workers. */
export function applyLanguage(extensionPath: string, setting: LanguageSetting = languageSetting()): AppliedLanguage {
  if (setting === 'auto') {
    const bundle = vscode.l10n.bundle as Record<string, unknown> | undefined;
    const locale = vscode.env.language || 'en';
    setTranslator((message, ...args) => vscode.l10n.t(message, ...(args as (string | number | boolean)[])));
    setBundle(bundle);
    setLocale(locale);
    return { setting, bundle, locale };
  }
  if (setting === 'en') {
    setTranslator(bundleTranslator(undefined));
    setBundle(undefined);
    setLocale('en');
    return { setting, bundle: undefined, locale: 'en' };
  }
  const bundle = loadLanguageBundle(extensionPath, setting);
  setTranslator(bundleTranslator(bundle));
  setBundle(bundle);
  const locale = bundle ? setting : 'en';
  setLocale(locale);
  return { setting, bundle, locale };
}
