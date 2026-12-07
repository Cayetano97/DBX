// The built-in functions and types of MySQL, SQLite and Oracle, for completion, hover and parameter help (vocab.ts has PostgreSQL's
// and SQL Server's). Plain text in the same form, parsed the first time it is needed.
//   kind|name|arguments|returns|what it does   (f scalar, a aggregate, w window, t table-valued, p procedure)

export const MYSQL_FUNCTIONS = `
a|count|*|bigint|Number of rows; count(expression) skips NULLs
a|sum|expression|decimal or double|Sum of the non-null values
a|avg|expression|decimal or double|Average of the non-null values
a|min|expression|same as input|Smallest non-null value
a|max|expression|same as input|Largest non-null value
a|group_concat|expression [ORDER BY ...] [SEPARATOR str]|text|Joins the values of a group into one string
a|json_arrayagg|expression|json|Collects the values of a group into a JSON array
a|json_objectagg|key, value|json|Collects key/value pairs of a group into a JSON object
a|bit_and|expression|bigint unsigned|Bitwise AND of the values of a group
a|bit_or|expression|bigint unsigned|Bitwise OR of the values of a group
a|bit_xor|expression|bigint unsigned|Bitwise XOR of the values of a group
a|stddev_pop|expression|double|Population standard deviation
a|stddev_samp|expression|double|Sample standard deviation
a|var_pop|expression|double|Population variance
a|var_samp|expression|double|Sample variance
a|any_value|expression|same as input|Any value of the group, without the ONLY_FULL_GROUP_BY check
w|row_number||bigint|Number of the row within its partition
w|rank||bigint|Rank with gaps
w|dense_rank||bigint|Rank without gaps
w|percent_rank||double|Relative rank of the row, from 0 to 1
w|cume_dist||double|Cumulative distribution of the row
w|ntile|buckets|bigint|Bucket the row falls in when the partition is divided into n
w|lag|expression [, offset [, default]]|same as input|Value of an earlier row of the partition
w|lead|expression [, offset [, default]]|same as input|Value of a later row of the partition
w|first_value|expression|same as input|Value of the first row of the frame
w|last_value|expression|same as input|Value of the last row of the frame
w|nth_value|expression, n|same as input|Value of the n-th row of the frame
f|concat|str1, str2, ...|text|Joins the strings (NULL if any is NULL)
f|concat_ws|separator, str1, str2, ...|text|Joins the strings with a separator, skipping NULLs
f|substring|str, pos [, len]|text|Part of a string from a position
f|substr|str, pos [, len]|text|Part of a string from a position
f|left|str, len|text|First characters of a string
f|right|str, len|text|Last characters of a string
f|length|str|int|Length in bytes
f|char_length|str|int|Length in characters
f|upper|str|text|Upper case
f|lower|str|text|Lower case
f|trim|str|text|Removes leading and trailing spaces
f|ltrim|str|text|Removes leading spaces
f|rtrim|str|text|Removes trailing spaces
f|replace|str, from, to|text|Replaces every occurrence of a substring
f|reverse|str|text|Reverses the characters
f|repeat|str, count|text|Repeats a string
f|lpad|str, len, pad|text|Pads on the left to a length
f|rpad|str, len, pad|text|Pads on the right to a length
f|instr|str, substr|int|Position of the first occurrence of a substring
f|locate|substr, str [, pos]|int|Position of a substring, from a position
f|format|number, decimals|text|Number with thousands separators and decimals
f|regexp_like|str, pattern [, flags]|int|Whether the string matches a regular expression
f|regexp_replace|str, pattern, replacement|text|Replaces what a regular expression matches
f|regexp_substr|str, pattern|text|The part that a regular expression matches
f|find_in_set|str, list|int|Position of a string in a comma-separated list
f|hex|value|text|Hexadecimal text of a string or number
f|unhex|hex|binary|Bytes of a hexadecimal text
f|ascii|str|int|Code of the first character
f|char|code, ...|text|Characters of the codes
f|coalesce|value, ...|same as input|First argument that is not NULL
f|ifnull|value, replacement|same as input|The value, or the replacement when it is NULL
f|nullif|a, b|same as input|NULL when both are equal, else the first
f|if|condition, then, else|same as input|One of two values by a condition
f|greatest|value, ...|same as input|Largest of the arguments
f|least|value, ...|same as input|Smallest of the arguments
f|abs|number|number|Absolute value
f|ceil|number|number|Smallest integer not less than the number
f|ceiling|number|number|Smallest integer not less than the number
f|floor|number|number|Largest integer not greater than the number
f|round|number [, decimals]|number|Rounds to a number of decimals
f|truncate|number, decimals|number|Cuts to a number of decimals
f|mod|a, b|number|Remainder of a division
f|power|base, exponent|double|Power
f|pow|base, exponent|double|Power
f|sqrt|number|double|Square root
f|rand|[seed]|double|Random number from 0 to 1
f|sign|number|int|-1, 0 or 1
f|log|[base,] number|double|Logarithm
f|ln|number|double|Natural logarithm
f|exp|number|double|e raised to a power
f|now||datetime|Current date and time
f|curdate||date|Current date
f|curtime||time|Current time
f|date|expression|date|Date part of a date or datetime
f|time|expression|time|Time part of a date or datetime
f|year|date|int|Year of a date
f|month|date|int|Month of a date
f|day|date|int|Day of the month
f|hour|time|int|Hour of a time
f|minute|time|int|Minute of a time
f|second|time|int|Second of a time
f|dayname|date|text|Name of the weekday
f|week|date [, mode]|int|Week of the year
f|last_day|date|date|Last day of the month of a date
f|date_add|date, INTERVAL expr unit|date|Adds an interval to a date
f|date_sub|date, INTERVAL expr unit|date|Subtracts an interval from a date
f|datediff|date1, date2|int|Days between two dates
f|timestampdiff|unit, datetime1, datetime2|bigint|Difference between two datetimes in a unit
f|date_format|date, format|text|Writes a date by a format (%Y-%m-%d %H:%i:%s)
f|str_to_date|str, format|datetime|Reads a date written by a format
f|unix_timestamp|[date]|bigint|Seconds since 1970-01-01 UTC
f|from_unixtime|seconds [, format]|datetime|Date and time of a Unix timestamp
f|extract|unit FROM date|int|One part of a date
f|cast|expression AS type|type|Converts to a type
f|convert|expression, type|type|Converts to a type
f|md5|str|text|MD5 digest as hexadecimal
f|sha1|str|text|SHA-1 digest as hexadecimal
f|sha2|str, bits|text|SHA-2 digest as hexadecimal
f|uuid||text|A new UUID
f|uuid_to_bin|uuid [, swap]|binary|UUID text to 16 bytes
f|bin_to_uuid|bytes [, swap]|text|16 bytes to UUID text
f|inet_aton|ip|bigint|IPv4 address as a number
f|inet_ntoa|number|text|Number as an IPv4 address
f|json_extract|doc, path, ...|json|Value at a path of a JSON document
f|json_unquote|json|text|JSON string as plain text
f|json_object|key, value, ...|json|Builds a JSON object
f|json_array|value, ...|json|Builds a JSON array
f|json_set|doc, path, value, ...|json|Sets values in a JSON document
f|json_contains|doc, candidate [, path]|int|Whether a document contains a value
f|json_length|doc [, path]|int|Number of elements of a JSON value
t|json_table|expr, path COLUMNS (...)|table|Rows from a JSON document
f|last_insert_id|[expr]|bigint|Last value given to an AUTO_INCREMENT column
f|row_count||bigint|Rows changed by the last statement
f|found_rows||bigint|Rows the last SELECT would have given without LIMIT
f|database||text|Current database
f|schema||text|Current database
f|user||text|Current user and host
f|version||text|Version of the server
f|connection_id||bigint|Id of the connection
f|sleep|seconds|int|Waits
`;

