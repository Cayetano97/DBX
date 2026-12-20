// The plan page: the tree of what the server will do (or did) for a statement, with what each step costs and how many rows it works on,
// the slowest steps marked, and the facts of the one that is selected. The host sends the plan once; everything here is reading it.
import '../table/table.css';
import './plan.css';
import { followTheme } from '../theme.ts';
import { flatten, share, type Plan, type PlanNode } from '../../sql/plan.ts';
import type { FromPlan, PlanPageInit, ToPlan } from '../../sql/planProtocol.ts';
import { el, fmt, icon, tool } from '../dom.ts';
import { t } from '../i18n.ts';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

const vscode = acquireVsCodeApi();
followTheme();
const post = (message: FromPlan): void => vscode.postMessage(message);

const ENGINE_COST: Record<string, string> = { pg: 'cost units', mssql: 'cost units', oracle: 'cost units', mysql: 'cost units', sqlite: '' };

const ms = (value: number): string => (value < 1 ? `${value.toFixed(2)} ms` : value < 1000 ? `${value.toFixed(value < 10 ? 2 : 1)} ms` : `${(value / 1000).toFixed(2)} s`);
const cost = (value: number): string => (value >= 1000 ? fmt(Math.round(value)) : value >= 10 ? value.toFixed(1) : value.toFixed(2));
const rowsText = (value: number): string => fmt(Math.round(value));

interface Row {
  node: PlanNode;
  depth: number;
  parent: number;
  element: HTMLElement;
  toggle: HTMLElement | undefined;
}

class PlanPage {
  private init: PlanPageInit | undefined;
  private rows: Row[] = [];
  private collapsed = new Set<number>();
  private selected = 0;
  private view: 'tree' | 'raw' = 'tree';
  private readonly app: HTMLElement;
  private readonly summary = el('div', 'dbx-p-summary');
  private readonly body = el('div', 'dbx-p-body');
  private readonly tree = el('div', 'dbx-p-tree');
  private readonly detail = el('aside', 'dbx-p-detail');
  private readonly raw = el('pre', 'dbx-p-raw');
  private readonly status = el('div', 'dbx-p-status');
  private readonly bar = el('div', 'dbx-toolbar');
  private readonly title = el('div', 'dbx-title');
  private readonly viewTree = tool('list-tree', 'Plan', 'The plan as a tree', 'view-tree');
  private readonly viewRaw = tool('code', 'Raw', 'What the server answered', 'view-raw');
  private readonly collapseAll = tool('collapse-all', 'Collapse', 'Collapse all steps', 'collapse');
  private readonly expandAll = tool('expand-all', 'Expand', 'Expand all steps', 'expand');
  private readonly copyPlan = tool('copy', 'Copy plan', 'Copy what the server answered', 'copy-plan');
  private readonly copySql = tool('symbol-keyword', 'Copy SQL', 'Copy the statement', 'copy-sql');

  constructor(app: HTMLElement) {
    this.app = app;
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', t('Query plan'));
    this.viewTree.setAttribute('aria-pressed', 'true');
    this.viewRaw.setAttribute('aria-pressed', 'false');
    this.bar.append(this.viewTree, this.viewRaw, el('span', 'dbx-sep'), this.collapseAll, this.expandAll, el('span', 'dbx-sep'), this.copyPlan, this.copySql, this.title);
    this.tree.setAttribute('role', 'tree');
    this.tree.setAttribute('aria-label', t('Steps of the plan'));
    this.tree.tabIndex = 0;
    this.status.setAttribute('role', 'status');
    this.status.setAttribute('aria-live', 'polite');
    this.raw.hidden = true;
    this.raw.tabIndex = 0;
    this.raw.setAttribute('aria-label', t('What the server answered'));
    this.detail.setAttribute('aria-label', t('Selected step'));
    const main = el('div', 'dbx-p-main');
    main.append(this.tree, this.raw);
    this.body.append(main, this.detail);
    this.app.append(this.bar, this.summary, this.body, this.status);
    this.wire();
  }

