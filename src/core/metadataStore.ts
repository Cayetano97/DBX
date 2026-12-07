import type { CatalogContext, ColumnInfo, ForeignKeyInfo, FunctionInfo, ObjectInfo, SchemaInfo, TriggerInfo } from '../worker/protocol.ts';

export interface CatalogLoader {
  schemas(conn: string): Promise<SchemaInfo[]>;
  objects(conn: string, schema: string): Promise<ObjectInfo[]>;
  columns(conn: string, schema: string, object: string): Promise<ColumnInfo[]>;
  context(conn: string): Promise<CatalogContext>;
  functions(conn: string, schema: string): Promise<FunctionInfo[]>;
  triggers(conn: string, schema: string): Promise<TriggerInfo[]>;
  foreignKeys(conn: string, schema: string, object: string): Promise<ForeignKeyInfo[]>;
}

export interface CacheRef {
  conn: string;
  schema?: string;
  object?: string;
}

export interface MetadataStoreOptions {
  /** How long an entry is fresh. After that it is served as-is and refreshed in the background; 0 disables the cache. */
  ttlMs: number;
  now?: () => number;
  /** Called when a background refresh found different data than what was served. */
  onRefreshed?: (ref: CacheRef) => void;
}

interface Entry {
  value: unknown;
  loadedAt: number;
}

const SEP = '\u0001';

/** Entries kept at most; what is over it is the oldest of the per-table ones. */
const MAX_ENTRIES = 4000;

// Stale-while-revalidate cache of catalog lookups: the tree answers instantly from memory and converges in the background.
export class MetadataStore {
  private readonly loader: CatalogLoader;
  private readonly options: MetadataStoreOptions;
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(loader: CatalogLoader, options: MetadataStoreOptions) {
    this.loader = loader;
    this.options = options;
  }

  setTtl(ttlMs: number): void {
    this.options.ttlMs = ttlMs;
  }

  schemas(conn: string): Promise<SchemaInfo[]> {
    return this.get([conn, 'schemas'], { conn }, () => this.loader.schemas(conn)) as Promise<SchemaInfo[]>;
  }

  objects(conn: string, schema: string): Promise<ObjectInfo[]> {
    return this.get([conn, 'objects', schema], { conn, schema }, () => this.loader.objects(conn, schema)) as Promise<ObjectInfo[]>;
  }

  columns(conn: string, schema: string, object: string): Promise<ColumnInfo[]> {
    return this.get([conn, 'columns', schema, object], { conn, schema, object }, () => this.loader.columns(conn, schema, object)) as Promise<ColumnInfo[]>;
  }

  // What only IntelliSense reads: a change in these does not redraw the tree.
  context(conn: string): Promise<CatalogContext> {
    return this.get([conn, 'context'], { conn }, () => this.loader.context(conn), false) as Promise<CatalogContext>;
  }

  functions(conn: string, schema: string): Promise<FunctionInfo[]> {
    return this.get([conn, 'functions', schema], { conn, schema }, () => this.loader.functions(conn, schema), false) as Promise<FunctionInfo[]>;
  }

  /** The same list as `functions`, for the tree: when it reloads and has changed, the tree is redrawn. */
  routines(conn: string, schema: string): Promise<FunctionInfo[]> {
    return this.get([conn, 'functions', schema], { conn, schema }, () => this.loader.functions(conn, schema)) as Promise<FunctionInfo[]>;
  }

  triggers(conn: string, schema: string): Promise<TriggerInfo[]> {
    return this.get([conn, 'triggers', schema], { conn, schema }, () => this.loader.triggers(conn, schema)) as Promise<TriggerInfo[]>;
  }

  foreignKeys(conn: string, schema: string, object: string): Promise<ForeignKeyInfo[]> {
    return this.get([conn, 'fks', schema, object], { conn, schema, object }, () => this.loader.foreignKeys(conn, schema, object), false) as Promise<ForeignKeyInfo[]>;
  }

  /** Forget what is cached under a connection, a schema or a single object. */
  invalidate(conn: string, schema?: string, object?: string): void {
    for (const key of [...this.entries.keys()]) {
      const [c, kind, s, o] = key.split(SEP);
      if (c !== conn) continue;
      if (schema === undefined) this.entries.delete(key);
      else if (s === schema && (object === undefined || ((kind === 'columns' || kind === 'fks') && o === object))) this.entries.delete(key);
    }
  }

  private get(parts: string[], ref: CacheRef, load: () => Promise<unknown>, notify = true): Promise<unknown> {
    const key = parts.join(SEP);
    const entry = this.entries.get(key);
    const now = this.now();
    if (entry && now - entry.loadedAt < this.options.ttlMs) return Promise.resolve(entry.value);
    if (entry && this.options.ttlMs > 0) {
      // `load` hands back the very array that is cached when what came is the same, so a change is a different object.
      void this.load(key, load).then((next) => {
        if (notify && next !== entry.value) this.options.onRefreshed?.(ref);
      }, () => {});
      return Promise.resolve(entry.value);
    }
    return this.load(key, load);
  }

  private load(key: string, load: () => Promise<unknown>): Promise<unknown> {
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const promise = load()
      .then((value) => {
        const old = this.entries.get(key);
        // Nothing changed: what is cached stays (the same object), because what was worked out from it (sorted lists, the
        // completion items) is keyed on that object and would all be made again, with thousands of tables, every refresh.
        if (old && JSON.stringify(old.value) === JSON.stringify(value)) {
          old.loadedAt = this.now();
          return old.value;
        }
        this.entries.set(key, { value, loadedAt: this.now() });
        this.trim();
        return value;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  /** The columns and keys of tables nobody has looked at for a long time are dropped: they were read one table at a time and nothing else ever removes them. */
  private trim(): void {
    if (this.entries.size <= MAX_ENTRIES) return;
    for (const key of [...this.entries.keys()]) {
      const kind = key.split(SEP)[1];
      if (kind === 'columns' || kind === 'fks') this.entries.delete(key);
      if (this.entries.size <= MAX_ENTRIES * 0.75) return;
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}
