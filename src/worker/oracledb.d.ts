// The part of node-oracledb (thin mode) the Oracle engine uses: the package ships no type declarations.
declare module 'oracledb' {
  export interface DbType {
    readonly num: number;
    readonly name: string;
  }

  export interface Metadata {
    name: string;
    dbType: DbType;
    dbTypeName: string;
    byteSize?: number;
    precision?: number;
    scale?: number;
    nullable?: boolean;
  }

  export interface FetchTypeHandler {
    (metadata: Metadata): { type: DbType } | undefined;
  }

  export interface ExecuteOptions {
    outFormat?: number;
    resultSet?: boolean;
    fetchArraySize?: number;
    prefetchRows?: number;
    maxRows?: number;
    autoCommit?: boolean;
    fetchTypeHandler?: FetchTypeHandler;
  }

  export interface ResultSet {
    metaData: Metadata[];
    getRows(count: number): Promise<unknown[][]>;
    close(): Promise<void>;
  }

  export interface OracleError extends Error {
    code?: string;
    errorNum?: number;
    offset?: number;
    isRecoverable?: boolean;
  }

  export interface Result {
    rows?: unknown[][];
    metaData?: Metadata[];
    rowsAffected?: number;
    resultSet?: ResultSet;
    implicitResults?: ResultSet[];
    outBinds?: Record<string, unknown> | unknown[];
    warning?: OracleError;
  }

  export interface BindOut {
    dir: number;
    type?: DbType | number;
    maxSize?: number;
    maxArraySize?: number;
    val?: unknown;
  }

  export interface Connection {
    execute(sql: string, binds?: unknown[] | Record<string, unknown>, options?: ExecuteOptions): Promise<Result>;
    commit(): Promise<void>;
    rollback(): Promise<void>;
    break(): Promise<void>;
    close(): Promise<void>;
    callTimeout: number;
    readonly oracleServerVersion: number;
    readonly oracleServerVersionString: string;
  }

  export interface ConnectionAttributes {
    user: string;
    password: string;
    connectString: string;
    connectTimeout?: number;
    sslServerDNMatch?: boolean;
  }

  interface Oracledb {
    getConnection(attributes: ConnectionAttributes): Promise<Connection>;
    readonly thin: boolean;
    readonly OUT_FORMAT_ARRAY: number;
    readonly BIND_IN: number;
    readonly BIND_OUT: number;
    readonly BIND_INOUT: number;
    readonly DB_TYPE_VARCHAR: DbType;
    readonly DB_TYPE_NUMBER: DbType;
    readonly DB_TYPE_RAW: DbType;
    readonly DB_TYPE_LONG: DbType;
    readonly DB_TYPE_LONG_RAW: DbType;
    readonly DB_TYPE_CLOB: DbType;
    readonly DB_TYPE_NCLOB: DbType;
    readonly DB_TYPE_BLOB: DbType;
    readonly DB_TYPE_JSON: DbType;
    readonly DB_TYPE_XMLTYPE: DbType;
    readonly DB_TYPE_BINARY_FLOAT: DbType;
    readonly DB_TYPE_BINARY_DOUBLE: DbType;
    readonly DB_TYPE_DATE: DbType;
    readonly DB_TYPE_TIMESTAMP: DbType;
    readonly DB_TYPE_TIMESTAMP_TZ: DbType;
    readonly DB_TYPE_TIMESTAMP_LTZ: DbType;
    readonly DB_TYPE_INTERVAL_DS: DbType;
    readonly DB_TYPE_INTERVAL_YM: DbType;
    readonly DB_TYPE_BOOLEAN: DbType;
    readonly DB_TYPE_VECTOR: DbType;
  }

  const oracledb: Oracledb;
  export default oracledb;
}
