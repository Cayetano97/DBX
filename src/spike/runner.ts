// Entry point for @vscode/test-electron: runs the spike benchmarks inside a real VS Code and dumps the results as JSON.
import { writeFileSync } from 'node:fs';
import * as vscode from 'vscode';

export async function run(): Promise<void> {
  const out = process.env.DBX_BENCH_OUT;
  if (!out) throw new Error('DBX_BENCH_OUT is not set');
  try {
    const extension = vscode.extensions.getExtension('CayetanoLopez.dbx');
    if (!extension) throw new Error('extension CayetanoLopez.dbx not found');
    const t0 = performance.now();
    await extension.activate();
    const activationMs = performance.now() - t0;
    const own = await vscode.commands.executeCommand<{ ownActivationMs: number }>('dbx.spike.activationInfo');
    const only = process.env.DBX_BENCH_ONLY?.split(',').filter(Boolean);
    const results = await vscode.commands.executeCommand<object>('dbx.spike.runAll', only?.length ? only : undefined);
    writeFileSync(out, JSON.stringify({ activationMs, ownActivationMs: own.ownActivationMs, hostRssMB: Math.round(process.memoryUsage().rss / 1048576), ...results }, null, 2));
  } catch (err) {
    writeFileSync(out, JSON.stringify({ error: err instanceof Error ? err.stack : String(err) }, null, 2));
    throw err;
  }
}
