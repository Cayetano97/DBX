// XML laid out with one tag per line and two spaces per level, for the value panel, and the characters XML 1.0 cannot
// carry at all, dropped out of a string that is going into an XML file. Tolerant: a value cut in the middle, or with
// stray markup, is indented as far as it reads; text that is not XML at all comes back as it was.

const TOKEN = new RegExp(
  [
    '<!--[\\s\\S]*?-->',
    '<!\\[CDATA\\[[\\s\\S]*?\\]\\]>',
    '<\\?[\\s\\S]*?\\?>',
    '<![^>]*>',
    `</[^\\s>/]+\\s*>`,
    `<[^\\s>/!?][^\\s>/]*(?:\\s+[^\\s=>/]+(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>"']+))?)*\\s*/?>`,
    '[^<]+',
  ].join('|'),
  'g',
);

export const PRETTY_XML_LIMIT = 1_000_000;

const INDENT = '  ';

type Kind = 'open' | 'close' | 'empty' | 'text' | 'other';

function kindOf(token: string): Kind {
  if (token[0] !== '<') return 'text';
  if (token.startsWith('</')) return 'close';
  if (token.startsWith('<!') || token.startsWith('<?')) return 'other';
  return token.endsWith('/>') ? 'empty' : 'open';
}

/** Whether the text starts like markup (so there is a point in trying). */
export const looksLikeXml = (text: string): boolean => /^\s*</.test(text);

// Characters XML 1.0 cannot carry (the C0 controls except tab, line feed and carriage return, and the two non-characters):
// a file written with one of them is not XML to a strict parser, which refuses it whole at that character. The same set
// the .xlsx writer drops (src/sql/xlsx.ts) — the labels in a saved SVG come from the database and can hold anything, and
// the ER page's table ids carry a NUL separator (src/er/model.ts).
// eslint-disable-next-line no-control-regex
const ILLEGAL_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

/** The text with every character XML 1.0 forbids removed; escaping what remains is the serializer's job. */
export const xmlSafe = (text: string): string => text.replace(ILLEGAL_XML, '');

export function prettyXml(text: string): string {
  if (text.length > PRETTY_XML_LIMIT || !looksLikeXml(text)) return text;
  const tokens: string[] = [];
  let at = 0;
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(text); match; match = TOKEN.exec(text)) {
    if (match.index !== at) return text; // something between tokens that is not XML
    tokens.push(match[0]);
    at = TOKEN.lastIndex;
  }
  if (at !== text.length) return text;
  const kinds = tokens.map(kindOf);
  const lines: string[] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const kind = kinds[i];
    if (kind === 'text') {
      const value = tokens[i].trim();
      if (value) lines.push(INDENT.repeat(depth) + value);
    } else if (kind === 'close') {
      depth = Math.max(0, depth - 1);
      lines.push(INDENT.repeat(depth) + tokens[i]);
    } else if (kind === 'open') {
      // <a>text</a> and <a></a> stay on one line
      const next = kinds[i + 1];
      const after = kinds[i + 2];
      if (next === 'text' && after === 'close') {
        lines.push(INDENT.repeat(depth) + tokens[i] + tokens[i + 1].trim() + tokens[i + 2]);
        i += 2;
      } else if (next === 'close') {
        lines.push(INDENT.repeat(depth) + tokens[i] + tokens[i + 1]);
        i += 1;
      } else {
        lines.push(INDENT.repeat(depth) + tokens[i]);
        depth++;
      }
    } else lines.push(INDENT.repeat(depth) + tokens[i]);
  }
  return lines.join('\n');
}
