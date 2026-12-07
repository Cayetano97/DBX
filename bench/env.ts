import { readFileSync } from 'node:fs';

export const COLUMNS =
  'id, customer_id, order_no, status, amount, qty, price, is_active, created_at, updated_at, birth_date, email, name, city, country, notes, payload, uid, score, ref_id';

export const TOTAL_ROWS = 10_000_000;
export const WINDOW = 200;
export const CHECKPOINT_STEP = 10_000;

export function devEnv(): Record<string, string> {
  const text = readFileSync(new URL('../dev/.env', import.meta.url), 'utf8');
  const entries = text
    .split(/\r?\n/)
    .filter((line) => line.includes('=') && !line.startsWith('#'))
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)] as const);
  return Object.fromEntries(entries);
}
