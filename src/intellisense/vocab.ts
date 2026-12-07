// What IntelliSense knows without asking the database: words the engines reserve, the built-in functions with their
// signatures, the data types. The tables are plain text, parsed the first time they are needed (activation pays nothing).
import { RESERVED } from '../sql/names.ts';
import type { Dialect } from '../sql/tokenize.ts';
import { MYSQL_FUNCTIONS, MYSQL_TYPES, MYSQL_VALUE_WORDS, ORACLE_FUNCTIONS, ORACLE_TYPES, ORACLE_VALUE_WORDS, SQLITE_FUNCTIONS, SQLITE_TYPES, SQLITE_VALUE_WORDS } from './vocabMore.ts';

const words =(text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/));

// The words the engines reserve live with the quoting rules (src/sql/names.ts), which the code that writes SQL shares.
export { RESERVED };

/**
 * Words the formatter writes in the case asked for: the reserved ones and the structural ones that are not reserved.
 * Function and type names are left as the author wrote them (a function may be the user's own).
 */
const FORMAT_EXTRA = words(`
  ASC DESC NULLS FIRST LAST RECURSIVE MATERIALIZED OVER PARTITION ROWS RANGE GROUPS UNBOUNDED PRECEDING FOLLOWING ROW FILTER
  WITHIN CONFLICT NOTHING RETURNING VALUES IF EXISTS TEMP TEMPORARY UNLOGGED VIEW INDEX SCHEMA CASCADE RESTRICT ADD RENAME TYPE
  ILIKE LATERAL ONLY TIES NEXT ROWS ONLY OUTPUT INSERTED DELETED APPLY MATCHED SOURCE TARGET UNION INTERSECT EXCEPT TRUE FALSE
  DO NOTHING OVERRIDING SYSTEM VALUE GENERATED ALWAYS IDENTITY STORED CHECK REFERENCES COMMENT EXPLAIN ANALYZE VERBOSE
  BY INSERT UPDATE DELETE MERGE TRUNCATE DROP ALTER BEGIN COMMIT ROLLBACK START TRANSACTION SET USE EXEC EXECUTE DECLARE PRINT`);

export const FORMAT_KEYWORDS: Record<Dialect, ReadonlySet<string>> = {
  pg: new Set([...RESERVED.pg, ...FORMAT_EXTRA]),
  mssql: new Set([...RESERVED.mssql, ...FORMAT_EXTRA]),
  mysql: new Set([...RESERVED.mysql, ...FORMAT_EXTRA]),
  sqlite: new Set([...RESERVED.sqlite, ...FORMAT_EXTRA]),
  oracle: new Set([...RESERVED.oracle, ...FORMAT_EXTRA]),
};

// ---- functions --------------------------------------------------------------------------------------------------------

export type FunctionKind = 'scalar' | 'aggregate' | 'window' | 'table' | 'procedure';

export interface FunctionDoc {
  name: string;
  /** The parameters as they are written in the signature, e.g. `string, start, count`. */
  args: string;
  returns: string;
  doc: string;
  kind: FunctionKind;
}

const KINDS: Record<string, FunctionKind> = { f: 'scalar', a: 'aggregate', w: 'window', t: 'table', p: 'procedure' };

