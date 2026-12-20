import { tr } from '../shared/translate.ts';
// A connection to a MongoDB server and what DBX does with it: list databases and collections, read documents a page at a time, change them, manage
// indexes, run what the console is given. Built on the official driver, which is pure JavaScript. Documents leave here as Extended JSON (canonical, so a
// number keeps its type) and come back the same way. This file is loaded when the first MongoDB connection opens (a bundle of its own); nothing in it needs
// VS Code.
import { checkServerIdentity } from 'node:tls';
import { BSON, MongoClient, type Collection, type Db, type Document, type MongoClientOptions } from 'mongodb';
import { classifyError } from './errors.ts';
import { CHAIN_METHODS } from './safety.ts';
import type { ChainCall, Json, Statement } from './shell.ts';

const { EJSON } = BSON;

export interface MongoConnectOptions {
  /** `a:27017,b:27017`, or the name of the SRV record. */
  hosts: string;
  srv: boolean;
  user: string;
  password: string;
  authSource?: string;
  replicaSet?: string;
  /** Talk to this one server and do not look for the others (what a tunnel needs). */
  direct?: boolean;
  tls?: { ca?: string; cert?: string; key?: string; rejectUnauthorized: boolean; servername?: string };
  connectTimeoutMs: number;
  commandTimeoutMs?: number;
}

export interface DatabaseInfo {
  name: string;
  sizeOnDisk: number;
  empty: boolean;
}

export interface CollectionInfo {
  name: string;
  type: 'collection' | 'view' | 'timeseries';
  /** Estimated documents (from the collection's metadata), when it was asked. */
  count?: number;
}

export interface IndexInfo {
  name: string;
  key: Json;
  unique: boolean;
  sparse: boolean;
  /** Seconds, for a TTL index. */
  ttl?: number;
  partial: boolean;
  /** The rest of its definition, as the server reports it. */
  raw: Json;
}

export interface FindRequest {
  filter?: Json;
  sort?: Json;
  projection?: Json;
  skip?: number;
  limit?: number;
  maxTimeMS?: number;
}

export interface ServerInfo {
  version: string;
  /** standalone, replica set, sharded cluster */
  topology: string;
}

/** What a console statement gave back. */
export type RunResult = { kind: 'docs'; docs: Json[]; more: boolean } | { kind: 'value'; value: Json } | { kind: 'names'; names: string[] };

/** BSON from Extended JSON: what the person wrote becomes what the server stores. */
export function toBson(value: Json): unknown {
  return EJSON.deserialize({ v: value } as Document, { relaxed: false }).v;
}

/** Extended JSON from BSON, canonical: an Int32 stays an Int32, a Long a Long. */
export function fromBson(value: unknown): Json {
  return EJSON.serialize({ v: value } as Document, { relaxed: false }).v as Json;
}

/** Values come back as they are stored (an Int32, a Long, a Double stay what they are), so the type of a number is not lost by showing it. */
const RAW = { promoteValues: false, promoteLongs: false } as const;

const asDoc = (value: Json | undefined, what: string): Document => {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(tr('The {0} must be an object like { field: value }', what));
  return toBson(value) as Document;
};

const num = (value: Json | undefined, what: string): number => {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const inner = (value.$numberInt ?? value.$numberLong ?? value.$numberDouble) as Json | undefined;
    if (typeof inner === 'string') return Number(inner);
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(tr('{0} must be a number, zero or more', what));
  return value;
};

export class MongoSession {
  readonly info: ServerInfo;
  private readonly client: MongoClient;
  private readonly timeout: number;
  private closed = false;

  private constructor(client: MongoClient, info: ServerInfo, timeout: number) {
    this.client = client;
    this.info = info;
    this.timeout = timeout;
    client.on('close', () => {
      this.closed = true;
    });
  }