export const SQLITE_FUNCTIONS = `
a|count|*|integer|Number of rows; count(expression) skips NULLs
a|sum|expression|integer or real|Sum of the non-null values (an error on integer overflow)
a|total|expression|real|Sum of the values, 0.0 when there are none
a|avg|expression|real|Average of the non-null values
a|min|expression|same as input|Smallest non-null value
a|max|expression|same as input|Largest non-null value
a|group_concat|expression [, separator]|text|Joins the values of a group into one string
a|string_agg|expression, separator|text|Joins the values of a group into one string
a|json_group_array|expression|text|Collects the values of a group into a JSON array
a|json_group_object|name, value|text|Collects name/value pairs of a group into a JSON object
w|row_number||integer|Number of the row within its partition
w|rank||integer|Rank with gaps
w|dense_rank||integer|Rank without gaps
w|percent_rank||real|Relative rank of the row, from 0 to 1
w|cume_dist||real|Cumulative distribution of the row
w|ntile|n|integer|Bucket the row falls in when the partition is divided into n
w|lag|expression [, offset [, default]]|same as input|Value of an earlier row of the partition
w|lead|expression [, offset [, default]]|same as input|Value of a later row of the partition
w|first_value|expression|same as input|Value of the first row of the frame
w|last_value|expression|same as input|Value of the last row of the frame
w|nth_value|expression, n|same as input|Value of the n-th row of the frame
f|abs|x|number|Absolute value
f|coalesce|x, y, ...|same as input|First argument that is not NULL
f|ifnull|x, y|same as input|x, or y when x is NULL
f|iif|condition, then, else|same as input|One of two values by a condition
f|nullif|x, y|same as input|NULL when both are equal, else x
f|max|x, y, ...|same as input|Largest of the arguments (the aggregate has one)
f|min|x, y, ...|same as input|Smallest of the arguments (the aggregate has one)
f|length|x|integer|Characters of a text, bytes of a blob
f|octet_length|x|integer|Bytes of the value
f|lower|x|text|Lower case (ASCII only)
f|upper|x|text|Upper case (ASCII only)
f|trim|x [, chars]|text|Removes characters from both ends
f|ltrim|x [, chars]|text|Removes characters from the start
f|rtrim|x [, chars]|text|Removes characters from the end
f|replace|x, y, z|text|Replaces every y in x with z
f|substr|x, start [, length]|text|Part of a string from a position
f|substring|x, start [, length]|text|Part of a string from a position
f|instr|x, y|integer|Position of the first y in x
f|concat|x, ...|text|Joins the values as text
f|concat_ws|separator, x, ...|text|Joins the values with a separator
f|printf|format, ...|text|Writes values by a C-style format
f|format|format, ...|text|Writes values by a C-style format
f|char|code, ...|text|Characters of the Unicode codes
f|unicode|x|integer|Code of the first character
f|hex|x|text|Hexadecimal text of the bytes
f|unhex|x [, ignore]|blob|Bytes of a hexadecimal text
f|quote|x|text|The value as an SQL literal
f|typeof|x|text|Storage class: null, integer, real, text or blob
f|random||integer|A random 64-bit integer
f|randomblob|n|blob|n random bytes
f|zeroblob|n|blob|A blob of n zero bytes
f|round|x [, digits]|real|Rounds to a number of digits
f|sign|x|integer|-1, 0 or 1
f|ceil|x|number|Smallest integer not less than x
f|floor|x|number|Largest integer not greater than x
f|sqrt|x|real|Square root
f|pow|x, y|real|x to the power y
f|ln|x|real|Natural logarithm
f|exp|x|real|e raised to a power
f|like|pattern, text|integer|The LIKE operator as a function
f|glob|pattern, text|integer|The GLOB operator as a function
f|date|time-value [, modifier, ...]|text|Date as YYYY-MM-DD
f|time|time-value [, modifier, ...]|text|Time as HH:MM:SS
f|datetime|time-value [, modifier, ...]|text|Date and time as YYYY-MM-DD HH:MM:SS
f|julianday|time-value [, modifier, ...]|real|Julian day number
f|unixepoch|time-value [, modifier, ...]|integer|Seconds since 1970-01-01 UTC
f|strftime|format, time-value [, modifier, ...]|text|Writes a date and time by a format
f|changes||integer|Rows changed by the last INSERT, UPDATE or DELETE
f|total_changes||integer|Rows changed since the connection was opened
f|last_insert_rowid||integer|Rowid of the last row inserted
f|sqlite_version||text|Version of SQLite
f|json|x|text|Checks and minifies a JSON text
f|json_extract|json, path, ...|any|Value at a path of a JSON document
f|json_array|value, ...|text|Builds a JSON array
f|json_object|name, value, ...|text|Builds a JSON object
f|json_set|json, path, value, ...|text|Sets values in a JSON document
f|json_insert|json, path, value, ...|text|Adds values that are not there
f|json_replace|json, path, value, ...|text|Replaces values that are there
f|json_remove|json, path, ...|text|Removes values from a JSON document
f|json_type|json [, path]|text|Type of a JSON value
f|json_valid|x|integer|Whether the text is JSON
f|json_array_length|json [, path]|integer|Number of elements of a JSON array
t|json_each|json [, path]|table|One row for each element of a JSON value
t|json_tree|json [, path]|table|One row for each value in a JSON document, nested ones too
`;

