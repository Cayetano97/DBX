// A translation hook for modules that cannot import VS Code (they run in the tests without it): the extension
// registers `vscode.l10n.t` at activation; everywhere else `tr` keeps the English text and fills its placeholders.
export type Translator = (message: string, ...args: unknown[]) => string;

const english = (message: string, ...args: unknown[]): string =>
  args.length === 0 ? message : message.replace(/\{(\d+)\}/g, (whole, index: string) => (Number(index) < args.length ? String(args[Number(index)]) : whole));

let translate: Translator = english;
let activeBundle: Record<string, unknown> | undefined;
let activeLocale = 'en';

/** Called once at extension activation, before any translatable text is produced. */
export function setTranslator(next: Translator): void {
  translate = next;
}

/** `message` through the active translator: `vscode.l10n.t` in the extension, English with filled placeholders in tests. */
export const tr: Translator = (message, ...args) => translate(message, ...args);

/** The bundle of the language this worker was started with (passed on to the threads it starts). */
export const setBundle = (bundle: Record<string, unknown> | undefined): void => {
  activeBundle = bundle;
};
export const getBundle = (): Record<string, unknown> | undefined => activeBundle;

/** The language code of the active bundle (for <html lang>); English until the extension activates. */
export const setLocale = (locale: string): void => {
  activeLocale = locale;
};
export const getLocale = (): string => activeLocale;
/** A translator that reads a l10n bundle (English key → text, or { message }): used by the data worker thread. */
export function bundleTranslator(bundle: Record<string, unknown> | undefined): Translator {
  return (message, ...args) => {
    const entry = bundle?.[message] as string | { message?: string } | undefined;
    const text = (typeof entry === 'string' ? entry : entry?.message) ?? message;
    return args.length === 0 ? text : text.replace(/\{(\d+)\}/g, (whole, index: string) => (Number(index) < args.length ? String(args[Number(index)]) : whole));
  };
}
