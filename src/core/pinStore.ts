/** What the store needs of VS Code's `Memento` (global state), so it can be tested with a plain object. */
export interface Memento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** A table or view the person pinned: the connection and database it was pinned in, since the same name can exist in another. */
export interface Pin {
  conn: string;
  database: string;
  schema: string;
  name: string;
}

const KEY = 'dbx.pins';
const SEP = '\u0001';

export const pinKey = (pin: Pin): string => [pin.conn, pin.database, pin.schema, pin.name].join(SEP);

const isPin = (value: unknown): value is Pin => {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.conn === 'string' && typeof v.database === 'string' && typeof v.schema === 'string' && typeof v.name === 'string';
};

/** The pinned tables, in the order they were pinned, kept in the editor's global state (they follow the person to every window). */
export class PinStore {
  private readonly memento: Memento;
  private readonly listeners = new Set<() => void>();
  private pins: Pin[];

  constructor(memento: Memento) {
    this.memento = memento;
    const saved = memento.get<{ v?: number; pins?: unknown }>(KEY);
    const seen = new Set<string>();
    this.pins = (saved?.v === 1 && Array.isArray(saved.pins) ? saved.pins : []).filter(isPin).filter((pin) => {
      const key = pinKey(pin);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** Calls `listener` whenever the pins change; returns what stops it. */
  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  /** The pins of a connection's database, in the order they were made. */
  list(conn: string, database: string): Pin[] {
    return this.pins.filter((pin) => pin.conn === conn && pin.database === database);
  }

  has(pin: Pin): boolean {
    const key = pinKey(pin);
    return this.pins.some((p) => pinKey(p) === key);
  }

  /** Pins what is not pinned yet; resolves to how many were added. */
  async add(pins: readonly Pin[]): Promise<number> {
    const fresh: Pin[] = [];
    for (const pin of pins) if (!this.has(pin) && !fresh.some((p) => pinKey(p) === pinKey(pin))) fresh.push({ conn: pin.conn, database: pin.database, schema: pin.schema, name: pin.name });
    if (fresh.length === 0) return 0;
    this.pins = [...this.pins, ...fresh];
    await this.save();
    return fresh.length;
  }

  async remove(pins: readonly Pin[]): Promise<void> {
    const gone = new Set(pins.map(pinKey));
    const kept = this.pins.filter((pin) => !gone.has(pinKey(pin)));
    if (kept.length === this.pins.length) return;
    this.pins = kept;
    await this.save();
  }

  /** Unpins everything of a connection's database, or of the whole connection when no database is given (the connection was removed). */
  async clear(conn: string, database?: string): Promise<void> {
    const kept = this.pins.filter((pin) => pin.conn !== conn || (database !== undefined && pin.database !== database));
    if (kept.length === this.pins.length) return;
    this.pins = kept;
    await this.save();
  }

  private async save(): Promise<void> {
    await this.memento.update(KEY, { v: 1, pins: this.pins });
    for (const listener of [...this.listeners]) listener();
  }
}
