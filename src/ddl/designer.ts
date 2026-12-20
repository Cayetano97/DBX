// The table designer, host side: one panel per table being designed. The host holds the table as it is in the database and the
// copy being edited, works out the plan every time the page sends the copy back, and applies it in one transaction. The page
// (src/webview/designer) only draws what it is given.
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import type { MetadataStore } from '../core/metadataStore.ts';
import { tagOf } from '../shared/environment.ts';
import type { Node } from '../explorer/model.ts';
import type { SqlApi } from '../sql/index.ts';
import type { Dialect } from '../sql/tokenize.ts';
import { confirmWrite } from '../ui/confirmWrite.ts';
import type { PageThemes } from '../theme/pages.ts';
import { viewerHtml } from '../table/html.ts';
import { plain } from '../ui/plain.ts';
import { planChanges, planScript, type Plan } from './alter.ts';
import { newTable, startDesign } from './design.ts';
import type { DesignerInit, HostMessage, PageMessage, PlanView } from './designerProtocol.ts';
import type { TableDef } from './model.ts';
import { SUGGESTED_TYPES } from './types.ts';
import { showError, showInfo } from '../ui/messages.ts';

export interface DesignerDeps {
  manager: ConnectionManager;
  store: ConnectionStore;
  metadata: MetadataStore;
  sql: SqlApi;
  log: vscode.LogOutputChannel;
  extensionUri: vscode.Uri;
  themes: PageThemes;
  /** Something was applied: the tree and the lists IntelliSense reads are out of date. */
  schemaChanged(conn: string): void;
  /** Asks before something that cannot be undone runs; the tests answer for themselves. */
  confirm(title: string, detail: string): Promise<boolean>;
}

export const DESIGNER_VIEW_TYPE = 'dbx.tableDesigner';

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const toView = (plan: Plan): PlanView => ({ steps: plan.steps, problems: plan.problems, script: planScript(plan) });

/** One table being designed. */
export class DesignerSession implements vscode.Disposable {
  key: string;
  readonly conn: string;
  readonly dialect: Dialect;
  readonly schema: string;
  /** The table as the database has it; undefined while the table is being made. */
  original: TableDef | undefined;
  current: TableDef;
  plan: Plan;
  busy = false;
  /** The last thing that went wrong when applying, until the next edit. */
  failure: { message: string; step?: number } | undefined;
  readonly panel: vscode.WebviewPanel;
  /** Whether the page has said it is ready (it asks for everything when it starts). */
  pageReady = false;
  private readonly deps: DesignerDeps;
  private readonly onClose: (session: DesignerSession) => void;
  private readonly listeners: vscode.Disposable[];

  constructor(deps: DesignerDeps, panel: vscode.WebviewPanel, key: string, conn: string, dialect: Dialect, original: TableDef | undefined, current: TableDef, onClose: (session: DesignerSession) => void) {
    this.deps = deps;
    this.panel = panel;
    this.key = key;
    this.conn = conn;
    this.dialect = dialect;
    this.schema = current.schema;
    this.original = original;
    this.current = current;
    this.onClose = onClose;
    this.plan = planChanges(original, current, dialect);
    this.listeners = [panel.webview.onDidReceiveMessage((m: PageMessage) => void this.receive(m)), panel.onDidDispose(() => this.closed())];
  }

  private title(): string {
    return this.original ? vscode.l10n.t('{0} (design)', this.original.name) : vscode.l10n.t('New table in {0}', this.schema);
  }

  /** Whether there is something to apply. */
  get changes(): number {
    return this.plan.steps.length;
  }

  private post(message: HostMessage): void {
    if (this.pageReady) void this.panel.webview.postMessage(message);
  }

  private replan(): void {
    this.plan = planChanges(this.original, this.current, this.dialect);
  }

