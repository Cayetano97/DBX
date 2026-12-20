// The message boxes, in the display language. Each message is an English key of
// the l10n bundle (l10n/bundle.l10n.<locale>.json): one with no translation is
// shown as it is, so English is the fallback.
import * as vscode from 'vscode';

type Rest = Array<string | vscode.MessageItem | vscode.MessageOptions>;
type Answer = Thenable<string | vscode.MessageItem | undefined>;

/** Shows `message` translated, with the same buttons and options as vscode.window does. */
const show = async (box: (message: string, ...rest: any[]) => Thenable<any>, message: string, rest: Rest): Promise<string | vscode.MessageItem | undefined> => {
  // A button is translated for display but the caller gets the English one back,
  // so a comparison against the item it passed (`=== 'Apply'`) still holds.
  const original = new Map<string, string>();
  const args = rest.map((arg) => {
    if (typeof arg === 'string') {
      const translated = vscode.l10n.t(arg);
      if (translated !== arg) original.set(translated, arg);
      return translated;
    }
    if (arg !== null && typeof arg === 'object' && !('title' in arg) && 'detail' in arg && typeof arg.detail === 'string') {
      return { ...arg, detail: vscode.l10n.t(arg.detail) };
    }
    return arg;
  });
  const answer = await box(vscode.l10n.t(message), ...(args as unknown as [string]));
  return typeof answer === 'string' ? original.get(answer) ?? answer : answer;
};

export const showError = (message: string, ...rest: Rest): Answer => show(vscode.window.showErrorMessage, message, rest);
export const showWarning = (message: string, ...rest: Rest): Answer => show(vscode.window.showWarningMessage, message, rest);
export const showInfo = (message: string, ...rest: Rest): Answer => show(vscode.window.showInformationMessage, message, rest);

/**
 * A quick pick whose title and placeholder follow the display language. The
 * items are left alone: callers compare what comes back with what they passed.
 */
export function showPick<T extends vscode.QuickPickItem>(items: readonly T[] | Thenable<readonly T[]>, options: vscode.QuickPickOptions & { canPickMany: true }): Thenable<T[] | undefined>;
export function showPick<T extends vscode.QuickPickItem>(items: readonly T[] | Thenable<readonly T[]>, options?: vscode.QuickPickOptions): Thenable<T | undefined>;
export function showPick(items: readonly string[] | Thenable<readonly string[]>, options: vscode.QuickPickOptions & { canPickMany: true }): Thenable<string[] | undefined>;
export function showPick(items: readonly string[] | Thenable<readonly string[]>, options?: vscode.QuickPickOptions): Thenable<string | undefined>;
export async function showPick(items: any, options?: vscode.QuickPickOptions): Promise<any> {
  const translated = options === undefined ? undefined : {
    ...options,
    title: options.title === undefined ? undefined : vscode.l10n.t(options.title),
    placeHolder: options.placeHolder === undefined ? undefined : vscode.l10n.t(options.placeHolder),
  };
  // Items are shown translated but the caller gets the ones it passed back, so
  // comparing what was chosen with what it offered still works.
  const original = new Map<unknown, unknown>();
  const list = await items;
  const shown = (Array.isArray(list) ? list : []).map((item: any) => {
    if (typeof item === 'string') {
      const text = vscode.l10n.t(item);
      original.set(text, item);
      return text;
    }
    if (item === null || typeof item !== 'object') return item;
    const copy = {
      ...item,
      label: typeof item.label === 'string' ? vscode.l10n.t(item.label) : item.label,
      description: typeof item.description === 'string' ? vscode.l10n.t(item.description) : item.description,
      ...(typeof item.detail === 'string' ? { detail: vscode.l10n.t(item.detail) } : {}),
    };
    original.set(copy, item);
    return copy;
  });
  const answer = await vscode.window.showQuickPick(shown, translated);
  const back = (chosen: unknown) => original.get(chosen) ?? chosen;
  return Array.isArray(answer) ? answer.map(back) : answer === undefined ? undefined : back(answer);
}

/** The input box's title, prompt, placeholder and validation message in the display language (its value is untouched). */
export const showInput = (options?: vscode.InputBoxOptions, token?: vscode.CancellationToken): Thenable<string | undefined> =>
  vscode.window.showInputBox(
    options === undefined ? undefined : {
      ...options,
      title: options.title === undefined ? undefined : vscode.l10n.t(options.title),
      prompt: options.prompt === undefined ? undefined : vscode.l10n.t(options.prompt),
      placeHolder: options.placeHolder === undefined ? undefined : vscode.l10n.t(options.placeHolder),
      ...(options.validateInput === undefined ? {} : { validateInput: (value: string) => translatedInputProblem(options.validateInput!(value)) }),
    },
    token,
  );

type InputProblem = string | vscode.InputBoxValidationMessage | null | undefined;
type MaybeInputProblem = InputProblem | Thenable<InputProblem>;

/** What an input's validator says, in the display language; the message a validator returns is its English key. */
function translatedInputProblem(answer: MaybeInputProblem): MaybeInputProblem {
  if (answer === undefined || answer === null) return answer;
  if (typeof answer === 'string') return vscode.l10n.t(answer);
  if (typeof (answer as Thenable<InputProblem>).then === 'function') return Promise.resolve(answer as Thenable<InputProblem>).then(translatedInputProblem);
  return answer;
}