  static async connect(o: MongoConnectOptions): Promise<MongoSession> {
    const options: MongoClientOptions = {
      appName: 'DBX',
      connectTimeoutMS: o.connectTimeoutMs,
      serverSelectionTimeoutMS: o.connectTimeoutMs,
      socketTimeoutMS: 0,
      maxPoolSize: 4,
      ...(o.user ? { auth: { username: o.user, password: o.password } } : {}),
      ...(o.authSource ? { authSource: o.authSource } : {}),
      ...(o.replicaSet ? { replicaSet: o.replicaSet } : {}),
      ...(o.direct ? { directConnection: true } : {}),
      ...(o.tls
        ? {
            tls: true,
            ...(o.tls.ca ? { ca: o.tls.ca } : {}),
            ...(o.tls.cert ? { cert: o.tls.cert } : {}),
            ...(o.tls.key ? { key: o.tls.key } : {}),
            ...(o.tls.rejectUnauthorized ? {} : { tlsAllowInvalidCertificates: true, tlsAllowInvalidHostnames: true }),
            // through a tunnel the address is local but the certificate is the server's: it is checked against the name that was typed
            ...(o.tls.servername && o.tls.rejectUnauthorized ? { checkServerIdentity: (_host: string, cert: Parameters<typeof checkServerIdentity>[1]) => checkServerIdentity(o.tls?.servername ?? _host, cert) } : {}),
          }
        : {}),
    };
    const client = new MongoClient(`mongodb${o.srv ? '+srv' : ''}://${o.hosts}/`, options);
    // an error the driver emits while nobody is waiting must not take the extension host down
    client.on('error', () => undefined);
    try {
      await client.connect();
      const admin = client.db('admin');
      const [build, hello] = await Promise.all([admin.command({ buildInfo: 1 }), admin.command({ hello: 1 })]);
      const topology = hello.msg === 'isdbgrid' ? tr('sharded cluster') : hello.setName ? tr('replica set {0}', hello.setName) : tr('standalone');
      return new MongoSession(client, { version: String(build.version ?? 'unknown'), topology }, o.commandTimeoutMs ?? 60_000);
    } catch (err) {
      await client.close().catch(() => undefined);
      throw classifyError(err, o.hosts, o.connectTimeoutMs);
    }
  }

  get alive(): boolean {
    return !this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.client.close().catch(() => undefined);
  }

  private db(name: string): Db {
    if (this.closed) throw new Error(tr('Not connected.'));
    return this.client.db(name);
  }

