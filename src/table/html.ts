import { getBundle, getLocale, tr } from '../shared/translate.ts';
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

/**
 * The page shell: the viewer builds everything else itself. Styles and the script (`<bundle>.css` and `.js`) come from `root` (dist/webview).
 * `themeCss` is the colour theme's stylesheet (made of hex colours only, see src/theme/palette.ts): in the page from the start, so the first
 * paint is already in the theme's colours.
 */
export function viewerHtml(webview: vscode.Webview, root: vscode.Uri, bundle = 'table-viewer', title = 'DBX table viewer', themeCss = '', images = false): string {
  const uri = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(root, name)).toString();
  const nonce = randomBytes(16).toString('base64');
  const csp = ["default-src 'none'", `style-src ${webview.cspSource} 'nonce-${nonce}'`, `script-src 'nonce-${nonce}'`, `font-src ${webview.cspSource}`, ...(images ? ['img-src blob: data:'] : [])].join('; ');
  // The page's translations: the active language bundle (undefined in English, where the key is the text). The page
  // reads them through src/webview/i18n.ts. "<" is escaped so a translation cannot close the tag.
  const messages = JSON.stringify(getBundle() ?? {}).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="${getLocale()}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${tr(title)}</title>
<link rel="stylesheet" href="${uri('codicon.css')}">
<link rel="stylesheet" href="${uri(`${bundle}.css`)}">
${themeCss === '' ? '' : `<style id="dbx-theme" nonce="${nonce}">${themeCss}</style>\n`}</head>
<body>
<div id="app"></div>
<script nonce="${nonce}">window.__dbxL10n = ${messages};</script>
<script nonce="${nonce}" src="${uri(`${bundle}.js`)}"></script>
</body>
</html>`;
}