  private async init(): Promise<DesignerInit> {
    const objects = await this.deps.metadata.objects(this.conn, this.schema).catch(() => []);
    const profile = this.deps.store.get(this.conn);
    return {
      dialect: this.dialect,
      schema: this.schema,
      original: this.original,
      model: this.current,
      types: SUGGESTED_TYPES[this.dialect],
      tables: objects.filter((o) => o.kind === 'table').map((o) => `${this.schema}.${o.name}`),
      ...(profile?.readOnly ? { readOnly: vscode.l10n.t('This connection is read only: the table can be designed, but not changed.') } : {}),
      ...(tagOf(profile) ? { tag: tagOf(profile) } : {}),
    };
  }

  /** Everything the page needs to draw itself. */
  async receive(m: PageMessage): Promise<void> {
    try {
      switch (m.type) {
        case 'ready':
          this.pageReady = true;
          this.post({ type: 'init', init: await this.init(), plan: toView(this.plan) });
          break;
        case 'edit':
          this.current = m.model;
          this.failure = undefined;
          this.replan();
          this.post({ type: 'plan', plan: toView(this.plan) });
          break;
        case 'apply':
          await this.apply();
          break;
        case 'reload':
          await this.refresh();
          break;
        case 'copy':
          await vscode.env.clipboard.writeText(planScript(this.plan));
          break;
        case 'openSql':
          if (this.plan.steps.length > 0) await this.deps.sql.openQuery(this.conn, planScript(this.plan));
          break;
        case 'columnsOf': {
          const dot = m.table.indexOf('.');
          const [schema, table] = dot < 0 ? [this.schema, m.table] : [m.table.slice(0, dot), m.table.slice(dot + 1)];
          const columns = await this.deps.metadata.columns(this.conn, schema, table).catch(() => []);
          this.post({ type: 'columns', table: m.table, columns: columns.map((c) => c.name) });
          break;
        }
      }
    } catch (err) {
      this.deps.log.warn(vscode.l10n.t('The table designer could not handle {0}: {1}', m.type, message(err)));
      this.post({ type: 'error', message: message(err) });
    }
  }

  /** Runs the plan in one transaction, then reads the table again: what comes back is what the table is now. */
  async apply(): Promise<boolean> {
    if (this.busy) return false;
    this.replan();
    if (this.plan.problems.length > 0 || this.plan.steps.length === 0) return false;
    if (this.deps.store.get(this.conn)?.readOnly) {
      this.post({ type: 'error', message: vscode.l10n.t('This connection is read only.') });
      return false;
    }
    const risky = this.plan.steps.filter((s) => s.risky).map((s) => `• ${s.risky}`);
    if (risky.length > 0 && !(await this.deps.confirm(vscode.l10n.t('Apply the changes to {0}?', this.current.name), risky.join('\n')))) return false;
    if (!(await confirmWrite(this.deps.store.get(this.conn), vscode.l10n.t('Apply the changes to {0}', this.current.name), this.plan.steps.map((s) => s.sql).join('\n')))) return false;
    this.busy = true;
    this.failure = undefined;
    this.post({ type: 'busy', busy: true });
    try {
      const result = await this.deps.manager.applyDdl(this.conn, this.plan.steps.map((s) => s.sql));
      if (!result.ok) {
        this.failure = { message: result.message, step: result.at };
        this.post({ type: 'error', message: result.message, step: result.at });
        return false;
      }
      this.deps.schemaChanged(this.conn);
      await this.load(this.current.name, 'applied');
      return true;
    } catch (err) {
      this.failure = { message: message(err) };
      this.post({ type: 'error', message: message(err) });
      return false;
    } finally {
      this.busy = false;
      this.post({ type: 'busy', busy: false });
    }
  }

  /** The page asked to read the table again: what was edited is thrown away (after asking, when there is something to lose). */
  async refresh(): Promise<void> {
    if (this.plan.steps.length > 0 && !(await this.deps.confirm(vscode.l10n.t('Discard your changes?'), vscode.l10n.t('The table is read again from the database.')))) return;
    if (this.original) await this.load(this.original.name, 'init');
    else {
      this.current = newTable(this.schema, this.dialect, (await this.deps.metadata.objects(this.conn, this.schema).catch(() => [])).map((o) => o.name));
      await this.show('init');
    }
  }

