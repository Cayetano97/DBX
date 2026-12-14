// Format Document and Format Selection for SQL editors. The layout itself is `format.ts`; this only reads the editor's
// indentation settings, picks the dialect (the connection of the editor, or a guess from the text) and hands the edits over.
import * as vscode from 'vscode';
import { formatKeywordCase, formatWidth } from '../core/settings.ts';
import type { SqlDocuments } from '../sql/documents.ts';
import type { Dialect } from '../sql/tokenize.ts';
import { formatEdits, guessDialect, type FormatOptions } from './format.ts';

/** Past this many characters a script is not formatted in one go: the editor would be held up for seconds. */
const MAX_CHARS = 4_000_000;

export class SqlFormatter implements vscode.DocumentFormattingEditProvider, vscode.DocumentRangeFormattingEditProvider {
  private readonly documents: SqlDocuments;
  private readonly log: vscode.LogOutputChannel;

  constructor(documents: SqlDocuments, log: vscode.LogOutputChannel) {
    this.documents = documents;
    this.log = log;
  }

  private options(doc: vscode.TextDocument, editor: vscode.FormattingOptions, text: string): FormatOptions {
    const dialect: Dialect = this.documents.connectionOf(doc)?.engine ?? guessDialect(text);
    return { dialect, indent: editor.insertSpaces ? ' '.repeat(Math.max(1, editor.tabSize)) : '\t', keywordCase: formatKeywordCase(), width: formatWidth() };
  }

  private edits(doc: vscode.TextDocument, editor: vscode.FormattingOptions, range?: vscode.Range): vscode.TextEdit[] {
    const text = doc.getText();
    if (text.length > MAX_CHARS) {
      this.log.warn(`SQL formatting skipped: the document has ${text.length.toLocaleString('en')} characters`);
      return [];
    }
    if (!range) {
      // Work in LF and hand the result back with the document's own line ends: a CRLF document
      // formatted with LF joins would never look formatted, so Format Document would offer the
      // same whole-document edit forever.
      const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
      const found = formatEdits(text.replace(/\r\n/g, '\n'), this.options(doc, editor, text));
      if (found.length !== 1) return [];
      const formatted = found[0].text.replace(/\n/g, eol);
      return formatted === text ? [] : [vscode.TextEdit.replace(new vscode.Range(doc.positionAt(0), doc.positionAt(text.length)), formatted)];
    }
    const found = formatEdits(text, this.options(doc, editor, text), { start: doc.offsetAt(range.start), end: doc.offsetAt(range.end) });
    return found.map((e) => vscode.TextEdit.replace(new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.text));
  }

  provideDocumentFormattingEdits(doc: vscode.TextDocument, options: vscode.FormattingOptions): vscode.TextEdit[] {
    return this.edits(doc, options);
  }

  provideDocumentRangeFormattingEdits(doc: vscode.TextDocument, range: vscode.Range, options: vscode.FormattingOptions): vscode.TextEdit[] {
    return this.edits(doc, options, range);
  }
}
