// The definition of a table as the databases keep it, in one shape for both engines. The worker fills it in from the catalogs,
// `script.ts` writes it as SQL, and the table designer edits a copy of it and has `alter.ts` work out what changes.
// Pure: no VS Code.

export type RefAction = 'no action' | 'restrict' | 'cascade' | 'set null' | 'set default';

export interface IdentityDef {
  /** PostgreSQL has both; in SQL Server explicit values need IDENTITY_INSERT, which is what `by default` stands for. */
  mode: 'always' | 'by default';
  /** Text, because sequence bounds go past what a JS number holds exactly. */
  start: string;
  increment: string;
  /** PostgreSQL, and only when they are not what the type would get anyway. */
  min?: string;
  max?: string;
  cache?: string;
  cycle?: boolean;
}

export interface GeneratedDef {
  expr: string;
  /** PostgreSQL stores them; SQL Server computed columns are virtual unless persisted. */
  stored: boolean;
}

export interface ColumnDef {
  /** The table designer: the name it has in the database now. Absent when the person has just added it. */
  origin?: string;
  name: string;
  /** As a column definition writes it: `integer`, `character varying(10)`, `nvarchar(max)`, `decimal(10,2)`. */
  type: string;
  nullable: boolean;
  /** The expression as the server gives it back: `'x'::text`, `nextval('s'::regclass)`, `((0))`. */
  default?: string;
  /** SQL Server names its default constraints; the ones the server made up (`systemNamed`) are left out of scripts. */
  defaultName?: string;
  defaultSystemNamed?: boolean;
  identity?: IdentityDef;
  generated?: GeneratedDef;
  collation?: string;
  comment?: string;
  /** PostgreSQL: the default draws from a sequence this column owns, which is what `serial` means. */
  serial?: boolean;
}

export interface KeyColumn {
  name: string;
  desc?: boolean;
}

/** A primary key or a unique constraint. */
export interface KeyDef {
  /** The table designer: the name it has in the database now. Absent when the person has just added it. */
  origin?: string;
  name: string;
  /** SQL Server: the server made the name up, so scripts leave it out. */
  systemNamed?: boolean;
  columns: KeyColumn[];
  /** SQL Server. */
  clustered?: boolean;
}

export interface CheckDef {
  /** The table designer: the name it has in the database now. Absent when the person has just added it. */
  origin?: string;
  name: string;
  systemNamed?: boolean;
  expr: string;
  /** PostgreSQL NOT VALID, SQL Server WITH NOCHECK: existing rows were not tested. */
  unchecked?: boolean;
}

export interface ForeignKeyDef {
  /** The table designer: the name it has in the database now. Absent when the person has just added it. */
  origin?: string;
  name: string;
  systemNamed?: boolean;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
  onDelete: RefAction;
  onUpdate: RefAction;
  unchecked?: boolean;
  /** PostgreSQL: DEFERRABLE, and whether it starts deferred. */
  deferrable?: 'immediate' | 'deferred';
}

export interface IndexDef {
  /** The table designer: the name it has in the database now. Absent when the person has just added it. */
  origin?: string;
  name: string;
  unique: boolean;
  /** SQL Server. */
  clustered?: boolean;
  /** PostgreSQL access method, when it is not btree. */
  method?: string;
  columns: KeyColumn[];
  include: string[];
  where?: string;
  /**
   * What the server itself writes to create it (PostgreSQL). Present on the indexes this model cannot say as precisely
   * (expressions, operator classes, ...): they are scripted from it, and the designer keeps or drops them but never edits them.
   */
  raw?: string;
}

/** A constraint this model has no structure for (an exclusion constraint, a deferrable key...): kept as the server writes it. */
export interface OtherDef {
  /** The table designer: the name it has in the database now. Absent when the person has just added it. */
  origin?: string;
  name: string;
  definition: string;
}

export interface TableDef {
  schema: string;
  name: string;
  columns: ColumnDef[];
  primaryKey?: KeyDef;
  uniques: KeyDef[];
  checks: CheckDef[];
  foreignKeys: ForeignKeyDef[];
  indexes: IndexDef[];
  others: OtherDef[];
  comment?: string;
  /** PostgreSQL. */
  unlogged?: boolean;
  /** PostgreSQL: `RANGE (created)` and the like. */
  partitionBy?: string;
  /** What the table has that this model leaves out, in words (inheritance, storage options, columnstore indexes...). */
  notes: string[];
}

/** What the server gives for a view, routine or trigger: the text, and the few things that go with it. */
export interface DefinitionInfo {
  /** A CREATE statement (routines, triggers, SQL Server modules) or a query (PostgreSQL views); null when there is none to show. */
  text: string | null;
  /** PostgreSQL views: their options, as `name=value`. */
  options?: string[];
  /** PostgreSQL materialized views: whether they hold data. */
  populated?: boolean;
  /** Why there is no text (an encrypted module, an aggregate). */
  note?: string;
}

export type DefinitionKind = 'view' | 'matview' | 'function' | 'procedure' | 'aggregate' | 'trigger';

/** Whether the parentheses that open and close `text` belong together (not `(a) and (b)`). Quoted text and names are skipped. */
function wraps(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '[') {
      const end = ch === '[' ? ']' : ch;
      i++;
      while (i < text.length && !(text[i] === end && text[i + 1] !== end)) i += text[i] === end ? 2 : 1;
    } else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0 && i < text.length - 1) return false;
  }
  return depth === 0;
}

/** `(a > 1)` is `a > 1`: parentheses around the whole expression are taken off (the scripts put their own back). */
export function unwrapParens(expr: string): string {
  let text = expr.trim();
  while (text.length > 1 && text.startsWith('(') && text.endsWith(')') && wraps(text)) text = text.slice(1, -1).trim();
  return text;
}

export const emptyTable =(schema: string, name: string): TableDef => ({ schema, name, columns: [], uniques: [], checks: [], foreignKeys: [], indexes: [], others: [], notes: [] });

export const cloneTable = (table: TableDef): TableDef => structuredClone(table);
