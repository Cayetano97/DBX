import { tr } from '../shared/translate.ts';
// A table seen another way: sorted by some columns, keeping some of its rows. The windows of the default view are found with
// checkpoints on the key (engine.ts); here the order is whatever the person asked for, so something else has to make a window
// quick at any position. In three steps, each as soon as it can be:
//   1. the first rows are asked for at once (a sort that stops after a few thousand rows needs no more) and kept; a view with
//      no more rows than that is complete and nothing else is ever needed;
//   2. a window near the top that is not in those is read with OFFSET, which is quick enough up to OFFSET_LIMIT;
//   3. behind that, the whole order is written down on a connection of its own (the key of each row and its position, in a
//      temporary table), and from then on a window at any position is a short range of that list joined to the table.
// This file is the order of those steps; what each says in SQL is the engine's (`ViewEngine`). No driver here: it is tested with a
// fake one.
import type { Cell } from '../shared/codec.ts';
import { checkFilter, checkSort, isPlain, orderBySql, whereSql } from '../shared/view.ts';
import type { Dialect } from '../sql/dialect.ts';
import { MAX_WINDOW, OFFSET_LIMIT, type WindowResult } from './engine.ts';
import type { ColumnInfo, Positioning, ViewSpec } from './protocol.ts';

/** Rows of the top of a view that are kept as they are read. */
export const HEAD_ROWS = 2_048;

/** A view as the engines write it. */
export interface ViewSql {
  spec: ViewSpec;
  /** `WHERE (...)` or nothing. */
  where: string;
  /** The columns of the ORDER BY, with the key last so that the order is always the same; empty when there is nothing to order by. */
  orderBy: string;
}

export interface ViewEngine {
  /** The first `limit` rows of the view (the server says why when it does not accept the filter or the sort). */
  head(sql: ViewSql, limit: number): Promise<Cell[][]>;
  /** A window found by skipping the rows before it. */
  offsetWindow(sql: ViewSql, start: number, count: number): Promise<Cell[][]>;
  /** Writes down the order of the whole view; answers with how many rows it has. Rejects when it is cancelled or fails. */
  materialize(sql: ViewSql): Promise<number>;
  /** A window of the order that `materialize` wrote down. */
  materializedWindow(start: number, count: number): Promise<Cell[][]>;
  countRows(sql: ViewSql, limit?: number): Promise<{ count: number; exact: boolean }>;
  /** Stops a `materialize` that is running and throws away what there is of the order. Harmless when there is none. */
  cancelBuild(): Promise<void>;
  close(): Promise<void>;
}

/** What the view needs of the table's default way of reading (the key's checkpoints). */
export interface DefaultReading {
  window(start: number, count: number): Promise<WindowResult>;
  count(limit?: number): Promise<{ count: number; exact: boolean }>;
  positioning(): Positioning;
}

export interface ViewSetup {
  dialect: Dialect;
  columns: ColumnInfo[];
  /** The columns that tell rows apart, to end the ORDER BY with; empty for a table with no key. */
  tieBreakers: string[];
  /** Whether the order can be written down (it needs a key the engine can compare and join by). */
  canMaterialize: boolean;
  /** How the table is said in a query (`"schema"."table"`): the columns of an ORDER BY are said with it in front. */
  qualifier: string;
}

interface Active {
  spec: ViewSpec;
  sql: ViewSql;
  head: Cell[][];
  /** The head is the whole view. */
  complete: boolean;
  building: Promise<void> | undefined;
  materialized: boolean;
  rows: number;
  failed: boolean;
}

export class ViewController {
  private readonly base: DefaultReading;
  private readonly engine: ViewEngine;
  private readonly setup: ViewSetup;
  private active: Active | undefined;
  private generation = 0;

  constructor(base: DefaultReading, engine: ViewEngine, setup: ViewSetup) {
    this.base = base;
    this.engine = engine;
    this.setup = setup;
  }

  /** The view that is on, or undefined for the table as it is. */
  get spec(): ViewSpec | undefined {
    return this.active?.spec;
  }

