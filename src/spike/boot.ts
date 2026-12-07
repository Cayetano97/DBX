// Imported first by extension.ts so loadStart marks the start of module evaluation; used to isolate our own activation cost.
export const loadStart = performance.now();
let evaluated = 0;
let started = 0;
let activated = 0;
const marks: [name: string, ms: number][] = [];

/** Where the time of the activation went: a few named points, in milliseconds since the modules started to load. */
export function mark(name: string): void {
  marks.push([name, performance.now() - loadStart]);
}

/** Every module of the bundle has run its top level. */
export function markEvaluated(): void {
  evaluated = performance.now();
  mark('modules evaluated');
}

/** The host calls activate(); what lies between the two is the host (and the other extensions it is starting), not us. */
export function markActivateStart(): void {
  started = performance.now();
  mark('activate() called');
}

export function markActivated(): void {
  activated = performance.now();
  mark('end');
}

export function activationMarks(): Record<string, number> {
  return Object.fromEntries(marks);
}

/** What the extension itself costs at start-up: its modules evaluated, plus activate(); not the host's time in between. */
export function ownActivationMs(): number {
  return evaluated - loadStart + (activated - started);
}