// kind|name|arguments|returns|what it does   (f scalar, a aggregate, w window, t table-valued, p procedure)
const PG_FUNCTIONS = `
a|count|*|bigint|Number of input rows; count(expression) skips NULLs
a|sum|expression|numeric|Sum of the non-null values
a|avg|expression|numeric|Average of the non-null values
a|min|expression|same as input|Smallest non-null value
a|max|expression|same as input|Largest non-null value
a|array_agg|expression|array|Collects the values into an array
a|string_agg|expression, delimiter|text|Joins the values with a delimiter
a|bool_and|expression|boolean|True when every value is true
a|bool_or|expression|boolean|True when any value is true
a|every|expression|boolean|Same as bool_and
a|json_agg|expression|json|Collects the values into a JSON array
a|jsonb_agg|expression|jsonb|Collects the values into a JSONB array
a|json_object_agg|key, value|json|Collects key/value pairs into a JSON object
a|jsonb_object_agg|key, value|jsonb|Collects key/value pairs into a JSONB object
a|bit_and|expression|same as input|Bitwise AND of the values
a|bit_or|expression|same as input|Bitwise OR of the values
a|stddev|expression|numeric|Sample standard deviation
a|variance|expression|numeric|Sample variance
a|corr|y, x|double precision|Correlation coefficient
a|percentile_cont|fraction|double precision|Continuous percentile; use WITHIN GROUP (ORDER BY ...)
a|percentile_disc|fraction|same as sort|Discrete percentile; use WITHIN GROUP (ORDER BY ...)
w|row_number||bigint|Number of the row in its partition, from 1
w|rank||bigint|Rank of the row, with gaps
w|dense_rank||bigint|Rank of the row, without gaps
w|percent_rank||double precision|Relative rank, 0 to 1
w|cume_dist||double precision|Cumulative distribution
w|ntile|buckets|integer|Splits the partition into buckets and numbers them
w|lag|value, offset, default|same as value|Value from a previous row of the partition
w|lead|value, offset, default|same as value|Value from a following row of the partition
w|first_value|value|same as value|Value of the first row of the frame
w|last_value|value|same as value|Value of the last row of the frame
w|nth_value|value, n|same as value|Value of the nth row of the frame
f|coalesce|value, ...|same as input|First argument that is not NULL
f|nullif|value1, value2|same as input|NULL when both values are equal
f|greatest|value, ...|same as input|Largest argument
f|least|value, ...|same as input|Smallest argument
f|abs|x|same as input|Absolute value
f|ceil|x|numeric|Smallest integer not less than x
f|ceiling|x|numeric|Smallest integer not less than x
f|floor|x|numeric|Largest integer not greater than x
f|round|x, scale|numeric|Rounds to scale decimal places
f|trunc|x, scale|numeric|Truncates toward zero
f|mod|y, x|same as input|Remainder of y / x
f|power|a, b|double precision|a raised to the power b
f|sqrt|x|double precision|Square root
f|cbrt|x|double precision|Cube root
f|exp|x|double precision|Exponential
f|ln|x|double precision|Natural logarithm
f|log|x|double precision|Base 10 logarithm; log(b, x) for another base
f|sign|x|same as input|-1, 0 or 1
f|random||double precision|Random value from 0 up to 1
f|pi||double precision|The constant pi
f|div|y, x|numeric|Integer quotient of y / x
f|sin|x|double precision|Sine
f|cos|x|double precision|Cosine
f|tan|x|double precision|Tangent
f|length|string|integer|Number of characters
f|char_length|string|integer|Number of characters
f|octet_length|string|integer|Number of bytes
f|lower|string|text|String in lower case
f|upper|string|text|String in upper case
f|initcap|string|text|First letter of each word in upper case
f|concat|value, ...|text|Joins the values, ignoring NULL
f|concat_ws|separator, value, ...|text|Joins the values with a separator, ignoring NULL
f|substring|string, start, count|text|Part of a string; also substring(string FROM start FOR count)
f|substr|string, start, count|text|Part of a string
f|left|string, n|text|First n characters
f|right|string, n|text|Last n characters
f|lpad|string, length, fill|text|Pads on the left to a length
f|rpad|string, length, fill|text|Pads on the right to a length
f|ltrim|string, characters|text|Removes characters from the start
f|rtrim|string, characters|text|Removes characters from the end
f|btrim|string, characters|text|Removes characters from both ends
f|trim|string|text|Removes whitespace; also trim(BOTH chars FROM string)
f|replace|string, from, to|text|Replaces every occurrence
f|translate|string, from, to|text|Replaces characters one by one
f|position|substring IN string|integer|Position of a substring, from 1
f|strpos|string, substring|integer|Position of a substring, from 1
f|split_part|string, delimiter, n|text|The nth piece of a split string
f|regexp_replace|string, pattern, replacement, flags|text|Replaces what a regular expression matches
f|regexp_match|string, pattern, flags|text[]|First match of a regular expression
f|regexp_matches|string, pattern, flags|setof text[]|Matches of a regular expression (flag g for all)
f|regexp_split_to_array|string, pattern|text[]|Splits by a regular expression into an array
t|regexp_split_to_table|string, pattern|setof text|Splits by a regular expression into rows
f|format|format, value, ...|text|Formats like sprintf (%s, %I, %L)
f|repeat|string, n|text|Repeats the string n times
f|reverse|string|text|Reverses the characters
f|starts_with|string, prefix|boolean|True when the string starts with the prefix
f|md5|string|text|MD5 hash as hexadecimal text
f|encode|data, format|text|Binary data as text (hex, base64, escape)
f|decode|string, format|bytea|Text back into binary data
f|to_hex|n|text|Number as hexadecimal text
f|ascii|string|integer|Code of the first character
f|chr|code|text|Character with that code
f|quote_ident|string|text|Quotes an identifier when needed
f|quote_literal|string|text|Quotes a string literal
f|quote_nullable|string|text|Quotes a literal; NULL stays NULL
f|now||timestamptz|Start of the current transaction
f|clock_timestamp||timestamptz|Current time, changes while the statement runs
f|statement_timestamp||timestamptz|Start of the current statement
f|age|timestamp, timestamp|interval|Difference in years, months and days
f|date_trunc|field, source|same as source|Truncates to a precision (hour, day, month, ...)
f|date_part|field, source|double precision|Extracts a field (year, month, dow, ...)
f|extract|field FROM source|numeric|Extracts a field
f|make_date|year, month, day|date|Builds a date
f|make_timestamp|year, month, day, hour, min, sec|timestamp|Builds a timestamp
f|make_interval|years, months, weeks, days, hours, mins, secs|interval|Builds an interval
f|to_char|value, format|text|Formats a number or a date as text
f|to_date|text, format|date|Parses text as a date
f|to_timestamp|text, format|timestamptz|Parses text as a timestamp
f|to_number|text, format|numeric|Parses text as a number
f|timezone|zone, timestamp|timestamp|Converts a timestamp between time zones
t|generate_series|start, stop, step|setof integer, bigint, numeric or timestamp|Rows from start to stop
f|json_build_object|key, value, ...|json|Builds a JSON object
f|jsonb_build_object|key, value, ...|jsonb|Builds a JSONB object
f|json_build_array|value, ...|json|Builds a JSON array
f|jsonb_build_array|value, ...|jsonb|Builds a JSONB array
f|to_json|value|json|Value as JSON
f|to_jsonb|value|jsonb|Value as JSONB
f|jsonb_set|target, path, new_value, create_if_missing|jsonb|Replaces the value at a path
f|jsonb_extract_path|from_json, path, ...|jsonb|Value at a path
f|jsonb_extract_path_text|from_json, path, ...|text|Value at a path, as text
f|json_extract_path|from_json, path, ...|json|Value at a path
f|json_extract_path_text|from_json, path, ...|text|Value at a path, as text
t|jsonb_array_elements|array|setof jsonb|Expands a JSON array into rows
t|jsonb_array_elements_text|array|setof text|Expands a JSON array into rows of text
t|jsonb_each|object|setof (key text, value jsonb)|Expands a JSON object into rows
t|jsonb_each_text|object|setof (key text, value text)|Expands a JSON object into rows of text
t|json_each|object|setof (key text, value json)|Expands a JSON object into rows
t|json_array_elements|array|setof json|Expands a JSON array into rows
t|jsonb_object_keys|object|setof text|Keys of a JSON object
f|jsonb_typeof|value|text|Type of a JSON value
f|jsonb_array_length|array|integer|Number of elements of a JSON array
f|jsonb_strip_nulls|value|jsonb|Removes the object fields that are null
f|jsonb_pretty|value|text|JSON text with indentation
f|jsonb_path_query|target, path|setof jsonb|Values selected by a JSON path
f|array_length|array, dimension|integer|Length of an array dimension
f|array_append|array, element|array|Adds an element at the end
f|array_prepend|element, array|array|Adds an element at the start
f|array_cat|array1, array2|array|Joins two arrays
f|array_remove|array, element|array|Removes the elements equal to a value
f|array_position|array, element|integer|Position of an element, from 1
f|array_to_string|array, delimiter, null_string|text|Joins the elements into text
f|string_to_array|string, delimiter|text[]|Splits text into an array
t|unnest|array|setof element|Expands an array into rows
f|cardinality|array|integer|Total number of elements
f|gen_random_uuid||uuid|Random UUID (version 4)
f|pg_typeof|value|regtype|Data type of a value
f|current_database||name|Name of the database
f|current_schema||name|First schema of the search path
f|version||text|PostgreSQL version text
f|pg_sleep|seconds|void|Waits for some seconds
f|set_config|name, value, is_local|text|Sets a setting
f|current_setting|name|text|Value of a setting
f|txid_current||bigint|Id of the current transaction
f|pg_size_pretty|bytes|text|Size in a readable unit
f|pg_relation_size|relation|bigint|Size of a table or index on disk
f|pg_total_relation_size|relation|bigint|Size of a table with its indexes and TOAST
f|pg_table_size|relation|bigint|Size of a table without indexes
f|pg_database_size|name|bigint|Size of a database
f|pg_get_viewdef|view|text|Definition of a view
f|pg_get_constraintdef|constraint_oid|text|Definition of a constraint
f|pg_backend_pid||integer|Process id of this session
f|pg_cancel_backend|pid|boolean|Cancels the running query of a session
f|pg_terminate_backend|pid|boolean|Ends a session
f|to_tsvector|config, document|tsvector|Document as a text search vector
f|to_tsquery|config, query|tsquery|Text search query
f|plainto_tsquery|config, query|tsquery|Text search query from plain text
f|ts_rank|vector, query|real|Rank of a document for a query
`;

