import { encodeRows } from '../../src/shared/codec.ts';
import { COLUMN_COUNT, makeRows } from '../data.ts';

interface Request {
  id: number;
  start: number;
  count: number;
  latency: number;
}

const scope = self as unknown as Worker;

scope.onmessage = (e: MessageEvent<Request>) => {
  const { id, start, count, latency } = e.data;
  setTimeout(() => {
    const buffer = encodeRows(makeRows(count, start + 1), COLUMN_COUNT);
    scope.postMessage({ id, buffer }, [buffer]);
  }, latency);
};
