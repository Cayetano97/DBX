// Runs the spike benchmarks inside a real (isolated) VS Code window and writes bench/results/vscode.json.
// Usage: node bench/run-vscode.mjs [only=transport,e2e,grids] [suite=phase1|phase2|phase2b|phase3|phase4|phase5|phase6|phase7|phase8] [out=file.json]
// suite=phase1 / phase2 / phase2b / phase3 / phase4 / phase5 / phase6 run the Phase 1 (explorer) / Phase 2 (table viewer) / Phase 2b (sort, filter, columns, CSV) / Phase 3 (editing) / Phase 4 (SQL) / Phase 5 (IntelliSense) / Phase 6 (DDL) integration tests instead of the spike benchmarks.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';
import { codeExePath } from './codeExe.mjs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const root = fileURLToPath(new URL('..', import.meta.url));
// A local VS Code when there is one (see bench/codeExe.mjs); when there is none, runTests downloads a build
// (DBX_VSCODE_VERSION picks stable/insiders/a version), which is what CI does, under xvfb-run on Linux.
const vscodeExecutablePath = codeExePath();
const scratch = mkdtempSync(join(tmpdir(), 'dbx-vscode-'));
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
mkdirSync(join(root, 'bench', 'results'), { recursive: true });
const out = join(root, 'bench', 'results', args.out ?? 'vscode.json');

await runTests({
  ...(vscodeExecutablePath ? { vscodeExecutablePath } : {}),
  ...(vscodeExecutablePath || !process.env.DBX_VSCODE_VERSION ? {} : { version: process.env.DBX_VSCODE_VERSION }),
  extensionDevelopmentPath: root,
  extensionTestsPath: join(root, 'dist', { phase1: 'test-phase1.js', phase2: 'test-phase2.js', phase2b: 'test-phase2b.js', phase3: 'test-phase3.js', phase4: 'test-phase4.js', phase5: 'test-phase5.js', phase6: 'test-phase6.js', phase7: 'test-phase7.js', phase8: 'test-phase8.js' }[args.suite] ?? 'spike-runner.js'),
  extensionTestsEnv: { DBX_BENCH_OUT: out, DBX_BENCH_ONLY: args.only ?? '', DBX_BENCH_SECTIONS: args.sections ?? '', DBX_BENCH_TIMEOUT_SCALE: process.env.DBX_BENCH_TIMEOUT_SCALE ?? '' },
  launchArgs: [
    workspace,
    '--disable-extensions',
    '--disable-workspace-trust',
    // No OS keyring on a headless Linux runner: without this, VS Code asks about secret storage
    // in a modal dialog that nothing in a test can dismiss.
    '--password-store=basic',
    '--skip-welcome',
    '--skip-release-notes',
    `--user-data-dir=${join(scratch, 'user')}`,
    `--extensions-dir=${join(scratch, 'ext')}`,
    // Keep rendering at full rate even if the window is covered by another one.
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-background-timer-throttling',
  ],
});
console.log(`written ${out}`);
