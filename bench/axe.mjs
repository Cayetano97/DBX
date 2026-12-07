// Accessibility audit of the pages the extension draws (webviews) inside the real VS Code window, with axe-core.
// `audit(page)` runs axe in every webview that is on screen and gives back what it found; `describe(found)` says it in a line.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const axeSource = readFileSync(fileURLToPath(new URL('../node_modules/axe-core/axe.min.js', import.meta.url)), 'utf8');

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];

/** Rules about a page of its own (landmarks, a heading, skip links): a webview is a part of VS Code's window, not a page. */
const PAGE_RULES = ['region', 'landmark-one-main', 'page-has-heading-one', 'bypass', 'landmark-no-duplicate-main', 'landmark-unique'];

/**
 * Findings that are meant. The grid's scroller is not a stop for the keyboard on purpose: the grid is (one stop, which scrolls with
 * the arrow keys, PageUp/PageDown, Home and End), and a second stop on the same widget is worse for a person who only has the keyboard.
 */
const WAIVED = [{ id: 'scrollable-region-focusable', target: '.dbx-viewport' }];

/** What each of our pages has that no other has, to say which one a finding is in. */
const PAGES = [
  ['.dd-body', 'designer'],
  ['.dbx-r-status', 'results'],
  ['.dbx-grid', 'table viewer'],
];

async function nameOf(frame) {
  for (const [selector, name] of PAGES) if ((await frame.locator(selector).count()) > 0) return name;
  return 'page';
}

/** Every violation axe finds in the webviews that are showing: { page, id, impact, help, count, nodes: [{ target, html, why }] }. */
export async function audit(page, { tags = TAGS, skip = [] } = {}) {
  const found = [];
  for (const frame of page.frames()) {
    if (!frame.url().startsWith('vscode-webview://')) continue;
    try {
      // the outer frame of a webview only holds the one the page is in; and one in a tab that is not showing has no size
      if ((await frame.locator('iframe#active-frame').count()) > 0 || !(await frame.locator('body').isVisible())) continue;
      const name = await nameOf(frame);
      if (!(await frame.evaluate(() => typeof window.axe === 'object'))) await frame.evaluate(`void (function () { ${axeSource}\n})()`);
      const violations = await frame.evaluate(
        async ({ tags, disabled, waived }) => {
          const rules = Object.fromEntries(disabled.map((id) => [id, { enabled: false }]));
          const result = await window.axe.run(document, { runOnly: { type: 'tag', values: tags }, rules, resultTypes: ['violations'] });
          return result.violations
            .map((v) => ({ ...v, nodes: v.nodes.filter((n) => !waived.some((w) => w.id === v.id && n.target.join(' ') === w.target)) }))
            .filter((v) => v.nodes.length > 0)
            .map((v) => ({
              id: v.id,
              impact: v.impact,
              help: v.help,
              count: v.nodes.length,
              nodes: v.nodes.slice(0, 6).map((n) => ({ target: n.target.join(' '), html: n.html.slice(0, 160), why: (n.failureSummary ?? '').replace(/\s+/g, ' ').slice(0, 260) })),
            }));
        },
        { tags, disabled: [...PAGE_RULES, ...skip], waived: WAIVED },
      );
      for (const v of violations) found.push({ page: name, ...v });
    } catch (err) {
      found.push({ page: 'unknown', id: 'audit-failed', impact: 'critical', help: String(err.message).slice(0, 200), count: 1, nodes: [] });
    }
  }
  return found;
}

/** The findings in a line each: the page, the rule, how many places, and where the first one is. */
export const describe = (found) => found.map((v) => `${v.page}: ${v.id} (${v.impact}) x${v.count} ${v.nodes[0]?.target ?? ''} ${v.nodes[0]?.why ?? v.help}`).join(' | ');
