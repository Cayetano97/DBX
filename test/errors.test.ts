import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyError, errorText } from '../src/worker/errors.ts';

const fail = (message: string, code?: string) => Object.assign(new Error(message), { code });

test('classifies authentication failures from both engines', () => {
  assert.equal(classifyError(fail('password authentication failed for user "dbx"', '28P01')).kind, 'auth');
  assert.equal(classifyError(fail("Login failed for user 'sa'.", 'ELOGIN')).kind, 'auth');
  assert.equal(classifyError(fail("Login failed for user 'sa'.")).kind, 'auth');
});

test('classifies network and timeout failures', () => {
  assert.equal(classifyError(fail('connect ECONNREFUSED 127.0.0.1:1', 'ECONNREFUSED')).kind, 'network');
  assert.equal(classifyError(fail('getaddrinfo ENOTFOUND nowhere', 'ENOTFOUND')).kind, 'network');
  assert.equal(classifyError(fail('Failed to connect to 10.0.0.1:1433 in 15000ms', 'ETIMEOUT')).kind, 'timeout');
  assert.equal(classifyError(fail('Connection terminated due to connection timeout')).kind, 'timeout');
});

test('classifies a missing database', () => {
  assert.equal(classifyError(fail('database "x" does not exist', '3D000')).kind, 'database');
  assert.equal(classifyError(fail("Cannot open database \"x\" requested by the login. The login failed.")).kind, 'database');
});

test('certificate failures keep the cause and drop the Node.js advice', () => {
  const tedious = classifyError(fail('Failed to connect to 127.0.0.1:41433 - self-signed certificate; if the root CA is installed locally, try running Node.js with --use-system-ca', 'ESOCKET'));
  assert.equal(tedious.kind, 'certificate');
  assert.equal(tedious.message, "The server's certificate is not trusted (self-signed certificate).");
  const pg = classifyError(fail('self-signed certificate in certificate chain', 'SELF_SIGNED_CERT_IN_CHAIN'));
  assert.equal(pg.kind, 'certificate');
  assert.match(pg.message, /not trusted \(self-signed certificate in certificate chain\)/);
});

test('anything else is "other" and keeps its message', () => {
  const other = classifyError(fail('syntax error at or near "FORM"', '42601'));
  assert.equal(other.kind, 'other');
  assert.equal(other.message, 'syntax error at or near "FORM"');
  assert.equal(other.code, '42601');
  assert.equal(classifyError('plain string').message, 'plain string');
});

test('a batch that failed in several ways says all of them (tedious gives them as a list, in an error with no message)', () => {
  const several = Object.assign(new Error(''), { name: 'AggregateError', errors: [new Error("Column 'p.id' is not the same data type as referencing column 'c.a' in foreign key 'fk'."), new Error('Could not create constraint or index. See previous errors.')] });
  assert.equal(errorText(several), "Column 'p.id' is not the same data type as referencing column 'c.a' in foreign key 'fk'. Could not create constraint or index. See previous errors.");
  assert.equal(classifyError(several).message, errorText(several));
  assert.equal(errorText(new Error('plain')), 'plain');
  assert.equal(errorText('text'), 'text');
  assert.equal(errorText(Object.assign(new Error('has its own'), { errors: [new Error('nested')] })), 'has its own');
});