  private coll(db: string, name: string): Collection {
    return this.db(db).collection(name);
  }

  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      throw classifyError(err, '', 0);
    }
  }

  // ---- what is there ----

  async listDatabases(): Promise<DatabaseInfo[]> {
    return this.guard(async () => {
      const r = await this.db('admin').command({ listDatabases: 1, nameOnly: false, authorizedDatabases: true }, { timeoutMS: this.timeout } as never);
      return (r.databases as Document[]).map((d) => ({ name: String(d.name), sizeOnDisk: Number(d.sizeOnDisk ?? 0), empty: Boolean(d.empty) })).sort((a, b) => a.name.localeCompare(b.name));
    });
  }

  /** The collections of a database. With `counts`, each also says about how many documents it has (asked in parallel; skipped when there are very many). */
  async listCollections(db: string, counts = true): Promise<CollectionInfo[]> {
    return this.guard(async () => {
      const found = await this.db(db).listCollections({}, { nameOnly: false }).toArray();
      const list = found
        .filter((c) => !c.name.startsWith('system.'))
        .map((c): CollectionInfo => ({ name: c.name, type: c.type === 'view' ? 'view' : c.type === 'timeseries' ? 'timeseries' : 'collection' }))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (counts && list.length <= 300) {
        for (let i = 0; i < list.length; i += 16) {
          await Promise.all(
            list.slice(i, i + 16).map(async (c) => {
              if (c.type === 'view') return;
              try {
                c.count = await this.coll(db, c.name).estimatedDocumentCount({ maxTimeMS: 5000 });
              } catch {
                /* a count is a convenience: no count is no reason to fail */
              }
            }),
          );
        }
      }
      return list;
    });
  }

  async indexes(db: string, coll: string): Promise<IndexInfo[]> {
    return this.guard(async () => {
      const list = await this.coll(db, coll).listIndexes().toArray();
      return list.map((i) => ({
        name: String(i.name),
        key: fromBson(i.key),
        unique: i.unique === true,
        sparse: i.sparse === true,
        ...(typeof i.expireAfterSeconds === 'number' ? { ttl: i.expireAfterSeconds } : {}),
        partial: i.partialFilterExpression !== undefined,
        raw: fromBson(Object.fromEntries(Object.entries(i).filter(([k]) => !['v', 'name', 'key', 'ns'].includes(k)))),
      }));
    });
  }

  // ---- documents ----

  async find(db: string, coll: string, r: FindRequest): Promise<{ docs: Json[]; more: boolean }> {
    return this.guard(async () => {
      const limit = r.limit ?? 50;
      const cursor = this.coll(db, coll).find(asDoc(r.filter, 'filter'), {
        ...(r.sort !== undefined ? { sort: asDoc(r.sort, 'sort') as never } : {}),
        ...(r.projection !== undefined ? { projection: asDoc(r.projection, 'projection') } : {}),
        skip: r.skip ?? 0,
        // one more than asked, to know whether there is a next page
        limit: limit + 1,
        maxTimeMS: r.maxTimeMS ?? 30_000,
        ...RAW,
      });
      const docs = await cursor.toArray();
      return { docs: docs.slice(0, limit).map(fromBson), more: docs.length > limit };
    });
  }

  /** How many documents match; with no filter it is the (fast) estimate. */
  async count(db: string, coll: string, filter: Json | undefined, maxTimeMS = 10_000): Promise<{ count: number; estimated: boolean }> {
    return this.guard(async () => {
      const f = asDoc(filter, 'filter');
      if (Object.keys(f).length === 0) return { count: await this.coll(db, coll).estimatedDocumentCount({ maxTimeMS }), estimated: true };
      return { count: await this.coll(db, coll).countDocuments(f, { maxTimeMS }), estimated: false };
    });
  }

  async insert(db: string, coll: string, doc: Json): Promise<Json> {
    return this.guard(async () => fromBson((await this.coll(db, coll).insertOne(asDoc(doc, 'document'))).insertedId));
  }

  /** Changes the fields of the document with this `_id`. Returns whether a document was found. */
  async update(db: string, coll: string, id: Json, set: { [key: string]: Json }, unset: string[]): Promise<boolean> {
    return this.guard(async () => {
      const update: Document = {};
      if (Object.keys(set).length > 0) update.$set = asDoc(set, 'change');
      if (unset.length > 0) update.$unset = Object.fromEntries(unset.map((k) => [k, '']));
      if (Object.keys(update).length === 0) return true;
      const r = await this.coll(db, coll).updateOne({ _id: toBson(id) as never }, update);
      return r.matchedCount > 0;
    });
  }

  async remove(db: string, coll: string, id: Json): Promise<boolean> {
    return this.guard(async () => (await this.coll(db, coll).deleteOne({ _id: toBson(id) as never })).deletedCount > 0);
  }

  async createIndex(db: string, coll: string, keys: Json, options?: Json): Promise<string> {
    return this.guard(() => this.coll(db, coll).createIndex(asDoc(keys, 'keys') as never, asDoc(options, 'options')));
  }

  async dropIndex(db: string, coll: string, name: string): Promise<void> {
    await this.guard(() => this.coll(db, coll).dropIndex(name));
  }

  async dropCollection(db: string, coll: string): Promise<void> {
    await this.guard(() => this.db(db).dropCollection(coll));
  }

  async dropDatabase(db: string): Promise<void> {
    await this.guard(() => this.db(db).dropDatabase());
  }

  async createCollection(db: string, name: string): Promise<void> {
    await this.guard(() => this.db(db).createCollection(name));
  }

  async renameCollection(db: string, from: string, to: string): Promise<void> {
    await this.guard(() => this.coll(db, from).rename(to));
  }

  /** Statistics of a collection or of a database, for the information page. */
  async stats(db: string, coll?: string): Promise<Json> {
    return this.guard(async () => fromBson(await this.db(db).command(coll ? { collStats: coll } : { dbStats: 1 }, RAW)));
  }

  // ---- the console ----

  /** Runs a statement of the console. The caller has parsed it, classified it and asked what had to be asked. */
  async run(dbName: string, s: Statement, o: { maxDocs: number; maxTimeMS?: number; isCancelled?: () => boolean }): Promise<RunResult> {
    return this.guard(async () => {
      const maxTimeMS = o.maxTimeMS ?? this.timeout;
      if (s.kind === 'db') return this.runDb(dbName, s.method, s.args, maxTimeMS);
      if (s.kind !== 'collection') throw new Error(tr('Nothing to run.'));
      return this.runCollection(dbName, s.collection, s.method, s.args, s.chain, o.maxDocs, maxTimeMS);
    });
  }

  private async runDb(dbName: string, method: string, args: Json[], maxTimeMS: number): Promise<RunResult> {
    const db = this.db(dbName);
    switch (method) {
      case 'runCommand': return { kind: 'value', value: fromBson(await db.command(asDoc(typeof args[0] === 'string' ? { [args[0]]: 1 } : args[0], 'command'), { maxTimeMS, ...RAW } as never)) };
      case 'getCollectionNames': return { kind: 'names', names: (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort() };
      case 'listCollections': return { kind: 'docs', docs: (await db.listCollections(asDoc(args[0], 'filter'), RAW).toArray()).map(fromBson), more: false };
      case 'dropDatabase': await db.dropDatabase(); return { kind: 'value', value: { ok: 1, dropped: dbName } };
      case 'stats': return { kind: 'value', value: fromBson(await db.command({ dbStats: 1 }, RAW)) };
      case 'serverStatus': return { kind: 'value', value: fromBson(await this.db('admin').command({ serverStatus: 1 }, RAW)) };
      case 'hello': return { kind: 'value', value: fromBson(await this.db('admin').command({ hello: 1 }, RAW)) };
      case 'version': return { kind: 'value', value: this.info.version };
      case 'getName': return { kind: 'value', value: dbName };
      case 'createCollection': {
        if (typeof args[0] !== 'string') throw new Error(tr('createCollection takes the name: db.createCollection("name")'));
        await db.createCollection(args[0], args[1] === undefined ? undefined : (asDoc(args[1], 'options') as never));
        return { kind: 'value', value: { ok: 1 } };
      }
      default: throw new Error(tr('db.{0}() is not supported in the console.', method));
    }
  }

  private async runCollection(dbName: string, name: string, method: string, args: Json[], chain: ChainCall[], maxDocs: number, maxTimeMS: number): Promise<RunResult> {
    const c = this.coll(dbName, name);
    for (const ch of chain) if (!CHAIN_METHODS.includes(ch.name)) throw new Error(tr('.{0}() is not supported.', ch.name));
    const chained = (n: string): ChainCall | undefined => chain.find((x) => x.name === n);
    const filter = (i = 0): Document => asDoc(args[i], 'filter');
    switch (method) {
      case 'find': {
        const sort = chained('sort');
        const skip = chained('skip');
        const limit = chained('limit');
        const proj = chained('projection') ?? chained('project');
        const hint = chained('hint');
        const wanted = limit ? num(limit.args[0], 'limit') : undefined;
        const cap = wanted !== undefined && wanted > 0 ? Math.min(wanted, maxDocs) : maxDocs;
        const cursor = c.find(filter(), {
          ...(args[1] !== undefined || proj ? { projection: asDoc(proj?.args[0] ?? args[1], 'projection') } : {}),
          ...(sort ? { sort: asDoc(sort.args[0], 'sort') as never } : {}),
          ...(skip ? { skip: num(skip.args[0], 'skip') } : {}),
          ...(hint ? { hint: toBson(hint.args[0]) as never } : {}),
          limit: cap + 1,
          maxTimeMS: chained('maxTimeMS') ? num(chained('maxTimeMS')?.args[0], 'maxTimeMS') : maxTimeMS,
          ...RAW,
        });
        if (chained('count')) return { kind: 'value', value: await c.countDocuments(filter(), { maxTimeMS }) };
        const explain = chained('explain');
        if (explain) return { kind: 'value', value: fromBson(await cursor.explain((explain.args[0] as string | undefined) ?? 'queryPlanner')) };
        const docs = await cursor.toArray();
        // a `.limit(n)` the person wrote is a limit, not a sign that there is more
        return { kind: 'docs', docs: docs.slice(0, cap).map(fromBson), more: docs.length > cap && (wanted === undefined || wanted > cap) };
      }
      case 'findOne': {
        const doc = await c.findOne(filter(), { ...(args[1] !== undefined ? { projection: asDoc(args[1], 'projection') } : {}), maxTimeMS, ...RAW });
        return { kind: 'value', value: doc ? fromBson(doc) : null };
      }
      case 'aggregate': {
        const pipeline = args[0];
        if (!Array.isArray(pipeline)) throw new Error(tr('aggregate takes a list of stages: db.coll.aggregate([{ $match: {} }])'));
        const options = args[1] === undefined ? {} : asDoc(args[1], 'options');
        const explain = chained('explain');
        const cursor = c.aggregate(toBson(pipeline) as Document[], { ...options, maxTimeMS, ...RAW, ...(chained('allowDiskUse') ? { allowDiskUse: true } : {}) });
        if (explain) return { kind: 'value', value: fromBson(await cursor.explain((explain.args[0] as string | undefined) ?? 'queryPlanner')) };
        const docs: Json[] = [];
        let more = false;
        for await (const d of cursor) {
          if (docs.length >= maxDocs) {
            more = true;
            break;
          }
          docs.push(fromBson(d));
        }
        await cursor.close();
        return { kind: 'docs', docs, more };
      }
      case 'countDocuments':
      case 'count': return { kind: 'value', value: await c.countDocuments(filter(), { maxTimeMS }) };
      case 'estimatedDocumentCount': return { kind: 'value', value: await c.estimatedDocumentCount({ maxTimeMS }) };
      case 'distinct': {
        if (typeof args[0] !== 'string') throw new Error(tr('distinct takes the field name: db.coll.distinct("field")'));
        const values = await c.distinct(args[0], filter(1), { maxTimeMS });
        return { kind: 'docs', docs: values.slice(0, maxDocs).map(fromBson), more: values.length > maxDocs };
      }
      case 'getIndexes': return { kind: 'docs', docs: (await c.listIndexes(RAW).toArray()).map(fromBson), more: false };
      case 'stats': return { kind: 'value', value: fromBson(await this.db(dbName).command({ collStats: name }, RAW)) };
      case 'insertOne': {
        const r = await c.insertOne(asDoc(args[0], 'document'));
        return { kind: 'value', value: { acknowledged: r.acknowledged, insertedId: fromBson(r.insertedId) } };
      }
      case 'insertMany': {
        if (!Array.isArray(args[0])) throw new Error(tr('insertMany takes a list of documents: db.coll.insertMany([{ … }, { … }])'));
        const r = await c.insertMany(args[0].map((d) => asDoc(d, 'document')));
        return { kind: 'value', value: { acknowledged: r.acknowledged, insertedCount: r.insertedCount, insertedIds: Object.values(r.insertedIds).map(fromBson) } };
      }
      case 'updateOne':
      case 'updateMany': {
        const update = Array.isArray(args[1]) ? (toBson(args[1]) as Document[]) : asDoc(args[1], 'update');
        const r = await (method === 'updateOne' ? c.updateOne : c.updateMany).call(c, filter(), update, args[2] === undefined ? {} : asDoc(args[2], 'options'));
        return { kind: 'value', value: { acknowledged: r.acknowledged, matchedCount: r.matchedCount, modifiedCount: r.modifiedCount, upsertedId: r.upsertedId ? fromBson(r.upsertedId) : null } };
      }
      case 'replaceOne': {
        const r = await c.replaceOne(filter(), asDoc(args[1], 'replacement'), args[2] === undefined ? {} : asDoc(args[2], 'options'));
        return { kind: 'value', value: { acknowledged: r.acknowledged, matchedCount: r.matchedCount, modifiedCount: r.modifiedCount, upsertedId: r.upsertedId ? fromBson(r.upsertedId) : null } };
      }
      case 'deleteOne':
      case 'deleteMany': {
        const r = await (method === 'deleteOne' ? c.deleteOne : c.deleteMany).call(c, filter());
        return { kind: 'value', value: { acknowledged: r.acknowledged, deletedCount: r.deletedCount } };
      }
      case 'findOneAndUpdate': {
        const doc = await c.findOneAndUpdate(filter(), asDoc(args[1], 'update'), { ...(args[2] === undefined ? {} : (asDoc(args[2], 'options') as never)), includeResultMetadata: false, ...RAW });
        return { kind: 'value', value: doc ? fromBson(doc) : null };
      }
      case 'findOneAndReplace': {
        const doc = await c.findOneAndReplace(filter(), asDoc(args[1], 'replacement'), { ...(args[2] === undefined ? {} : (asDoc(args[2], 'options') as never)), includeResultMetadata: false, ...RAW });
        return { kind: 'value', value: doc ? fromBson(doc) : null };
      }
      case 'findOneAndDelete': {
        const doc = await c.findOneAndDelete(filter(), { ...(args[1] === undefined ? {} : (asDoc(args[1], 'options') as never)), includeResultMetadata: false, ...RAW });
        return { kind: 'value', value: doc ? fromBson(doc) : null };
      }
      case 'createIndex': return { kind: 'value', value: await c.createIndex(asDoc(args[0], 'keys') as never, args[1] === undefined ? {} : asDoc(args[1], 'options')) };
      case 'drop': return { kind: 'value', value: await c.drop() };
      case 'dropIndex': {
        const target = args[0];
        await c.dropIndex(typeof target === 'string' ? target : (asDoc(target, 'index') as never));
        return { kind: 'value', value: { ok: 1 } };
      }
      case 'renameCollection': {
        if (typeof args[0] !== 'string') throw new Error(tr('renameCollection takes the new name: db.coll.renameCollection("new")'));
        await c.rename(args[0]);
        return { kind: 'value', value: { ok: 1 } };
      }
      default: throw new Error(tr('{0}() is not supported in the console.', method));
    }
  }
}