  show(init: PlanPageInit): void {
    this.init = init;
    this.collapsed.clear();
    this.selected = 0;
    this.title.textContent = [init.connection, init.environment ? `[${init.environment}]` : undefined].filter(Boolean).join(' · ');
    this.raw.textContent = init.plan.raw;
    this.renderSummary(init);
    this.renderTree();
    this.select(0, false);
    this.setView(this.view);
  }

  private wire(): void {
    this.viewTree.addEventListener('click', () => this.setView('tree'));
    this.viewRaw.addEventListener('click', () => this.setView('raw'));
    this.collapseAll.addEventListener('click', () => {
      if (!this.init) return;
      for (const r of this.rows) if (r.node.children.length > 0) this.collapsed.add(r.node.id);
      this.applyCollapsed();
    });
    this.expandAll.addEventListener('click', () => {
      this.collapsed.clear();
      this.applyCollapsed();
    });
    this.copyPlan.addEventListener('click', () => this.init && post({ type: 'copy', text: this.init.plan.raw, what: 'The plan' }));
    this.copySql.addEventListener('click', () => this.init && post({ type: 'copy', text: this.init.sql, what: 'The statement' }));
    this.tree.addEventListener('keydown', (e) => this.key(e));
  }

  private setView(view: 'tree' | 'raw'): void {
    this.view = view;
    this.tree.hidden = view !== 'tree';
    this.detail.hidden = view !== 'tree';
    this.raw.hidden = view !== 'raw';
    this.viewTree.setAttribute('aria-pressed', String(view === 'tree'));
    this.viewRaw.setAttribute('aria-pressed', String(view === 'raw'));
    this.collapseAll.disabled = this.expandAll.disabled = view !== 'tree';
  }

  private renderSummary(init: PlanPageInit): void {
    const { plan } = init;
    this.summary.replaceChildren();
    const facts: string[] = [];
    facts.push(plan.analyzed ? t('Run for real (nothing was kept: it ran in a transaction that was rolled back)') : t('Estimated: the statement was not run'));
    if (plan.executionMs !== undefined) facts.push(t('Execution {0}', ms(plan.executionMs)));
    else if (plan.analyzed && plan.root.ms !== undefined) facts.push(t('Execution {0}', ms(plan.root.ms)));
    if (plan.planningMs !== undefined) facts.push(t('Planning {0}', ms(plan.planningMs)));
    if (plan.totalCost !== undefined) {
      const unit = ENGINE_COST[plan.engine];
      const amount = cost(plan.totalCost);
      facts.push(t('Total cost {0}', unit === '' ? amount : t('{0} {1}', amount, t(unit))));
    }
    facts.push(`${plan.nodes} ${plan.nodes === 1 ? t('step') : t('steps')}`);
    this.summary.append(el('div', 'dbx-p-facts', facts.join(' · ')));
    const sql = el('div', 'dbx-p-sql', init.sql.replace(/\s+/g, ' ').trim());
    sql.title = init.sql;
    this.summary.append(sql);
    for (const note of plan.notes) {
      const line = el('div', 'dbx-p-note');
      line.append(icon('lightbulb'), el('span', '', note));
      this.summary.append(line);
    }
  }

