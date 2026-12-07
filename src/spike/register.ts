import * as vscode from 'vscode';
import { activationMarks, ownActivationMs } from './boot.ts';
import { openPanel } from './panel.ts';
import { runAll } from './runAll.ts';

// Phase 0 benchmark commands: hidden from the palette, driven by bench/run-vscode.mjs.
export function registerSpike(context: vscode.ExtensionContext): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('dbx.spike.runAll', (only?: string[]) => runAll(context, only)),
    vscode.commands.registerCommand('dbx.spike.activationInfo', () => ({ ownActivationMs: ownActivationMs(), marks: activationMarks() })),
    vscode.commands.registerCommand('dbx.spike.openGridBench', async () => {
      const grid = await vscode.window.showQuickPick(
        [
          { label: 'custom', description: 'DOM, sticky layer' },
          { label: 'glide', description: 'Glide Data Grid (canvas)' },
          { label: 'ag', description: 'AG Grid Community' },
        ],
        { title: 'Grid candidate (10M rows, synthetic data)' },
      );
      if (!grid) return;
      openPanel(context.extensionUri, {
        title: `DBX grid: ${grid.label}`,
        script: `bench-${grid.label}.js`,
        css: grid.label === 'ag' ? undefined : `bench-${grid.label}.css`,
        options: { rows: 10_000_000, cols: 20, latency: 25, scenarios: [], keep: true, autorun: true },
      });
    }),
  ];
}