export const ORACLE_FUNCTIONS = `
a|count|*|number|Number of rows; count(expression) skips NULLs
a|sum|expression|number|Sum of the non-null values
a|avg|expression|number|Average of the non-null values
a|min|expression|same as input|Smallest non-null value
a|max|expression|same as input|Largest non-null value
a|listagg|expression [, delimiter] WITHIN GROUP (ORDER BY ...)|varchar2|Joins the values of a group into one string
a|median|expression|number|Median of the values
a|stddev|expression|number|Standard deviation
a|variance|expression|number|Variance
a|json_arrayagg|expression|json|Collects the values of a group into a JSON array
a|json_objectagg|KEY name VALUE value|json|Collects key/value pairs of a group into a JSON object
a|collect|expression|collection|Collects the values into a collection
w|row_number||number|Number of the row within its partition
w|rank||number|Rank with gaps
w|dense_rank||number|Rank without gaps
w|percent_rank||number|Relative rank of the row, from 0 to 1
w|cume_dist||number|Cumulative distribution of the row
w|ntile|buckets|number|Bucket the row falls in when the partition is divided into n
w|lag|expression [, offset [, default]]|same as input|Value of an earlier row of the partition
w|lead|expression [, offset [, default]]|same as input|Value of a later row of the partition
w|first_value|expression|same as input|Value of the first row of the frame
w|last_value|expression|same as input|Value of the last row of the frame
w|nth_value|expression, n|same as input|Value of the n-th row of the frame
f|nvl|expression, replacement|same as input|The expression, or the replacement when it is NULL
f|nvl2|expression, if_not_null, if_null|same as input|One of two values by whether an expression is NULL
f|coalesce|value, ...|same as input|First argument that is not NULL
f|nullif|a, b|same as input|NULL when both are equal, else the first
f|decode|expression, search, result [, search, result ...] [, default]|same as input|Compares an expression with values and gives the matching result
f|greatest|value, ...|same as input|Largest of the arguments
f|least|value, ...|same as input|Smallest of the arguments
f|to_char|value [, format [, nlsparam]]|varchar2|Writes a number or date as text by a format
f|to_number|text [, format [, nlsparam]]|number|Reads a number from text
f|to_date|text [, format [, nlsparam]]|date|Reads a date from text by a format
f|to_timestamp|text [, format]|timestamp|Reads a timestamp from text by a format
f|to_timestamp_tz|text [, format]|timestamp with time zone|Reads a timestamp with a time zone from text
f|to_clob|value|clob|Converts to a CLOB
f|cast|expression AS type|type|Converts to a type
f|trunc|value [, format]|number or date|Cuts a number to decimals or a date to a unit
f|round|value [, format]|number or date|Rounds a number to decimals or a date to a unit
f|ceil|number|number|Smallest integer not less than the number
f|floor|number|number|Largest integer not greater than the number
f|mod|a, b|number|Remainder of a division
f|remainder|a, b|number|Remainder of a division, rounded the IEEE way
f|abs|number|number|Absolute value
f|power|base, exponent|number|Power
f|sqrt|number|number|Square root
f|sign|number|number|-1, 0 or 1
f|exp|number|number|e raised to a power
f|ln|number|number|Natural logarithm
f|log|base, number|number|Logarithm
f|bitand|a, b|number|Bitwise AND
f|concat|a, b|varchar2|Joins two strings
f|substr|str, position [, length]|varchar2|Part of a string from a position
f|instr|str, substr [, position [, occurrence]]|number|Position of a substring
f|length|str|number|Length in characters
f|lengthb|str|number|Length in bytes
f|upper|str|varchar2|Upper case
f|lower|str|varchar2|Lower case
f|initcap|str|varchar2|First letter of each word in upper case
f|trim|[LEADING | TRAILING | BOTH] [chars FROM] str|varchar2|Removes characters from the ends
f|ltrim|str [, chars]|varchar2|Removes characters from the start
f|rtrim|str [, chars]|varchar2|Removes characters from the end
f|lpad|str, length [, pad]|varchar2|Pads on the left to a length
f|rpad|str, length [, pad]|varchar2|Pads on the right to a length
f|replace|str, search [, replacement]|varchar2|Replaces every occurrence of a substring
f|translate|str, from, to|varchar2|Replaces characters one by one
f|regexp_like|str, pattern [, flags]|boolean|Whether the string matches a regular expression
f|regexp_replace|str, pattern [, replacement [, position [, occurrence [, flags]]]]|varchar2|Replaces what a regular expression matches
f|regexp_substr|str, pattern [, position [, occurrence [, flags]]]|varchar2|The part that a regular expression matches
f|regexp_instr|str, pattern [, position [, occurrence]]|number|Position of what a regular expression matches
f|regexp_count|str, pattern [, position [, flags]]|number|Number of matches of a regular expression
f|ascii|char|number|Code of the first character
f|chr|code|varchar2|Character of a code
f|soundex|str|varchar2|Phonetic code of a string
f|add_months|date, months|date|Adds months to a date
f|months_between|date1, date2|number|Months between two dates
f|last_day|date|date|Last day of the month of a date
f|next_day|date, weekday|date|Date of the next weekday after a date
f|extract|unit FROM datetime|number|One part of a date or interval
f|numtodsinterval|number, unit|interval day to second|Number as a day-to-second interval
f|numtoyminterval|number, unit|interval year to month|Number as a year-to-month interval
f|systimestamp||timestamp with time zone|Current date and time of the database server
f|sys_guid||raw|A new globally unique id
f|sys_context|namespace, parameter|varchar2|Value of a context such as USERENV
f|user||varchar2|Name of the current user
f|uid||number|Id of the current user
f|hextoraw|hex|raw|Bytes of a hexadecimal text
f|rawtohex|raw|varchar2|Hexadecimal text of bytes
f|rowidtochar|rowid|varchar2|ROWID as text
f|standard_hash|expression [, algorithm]|raw|Hash of a value (SHA1, SHA256, MD5...)
f|ora_hash|expression [, max_bucket [, seed]]|number|Hash of a value into a bucket
f|json_value|json, path|varchar2|Scalar value at a path of a JSON document
f|json_query|json, path|varchar2|JSON fragment at a path of a JSON document
f|json_object|KEY name VALUE value, ...|json|Builds a JSON object
f|json_array|value, ...|json|Builds a JSON array
t|json_table|json, path COLUMNS (...)|table|Rows from a JSON document
f|dump|expression|varchar2|Type, length and bytes of a value
f|vsize|expression|number|Bytes the value takes
f|width_bucket|expr, min, max, buckets|number|Bucket of a value in equal-width ranges
f|lnnvl|condition|boolean|Whether a condition is false or unknown
p|dbms_output.put_line|text|void|Writes a line to the output buffer
`;

