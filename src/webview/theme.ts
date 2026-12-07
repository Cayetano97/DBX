// The page's side of the colour themes. The host puts the first stylesheet in the page itself (so the first paint has the right
// colours) and sends the next ones as messages while the page is open. A constructed stylesheet is not an inline style, so the
// page's strict content security policy lets it in.
const FIRST = 'dbx-theme';

let sheet: CSSStyleSheet | undefined;

function apply(css: string): void {
  document.getElementById(FIRST)?.remove();
  sheet ??= new CSSStyleSheet();
  sheet.replaceSync(css);
  document.adoptedStyleSheets = css === '' ? [] : [sheet];
}

/** Starts following the host's theme messages; every page calls this once. */
export function followTheme(): void {
  window.addEventListener('message', (event: MessageEvent<{ type?: unknown; css?: unknown }>) => {
    const message = event.data;
    if (message && message.type === 'dbx.theme' && typeof message.css === 'string') apply(message.css);
  });
}