const MSSQL_FUNCTIONS = `
a|COUNT|*|int|Number of items; COUNT(expression) skips NULLs
a|COUNT_BIG|*|bigint|Number of items, as bigint
a|SUM|expression|same as input|Sum of the non-null values
a|AVG|expression|same as input|Average of the non-null values
a|MIN|expression|same as input|Smallest value
a|MAX|expression|same as input|Largest value
a|STDEV|expression|float|Sample standard deviation
a|STDEVP|expression|float|Population standard deviation
a|VAR|expression|float|Sample variance
a|VARP|expression|float|Population variance
a|STRING_AGG|expression, separator|nvarchar(max)|Joins the values with a separator; WITHIN GROUP (ORDER BY ...)
a|APPROX_COUNT_DISTINCT|expression|bigint|Approximate number of distinct values
a|CHECKSUM_AGG|expression|int|Checksum of a group
a|GROUPING|column|tinyint|1 when the column is aggregated in a ROLLUP or CUBE row
w|ROW_NUMBER||bigint|Number of the row in its partition, from 1
w|RANK||bigint|Rank of the row, with gaps
w|DENSE_RANK||bigint|Rank of the row, without gaps
w|NTILE|buckets|bigint|Splits the partition into buckets and numbers them
w|LAG|value, offset, default|same as value|Value from a previous row
w|LEAD|value, offset, default|same as value|Value from a following row
w|FIRST_VALUE|value|same as value|Value of the first row of the frame
w|LAST_VALUE|value|same as value|Value of the last row of the frame
w|CUME_DIST||float|Cumulative distribution
w|PERCENT_RANK||float|Relative rank, 0 to 1
w|PERCENTILE_CONT|fraction|float|Continuous percentile; WITHIN GROUP (ORDER BY ...) OVER (...)
w|PERCENTILE_DISC|fraction|same as sort|Discrete percentile; WITHIN GROUP (ORDER BY ...) OVER (...)
f|ISNULL|check_expression, replacement|same as check|Replaces NULL with a value
f|COALESCE|expression, ...|same as input|First argument that is not NULL
f|NULLIF|expression1, expression2|same as input|NULL when both are equal
f|IIF|boolean_expression, true_value, false_value|same as values|One value or the other
f|CHOOSE|index, value1, value2, ...|same as values|Value at a position
f|GREATEST|value, ...|same as input|Largest argument
f|LEAST|value, ...|same as input|Smallest argument
f|CAST|expression AS type|type|Converts to a type
f|CONVERT|type, expression, style|type|Converts to a type, with a style for dates
f|TRY_CAST|expression AS type|type|Converts to a type; NULL when it fails
f|TRY_CONVERT|type, expression, style|type|Converts to a type; NULL when it fails
f|PARSE|string AS type USING culture|type|Parses text into a type
f|TRY_PARSE|string AS type USING culture|type|Parses text; NULL when it fails
f|LEN|string|int|Number of characters, without trailing spaces
f|DATALENGTH|expression|int|Number of bytes
f|LOWER|string|string|String in lower case
f|UPPER|string|string|String in upper case
f|LTRIM|string|string|Removes leading spaces
f|RTRIM|string|string|Removes trailing spaces
f|TRIM|string|string|Removes spaces from both ends; also TRIM(characters FROM string)
f|SUBSTRING|expression, start, length|string|Part of a string, from 1
f|LEFT|string, n|string|First n characters
f|RIGHT|string, n|string|Last n characters
f|REPLACE|string, pattern, replacement|string|Replaces every occurrence
f|REPLICATE|string, count|string|Repeats a string
f|REVERSE|string|string|Reverses the characters
f|STUFF|string, start, length, replacement|string|Deletes some characters and inserts others
f|CHARINDEX|substring, string, start|int|Position of a substring, from 1
f|PATINDEX|pattern, string|int|Position of a pattern, from 1
f|CONCAT|value1, value2, ...|nvarchar|Joins the values, NULL as empty
f|CONCAT_WS|separator, value1, value2, ...|nvarchar|Joins the values with a separator
t|STRING_SPLIT|string, separator, enable_ordinal|table (value)|Splits a string into rows
f|FORMAT|value, format, culture|nvarchar|Formats a value as text
f|QUOTENAME|string, quote_character|nvarchar|Quotes an identifier
f|SPACE|count|varchar|String of spaces
f|STR|number, length, decimals|varchar|Number as text
f|UNICODE|string|int|Code of the first character
f|CHAR|code|char|Character with that code
f|NCHAR|code|nchar|Unicode character with that code
f|ASCII|string|int|Code of the first character
f|TRANSLATE|string, characters, translations|string|Replaces characters one by one
f|ABS|x|same as input|Absolute value
f|CEILING|x|same as input|Smallest integer not less than x
f|FLOOR|x|same as input|Largest integer not greater than x
f|ROUND|number, length, function|same as input|Rounds to a length; function 1 truncates
f|POWER|x, y|float|x raised to the power y
f|SQRT|x|float|Square root
f|SQUARE|x|float|Square
f|EXP|x|float|Exponential
f|LOG|x, base|float|Natural logarithm, or in a base
f|LOG10|x|float|Base 10 logarithm
f|SIGN|x|same as input|-1, 0 or 1
f|RAND|seed|float|Random value from 0 up to 1
f|PI||float|The constant pi
f|GETDATE||datetime|Current date and time
f|GETUTCDATE||datetime|Current UTC date and time
f|SYSDATETIME||datetime2|Current date and time, high precision
f|SYSUTCDATETIME||datetime2|Current UTC date and time, high precision
f|SYSDATETIMEOFFSET||datetimeoffset|Current date and time with the time zone offset
f|DATEADD|datepart, number, date|same as date|Adds an interval to a date
f|DATEDIFF|datepart, startdate, enddate|int|Number of datepart boundaries between two dates
f|DATEDIFF_BIG|datepart, startdate, enddate|bigint|Like DATEDIFF, as bigint
f|DATENAME|datepart, date|nvarchar|Part of a date as text
f|DATEPART|datepart, date|int|Part of a date as a number
f|DAY|date|int|Day of the month
f|MONTH|date|int|Month
f|YEAR|date|int|Year
f|EOMONTH|start_date, months_to_add|date|Last day of the month
f|DATEFROMPARTS|year, month, day|date|Builds a date
f|DATETIMEFROMPARTS|year, month, day, hour, minute, seconds, milliseconds|datetime|Builds a datetime
f|ISDATE|expression|int|1 when the value is a valid date
f|SWITCHOFFSET|datetimeoffset, time_zone|datetimeoffset|Changes the offset, keeping the instant
f|TODATETIMEOFFSET|expression, time_zone|datetimeoffset|Adds an offset to a datetime
f|DATETRUNC|datepart, date|same as date|Truncates to a precision
f|JSON_VALUE|expression, path|nvarchar(4000)|Scalar value from JSON text
f|JSON_QUERY|expression, path|nvarchar(max)|Object or array from JSON text
f|JSON_MODIFY|expression, path, new_value|nvarchar(max)|Changes a value in JSON text
f|ISJSON|expression|int|1 when the text is valid JSON
t|OPENJSON|json, path|table|Rows from JSON text
f|SCOPE_IDENTITY||numeric|Last identity value inserted in this scope
f|IDENT_CURRENT|table_name|numeric|Last identity value of a table
f|NEWID||uniqueidentifier|New random GUID
f|NEWSEQUENTIALID||uniqueidentifier|New GUID greater than the previous one (column default only)
f|DB_NAME|database_id|nvarchar|Name of a database
f|DB_ID|database_name|int|Id of a database
f|OBJECT_ID|object_name, object_type|int|Id of an object
f|OBJECT_NAME|object_id, database_id|nvarchar|Name of an object
f|SCHEMA_NAME|schema_id|nvarchar|Name of a schema
f|SCHEMA_ID|schema_name|int|Id of a schema
f|USER_NAME|id|nvarchar|Name of a database user
f|SUSER_SNAME|sid|nvarchar|Name of a login
f|HOST_NAME||nvarchar|Name of the client machine
f|APP_NAME||nvarchar|Name of the application
f|SERVERPROPERTY|property|sql_variant|Property of the server
f|ERROR_MESSAGE||nvarchar|Message of the error in a CATCH block
f|ERROR_NUMBER||int|Number of the error in a CATCH block
f|ERROR_SEVERITY||int|Severity of the error in a CATCH block
f|ERROR_STATE||int|State of the error in a CATCH block
f|ERROR_LINE||int|Line of the error in a CATCH block
f|ERROR_PROCEDURE||nvarchar|Procedure of the error in a CATCH block
f|XACT_STATE||smallint|State of the current transaction
f|HASHBYTES|algorithm, input|varbinary|Hash of a value (MD5, SHA1, SHA2_256, ...)
f|COL_NAME|table_id, column_id|sysname|Name of a column
f|COL_LENGTH|table, column|smallint|Length of a column in bytes
f|TYPE_NAME|type_id|sysname|Name of a type
f|OBJECTPROPERTY|id, property|int|Property of an object
f|COLUMNPROPERTY|id, column, property|int|Property of a column
f|BINARY_CHECKSUM|*|int|Binary checksum of the arguments
f|CHECKSUM|*|int|Checksum of the arguments
f|COMPRESS|expression|varbinary(max)|Compresses with GZIP
f|DECOMPRESS|expression|varbinary(max)|Decompresses what COMPRESS made
f|CRYPT_GEN_RANDOM|length|varbinary|Cryptographically random bytes
f|ROWCOUNT_BIG||bigint|Rows affected by the last statement
t|GENERATE_SERIES|start, stop, step|table (value)|Rows from start to stop (SQL Server 2022)
p|sp_help|objname|Describes an object
p|sp_helptext|objname|Text of a procedure, view or function
p|sp_helpindex|objname|Indexes of a table
p|sp_columns|table_name|Columns of a table
p|sp_tables|table_name|Tables and views
p|sp_spaceused|objname|Space used by a table or the database
p|sp_rename|objname, newname, objtype|Renames an object
p|sp_executesql|stmt, params, ...|Runs a dynamic SQL string with parameters
p|sp_who|loginame|Current sessions
p|sp_who2|loginame|Current sessions, with more detail
p|sp_configure|configname, configvalue|Shows or changes a server option
`;

