// The part of IntelliSense that is loaded when it is first needed (dist/intellisense.js, a bundle of its own): half of the
// code of the extension, which nobody pays for until a SQL editor with a connection asks for it. `index.ts` is the shim.
import { SqlFormatter } from './formatter.ts';
import { SqlIntellisense, type IntellisenseDeps } from './provider.ts';

export interface Implementation {
  provider: SqlIntellisense;
  formatter: SqlFormatter;
}

export function create(deps: IntellisenseDeps): Implementation {
  return { provider: new SqlIntellisense(deps), formatter: new SqlFormatter(deps.documents, deps.log) };
}
