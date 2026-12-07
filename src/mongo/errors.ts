// What the driver says when something goes wrong, in words a person can act on. The driver's own messages are about its internals ("Server selection timed
// out after 30000 ms"); a refusal from the server keeps the server's words. Pure.

export type MongoFailure = Error & { auth?: boolean; certificate?: boolean };

/** `hosts` and `timeoutMs` are only used for a failure to connect (pass '' and 0 for a command). */
export function classifyError(err: unknown, hosts: string, timeoutMs: number): MongoFailure {
  const e = err as { code?: number | string; codeName?: string; message?: string; name?: string; cause?: { code?: string; message?: string } };
  const message = e?.message ?? String(err);
  const code = e?.cause?.code ?? (typeof e?.code === 'string' ? e.code : undefined);
  const where = hosts || 'the server';
  const make = (text: string, extra: { auth?: boolean; certificate?: boolean } = {}): MongoFailure => Object.assign(new Error(text), extra);
  if (e?.code === 18 || e?.codeName === 'AuthenticationFailed' || /Authentication failed|bad auth/i.test(message)) return make('Wrong user or password (or the user is not in the authentication database: see authSource).', { auth: true });
  if (e?.code === 13 || e?.codeName === 'Unauthorized' || /requires authentication|not authorized/i.test(message)) return make(`Not authorized: ${message.replace(/^.*?(not authorized.*)$/i, '$1')}`, { auth: true });
  if (code === 'ECONNREFUSED' || /ECONNREFUSED/.test(message)) return make(`${where} refused the connection: is MongoDB running there?`);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /ENOTFOUND|getaddrinfo/.test(message)) return make(`${where} was not found.`);
  if (/self[- ]signed|certificate|CERT_|unable to verify|altnames|tlsv1|ssl routines/i.test(message)) return make(message, { certificate: true });
  if (e?.name === 'MongoServerSelectionError' || /Server selection timed out|ETIMEDOUT/.test(message)) return make(timeoutMs > 0 ? `No answer from ${where} in ${Math.round(timeoutMs / 1000)} s.` : message);
  if (e?.name === 'MongoNetworkTimeoutError' || /timed out/i.test(message)) return make(message);
  if (e?.code === 50 || e?.codeName === 'MaxTimeMSExpired') return make('The server stopped the operation: it took longer than the time limit.');
  return err instanceof Error ? err : make(message);
}
