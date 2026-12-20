// IntelliSense in VS Code: completion, hover and parameter help for SQL editors that are bound to a DBX connection. The
// providers are thin: they cut the text around the cursor, ask the pure layer (`analyze`, `complete`, `hoverAt`,
// `signatureAt`) and turn the answer into VS Code objects. A document that is not ours gets `undefined` at once, so the
// providers of other SQL extensions are not slowed or duplicated.
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import type { MetadataStore } from '../core/metadataStore.ts';
import { completionKeywordCase, intellisenseEnabled } from '../core/settings.ts';
import type { SqlDocuments } from '../sql/documents.ts';
import { analyze } from './analyze.ts';
import { catalogView } from './catalog.ts';
import { complete, limitList, type Candidate, type CandidateKind } from './complete.ts';
import { hoverAt, type HoverInfo } from './hover.ts';
import { signatureAt } from './signature.ts';

/** Documents up to this many lines are analysed whole; longer ones (a dump) only around the cursor. */
const WHOLE_LINES = 8000;
const WINDOW_LINES = 400;
/** How long a request waits for a connection that is being opened for it; after that it answers without the catalog. */
const CONNECT_WAIT_MS = 2000;
/** Names listed at most (tables of a schema, columns of the tables): past this the list is cut and asked for again as more is typed. */
const MAX_LISTED = 1000;

const sortKey = (c: Candidate): string => `${c.group}${c.rank !== undefined ? String(c.rank).padStart(8, '0') : c.label.toLowerCase()}`;

const KINDS: Record<CandidateKind, vscode.CompletionItemKind> = {
  keyword: vscode.CompletionItemKind.Keyword,
  function: vscode.CompletionItemKind.Function,
  aggregate: vscode.CompletionItemKind.Function,
  procedure: vscode.CompletionItemKind.Method,
  table: vscode.CompletionItemKind.Class,
  view: vscode.CompletionItemKind.Interface,
  schema: vscode.CompletionItemKind.Module,
  column: vscode.CompletionItemKind.Field,
  alias: vscode.CompletionItemKind.Variable,
  cte: vscode.CompletionItemKind.Struct,
  type: vscode.CompletionItemKind.TypeParameter,
  variable: vscode.CompletionItemKind.Variable,
  join: vscode.CompletionItemKind.Snippet,
};

export interface IntellisenseDeps {
  documents: SqlDocuments;
  manager: ConnectionManager;
  store: ConnectionStore;
  metadata: MetadataStore;
  log: vscode.LogOutputChannel;
}

interface Slice {
  text: string;
  /** Where the cursor is in `text`. */
  offset: number;
  /** Where `text` starts in the document. */
  base: number;
}