export const MYSQL_TYPES: readonly string[] = [
  'tinyint', 'smallint', 'mediumint', 'int', 'integer', 'bigint', 'decimal', 'numeric', 'float', 'double', 'bit', 'bool', 'boolean', 'char', 'varchar', 'binary', 'varbinary',
  'tinytext', 'text', 'mediumtext', 'longtext', 'tinyblob', 'blob', 'mediumblob', 'longblob', 'date', 'time', 'datetime', 'timestamp', 'year', 'enum', 'set', 'json',
  'geometry', 'point', 'linestring', 'polygon', 'multipoint', 'multilinestring', 'multipolygon', 'geometrycollection',
];

export const SQLITE_TYPES: readonly string[] = ['integer', 'int', 'real', 'text', 'blob', 'numeric', 'boolean', 'date', 'datetime', 'varchar', 'char', 'decimal', 'float', 'double', 'json'];

export const ORACLE_TYPES: readonly string[] = [
  'number', 'integer', 'int', 'smallint', 'float', 'binary_float', 'binary_double', 'varchar2', 'nvarchar2', 'varchar', 'char', 'nchar', 'clob', 'nclob', 'blob', 'bfile', 'raw', 'long',
  'date', 'timestamp', 'interval year to month', 'interval day to second', 'rowid', 'urowid', 'xmltype', 'json', 'boolean',
];

export const MYSQL_VALUE_WORDS: readonly string[] = ['NULL', 'TRUE', 'FALSE', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'LOCALTIME', 'LOCALTIMESTAMP', 'DEFAULT'];
export const SQLITE_VALUE_WORDS: readonly string[] = ['NULL', 'TRUE', 'FALSE', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'DEFAULT'];
export const ORACLE_VALUE_WORDS: readonly string[] = ['NULL', 'SYSDATE', 'SYSTIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIMESTAMP', 'LOCALTIMESTAMP', 'USER', 'ROWNUM', 'ROWID', 'LEVEL', 'DEFAULT'];
