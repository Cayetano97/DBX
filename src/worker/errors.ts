import { tr } from '../shared/translate.ts';
import type { ErrorKind } from './protocol.ts';

export interface ClassifiedError {
  message: string;
  kind: ErrorKind;
  code?: string;
}

const CERTIFICATE = /self[-_ ]signed|certificate|unable[_ ]to[_ ]verify|altname/i;
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ESOCKET', 'EAI_AGAIN', 'EPIPE']);

// Drivers append advice aimed at Node.js developers ("try running Node.js with --use-system-ca"); users need the cause only.
export function certificateMessage(raw: string): string {
  const cause = raw.split(';')[0].replace(/^Failed to connect to \S+ - /i, '').trim();
  return tr("The server's certificate is not trusted ({0}).", `${cause.charAt(0).toLowerCase()}${cause.slice(1)}`);
}

/** What a driver's error says. tedious reports a batch that failed in several ways as one error with no message of its own, and the messages in a list. */
export function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const nested = (err as { errors?: unknown[] }).errors;
  if (err.message === '' && Array.isArray(nested) && nested.length > 0) return nested.map(errorText).filter((t) => t !== '').join(' ');
  return err.message;
}

// Drivers report failures differently (SQLSTATE, Node codes, tedious codes); the UI only needs the family.
export function classifyError(err: unknown): ClassifiedError {
  const e = err as { message?: string; code?: string | number } | null;
  const raw = e instanceof Error ? errorText(e) : (e?.message ?? String(err));
  const code = e?.code !== undefined ? String(e.code) : undefined;
  const message = CERTIFICATE.test(code ?? '') || CERTIFICATE.test(raw) ? certificateMessage(raw) : raw;
  let kind: ErrorKind = 'other';
  // SQL Server reports an unknown database as a failed login too, so that check has to come before the auth one.
  if (code === '3D000' || code === 'ER_BAD_DB_ERROR' || /database .* does not exist|cannot open database|unknown database|unable to open database file|ORA-12514|ORA-12505|ORA-12154/i.test(message)) kind = 'database';
  else if (code === '28P01' || code === '28000' || code === 'ELOGIN' || code === 'ER_ACCESS_DENIED_ERROR' || /login failed|password authentication failed|access denied for user|ORA-01017|ORA-28000|ORA-28001/i.test(message)) kind = 'auth';
  else if (CERTIFICATE.test(code ?? '') || CERTIFICATE.test(message)) kind = 'certificate';
  else if (code === 'ETIMEDOUT' || code === 'ETIMEOUT' || /timeout|timed out/i.test(message)) kind = 'timeout';
  else if ((code !== undefined && NETWORK_CODES.has(code)) || /ORA-12541|ORA-12170|ORA-12537|NJS-503|PROTOCOL_CONNECTION_LOST/i.test(`${code ?? ''} ${message}`)) kind = 'network';
  return { message, kind, code };
}