function sliceAround(doc: vscode.TextDocument, position: vscode.Position): Slice {
  if (doc.lineCount <= WHOLE_LINES) return { text: doc.getText(), offset: doc.offsetAt(position), base: 0 };
  const first = Math.max(0, position.line - WINDOW_LINES);
  const last = Math.min(doc.lineCount - 1, position.line + WINDOW_LINES);
  const range = new vscode.Range(first, 0, last, doc.lineAt(last).text.length);
  const base = doc.offsetAt(range.start);
  return { text: doc.getText(range), offset: doc.offsetAt(position) - base, base };
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const escapeMarkdown = (text: string): string => text.replace(/[\\`*_{}[\]<>#|]/g, '\\$&');

export class SqlIntellisense implements vscode.CompletionItemProvider, vscode.HoverProvider, vscode.SignatureHelpProvider, vscode.Disposable {
  private readonly deps: IntellisenseDeps;
  private readonly items = new WeakMap<Candidate, vscode.CompletionItem>();
  private readonly subscriptions: vscode.Disposable[] = [];
  /** What the tests look at. */
  readonly stats = { completions: 0, lastCompletionMs: 0, lastSliceMs: 0, lastAnalyzeMs: 0, lastCandidatesMs: 0, lastItems: 0, lastIncomplete: false };

  constructor(deps: IntellisenseDeps) {
    this.deps = deps;
    this.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => editor && this.warm(editor.document)),
      deps.manager.onDidChangeState((conn) => {
        const doc = vscode.window.activeTextEditor?.document;
        if (doc && deps.documents.connectionOf(doc)?.id === conn) this.warm(doc);
      }),
    );
  }

  dispose(): void {
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  /** Loads the lists a first completion needs while the connection is idle, so that it does not have to wait for them. */
  warm(doc: vscode.TextDocument): void {
    const profile = this.deps.documents.connectionOf(doc);
    if (!profile || !intellisenseEnabled() || this.deps.manager.state(profile.id).kind !== 'connected') return;
    const { metadata } = this.deps;
    void (async () => {
      try {
        const [context, schemas] = await Promise.all([metadata.context(profile.id), metadata.schemas(profile.id)]);
        const shown = new Set(schemas.map((s) => s.name));
        const searched = context.searchPath.filter((s) => shown.has(s));
        await Promise.all([...searched.map((s) => metadata.objects(profile.id, s)), ...searched.map((s) => metadata.functions(profile.id, s))]);
      } catch {
        // the first real request will say what went wrong
      }
    })();
  }

  /** Whether the catalog can be asked: connected, or about to be (a stored password, nobody closed it) within a moment. */
  private async ready(conn: string): Promise<boolean> {
    const { manager, store } = this.deps;
    const state = manager.state(conn);
    if (state.kind === 'connected') return true;
    if (state.kind === 'error') return false;
    if (state.kind === 'disconnected' && (manager.wasClosedByUser(conn) || (await store.getPassword(conn)) === undefined)) return false;
    const attempt = manager.connect(conn).then(() => true, () => false);
    return Promise.race([attempt, delay(CONNECT_WAIT_MS).then(() => false)]);
  }

  // ---- completion -------------------------------------------------------------------------------------------------------------

  /** A bug in here must not be an error in front of the person typing: it is logged, and the request has no answer. */
  private async guarded<T>(what: string, run: () => Promise<T | undefined>): Promise<T | undefined> {
    try {
      return await run();
    } catch (err) {
      this.deps.log.error(`IntelliSense (${what}) failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      return undefined;
    }
  }

  provideCompletionItems(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.CompletionList | undefined> {
    return this.guarded('completion', () => this.completions(doc, position, token));
  }

  private async completions(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.CompletionList | undefined> {
    const profile = this.deps.documents.connectionOf(doc);
    if (!profile || !intellisenseEnabled()) return undefined;
    const started = performance.now();
    const { text, offset, base } = sliceAround(doc, position);
    const sliced = performance.now();
    const a = analyze(text, offset, profile.engine);
    this.stats.lastAnalyzeMs = performance.now() - sliced;
    this.stats.lastSliceMs = sliced - started;
    if (a.slot === 'none') return undefined;
    const ready = await this.ready(profile.id);
    if (token.isCancellationRequested) return undefined;
    const cat = catalogView(this.deps.metadata, profile.id, ready, (what, err) => this.deps.log.debug(`IntelliSense: ${what}: ${err instanceof Error ? err.message : String(err)}`));
    const asked = performance.now();
    const everything = await complete(a, cat, { keywordCase: completionKeywordCase() });
    this.stats.lastCandidatesMs = performance.now() - asked;
    if (token.isCancellationRequested) return undefined;
    const { list: candidates, incomplete } = limitList(everything, a.word.prefix, MAX_LISTED);

    let items: vscode.CompletionItem[];
    const first = text.charCodeAt(a.word.start);
    if (a.word.typing && (a.word.quote !== '' || first === 64 || first === 35)) {
      // the word pattern of the language leaves quotes, @ and # out of the word: say what to replace
      const range = new vscode.Range(doc.positionAt(base + a.word.start), doc.positionAt(base + a.word.end));
      items = candidates.flatMap((c) => this.ranged(c, range, a.word.quote));
    } else items = candidates.map((c) => this.item(c));
    this.stats.completions++;
    this.stats.lastCompletionMs = performance.now() - started;
    this.stats.lastItems = items.length;
    this.stats.lastIncomplete = incomplete;
    return new vscode.CompletionList(items, incomplete);
  }

  private item(c: Candidate): vscode.CompletionItem {
    let item = this.items.get(c);
    if (!item) {
      item = new vscode.CompletionItem({ label: c.label, description: c.description === undefined ? undefined : vscode.l10n.t(c.description) }, KINDS[c.kind]);
      if (c.insert !== undefined) item.insertText = c.snippet ? new vscode.SnippetString(c.insert) : c.insert;
      item.detail = c.detail;
      item.sortText = sortKey(c);
      if (c.retrigger) item.command = { command: 'editor.action.triggerSuggest', title: vscode.l10n.t('Suggest') };
      else if (c.hints) item.command = { command: 'editor.action.triggerParameterHints', title: vscode.l10n.t('Parameter hints') };
      this.items.set(c, item);
    }
    return item;
  }

  /** An item that replaces a given range (a quoted name, a variable): not shared, the range is the request's. */
  private ranged(c: Candidate, range: vscode.Range, quote: '"' | '[' | '`' | ''): vscode.CompletionItem[] {
    const named = c.kind === 'table' || c.kind === 'view' || c.kind === 'column' || c.kind === 'schema' || c.kind === 'cte' || c.kind === 'alias';
    if (quote !== '' && (!named || c.label.includes('.'))) return [];
    const item = new vscode.CompletionItem({ label: c.label, description: c.description === undefined ? undefined : vscode.l10n.t(c.description) }, KINDS[c.kind]);
    let text = c.insert ?? c.label;
    if (quote !== '') text = quote === '"' ? `"${c.label.replaceAll('"', '""')}"` : quote === '`' ? `\`${c.label.replaceAll('`', '``')}\`` :`[${c.label.replaceAll(']', ']]')}]`;
    if (quote !== '' && c.kind === 'schema') text += '.';
    item.insertText = c.snippet ? new vscode.SnippetString(text) : text;
    item.filterText = quote !== '' ? text : c.label;
    item.range = range;
    item.detail = c.detail;
    item.sortText = sortKey(c);
    if (c.retrigger) item.command = { command: 'editor.action.triggerSuggest', title: vscode.l10n.t('Suggest') };
    else if (c.hints) item.command = { command: 'editor.action.triggerParameterHints', title: vscode.l10n.t('Parameter hints') };
    return [item];
  }

  // ---- hover --------------------------------------------------------------------------------------------------------------------

  provideHover(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
    return this.guarded('hover', () => this.hovering(doc, position, token));
  }

  private async hovering(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
    const profile = this.deps.documents.connectionOf(doc);
    if (!profile || !intellisenseEnabled()) return undefined;
    const { text, offset, base } = sliceAround(doc, position);
    // the editor points between characters; the character under the pointer is the one after
    const ready = this.deps.manager.state(profile.id).kind === 'connected';
    const cat = catalogView(this.deps.metadata, profile.id, ready);
    const info = await hoverAt(text, offset + 1, profile.engine, cat);
    if (!info || token.isCancellationRequested) return undefined;
    return new vscode.Hover(this.describe(info), new vscode.Range(doc.positionAt(base + info.start), doc.positionAt(base + info.end)));
  }

  private describe(info: HoverInfo): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    if (info.kind === 'function') md.appendCodeblock(info.title, 'sql');
    else md.appendMarkdown(`**${escapeMarkdown(info.title)}**`);
    if (info.subtitle) md.appendMarkdown(`${info.kind === 'function' ? '\n\n' : ' · '}${escapeMarkdown(info.subtitle)}`);
    if (info.kind === 'function') for (const line of info.lines) md.appendMarkdown(`\n\n${escapeMarkdown(line)}`);
    else if (info.lines.length > 0) md.appendCodeblock(info.lines.join('\n'), 'text');
    return md;
  }

  // ---- parameter help --------------------------------------------------------------------------------------------------------

  provideSignatureHelp(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.SignatureHelp | undefined> {
    return this.guarded('parameter help', () => this.parameters(doc, position, token));
  }

  private async parameters(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.SignatureHelp | undefined> {
    const profile = this.deps.documents.connectionOf(doc);
    if (!profile || !intellisenseEnabled()) return undefined;
    const { text, offset } = sliceAround(doc, position);
    const ready = this.deps.manager.state(profile.id).kind === 'connected';
    const info = await signatureAt(text, offset, profile.engine, catalogView(this.deps.metadata, profile.id, ready));
    if (!info || token.isCancellationRequested) return undefined;
    const help = new vscode.SignatureHelp();
    help.signatures = info.signatures.map((s) => {
      const signature = new vscode.SignatureInformation(s.label, s.doc ? new vscode.MarkdownString(s.doc) : undefined);
      signature.parameters = s.params.map((range) => new vscode.ParameterInformation(range));
      return signature;
    });
    help.activeSignature = info.active;
    help.activeParameter = info.param;
    return help;
  }
}
