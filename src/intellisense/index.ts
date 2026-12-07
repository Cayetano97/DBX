// IntelliSense for SQL editors: how the providers are registered. The code that does the work is half of the extension and
// is not needed until a SQL editor with a connection asks for completion (or any SQL editor for formatting): the providers
// registered here are small and load it (dist/intellisense.js) on the first request, so that activation does not pay for it.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { intellisenseEnabled } from '../core/settings.ts';
import type { SqlFormatter } from './formatter.ts';
import type * as Impl from './impl.ts';
import type { IntellisenseDeps, SqlIntellisense } from './provider.ts';

/** Exposed to the integration tests; not a public API. */
export interface IntellisenseApi {
  /** What the completion provider counts (zeros until it has been loaded). */
  readonly stats: SqlIntellisense['stats'];
  /** The real implementation, loading it if that has not happened yet. */
  load(): Impl.Implementation;
  readonly loaded: boolean;
}

const SQL: vscode.DocumentSelector = { language: 'sql' };
const NO_STATS: SqlIntellisense['stats'] = { completions: 0, lastCompletionMs: 0, lastSliceMs: 0, lastAnalyzeMs: 0, lastCandidatesMs: 0, lastItems: 0, lastIncomplete: false };

class LazyIntellisense
  implements vscode.CompletionItemProvider, vscode.HoverProvider, vscode.SignatureHelpProvider, vscode.DocumentFormattingEditProvider, vscode.DocumentRangeFormattingEditProvider, vscode.Disposable, IntellisenseApi
{
  private readonly deps: IntellisenseDeps;
  private readonly file: string;
  private implementation: Impl.Implementation | undefined;
  private broken = false;
  private readonly subscription: vscode.Disposable;

  constructor(deps: IntellisenseDeps, extensionPath: string) {
    this.deps = deps;
    this.file = path.join(extensionPath, 'dist', 'intellisense.js');
    // A bound editor coming to the front is where the lists it will need start loading.
    this.subscription = vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor && this.ours(editor.document)) this.ready()?.provider.warm(editor.document);
    });
  }

  get loaded(): boolean {
    return this.implementation !== undefined;
  }

  get stats(): SqlIntellisense['stats'] {
    return this.implementation?.provider.stats ?? NO_STATS;
  }

  load(): Impl.Implementation {
    if (!this.implementation) {
      const module = require(this.file) as typeof Impl;
      this.implementation = module.create(this.deps);
    }
    return this.implementation;
  }

  /** Loading can fail (a package without the file): that is logged once and every request then has no answer. */
  private ready(): Impl.Implementation | undefined {
    if (this.broken) return undefined;
    try {
      return this.load();
    } catch (err) {
      this.broken = true;
      this.deps.log.error(`IntelliSense could not be loaded from ${this.file}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      return undefined;
    }
  }

  /** A document that has a connection of ours, with IntelliSense turned on: the others are no business of this extension. */
  private ours(doc: vscode.TextDocument): boolean {
    return intellisenseEnabled() && this.deps.documents.connectionOf(doc) !== undefined;
  }

  provideCompletionItems(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.CompletionList | undefined> | undefined {
    return this.ours(doc) ? this.ready()?.provider.provideCompletionItems(doc, position, token) : undefined;
  }

  provideHover(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | undefined> | undefined {
    return this.ours(doc) ? this.ready()?.provider.provideHover(doc, position, token) : undefined;
  }

  provideSignatureHelp(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.SignatureHelp | undefined> | undefined {
    return this.ours(doc) ? this.ready()?.provider.provideSignatureHelp(doc, position, token) : undefined;
  }

  // Formatting needs no connection, so any SQL editor may ask for it.
  provideDocumentFormattingEdits(doc: vscode.TextDocument, options: vscode.FormattingOptions): vscode.TextEdit[] | undefined {
    return this.ready()?.formatter.provideDocumentFormattingEdits(doc, options);
  }

  provideDocumentRangeFormattingEdits(doc: vscode.TextDocument, range: vscode.Range, options: vscode.FormattingOptions): vscode.TextEdit[] | undefined {
    return this.ready()?.formatter.provideDocumentRangeFormattingEdits(doc, range, options);
  }

  dispose(): void {
    this.subscription.dispose();
    this.implementation?.provider.dispose();
  }
}

export function registerIntellisense(deps: IntellisenseDeps, extensionPath: string): { api: IntellisenseApi; disposables: vscode.Disposable[] } {
  const lazy = new LazyIntellisense(deps, extensionPath);
  const disposables = [
    lazy,
    vscode.languages.registerCompletionItemProvider(SQL, lazy, '.'),
    vscode.languages.registerHoverProvider(SQL, lazy),
    vscode.languages.registerSignatureHelpProvider(SQL, lazy, { triggerCharacters: ['(', ','], retriggerCharacters: [','] }),
    vscode.languages.registerDocumentFormattingEditProvider(SQL, lazy),
    vscode.languages.registerDocumentRangeFormattingEditProvider(SQL, lazy),
  ];
  return { api: lazy, disposables };
}

// Kept so the type of the formatter is in the API of the tests.
export type { SqlFormatter };
