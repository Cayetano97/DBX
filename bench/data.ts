import type { Cell } from '../src/shared/codec.ts';

export const COLUMN_COUNT = 20;

const NAMES = ['Ana', 'Luis', 'Marta', 'Pedro', 'Lucía', 'Jorge', 'Inés', 'Raúl', 'Zoë', '李雷'];
const SURNAMES = ['García', 'Pérez', 'López', 'Martín', 'Sánchez', 'Gómez', 'Ruiz', 'Díaz', 'Müller', '王'];
const CITIES = ['Madrid', 'Barcelona', 'Valencia', 'Sevilla', 'Bilbao', 'Málaga', 'Zaragoza', 'Murcia', 'Vigo', 'Gijón'];
const COUNTRIES = ['ES', 'FR', 'DE', 'IT', 'PT', 'GB', 'US', 'MX', 'AR', 'CL'];
const STATUSES = ['new', 'paid', 'shipped', 'cancelled', 'refunded'];

export const COLUMN_NAMES = [
  'id', 'customer_id', 'order_no', 'status', 'amount', 'qty', 'price', 'is_active', 'created_at', 'updated_at',
  'birth_date', 'email', 'name', 'city', 'country', 'notes', 'payload', 'uid', 'score', 'ref_id',
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hex = (n: number, width: number) => n.toString(16).padStart(width, '0').slice(-width);

// Rows shaped like the text-protocol output of the bench_rows table seeded in dev/sql.
export function makeRows(count: number, startId = 1, seed = 1): Cell[][] {
  const rnd = mulberry32(seed + startId);
  const pick = (a: string[]) => a[Math.floor(rnd() * a.length)];
  const rows: Cell[][] = new Array(count);
  for (let i = 0; i < count; i++) {
    const id = startId + i;
    rows[i] = [
      String(id),
      String(Math.floor(rnd() * 100000)),
      `ORD-${String(id).padStart(10, '0')}`,
      pick(STATUSES),
      (rnd() * 10000).toFixed(2),
      String(1 + Math.floor(rnd() * 99)),
      String(rnd() * 500),
      rnd() < 0.8 ? 't' : 'f',
      '2021-05-17 13:22:01.123456+00',
      '2022-01-02 03:04:05.678901',
      rnd() < 0.05 ? null : '1980-03-04',
      rnd() < 0.1 ? null : `user${id}@example.com`,
      `${pick(NAMES)} ${pick(SURNAMES)}`,
      pick(CITIES),
      pick(COUNTRIES),
      rnd() < 0.3 ? null : 'lorem ipsum dolor sit amet '.repeat(1 + Math.floor(rnd() * 8)).slice(0, 1 + Math.floor(rnd() * 200)),
      `{"k": ${id}, "tag": "x${id % 100}"}`,
      `${hex(rnd() * 0xffffffff, 8)}-${hex(rnd() * 0xffff, 4)}-4${hex(rnd() * 0xfff, 3)}-a${hex(rnd() * 0xfff, 3)}-${hex(rnd() * 0xffffffff, 8)}${hex(rnd() * 0xffff, 4)}`,
      String(Math.floor(rnd() * 30000)),
      rnd() < 0.5 ? null : String(id * 3),
    ];
  }
  return rows;
}
