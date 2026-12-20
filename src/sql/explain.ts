// "Explain": asks the server for the plan of the statement and shows it in a page of its own. The statement is sent on a connection of its own
// (the editor's keeps its results), and a plan that needs the statement to run is run inside a transaction that is rolled back.
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionProfile } from '../core/profiles.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import type { PageThemes } from '../theme/pages.ts';
import { viewerHtml } from '../table/html.ts';
import { labelOf } from '../ui/confirmWrite.ts';
import { canAnalyze, type Plan } from './plan.ts';
import { fetchPlan } from './planFetch.ts';
import type { FromPlan, PlanPageInit, ToPlan } from './planProtocol.ts';
import { isReadOnlyStatement } from './readOnly.ts';
import { summarize } from './split.ts';
import { showError, showWarning, showInfo } from '../ui/messages.ts';

export interface ExplainDeps {
  manager: ConnectionManager;
  store: ConnectionStore;
  log: vscode.LogOutputChannel;
  themes: PageThemes;
  extensionUri: vscode.Uri;
}

/** The pages that show plans: one for each time "Explain" is asked. */
export class PlanPanels implements vscode.Disposable {
  private readonly deps: ExplainDeps;
  private readonly panels = new Set<vscode.WebviewPanel>();

  constructor(deps: ExplainDeps) {
    this.deps = deps;
  }

  /** Explains `statement` on the connection, after the questions the choice calls for. */
  async explain(profile: ConnectionProfile, statement: string, analyze: boolean): Promise<void> {
    const { manager, log } = this.deps;
    if (analyze) {
      if (!canAnalyze(profile.engine)) return void showInfo(vscode.l10n.t('{0} cannot run a statement and report what happened: use Explain for the estimated plan.', profile.engine === 'sqlite' ? 'SQLite' : 'Oracle'));
      const reads = isReadOnlyStatement(statement);
      // Explain Analyze runs the statement for real, so a read-only connection only takes it when it is a query.
      if (profile.readOnly && !reads) return void showError(vscode.l10n.t('{0} is read only: only queries can be run to measure them.', profile.name));
      const answer = await showWarning(
        vscode.l10n.t('Run the statement on {0} to measure it?', labelOf(profile)),
        {
          modal: true,
          detail: `${summarize(statement, 160)}\n\n${
            reads
              ? vscode.l10n.t('The statement runs for real, so it takes as long as it takes and reads what it reads.')
              : vscode.l10n.t('The statement can change data: it runs inside a transaction that is rolled back, but things a rollback does not undo (sequences, triggers that call outside, locks held meanwhile, and in MySQL the statements that commit by themselves) still happen.')
          }`,
        },
        'Run and Explain',
      );
      if (answer !== 'Run and Explain') return;
    }
    let plan: Plan;
    try {
      plan = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: analyze ? vscode.l10n.t('Running the statement to measure it…') : vscode.l10n.t('Asking the server for the plan…') }, () => fetchPlan(manager, profile, statement, analyze));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`Explain on ${profile.name} failed: ${message}`);
      void showError(vscode.l10n.t('Could not get the plan: {0}', message));
      return;
    }
    this.show({ title: summarize(statement, 40), connection: profile.name, environment: profile.environment, engine: profile.engine, sql: statement.trim(), plan });
  }

  private show(init: PlanPageInit): void {
    const root = vscode.Uri.joinPath(this.deps.extensionUri, 'dist', 'webview');
    const panel = vscode.window.createWebviewPanel('dbx.plan', `Plan: ${init.title}`, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, { enableScripts: true, localResourceRoots: [root] });
    this.deps.themes.bindPanel(panel, (themeCss) => viewerHtml(panel.webview, root, 'plan-viewer', 'DBX query plan', themeCss));
    this.panels.add(panel);
    panel.onDidDispose(() => this.panels.delete(panel));
    // The page is built again whenever the tab is shown after being hidden, and asks for the plan when it is.
    panel.webview.onDidReceiveMessage(async (m: FromPlan) => {
      switch (m.type) {
        case 'ready':
          void panel.webview.postMessage({ type: 'plan', init } satisfies ToPlan);
          break;
        case 'copy':
          await vscode.env.clipboard.writeText(m.text);
          void vscode.window.setStatusBarMessage(vscode.l10n.t('$(check) {0} was copied', vscode.l10n.t(m.what)), 2500);
          break;
        case 'log':
          this.deps.log.warn(`[plan] ${m.message}`);
          break;
      }
    });
  }

  dispose(): void {
    for (const panel of [...this.panels]) panel.dispose();
  }
}