function parseFunctions(text: string): FunctionDoc[] {
  const out: FunctionDoc[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const [kind, name, args, returns, doc] = line.split('|');
    out.push({ name, args, returns: kind === 'p' ? '' : returns, doc: kind === 'p' ? returns : doc, kind: KINDS[kind] });
  }
  return out;
}

const parsed: Partial<Record<Dialect, FunctionDoc[]>> = {};
const byName: Partial<Record<Dialect, Map<string, FunctionDoc>>> = {};

/** The built-in functions of an engine (aggregates, window and table-valued ones included). */
export function builtinFunctions(dialect: Dialect): readonly FunctionDoc[] {
  return (parsed[dialect] ??= parseFunctions({ pg: PG_FUNCTIONS, mssql: MSSQL_FUNCTIONS, mysql: MYSQL_FUNCTIONS, sqlite: SQLITE_FUNCTIONS, oracle: ORACLE_FUNCTIONS }[dialect]));
}

/** One built-in function by name, any case. */
export function builtinFunction(dialect: Dialect, name: string): FunctionDoc | undefined {
  let map = byName[dialect];
  if (!map) {
    map = new Map();
    for (const fn of builtinFunctions(dialect)) map.set(fn.name.toLowerCase(), fn);
    byName[dialect] = map;
  }
  return map.get(name.toLowerCase());
}