  private renderTree(): void {
    const init = this.init;
    if (!init) return;
    const plan = init.plan;
    this.tree.replaceChildren();
    this.rows = [];
    const flat = flatten(plan);
    // The step that takes most (by time when it ran, by cost otherwise) is marked, and any that take over a fifth.
    const shares = flat.map((f) => share(plan, f.node));
    const top = Math.max(...shares, 0);
    const parents: number[] = [];
    flat.forEach(({ node, depth }, index) => {
      parents[depth] = index;
      const parent = depth === 0 ? -1 : parents[depth - 1];
      const row = el('div', 'dbx-p-row');
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-level', String(depth + 1));
      row.id = `step-${node.id}`;
      row.style.setProperty('--depth', String(depth));
      let toggle: HTMLElement | undefined;
      if (node.children.length > 0) {
        row.setAttribute('aria-expanded', 'true');
        toggle = el('span', 'dbx-p-toggle');
        toggle.append(icon('chevron-down'));
        toggle.addEventListener('click', (e) => {
          e.stopPropagation();
          this.toggle(index);
        });
      } else toggle = el('span', 'dbx-p-toggle dbx-p-leaf');
      const name = el('span', 'dbx-p-name', node.name);
      const target = node.target ? el('span', 'dbx-p-target', node.target) : undefined;
      const heat = el('span', 'dbx-p-heat');
      const fill = el('span', 'dbx-p-fill');
      const fraction = shares[index];
      fill.style.width = `${Math.max(fraction > 0 ? 2 : 0, Math.round(fraction * 100))}%`;
      if (fraction >= 0.2 || (fraction > 0 && fraction === top)) fill.classList.add('dbx-p-hot');
      heat.append(fill);
      heat.title = plan.analyzed && node.selfMs !== undefined ? `${Math.round(fraction * 100)}% of the time` : `${Math.round(fraction * 100)}% of the cost`;
      const numbers = el('span', 'dbx-p-numbers', this.numbers(plan, node));
      row.append(toggle, name, ...(target ? [target] : []), heat, numbers);
      if (node.warnings.length > 0) {
        const warn = el('span', 'dbx-p-warn');
        warn.append(icon('warning'));
        warn.title = node.warnings.join('\n');
        row.append(warn);
        row.setAttribute('aria-description', node.warnings.join(' '));
      }
      row.addEventListener('click', () => this.select(index, true));
      row.addEventListener('dblclick', () => node.children.length > 0 && this.toggle(index));
      this.tree.append(row);
      this.rows.push({ node, depth, parent, element: row, toggle });
    });
  }

  private numbers(plan: Plan, node: PlanNode): string {
    const parts: string[] = [];
    if (plan.analyzed && node.ms !== undefined) parts.push(`${ms(node.selfMs ?? node.ms)} here`);
    else if (node.selfCost !== undefined) parts.push(`cost ${cost(node.selfCost)}`);
    if (node.actualRows !== undefined) parts.push(`${rowsText(node.actualRows)}${node.rows !== undefined ? ` of ${rowsText(node.rows)}` : ''} rows`);
    else if (node.rows !== undefined) parts.push(`${rowsText(node.rows)} rows`);
    return parts.join(' · ');
  }

  private visible(index: number): boolean {
    for (let p = this.rows[index].parent; p >= 0; p = this.rows[p].parent) if (this.collapsed.has(this.rows[p].node.id)) return false;
    return true;
  }

  private applyCollapsed(): void {
    this.rows.forEach((row, i) => {
      row.element.hidden = !this.visible(i);
      if (row.node.children.length > 0) {
        const open = !this.collapsed.has(row.node.id);
        row.element.setAttribute('aria-expanded', String(open));
        row.toggle?.replaceChildren(icon(open ? 'chevron-down' : 'chevron-right'));
      }
    });
    if (!this.visible(this.selected)) {
      let p = this.rows[this.selected].parent;
      while (p >= 0 && !this.visible(p)) p = this.rows[p].parent;
      this.select(Math.max(0, p), false);
    }
  }

  private toggle(index: number): void {
    const id = this.rows[index].node.id;
    if (this.collapsed.has(id)) this.collapsed.delete(id);
    else this.collapsed.add(id);
    this.applyCollapsed();
  }

