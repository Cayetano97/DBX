import { tr } from '../shared/translate.ts';
// What a console statement does, in the terms that decide whether it may run on a connection: it only reads, it changes data, it can lose data or change
// how the server works, or it is not something the console runs. Pure.
import type { Json, Statement } from './shell.ts';

export type Kind = 'read' | 'write' | 'dangerous' | 'unsupported';

export interface Classified {
  kind: Kind;
  /** The method, as the person typed it (db.users.deleteMany → deleteMany). */
  name: string;
  reason?: string;
}

export const READ_METHODS = ['find', 'findOne', 'countDocuments', 'estimatedDocumentCount', 'count', 'distinct', 'aggregate', 'getIndexes', 'stats', 'explain'];
export const WRITE_METHODS = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'createIndex'];
export const DANGEROUS_METHODS = ['drop', 'dropIndex', 'renameCollection'];
export const CHAIN_METHODS = ['sort', 'limit', 'skip', 'projection', 'project', 'hint', 'maxTimeMS', 'batchSize', 'toArray', 'pretty', 'explain', 'count', 'collation', 'allowDiskUse', 'comment'];
export const DB_METHODS = ['runCommand', 'getCollectionNames', 'dropDatabase', 'stats', 'createCollection', 'getName', 'version', 'serverStatus', 'listCollections', 'hello'];

/** The commands of `db.runCommand` that read and change nothing. */
const READ_COMMANDS = new Set(['ping', 'hello', 'ismaster', 'buildinfo', 'serverstatus', 'dbstats', 'collstats', 'listcollections', 'listindexes', 'listdatabases', 'count', 'distinct', 'find', 'aggregate', 'explain', 'connectionstatus', 'hostinfo', 'getparameter', 'top', 'currentop', 'validate', 'whatsmyuri', 'getcmdlineopts', 'dbhash', 'usersinfo', 'rolesinfo', 'getlog']);
const WRITE_COMMANDS = new Set(['insert', 'update', 'delete', 'createindexes', 'create', 'findandmodify', 'collmod']);

const isObject = (v: Json | undefined): v is { [key: string]: Json } => typeof v === 'object' && v !== null && !Array.isArray(v);

/** True when the value has the key `$out` or `$merge` anywhere inside: a pipeline that writes. */
export function writesInPipeline(value: Json | undefined): boolean {
  if (Array.isArray(value)) return value.some(writesInPipeline);
  if (isObject(value)) return Object.entries(value).some(([k, v]) => k === '$out' || k === '$merge' || writesInPipeline(v));
  return false;
}

const emptyFilter = (v: Json | undefined): boolean => v === undefined || (isObject(v) && Object.keys(v).length === 0);

export function classify(s: Statement): Classified {
  if (s.kind === 'use' || s.kind === 'show') return { kind: 'read', name: s.kind };
  if (s.kind === 'db') {
    const name = s.method;
    if (!DB_METHODS.includes(name)) return { kind: 'unsupported', name, reason: tr('db.{0}() is not supported in the console. Supported: {1}.', name, DB_METHODS.map((m) => `db.${m}()`).join(', ')) };
    if (name === 'dropDatabase') return { kind: 'dangerous', name };
    if (name === 'createCollection') return { kind: 'write', name };
    if (name === 'runCommand') {
      const command = s.args[0];
      const first = isObject(command) ? Object.keys(command)[0]?.toLowerCase() : typeof command === 'string' ? command.toLowerCase() : undefined;
      if (!first) return { kind: 'unsupported', name, reason: tr('runCommand takes a command: db.runCommand({ ping: 1 })') };
      if (READ_COMMANDS.has(first)) return { kind: first === 'aggregate' && writesInPipeline(command) ? 'write' : 'read', name: `runCommand ${first}` };
      if (WRITE_COMMANDS.has(first)) return { kind: 'write', name: `runCommand ${first}` };
      return { kind: 'dangerous', name: `runCommand ${first}` };
    }
    return { kind: 'read', name };
  }
  const name = s.method;
  for (const c of s.chain) if (!CHAIN_METHODS.includes(c.name)) return { kind: 'unsupported', name, reason: tr('.{0}() is not supported. Supported after a query: {1}.', c.name, CHAIN_METHODS.join(', ')) };
  if (READ_METHODS.includes(name)) return { kind: name === 'aggregate' && writesInPipeline(s.args[0]) ? 'write' : 'read', name };
  if (DANGEROUS_METHODS.includes(name)) return { kind: 'dangerous', name };
  if (WRITE_METHODS.includes(name)) {
    // changing or deleting everything in a collection with one call is what a missing filter does
    if ((name === 'deleteMany' || name === 'updateMany' || name === 'findOneAndDelete') && emptyFilter(s.args[0])) return { kind: 'dangerous', name };
    return { kind: 'write', name };
  }
  return { kind: 'unsupported', name, reason: tr('{0}() is not supported in the console. Supported: {1}.', name, [...READ_METHODS, ...WRITE_METHODS, ...DANGEROUS_METHODS].join(', ')) };
}

/** Why a read only connection refuses this statement, or undefined when it may run. */
export function readOnlyProblem(c: Classified): string | undefined {
  return c.kind === 'read' ? undefined : tr('This connection is read only: {0} was not run.', c.name);
}
