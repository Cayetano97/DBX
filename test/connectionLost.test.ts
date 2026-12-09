import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isConnectionLost, isLostMessage } from '../src/core/connectionLost.ts';

const lost = (message: string): boolean => isConnectionLost(new Error(message));

// What the drivers really say once the server has restarted, or the network has dropped the connection.
test('a link the server ended is lost, whichever driver reports it', () => {
  // tedious (SQL Server): the first request after the socket closed
  assert.ok(lost('Requests can only be made in the LoggedIn state, not the Final state'));
  assert.ok(lost('Connection lost - read ECONNRESET'));
  assert.ok(lost('Connection closed before request completed.'));
  // mysql2
  assert.ok(lost("Can't add new command when connection is in closed state"));
  assert.ok(lost('Connection lost: The server closed the connection.'));
  assert.ok(lost('This socket has been ended by the other party'));
  assert.ok(lost('write EPIPE'));
  // pg
  assert.ok(lost('Connection terminated unexpectedly'));
  assert.ok(lost('Client was closed and is not queryable'));
  assert.ok(lost('Client has encountered a connection error and is not queryable'));
  assert.ok(lost('terminating connection due to administrator command'));
  // the worker itself
  assert.ok(lost('Not connected: 3f2a'));
  assert.ok(lost('Data worker exited with code 1'));
  assert.ok(lost('Unknown session 12'));
  // Oracle: the thin driver's own codes and the server ending the session
  assert.ok(lost('NJS-500: connection to the database failed'));
  assert.ok(lost('DPI-1010: the connection is not open'));
  assert.ok(lost('DPI-1080: connection was closed by ORA-03113'));
  assert.ok(lost('ORA-03113: end-of-file on communication channel'));
  assert.ok(lost('ORA-01012: not logged on'));
  assert.ok(!lost('ORA-00942: table or view does not exist'));
});

test('a request the server refused is not a lost link', () => {
  assert.ok(!lost('Login failed for user "sa".'));
  assert.ok(!lost("Invalid object name 'sb.Nothing'."));
  assert.ok(!lost('relation "public.nothing" does not exist'));
  assert.ok(!lost('Incorrect syntax near the keyword \'FROM\'.'));
  assert.ok(!lost('connect ECONNREFUSED 127.0.0.1:1434'));
  assert.ok(!lost('Timeout: Request failed to complete in 15000ms'));
});

test('tedious refusing a request made too soon does not make a healthy link look dead', () => {
  // Reconnecting on this one would close the connection that is busy with the other request.
  assert.ok(!lost('Requests can only be made in the LoggedIn state, not the SentClientRequest state'));
  assert.ok(!lost('Requests can only be made in the LoggedIn state, not the Connecting state'));
});

test('only errors are looked at', () => {
  assert.ok(!isConnectionLost('Connection lost'));
  assert.ok(!isConnectionLost(undefined));
});

test('a message alone can be asked about (a run that failed reports its error as text)', () => {
  assert.ok(isLostMessage("Can't add new command when connection is in closed state"));
  assert.ok(!isLostMessage('Duplicate entry for key PRIMARY'));
});
