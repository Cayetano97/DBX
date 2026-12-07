// The catalog as IntelliSense sees it: the metadata cache of the tree, and nothing at all (instead of an error) when the
// connection is not up or a query fails: completing must never get in the way of typing.
import type { MetadataStore } from '../core/metadataStore.ts';
import type { FunctionInfo } from '../worker/protocol.ts';
import type { CatalogView } from './resolve.ts';

const callable = new WeakMap<readonly FunctionInfo[], readonly FunctionInfo[]>();

/** The functions a query can call: the ones triggers call are in the list for the tree, and left out here. Made once per load of the list. */
function withoutTriggers(list: readonly FunctionInfo[]): readonly FunctionInfo[] {
  let out = callable.get(list);
  if (!out) {
    out = list.some((f) => f.trigger) ? list.filter((f) => !f.trigger) : list;
    callable.set(list, out);
  }
  return out;
}

export function catalogView(metadata: MetadataStore, conn: string, ready: boolean, onError: (what: string, err: unknown) => void = () => {}): CatalogView {
  const ask = async <T>(what: string, fallback: T, fn: () => Promise<T>): Promise<T> => {
    if (!ready) return fallback;
    try {
      return await fn();
    } catch (err) {
      onError(what, err);
      return fallback;
    }
  };
  return {
    ready,
    context: () => ask('context', undefined, () => metadata.context(conn)),
    schemas: () => ask('schemas', [], async () => (await metadata.schemas(conn)).map((s) => s.name)),
    objects: (schema) => ask(`objects of ${schema}`, [], () => metadata.objects(conn, schema)),
    columns: (schema, object) => ask(`columns of ${schema}.${object}`, [], () => metadata.columns(conn, schema, object)),
    functions: (schema) => ask(`functions of ${schema}`, [], async () => withoutTriggers(await metadata.functions(conn, schema))),
    foreignKeys: (schema, object) => ask(`keys of ${schema}.${object}`, [], () => metadata.foreignKeys(conn, schema, object)),
  };
}
