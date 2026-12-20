// The languages DBX can use for its own interface. `auto` follows VS Code's display language; the rest are
// the language bundles in l10n/ (plus English, which is the keys themselves).
export const LANGUAGES = ['auto', 'en', 'de', 'es', 'fr', 'it', 'ja', 'ko', 'ru', 'zh-cn'] as const;
export type LanguageSetting = (typeof LANGUAGES)[number];

export const DEFAULT_LANGUAGE: LanguageSetting = 'auto';

export const isLanguageSetting = (value: unknown): value is LanguageSetting =>
  typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value);

export const normalizeLanguage = (value: unknown): LanguageSetting => (isLanguageSetting(value) ? value : DEFAULT_LANGUAGE);
