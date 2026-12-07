import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

export interface PanelPage {
  title: string;
  script: string;
  css?: string;
  options: Record<string, unknown>;
}

export function openPanel(extensionUri: vscode.Uri, page: PanelPage): vscode.WebviewPanel {
  const root = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
  const panel = vscode.window.createWebviewPanel('dbx.spike', page.title, vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [root],
  });
  const uri = (name: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(root, name)).toString();
  const nonce = randomBytes(16).toString('base64');
  const csp = [
    "default-src 'none'",
    `style-src ${panel.webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}' ${panel.webview.cspSource}`,
    'worker-src blob:',
    `connect-src ${panel.webview.cspSource}`,
    `img-src ${panel.webview.cspSource} data:`,
    `font-src ${panel.webview.cspSource}`,
  ].join('; ');
  const options = JSON.stringify({ ...page.options, workerUrl: uri('bench-data-worker.js') }).replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  panel.webview.html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
${page.css ? `<link rel="stylesheet" href="${uri(page.css)}">` : ''}
<style>
  html, body { height: 100%; margin: 0; overflow: hidden; }
  body { background: var(--vscode-editor-background); color: var(--vscode-editor-foreground); font: var(--vscode-font-size) var(--vscode-font-family); }
  #bar { height: 36px; box-sizing: border-box; display: flex; align-items: center; gap: 12px; padding: 0 12px; border-bottom: 1px solid var(--vscode-panel-border); }
  #host { position: absolute; left: 0; right: 0; top: 36px; bottom: 0; }
  #out { display: none; }
  button { color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 0; padding: 4px 12px; cursor: pointer; }
</style>
</head>
<body data-options="${options}">
<div id="bar"><b id="title"></b><span id="status">loading</span></div>
<div id="host"></div>
<pre id="out"></pre>
<script nonce="${nonce}" src="${uri(page.script)}"></script>
</body>
</html>`;
  return panel;
}

export function nextMessage<T extends { type: string }>(panel: vscode.WebviewPanel, types: string[], timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      subscription.dispose();
      reject(new Error(`timed out waiting for ${types.join('/')}`));
    }, timeoutMs);
    const subscription = panel.webview.onDidReceiveMessage((message: T) => {
      if (!types.includes(message.type)) return;
      clearTimeout(timer);
      subscription.dispose();
      resolve(message);
    });
  });
}
