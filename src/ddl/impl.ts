// What the DDL commands do: Script as…, opening the definition of a view, routine or trigger to edit it, and applying it.
// This is the part of the extension that is loaded when one of those commands is first used (dist/ddl.js, see index.ts);
// the work itself is in the pure modules next to it.
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connectionManager.ts';
import type { ConnectionStore } from '../core/connectionStore.ts';
import type { MetadataStore } from '../core/metadataStore.ts';
import type { Node } from '../explorer/model.ts';
import { docKey } from '../sql/documents.ts';
import type { SqlApi } from '../sql/index.ts';
import { splitScript } from '../sql/split.ts';
import type { PageThemes } from '../theme/pages.ts';
import { plain } from '../ui/plain.ts';
import { Designers, type DesignerSession } from './designer.ts';
import type { DefinitionInfo, DefinitionKind } from './model.ts';
import { showError, showWarning, showInfo } from '../ui/messages.ts';
import {
  createTableScript,
  deleteScript,
  definitionScript,
  dropScript,
  executeScript,
  indexSql,
  insertScript,
  majorVersion,
  schemaScript,
  selectScript,
  updateScript,
  type Droppable,
} from './script.ts';

export type ScriptKind = 'create' | 'drop' | 'select' | 'insert' | 'update' | 'delete' | 'execute';

export interface DdlDeps {
  manager: ConnectionManager;
  store: ConnectionStore;
  metadata: MetadataStore;
  sql: SqlApi;
  log: vscode.LogOutputChannel;
  extensionUri: vscode.Uri;
  themes: PageThemes;
  /** Something that was applied changed tables, views or columns of this connection: its tree is out of date. */
  schemaChanged(conn: string): void;
  /** Keys of the editors that hold a definition to be applied; the shim keeps the context for the Apply button in step. */
  definitions: Set<string>;
  refreshContext(): void;
}

export interface Implementation {
  script(what: ScriptKind, node: Node | undefined): Promise<void>;
  openDefinition(node: Node | undefined): Promise<void>;
  applyDefinition(): Promise<void>;
  designTable(node: Node | undefined): Promise<DesignerSession | undefined>;
  newTable(node: Node | undefined): Promise<DesignerSession | undefined>;
  /** The designers that are open (the integration tests drive them). */
  designers: Designers;
}

/** Why something cannot be scripted, said to the person who asked. */
class Unavailable extends Error {}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function create(deps: DdlDeps): Implementation {
  const { manager, store, metadata, sql, log } = deps;

  const serverMajor = (conn: string): number => {
    const state = manager.state(conn);
    return state.kind === 'connected' ? majorVersion(state.serverVersion) : 0;
  };

  /** The definition the server gives, as a statement; throws `Unavailable` with the server's own reason when it gives no text. */
  async function definition(conn: string, schema: string, name: string, kind: DefinitionKind, id: string | undefined, mode: 'create' | 'alter'): Promise<string> {
    const profile = store.get(conn)!;
    const info: DefinitionInfo = await manager.definition(conn, schema, name, kind, id);
    const text = definitionScript(profile.engine, { kind, schema, name }, info, mode, serverMajor(conn));
    if (text === undefined) throw new Unavailable(info.note ?? vscode.l10n.t('The server gave no definition for {0}.{1}.', schema, name));
    return text;
  }

  /** What a materialized view is made of: its query and the indexes on it. */
  async function matview(conn: string, schema: string, name: string): Promise<string> {
    const profile = store.get(conn)!;
    const text = await definition(conn, schema, name, 'matview', undefined, 'create');
    const table = await manager.tableDefinition(conn, schema, name);
    return table.indexes.length > 0 ? `${text}\n${table.indexes.map((index) => indexSql(profile.engine, table, index)).join('\n')}\n` : text;
  }

