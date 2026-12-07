// Parameter help for the call the cursor is inside: the signatures of the function (built in, or the schema's own, one per
// overload), and which parameter the cursor is at. Pure: no VS Code.
import type { Dialect } from '../sql/tokenize.ts';
import { analyze, callAt, fold } from './analyze.ts';
import { catalogName, type CatalogView } from './resolve.ts';
import { builtinFunction } from './vocab.ts';

export interface Signature {
  /** `name(a integer, b text) → integer` */
  label: string;
  doc?: string;
  /** Each parameter as `[start, end)` inside the label. */
  params: [number, number][];
}

export interface SignatureHelpInfo {
  signatures: Signature[];
  /** The signature that fits the number of arguments written so far. */
  active: number;
  /** The parameter the cursor is at. */
  param: number;
}

/** Splits a parameter list at the commas that are not inside parentheses, brackets or quotes. */
export function splitParams(args: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < args.length; i++) {
    const c = args[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) {
      out.push(args.slice(start, i).trim());
      start = i + 1;
    }
  }
  const rest = args.slice(start).trim();
  if (rest !== '' || out.length > 0) out.push(rest);
  return out.filter((p) => p !== '');
}

export function makeSignature(name: string, args: string, returns: string, doc?: string): Signature {
  const params = splitParams(args);
  let label = `${name}(`;
  const ranges: [number, number][] = [];
  params.forEach((p, i) => {
    if (i > 0) label += ', ';
    ranges.push([label.length, label.length + p.length]);
    label += p;
  });
  label += ')';
  if (returns) label += ` → ${returns}`;
  return { label, doc, params: ranges };
}

export async function signatureAt(text: string, offset: number, dialect: Dialect, cat: CatalogView): Promise<SignatureHelpInfo | undefined> {
  const a = analyze(text, offset, dialect);
  if (a.slot === 'none') return undefined;
  const call = callAt(a.parsed, a.k);
  if (!call || call.path.length === 0) return undefined;
  const name = call.path[call.path.length - 1];
  const signatures: Signature[] = [];

  if (call.path.length === 1) {
    const known = builtinFunction(dialect, name.text);
    if (known) signatures.push(makeSignature(known.name, known.args, known.returns, known.doc));
  }
  if (cat.ready) {
    const add = async (schemas: string[]): Promise<void> => {
      for (const schema of schemas) {
        for (const fn of await cat.functions(schema)) {
          if (fold(dialect, { text: fn.name, quoted: false }) === fold(dialect, name)) signatures.push(makeSignature(fn.name, fn.args, fn.returns));
        }
      }
    };
    if (call.path.length >= 2) await add([catalogName(dialect, call.path[call.path.length - 2])]);
    else {
      // The schemas the tree shows; the system ones (pg_catalog) only for what the built-in list does not describe, or the
      // same function would be shown twice, once with names for its parameters and once with their types.
      const [context, shown] = await Promise.all([cat.context(), cat.schemas()]);
      const searched = context?.searchPath ?? [];
      await add(searched.filter((s) => shown.includes(s)));
      if (signatures.length === 0) await add(searched.filter((s) => !shown.includes(s)));
    }
  }
  if (signatures.length === 0) return undefined;

  const variadic = (s: Signature): boolean => s.label.includes('...');
  const fits = signatures.findIndex((s) => s.params.length > call.arg || variadic(s));
  const active = fits >= 0 ? fits : 0;
  const last = signatures[active].params.length - 1;
  const param = variadic(signatures[active]) && call.arg > last ? last : call.arg;
  return { signatures, active, param };
}
