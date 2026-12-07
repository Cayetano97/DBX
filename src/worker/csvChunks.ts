// CSV the server wrote (PostgreSQL's COPY ... TO STDOUT) as it arrives, in pieces of any size: the lines are counted and, when the file is
// to have CRLF, ended with it. A line ends at a line break that is not inside quotes, which is told by the quotes alone (a quote inside
// a quoted field is doubled, so every quote flips the state); a line break in a field stays as the server wrote it. Pure.

export interface ChunkState {
  /** Whether the end of the last piece was inside a quoted field. */
  inQuote: boolean;
}

const LF = 10;
const QUOTE = 34;

/**
 * The piece with its lines ended the way the file wants them, and how many lines ended in it. `state` is carried from one piece to the next.
 * Moves from one quote or line break to the next instead of looking at every byte.
 */
export function endLines(state: ChunkState, chunk: Buffer, crlf: boolean): { out: Buffer; lines: number } {
  const cuts: number[] = [];
  let nl = chunk.indexOf(LF);
  let nq = chunk.indexOf(QUOTE);
  let inQuote = state.inQuote;
  for (;;) {
    if (inQuote) {
      if (nq < 0) break;
      inQuote = false;
      const from = nq + 1;
      nq = chunk.indexOf(QUOTE, from);
      if (nl >= 0 && nl < from) nl = chunk.indexOf(LF, from);
    } else {
      if (nl < 0 && nq < 0) break;
      if (nl >= 0 && (nq < 0 || nl < nq)) {
        cuts.push(nl);
        nl = chunk.indexOf(LF, nl + 1);
      } else {
        inQuote = true;
        const from = nq + 1;
        nq = chunk.indexOf(QUOTE, from);
        if (nl >= 0 && nl < from) nl = chunk.indexOf(LF, from);
      }
    }
  }
  state.inQuote = inQuote;
  if (!crlf || cuts.length === 0) return { out: chunk, lines: cuts.length };
  const out = Buffer.allocUnsafe(chunk.length + cuts.length);
  let from = 0;
  let at = 0;
  for (const cut of cuts) {
    at += chunk.copy(out, at, from, cut);
    out[at++] = 13;
    out[at++] = LF;
    from = cut + 1;
  }
  chunk.copy(out, at, from);
  return { out, lines: cuts.length };
}