/** Functions that are written without parentheses, and values that are words. */
export const VALUE_WORDS: Record<Dialect, readonly string[]> = {
  pg: ['NULL', 'TRUE', 'FALSE', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'LOCALTIME', 'LOCALTIMESTAMP', 'CURRENT_USER', 'SESSION_USER', 'DEFAULT'],
  mssql: ['NULL', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'SESSION_USER', 'SYSTEM_USER', 'DEFAULT'],
  mysql: MYSQL_VALUE_WORDS,
  sqlite: SQLITE_VALUE_WORDS,
  oracle: ORACLE_VALUE_WORDS,
};

/** SQL Server's system variables. */
export const MSSQL_GLOBALS: readonly string[] = [
  '@@ROWCOUNT', '@@IDENTITY', '@@ERROR', '@@TRANCOUNT', '@@VERSION', '@@SERVERNAME', '@@SPID', '@@FETCH_STATUS', '@@DATEFIRST', '@@LANGUAGE', '@@NESTLEVEL', '@@PROCID',
];

// ---- types ------------------------------------------------------------------------------------------------------------

export const TYPES: Record<Dialect, readonly string[]> = {
  pg: [
    'smallint', 'integer', 'bigint', 'int', 'int2', 'int4', 'int8', 'decimal', 'numeric', 'real', 'double precision', 'float4', 'float8', 'serial', 'bigserial',
    'smallserial', 'money', 'boolean', 'bool', 'char', 'varchar', 'character varying', 'character', 'text', 'citext', 'bytea', 'date', 'time', 'timetz', 'timestamp',
    'timestamptz', 'interval', 'uuid', 'json', 'jsonb', 'xml', 'inet', 'cidr', 'macaddr', 'bit', 'varbit', 'tsvector', 'tsquery', 'point', 'box', 'circle', 'polygon',
    'int4range', 'int8range', 'numrange', 'tsrange', 'tstzrange', 'daterange', 'oid', 'name', 'regclass',
  ],
  mssql: [
    'bigint', 'int', 'smallint', 'tinyint', 'bit', 'decimal', 'numeric', 'money', 'smallmoney', 'float', 'real', 'date', 'datetime', 'datetime2', 'datetimeoffset',
    'smalldatetime', 'time', 'char', 'varchar', 'text', 'nchar', 'nvarchar', 'ntext', 'binary', 'varbinary', 'image', 'uniqueidentifier', 'xml', 'sql_variant',
    'rowversion', 'timestamp', 'hierarchyid', 'geography', 'geometry', 'cursor', 'table',
  ],
  mysql: MYSQL_TYPES,
  sqlite: SQLITE_TYPES,
  oracle: ORACLE_TYPES,
};