  async function scriptFor(what: ScriptKind, node: Node): Promise<string> {
    if (!('conn' in node) || !node.conn) throw new Unavailable(vscode.l10n.t('Nothing to script here.'));
    const profile = store.get(node.conn);
    if (!profile) throw new Unavailable(vscode.l10n.t('That connection no longer exists.'));
    const dialect = profile.engine;
    switch (node.kind) {
      case 'schema':
        // an Oracle schema is a user (made with CREATE USER, which is not for a script made here), and a SQLite connection has its one file
        if (dialect === 'oracle' || dialect === 'sqlite') throw new Unavailable(dialect === 'oracle' ? vscode.l10n.t('An Oracle schema is a user: create and drop it with CREATE USER and DROP USER.') : vscode.l10n.t('A SQLite connection is one database file: there is no schema to create or drop.'));
        if (what === 'create') return schemaScript(dialect, node.schema);
        if (what === 'drop') return dropScript(dialect, { kind: 'schema', schema: node.schema, name: node.schema });
        break;
      case 'object': {
        const { conn, schema, name, objectKind } = node;
        if (what === 'drop') return dropScript(dialect, { kind: objectKind, schema, name });
        if (what === 'select') return selectScript(dialect, schema, name, (await metadata.columns(conn, schema, name)).map((c) => c.name));
        if (what === 'create') {
          if (objectKind === 'table') return createTableScript(await manager.tableDefinition(conn, schema, name), dialect);
          if (objectKind === 'view') return definition(conn, schema, name, 'view', undefined, 'create');
          if (objectKind === 'matview') return matview(conn, schema, name);
          throw new Unavailable(vscode.l10n.t('Foreign tables cannot be scripted yet.'));
        }
        if (objectKind !== 'table') throw new Unavailable(vscode.l10n.t('Only tables can be scripted as {0}.', what.toUpperCase()));
        const table = await manager.tableDefinition(conn, schema, name);
        if (what === 'insert') return insertScript(table, dialect);
        if (what === 'update') return updateScript(table, dialect);
        if (what === 'delete') return deleteScript(table, dialect);
        break;
      }
      case 'routine': {
        const { routine, schema, conn } = node;
        if (what === 'create') return definition(conn, schema, routine.name, routine.kind, routine.id, 'create');
        if (what === 'drop') return dropScript(dialect, { kind: routine.kind, schema, name: routine.name, identity: routine.identity });
        if (what === 'execute') return executeScript(dialect, schema, routine);
        break;
      }
      case 'trigger': {
        const { trigger, schema, conn } = node;
        if (what === 'create') return definition(conn, schema, trigger.name, 'trigger', trigger.id, 'create');
        if (what === 'drop') return dropScript(dialect, { kind: 'trigger', schema, name: trigger.name, table: trigger.table } satisfies Droppable);
        break;
      }
      default:
        break;
    }
    throw new Unavailable(vscode.l10n.t('There is no {0} script for this.', what.toUpperCase()));
  }

  async function script(what: ScriptKind, node: Node | undefined): Promise<void> {
    if (!node || !('conn' in node) || !node.conn) return;
    try {
      const text = await scriptFor(what, node);
      await sql.openQuery(node.conn, text);
    } catch (err) {
      if (err instanceof Unavailable) void showInfo(plain(err.message));
      else {
        log.warn(`Script as ${what} failed: ${message(err)}`);
        void showError(plain(vscode.l10n.t('Could not write the script: {0}', message(err))));
      }
    }
  }

  async function openDefinition(node: Node | undefined): Promise<void> {
    if (!node || !('conn' in node) || !node.conn) return;
    try {
      let text: string;
      let applicable = true;
      if (node.kind === 'object' && node.objectKind === 'view') text = await definition(node.conn, node.schema, node.name, 'view', undefined, 'alter');
      else if (node.kind === 'object' && node.objectKind === 'matview') {
        // a materialized view cannot be replaced in place, so there is nothing to apply: this is the script that makes it
        text = await matview(node.conn, node.schema, node.name);
        applicable = false;
      } else if (node.kind === 'routine') text = await definition(node.conn, node.schema, node.routine.name, node.routine.kind, node.routine.id, 'alter');
      else if (node.kind === 'trigger') text = await definition(node.conn, node.schema, node.trigger.name, 'trigger', node.trigger.id, 'alter');
      else throw new Unavailable(vscode.l10n.t('Only views, routines and triggers have a definition to edit.'));
      const editor = await sql.openQuery(node.conn, text);
      if (applicable) {
        deps.definitions.add(docKey(editor.document));
        deps.refreshContext();
      }
    } catch (err) {
      if (err instanceof Unavailable) void showInfo(plain(err.message));
      else {
        log.warn(`Open definition failed: ${message(err)}`);
        void showError(plain(vscode.l10n.t('Could not open the definition: {0}', message(err))));
      }
    }
  }

  async function applyDefinition(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !deps.definitions.has(docKey(editor.document))) {
      void showInfo('Open a definition first (Open Definition in the DBX view).');
      return;
    }
    const doc = editor.document;
    const profile = sql.documents.connectionOf(doc);
    if (!profile) {
      void showInfo('This editor is not bound to a connection. Pick one with Select Connection.');
      return;
    }
    // the whole text, whatever is selected: what is applied is the definition, not a part of it
    const text = doc.getText();
    const pieces = splitScript(text, profile.engine).map((unit) => ({ text: unit.text, start: unit.start }));
    if (pieces.length === 0) {
      void showInfo('There is nothing to apply.');
      return;
    }
    const session = await sql.service.execute(doc, profile, pieces, text);
    if (session.run?.status === 'done') vscode.window.setStatusBarMessage(vscode.l10n.t('$(check) Applied to {0}', profile.name), 4000);
  }

  const designers = new Designers({
    manager,
    store,
    metadata,
    sql,
    log,
    extensionUri: deps.extensionUri,
    themes: deps.themes,
    schemaChanged: deps.schemaChanged,
    confirm: async (title, detail) => (await showWarning(title, { modal: true, detail }, 'Apply')) === 'Apply',
  });

  return { script, openDefinition, applyDefinition, designTable: (node) => designers.openTable(node), newTable: (node) => designers.newTable(node), designers };
}
