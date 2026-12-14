// Where the VS Code executable is, and how to stop it, on the machine that runs the bench suites.
//
// The suites used to assume Windows (`where code`, `Code.exe`, `taskkill`): they only ran on the
// developer's machine. Resolution order: $VSCODE_EXE, then the local install where there is a
// stable one to find (Windows: the `where` lookup the suites always used; macOS: the .app binary),
// then undefined — which @vscode/test-electron treats as "download a build", the reproducible
// choice in CI, where the runner image's VS Code (if any) is whatever it happens to ship.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function codeExePath() {
  if (process.env.VSCODE_EXE) return process.env.VSCODE_EXE;
  try {
    if (process.platform === 'win32') {
      const codeCmd = execFileSync('where', ['code']).toString().split(/\r?\n/)[0].trim();
      return join(dirname(dirname(codeCmd)), 'Code.exe');
    }
    if (process.platform === 'darwin') {
      const app = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
      return existsSync(app) ? app : undefined;
    }
    // Linux: no local lookup. Runner images ship varying VS Code builds (or none, or only the
    // `code` shim script), so CI lets @vscode/test-electron download a pinned-by-env build instead.
    // A developer on Linux can set VSCODE_EXE (for example /usr/share/code/code).
    return undefined;
  } catch {
    return undefined;
  }
}

/** The `code` CLI as a shell command: beside a downloaded VS Code when VSCODE_EXE points at one, the `code.cmd` shim beside the Windows install, or `code` on PATH elsewhere. */
export function codeCliPath() {
  const exe = process.env.VSCODE_EXE;
  if (exe) {
    const sibling =
      process.platform === 'darwin'
        ? join(dirname(exe), '..', 'Resources', 'app', 'bin', 'code')
        : join(dirname(exe), 'bin', process.platform === 'win32' ? 'code.cmd' : 'code');
    if (existsSync(sibling)) return sibling;
  }
  if (process.platform === 'win32') {
    try {
      const codeCmd = execFileSync('where', ['code']).toString().split(/\r?\n/)[0].trim();
      return join(dirname(codeCmd), 'code.cmd');
    } catch {
      return 'code';
    }
  }
  return 'code';
}

/**
 * Stops the VS Code process tree the suites spawned: `taskkill /T` on Windows, a signal elsewhere.
 * Graceful (the default `taskkill` without `/F`, SIGTERM) lets VS Code write what it keeps closed
 * (ui-vsix relies on that for the saved-password check); force is for when it did not go.
 */
export function killTree(child, graceful = false) {
  if (!child || child.pid === undefined) return;
  if (process.platform === 'win32')
    spawnSync('taskkill', graceful ? ['/PID', String(child.pid), '/T'] : ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try {
      child.kill?.(graceful ? 'SIGTERM' : 'SIGKILL');
    } catch {
      // already gone
    }
  }
}