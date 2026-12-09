// What a driver says when the link to the server is gone. Kept apart from the connection manager (which needs vscode) so that it can be tested.
const LOST = new RegExp(
  [
    'not connected',
    'connection (lost|closed|terminated)',
    'connection was closed',
    'terminating connection',
    'data worker',
    'econnreset',
    'epipe',
    'socket hang up',
    'socket has been ended',
    // tedious, once the server (or the network) has ended the connection. Any other state is a request made too soon, not a lost link.
    'not the final state',
    // mysql2 ("Can't add new command when connection is in closed state") and pg ("Client was closed and is not queryable")
    'closed state',
    'not queryable',
    // the worker forgot the sessions of a connection when it opened that connection again
    'unknown session',
    // Oracle: the thin driver's own codes, and the server ending the session (the same list as src/worker/oracleSql.ts)
    'NJS-500',
    'NJS-501',
    'NJS-503',
    'DPI-1010',
    'DPI-1080',
    'ORA-03113',
    'ORA-03114',
    'ORA-03135',
    'ORA-12537',
    'ORA-12547',
    'ORA-00028',
    'ORA-01012',
  ].join('|'),
  'i',
);

/** Whether what a driver said means that the link to the server died (as opposed to the server refusing a request). */
export const isLostMessage = (message: string): boolean => LOST.test(message);

/** The link to the server died (as opposed to the server refusing a request). */
export const isConnectionLost = (err: unknown): boolean => err instanceof Error && isLostMessage(err.message);