  private select(index: number, focus: boolean): void {
    if (this.rows.length === 0) return;
    this.selected = Math.max(0, Math.min(this.rows.length - 1, index));
    this.rows.forEach((r, i) => {
      r.element.classList.toggle('dbx-p-selected', i === this.selected);
      r.element.setAttribute('aria-selected', String(i === this.selected));
    });
    const row = this.rows[this.selected];
    this.tree.setAttribute('aria-activedescendant', row.element.id);
    row.element.scrollIntoView({ block: 'nearest' });
    if (focus) this.tree.focus();
    this.renderDetail(row.node);
  }

  private key(e: KeyboardEvent): void {
    if (this.rows.length === 0) return;
    const next = (from: number, step: 1 | -1): number => {
      for (let i = from + step; i >= 0 && i < this.rows.length; i += step) if (this.visible(i)) return i;
      return from;
    };
    const row = this.rows[this.selected];
    switch (e.key) {
      case 'ArrowDown':
        this.select(next(this.selected, 1), false);
        break;
      case 'ArrowUp':
        this.select(next(this.selected, -1), false);
        break;
      case 'ArrowRight':
        if (row.node.children.length > 0) {
          if (this.collapsed.has(row.node.id)) this.toggle(this.selected);
          else this.select(this.selected + 1, false);
        }
        break;
      case 'ArrowLeft':
        if (row.node.children.length > 0 && !this.collapsed.has(row.node.id)) this.toggle(this.selected);
        else if (row.parent >= 0) this.select(row.parent, false);
        break;
      case 'Home':
        this.select(0, false);
        break;
      case 'End':
        this.select(next(this.rows.length, -1), false);
        break;
      case 'Enter':
      case ' ':
        if (row.node.children.length > 0) this.toggle(this.selected);
        break;
      default:
        return;
    }
    e.preventDefault();
  }

  private renderDetail(node: PlanNode): void {
    const plan = this.init?.plan;
    this.detail.replaceChildren();
    const head = el('h2', 'dbx-p-dname', node.name);
    this.detail.append(head);
    if (node.target) this.detail.append(el('div', 'dbx-p-dtarget', node.target));
    const table = el('dl', 'dbx-p-facts-list');
    const add = (label: string, value: string | undefined): void => {
      if (value === undefined) return;
      table.append(el('dt', '', label), el('dd', '', value));
    };
    add(t('Cost, with what is below'), node.cost === undefined ? undefined : cost(node.cost));
    add(t('Cost of this step'), node.selfCost === undefined ? undefined : cost(node.selfCost));
    add(t('Rows expected'), node.rows === undefined ? undefined : rowsText(node.rows));
    add(t('Rows really'), node.actualRows === undefined ? undefined : rowsText(node.actualRows));
    add(t('Time, with what is below'), node.ms === undefined ? undefined : ms(node.ms));
    add(t('Time of this step'), node.selfMs === undefined ? undefined : ms(node.selfMs));
    add(t('Times it ran'), node.loops === undefined ? undefined : fmt(node.loops));
    this.detail.append(table);
    if (node.detail.length > 0) {
      const list = el('ul', 'dbx-p-dlist');
      for (const line of node.detail) list.append(el('li', '', line));
      this.detail.append(list);
    }
    if (node.warnings.length > 0) {
      const warnings = el('div', 'dbx-p-dwarn');
      for (const w of node.warnings) {
        const line = el('div', 'dbx-p-dwarnline');
        line.append(icon('warning'), el('span', '', w));
        warnings.append(line);
      }
      this.detail.append(warnings);
    }
    if (plan && node.children.length === 0 && node.detail.length === 0 && node.warnings.length === 0 && table.childElementCount === 0) this.detail.append(el('p', 'dbx-p-none', t('The server said nothing more about this step.')));
  }
}

const app = document.getElementById('app');
if (!app) throw new Error('no #app');
const page = new PlanPage(app);
window.addEventListener('message', (event: MessageEvent<ToPlan>) => {
  const message = event.data;
  if (message?.type === 'plan') page.show(message.init);
});
window.addEventListener('error', (e) => post({ type: 'log', message: String(e.message) }));
post({ type: 'ready' });
