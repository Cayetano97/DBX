// The page's side of the extension's translations. The host writes them into the
// page (window.__dbxL10n: English key -> text in the display language) and this
// reads them. A key that has no translation stays in English, which is the key.

import { setTranslator } from '../shared/translate.ts';

type Entry = string | { message?: string };

declare global {
  interface Window {
    /** The bundle of the display language, written by the host; absent in English. */
    __dbxL10n?: Record<string, Entry>;
  }
}

/** The page's language (`en`, `de`, `zh-cn`…), as the host declared it. */
export const locale = (): string => document.documentElement.lang || 'en';

/**
 * `message` in the display language. `{0}`, `{1}`… are filled from `args`, as
 * vscode.l10n.t does on the host side; a message with no translation stays as is.
 */
export function t(message: string, ...args: unknown[]): string {
  const bundle = typeof window === 'undefined' ? undefined : window.__dbxL10n;
  const entry = bundle?.[message];
  const text = (typeof entry === 'string' ? entry : entry?.message) ?? message;
  if (args.length === 0) return text;
  return text.replace(/\{(\d+)\}/g, (whole, index: string) => (Number(index) < args.length ? String(args[Number(index)]) : whole));
}

// Pure modules call `tr` from shared/translate.ts; inside a page it resolves through this bundle.
setTranslator((message, ...args) => t(message, ...args));
