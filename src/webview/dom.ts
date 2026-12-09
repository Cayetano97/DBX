// Small helpers the viewer pages share.
import { tagParts, type EnvironmentTag } from '../shared/environment.ts';
import type { TypeKind } from '../worker/protocol.ts';
import { t } from './i18n.ts';
import { prettyXml } from './xml.ts';

const numberFormat = new Intl.NumberFormat();
export const fmt = (n: number): string => numberFormat.format(n);
export const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function icon(name: string): HTMLSpanElement {
  const node = el('span', `codicon codicon-${name}`);
  node.setAttribute('aria-hidden', 'true');
  return node;
}

/**
 * Which kind of server a page is working on: the connection's label in its color, with a lock when nothing can be changed and a
 * shield when changes are asked about first. Undefined when the connection has none of those (nothing to warn about).
 */
export function environmentBadge(tag: EnvironmentTag | undefined): HTMLElement | undefined {
  if (!tag) return undefined;
  const { label, guard } = tagParts(tag);
  const node = el('span', `dbx-env${tag.color ? ` dbx-env-${tag.color}` : ''}${tag.readOnly ? ' dbx-env-ro' : ''}`);
  if (guard) node.append(icon(guard === 'read only' ? 'lock' : 'shield'));
  const text = [label, guard ? t(guard === 'read only' ? 'read only' : 'asks first') : undefined].filter(Boolean).join(' · ');
  node.append(el('span', '', text));
  node.title = guard === 'read only' ? t('Read only: nothing can be changed on this connection') : guard ? t('Changes are asked about before they are made') : label;
  node.setAttribute('role', 'note');
  return node;
}

/** A toolbar button; `action` is how the integration tests find it. */
export function tool(iconName: string, label: string, title: string, action: string): HTMLButtonElement {
  const button = el('button', 'dbx-tool');
  button.type = 'button';
  button.title = t(title);
  button.dataset.action = action;
  if (iconName) button.append(icon(iconName));
  button.append(el('span', 'dbx-tool-label', t(label)));
  return button;
}

const PRETTY_JSON_LIMIT = 200_000;

/** JSON values are shown indented in the value panel (unless they are too big to parse for display). */
export function prettyValue(value: string, kind: TypeKind, type = ''): string {
  if (kind !== 'json' && !/^xml\b/i.test(type)) return value;
  return prettyText(value);
}

/** Text that is JSON or XML, indented; anything else as it is. */
export function prettyText(value: string): string {
  const start = value.trimStart()[0];
  if (start === '<') return prettyXml(value);
  if ((start !== '{' && start !== '[') || value.length > PRETTY_JSON_LIMIT) return value;
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

/** Pixel widths of text in the grid's font, for sizing columns. */
export function makeMeasure(sample: Element): (text: string, bold: boolean) => number {
  const context = document.createElement('canvas').getContext('2d')!;
  const style = getComputedStyle(sample);
  const fonts = { regular: `400 ${style.fontSize} ${style.fontFamily}`, bold: `600 ${style.fontSize} ${style.fontFamily}` };
  let current = '';
  return (text, bold) => {
    const font = bold ? fonts.bold : fonts.regular;
    if (font !== current) {
      context.font = font;
      current = font;
    }
    return context.measureText(text).width;
  };
}
