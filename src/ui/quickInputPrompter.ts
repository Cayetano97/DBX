import { tr } from '../shared/translate.ts';
import * as vscode from 'vscode';
import type { PickItem, Prompter, StepInfo, StepResult } from './wizard.ts';

// Prompter backed by VS Code's quick input. One step replaces the previous one in place so the box does not flicker.
export class QuickInputPrompter implements Prompter, vscode.Disposable {
  private current: vscode.QuickInput | undefined;

  text(
    info: StepInfo,
    options: { prompt: string; note?: string; value: string; placeholder?: string; password?: boolean; validate?: (value: string) => string | undefined },
  ): Promise<StepResult<string>> {
    return new Promise((resolve) => {
      const input = vscode.window.createInputBox();
      input.title = info.title.split(' · ').map((part) => tr(part)).join(' · ');
      input.step = info.step;
      input.totalSteps = info.totalSteps;
      const prompt = tr(options.prompt);
      input.prompt = options.note === undefined ? prompt : `${prompt} (${tr(options.note)})`;
      input.value = options.value;
      input.placeholder = options.placeholder === undefined ? undefined : tr(options.placeholder);
      input.password = options.password ?? false;
      input.ignoreFocusOut = true;
      input.buttons = info.step > 1 ? [vscode.QuickInputButtons.Back] : [];
      const validate = options.validate ?? (() => undefined);
      const problem = (value: string): string | undefined => {
        const said = validate(value);
        return said === undefined ? undefined : tr(said);
      };
      input.validationMessage = problem(input.value);
      input.onDidChangeValue((value) => { input.validationMessage = problem(value); });
      input.onDidAccept(() => {
        const problem = validate(input.value);
        if (problem) input.validationMessage = tr(problem);
        else resolve({ value: input.value });
      });
      input.onDidTriggerButton(() => resolve({ back: true }));
      input.onDidHide(() => resolve({ cancel: true }));
      this.show(input);
    });
  }

  pick<T extends string>(info: StepInfo, options: { placeholder: string; items: PickItem<T>[]; active?: T }): Promise<StepResult<T>> {
    return new Promise((resolve) => {
      const input = vscode.window.createQuickPick<vscode.QuickPickItem & { value: T }>();
      input.title = info.title.split(' · ').map((part) => tr(part)).join(' · ');
      input.step = info.step;
      input.totalSteps = info.totalSteps;
      input.placeholder = tr(options.placeholder);
      input.ignoreFocusOut = true;
      input.items = options.items.map((item) => ({
        label: tr(item.label),
        description: item.description === undefined ? undefined : tr(item.description),
        ...(item.iconPath ? { iconPath: vscode.Uri.parse(item.iconPath) } : {}),
        value: item.value,
      }));
      input.activeItems = input.items.filter((item) => item.value === options.active);
      input.buttons = info.step > 1 ? [vscode.QuickInputButtons.Back] : [];
      input.onDidAccept(() => {
        const [selected] = input.selectedItems.length > 0 ? input.selectedItems : input.activeItems;
        if (selected) resolve({ value: selected.value });
      });
      input.onDidTriggerButton(() => resolve({ back: true }));
      input.onDidHide(() => resolve({ cancel: true }));
      this.show(input);
    });
  }

  dispose(): void {
    this.current?.dispose();
    this.current = undefined;
  }

  private show(input: vscode.QuickInput): void {
    const previous = this.current;
    this.current = input;
    input.show();
    // Disposing after the new box is up hides the old one without a visible gap; its hide event resolves an already settled promise.
    previous?.dispose();
  }
}
