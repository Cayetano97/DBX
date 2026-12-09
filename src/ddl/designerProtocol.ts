// What the table designer's page and the host say to each other. The host owns the table being designed (the page is a mirror
// that sends the whole table back whenever the person changes something, and shows the plan the host works out from it), so
// a page that is rebuilt (the tab was hidden and came back) is given what the host has and carries on.
import type { EnvironmentTag } from '../shared/environment.ts';
import type { Dialect } from '../sql/tokenize.ts';
import type { TableDef } from './model.ts';

export interface DesignerInit {
  dialect: Dialect;
  schema: string;
  /** The table as it is in the database; absent for a table that is being made. */
  original?: TableDef;
  /** What the person is editing. */
  model: TableDef;
  /** The types the type box suggests. */
  types: readonly string[];
  /** The tables a foreign key can point to (`schema.table`). */
  tables: string[];
  /** Applying is not allowed, and why (a connection that was made read-only). */
  readOnly?: string;
  /** Which kind of server this is (label, color, guards), shown next to the table's name. */
  tag?: EnvironmentTag;
}

/** What applying the edits would do, in the page's terms. */
export interface PlanView {
  steps: { sql: string; note: string; risky?: string }[];
  /** What is wrong with the table as edited: nothing is applied while there is any. */
  problems: string[];
  /** The statements as a script, each with what it does above it. */
  script: string;
}

export type HostMessage =
  | { type: 'init'; init: DesignerInit; plan: PlanView }
  | { type: 'plan'; plan: PlanView }
  /** The columns of a table a foreign key may point to (an answer to `columnsOf`). */
  | { type: 'columns'; table: string; columns: string[] }
  | { type: 'busy'; busy: boolean }
  /** The server refused: `step` is the statement it stopped at (nothing was applied). */
  | { type: 'error'; message: string; step?: number }
  /** The edits were applied and the table was read again: this is what it is now. */
  | { type: 'applied'; init: DesignerInit; plan: PlanView };

export type PageMessage =
  | { type: 'ready' }
  | { type: 'edit'; model: TableDef }
  | { type: 'apply' }
  /** Throw the edits away and read the table again. */
  | { type: 'reload' }
  | { type: 'copy' }
  | { type: 'openSql' }
  | { type: 'columnsOf'; table: string };