  /** Reads the table from the database and starts over from what it is. */
  private async load(name: string, how: 'init' | 'applied'): Promise<void> {
    const fresh = await this.deps.manager.tableDefinition(this.conn, this.schema, name);
    this.original = fresh;
    this.current = startDesign(fresh);
    this.key = `table:${this.conn}:${this.schema}:${fresh.name}`;
    await this.show(how);
  }

  /** Sends the page the table as it is now, with a plan that has nothing to do. */
  private async show(how: 'init' | 'applied'): Promise<void> {
    this.failure = undefined;
    this.replan();
    this.panel.title = this.title();
    this.post({ type: how, init: await this.init(), plan: toView(this.plan) });
  }

  private closed(): void {
    this.dispose();
    this.onClose(this);
  }

  dispose(): void {
    for (const listener of this.listeners) listener.dispose();
  }
}

/** The designers that are open. */
export class Designers implements vscode.Disposable {
  readonly sessions = new Set<DesignerSession>();
  /** What the designers depend on (the integration tests replace `confirm`, so that nothing waits for a click). */
  readonly deps: DesignerDeps;

  constructor(deps: DesignerDeps) {
    this.deps = deps;
  }

  /** The designer of a table that is open, if one is. */
  find(conn: string, schema: string, table: string): DesignerSession | undefined {
    return [...this.sessions].find((s) => s.key === `table:${conn}:${schema}:${table}`);
  }

  async openTable(node: Node | undefined): Promise<DesignerSession | undefined> {
    if (!node || node.kind !== 'object' || (node.objectKind !== 'table')) {
      void showInfo('Only tables can be designed.');
      return undefined;
    }
    const profile = this.deps.store.get(node.conn);
    if (!profile) return undefined;
    const open = this.find(node.conn, node.schema, node.name);
    if (open) {
      open.panel.reveal();
      return open;
    }
    try {
      const table = await this.deps.manager.tableDefinition(node.conn, node.schema, node.name);
      return this.show(`table:${node.conn}:${node.schema}:${node.name}`, node.conn, profile.engine, table, startDesign(table));
    } catch (err) {
      void showError(plain(vscode.l10n.t('Could not read {0}.{1}: {2}', node.schema, node.name, message(err))));
      return undefined;
    }
  }

  async newTable(node: Node | undefined): Promise<DesignerSession | undefined> {
    if (!node || node.kind !== 'schema') return undefined;
    const profile = this.deps.store.get(node.conn);
    if (!profile) return undefined;
    try {
      const taken = (await this.deps.metadata.objects(node.conn, node.schema)).map((o) => o.name);
      const fresh = newTable(node.schema, profile.engine, taken);
      return this.show(`new:${node.conn}:${node.schema}:${Date.now()}`, node.conn, profile.engine, undefined, fresh);
    } catch (err) {
      void showError(plain(vscode.l10n.t('Could not start a new table in {0}: {1}', node.schema, message(err))));
      return undefined;
    }
  }

  private show(key: string, conn: string, dialect: Dialect, original: TableDef | undefined, current: TableDef): DesignerSession {
    const root = vscode.Uri.joinPath(this.deps.extensionUri, 'dist', 'webview');
    const panel = vscode.window.createWebviewPanel(DESIGNER_VIEW_TYPE, original ? vscode.l10n.t('{0} (design)', original.name) : vscode.l10n.t('New table in {0}', current.schema), vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [root],
      retainContextWhenHidden: false,
    });
    panel.iconPath = { light: vscode.Uri.joinPath(this.deps.extensionUri, 'media', 'table-light.svg'), dark: vscode.Uri.joinPath(this.deps.extensionUri, 'media', 'table-dark.svg') };
    this.deps.themes.bindPanel(panel, (themeCss) => viewerHtml(panel.webview, root, 'designer', 'DBX table designer', themeCss));
    const session = new DesignerSession(this.deps, panel, key, conn, dialect, original, current, (closed) => this.sessions.delete(closed));
    this.sessions.add(session);
    return session;
  }

  dispose(): void {
    for (const session of [...this.sessions]) session.panel.dispose();
  }
}