  /** The SQL of the view that is on: of the table as it is (in the order of its key) when none is. */
  currentSql(): ViewSql {
    return this.active?.sql ?? { spec: { sort: [], filter: '' }, where: '', orderBy: orderBySql(this.setup.dialect, [], this.setup.tieBreakers, this.setup.qualifier) };
  }

  positioning(): Positioning {
    const a = this.active;
    if (!a) return this.base.positioning();
    if (a.complete || a.materialized) return 'ready';
    return a.building ? 'building' : 'unavailable';
  }

  /**
   * Turns the view on. The view that was on stays if this one is not accepted (the error says why); once it is, its first rows
   * are in hand and the rest of the order is being written down.
   */
  async setView(spec: ViewSpec): Promise<Positioning> {
    if (isPlain(spec)) {
      await this.leave();
      return this.base.positioning();
    }
    const refusal = checkSort(this.setup.dialect, spec.sort, this.setup.columns) ?? checkFilter(spec.filter, this.setup.dialect);
    if (refusal) throw new Error(refusal);
    const sql: ViewSql = { spec, where: whereSql(spec.filter), orderBy: orderBySql(this.setup.dialect, spec.sort, this.setup.tieBreakers, this.setup.qualifier) };
    const generation = ++this.generation;
    const read = await this.engine.head(sql, HEAD_ROWS + 1);
    if (generation !== this.generation) throw new Error(tr('Another view was asked for meanwhile.'));
    await this.engine.cancelBuild();
    const active: Active = { spec, sql, head: read.slice(0, HEAD_ROWS), complete: read.length <= HEAD_ROWS, building: undefined, materialized: false, rows: 0, failed: false };
    this.active = active;
    if (!active.complete && this.setup.canMaterialize) {
      active.building = this.engine.materialize(sql).then(
        (rows) => {
          if (this.active === active) {
            active.rows = rows;
            active.materialized = true;
          }
        },
        () => {
          if (this.active === active) active.failed = true;
        },
      );
      void active.building.finally(() => {
        if (this.active === active) active.building = undefined;
      });
    }
    return this.positioning();
  }

  async window(start: number, count: number): Promise<WindowResult> {
    const a = this.active;
    if (!a) return this.base.window(start, count);
    const n = Math.min(Math.max(1, count), MAX_WINDOW);
    // A deep OFFSET would hog the connection for seconds; the order is only moments away.
    if (!a.complete && !a.materialized && a.building && start >= OFFSET_LIMIT) {
      await a.building;
      if (this.active !== a) throw new Error(tr('The view changed while the rows were being read.'));
    }
    const t = performance.now();
    let rows: Cell[][];
    let strategy: WindowResult['strategy'];
    if (a.complete || start + n <= a.head.length) {
      rows = a.head.slice(start, start + n);
      strategy = 'head';
    } else if (a.materialized) {
      rows = await this.engine.materializedWindow(start, n);
      strategy = 'view';
    } else {
      rows = await this.engine.offsetWindow(a.sql, start, n);
      strategy = 'offset';
    }
    return { rows, strategy, positioning: this.positioning(), queryMs: performance.now() - t };
  }

  async count(limit?: number): Promise<{ count: number; exact: boolean }> {
    const a = this.active;
    if (!a) return this.base.count(limit);
    if (a.complete) return { count: a.head.length, exact: true };
    // a sort does not change how many rows there are
    if (a.spec.filter.trim() === '') return this.base.count(limit);
    if (a.materialized) return limit === undefined || a.rows <= limit ? { count: a.rows, exact: true } : { count: limit, exact: false };
    return this.engine.countRows(a.sql, limit);
  }

  async close(): Promise<void> {
    this.generation++;
    const building = this.active?.building;
    this.active = undefined;
    // an order that is still being written down would go on for nobody
    if (building) await this.engine.cancelBuild().catch(() => {});
    await this.engine.close();
  }

  private async leave(): Promise<void> {
    if (!this.active) return;
    this.generation++;
    this.active = undefined;
    await this.engine.cancelBuild();
  }
}
