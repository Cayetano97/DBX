import {
  DATABASE_LABEL,
  DEFAULT_DATABASE,
  DEFAULT_PORT,
  DEFAULT_USER,
  ENGINE_LABEL,
  SECURITY,
  defaultName,
  isServerEngine,
  newId,
  uniqueName,
  validatePort,
  validateRequired,
  type ConnectionProfile,
} from '../core/profiles.ts';
import type { SshSecret } from '../core/connectionStore.ts';
import type { EngineKind, SslMode } from '../worker/protocol.ts';
import { advancedOf, runAdvancedOptions, withAdvanced, type Advanced } from './advancedOptions.ts';

export interface StepInfo {
  title: string;
  step: number;
  totalSteps: number;
}

export type StepResult<T> = { value: T } | { back: true } | { cancel: true };

export interface PickItem<T extends string> {
  label: string;
  description?: string;
  value: T;
  /** An engine logo as a data URI, supplied by the host side (this module stays VS Code-free). */
  iconPath?: string;
}

// The wizard only talks to this interface, so its logic runs the same under VS Code's quick input and under a scripted test.
export interface Prompter {
  text(info: StepInfo, options: { prompt: string; note?: string; value: string; placeholder?: string; password?: boolean; validate?: (value: string) => string | undefined }): Promise<StepResult<string>>;
  pick<T extends string>(info: StepInfo, options: { placeholder: string; items: PickItem<T>[]; active?: T }): Promise<StepResult<T>>;
}

/** The questions of the wizard, by what each one asks for. */
export type StepKey = 'engine' | 'host' | 'port' | 'database' | 'user' | 'password' | 'security' | 'name' | 'advanced';

/** A part of a connection that can be edited on its own: what the person sees in the list, and the questions that change it. */
export interface EditPart {
  id: 'name' | 'server' | 'database' | 'login' | 'security' | 'advanced' | 'all';
  label: string;
  description: string;
  /** `undefined`: every question. */
  keys?: StepKey[];
}

/** What can be edited on a connection of this engine, to change one thing without going through the eight questions. */
export function editParts(engine: EngineKind): EditPart[] {
  const parts: EditPart[] = [{ id: 'name', label: 'Name', description: 'The name shown in the DBX view', keys: ['name'] }];
  if (isServerEngine(engine)) parts.push({ id: 'server', label: 'Server', description: 'Host name and port', keys: ['host', 'port'] });
  parts.push({ id: 'database', label: engine === 'sqlite' ? 'Database file' : 'Database', description: engine === 'sqlite' ? 'The path of the file' : 'The database the connection is bound to', keys: ['database'] });
  if (isServerEngine(engine)) parts.push({ id: 'login', label: 'User and password', description: 'Who connects (an empty password keeps the saved one)', keys: ['user', 'password'] });
  if (SECURITY[engine] !== 'none') parts.push({ id: 'security', label: 'Connection security', description: 'Encryption and certificate checks', keys: ['security'] });
  parts.push({ id: 'advanced', label: isServerEngine(engine) ? 'Environment, SSH tunnel and limits' : 'Environment and limits', description: 'Label and color, guards, tunnel, certificates and limits', keys: ['advanced'] });
  parts.push({ id: 'all', label: 'Everything', description: 'Go through every question' });
  return parts;
}

export interface WizardOptions {
  /** Profile being edited; the engine cannot change and an empty password keeps the stored one. */
  existing?: ConnectionProfile;
  /** Engine already picked by the caller (the type list of Add Connection); its question is not asked again. */
  chosenEngine?: EngineKind;
  /** Ask only these questions (the rest of `existing` stays as it is). */
  only?: readonly StepKey[];
  /** Answers from an earlier pass, to continue from after a failed connection test. */
  draft?: { profile: ConnectionProfile; password: string; sshSecret?: SshSecret };
  /** Ask the last question, with the options most connections do not need (SSH tunnel, environment, certificates, limits). */
  advanced?: boolean;
  /** Names of the other connections, to keep names unique. */
  takenNames: string[];
}

export interface WizardResult {
  profile: ConnectionProfile;
  /** `undefined` when editing and the password was left empty. */
  password: string | undefined;
  /** What was typed for the SSH tunnel; `undefined` keeps what is saved. */
  sshSecret?: SshSecret;
}

type Security = 'disable' | 'verify' | 'no-verify' | 'encrypt-verify' | 'encrypt-trust' | 'plain';

interface State {
  engine: EngineKind;
  host: string;
  port: string;
  database: string;
  user: string;
  password: string;
  security: Security;
  /** The security was picked (or comes from a saved connection); until then it follows the engine and the host. */
  securityChosen: boolean;
  name: string;
  /** Last name proposed, to tell a name the user typed from one that only needs refreshing after going back. */
  suggestion: string;
  advanced: Advanced;
}

const ENGINES: EngineKind[] = ['pg', 'mssql', 'mysql', 'sqlite', 'oracle'];

const SSL_SECURITY: PickItem<Security>[] = [
  { label: 'No SSL', description: 'Plain connection: the password and the data are not encrypted (for servers on this machine)', value: 'disable' },
  { label: 'SSL, verify certificate', description: 'Recommended for remote servers', value: 'verify' },
  { label: 'SSL, skip certificate verification', description: 'Encrypted, but accepts any certificate', value: 'no-verify' },
];
const MSSQL_SECURITY: PickItem<Security>[] = [
  { label: 'Encrypt, verify certificate', description: 'Default; the server needs a trusted certificate', value: 'encrypt-verify' },
  { label: 'Encrypt, trust server certificate', description: 'Typical for local and development servers', value: 'encrypt-trust' },
  { label: 'No encryption', description: 'Only for networks you trust', value: 'plain' },
];

/** The machine itself: nothing between DBX and the server to listen in. */
const isLoopback = (host: string): boolean => /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i.test(host.trim());

/**
 * What a new connection starts with as its security choice. A plain connection is only proposed for a server on this machine:
 * to any other the password and the data would cross the network unencrypted, so that has to be picked, not accepted.
 */
const initialSecurity = (engine: EngineKind, host: string): Security => (SECURITY[engine] === 'encrypt' ? 'encrypt-verify' : isLoopback(host) ? 'disable' : 'verify');

function securityOf(profile: ConnectionProfile): Security {
  if (SECURITY[profile.engine] === 'ssl') return profile.ssl ?? 'disable';
  if (SECURITY[profile.engine] === 'none') return 'disable';
  if (profile.encrypt === false) return 'plain';
  return profile.trustServerCertificate ? 'encrypt-trust' : 'encrypt-verify';
}

/** A question, and whether it is asked for the engine that is picked now (a SQLite file has no host, port, user or password). */
interface Question {
  key: StepKey;
  applies: () => boolean;
  run: (info: StepInfo) => Promise<StepResult<unknown>>;
}

/** Walks the connection questions; `Back` revisits the previous one. Resolves `undefined` when cancelled. */
export async function runConnectionWizard(prompter: Prompter, options: WizardOptions): Promise<WizardResult | undefined> {
  const { existing, draft } = options;
  const seed = draft?.profile ?? existing;
  const fresh = options.chosenEngine ?? 'pg';
  const state: State = seed
    ? {
        engine: seed.engine,
        host: seed.host,
        port: String(seed.port),
        database: seed.database,
        user: seed.user,
        password: draft?.password ?? '',
        security: securityOf(seed),
        securityChosen: true,
        name: seed.name,
        suggestion: '',
        advanced: { ...advancedOf(seed), ...(draft?.sshSecret ? { sshSecret: draft.sshSecret } : {}) },
      }
    : { engine: fresh, host: 'localhost', port: String(DEFAULT_PORT[fresh]), database: DEFAULT_DATABASE[fresh], user: DEFAULT_USER[fresh], password: '', security: 'disable', securityChosen: false, name: '', suggestion: '', advanced: {} };
  const title = existing ? `Edit connection: ${existing.name}` : 'Add connection';
  const taken = new Set(options.takenNames);

  const always = (): boolean => true;
  const server = (): boolean => isServerEngine(state.engine);
  const text = (key: 'host' | 'port' | 'database' | 'user', prompt: () => string, validate: () => (v: string) => string | undefined, applies: () => boolean): Question => ({
    key,
    applies,
    run: async (info) => {
      const result = await prompter.text(info, { prompt: prompt(), value: state[key], validate: validate() });
      if ('value' in result) state[key] = result.value.trim();
      return result;
    },
  });

  const steps: Question[] = [];
  if (!existing && !options.chosenEngine) {
    steps.push({
      key: 'engine',
      applies: always,
      run: async (info) => {
        const result = await prompter.pick<EngineKind>(info, {
          placeholder: 'Database engine',
          items: ENGINES.map((value) => ({ label: ENGINE_LABEL[value], value })),
          active: state.engine,
        });
        if ('value' in result && result.value !== state.engine) {
          // New engine, new defaults, unless the user already typed something else.
          const previous = state.engine;
          state.engine = result.value;
          if (state.port === String(DEFAULT_PORT[previous])) state.port = String(DEFAULT_PORT[state.engine]);
          if (state.database === DEFAULT_DATABASE[previous]) state.database = DEFAULT_DATABASE[state.engine];
          if (state.user === DEFAULT_USER[previous]) state.user = DEFAULT_USER[state.engine];
          state.securityChosen = false;
        }
        return result;
      },
    });
  }
  steps.push(
    text('host', () => 'Server host name or address', () => validateRequired('Host'), server),
    text('port', () => 'Port', () => validatePort, server),
    text('database', () => DATABASE_LABEL[state.engine], () => validateRequired(state.engine === 'sqlite' ? 'Path' : 'Database'), always),
    text('user', () => 'User name', () => validateRequired('User'), server),
    {
      key: 'password',
      applies: server,
      run: async (info) => {
        const result = await prompter.text(info, {
          prompt: existing ? 'Password (empty keeps the saved one)' : 'Password (saved in the system keychain; empty if none)',
          value: state.password,
          password: true,
        });
        if ('value' in result) state.password = result.value;
        return result;
      },
    },
    {
      key: 'security',
      applies: () => SECURITY[state.engine] !== 'none',
      run: async (info) => {
        const items = SECURITY[state.engine] === 'ssl' ? SSL_SECURITY : MSSQL_SECURITY;
        const current = state.securityChosen ? state.security : initialSecurity(state.engine, state.host);
        const result = await prompter.pick<Security>(info, { placeholder: 'Connection security', items, active: items.some((i) => i.value === current) ? current : items[0].value });
        if ('value' in result) {
          state.security = result.value;
          state.securityChosen = true;
        }
        return result;
      },
    },
    {
      key: 'name',
      applies: always,
      run: async (info) => {
        const own = existing?.name;
        const suggestion = uniqueName(defaultName(state.engine, state.host, state.database), taken);
        const typed = state.name !== '' && state.name !== state.suggestion;
        const result = await prompter.text(info, {
          prompt: 'Name shown in the DBX view',
          value: typed ? state.name : suggestion,
          validate: (value) => (value.trim() === '' ? 'Name is required' : value.trim() !== own && taken.has(value.trim()) ? 'Another connection already uses this name' : undefined),
        });
        state.suggestion = suggestion;
        if ('value' in result) state.name = result.value.trim();
        return result;
      },
    },
  );
  if (options.advanced) {
    steps.push({
      key: 'advanced',
      applies: always,
      run: async (info) => {
        const result = await runAdvancedOptions(prompter, info, state.engine, state.advanced);
        if ('value' in result) {
          state.advanced = result.value;
          return { value: undefined };
        }
        return result;
      },
    });
  }

  // Editing one part: only its questions are asked, and the rest of the connection stays as it was.
  if (options.only && existing) {
    const wanted = new Set<StepKey>(options.only);
    for (let i = steps.length - 1; i >= 0; i--) if (!wanted.has(steps[i].key)) steps.splice(i, 1);
  }
  if (!steps.some((q) => q.applies())) return undefined; // (nothing of what was asked for applies to this engine)

  // Back goes to the previous question that is asked, and Next to the next: the ones that do not apply are not stops.
  const move = (from: number, direction: 1 | -1): number => {
    let to = from + direction;
    while (to >= 0 && to < steps.length && !steps[to].applies()) to += direction;
    return to < 0 ? from : to;
  };
  let index = steps[0].applies() ? 0 : move(0, 1);
  while (index < steps.length) {
    const asked = steps.filter((q) => q.applies());
    const result = await steps[index].run({ title, step: asked.indexOf(steps[index]) + 1, totalSteps: asked.length });
    if ('cancel' in result) return undefined;
    index = move(index, 'back' in result ? -1 : 1);
  }

  const remote = isServerEngine(state.engine);
  const profile: ConnectionProfile = {
    id: existing?.id ?? draft?.profile.id ?? newId(),
    name: state.name,
    engine: state.engine,
    host: remote ? state.host : '',
    port: remote ? Number(state.port) : 0,
    database: state.database,
    user: remote ? state.user : '',
  };
  if (SECURITY[state.engine] === 'ssl') profile.ssl = state.security as SslMode;
  else if (SECURITY[state.engine] === 'encrypt') {
    profile.encrypt = state.security !== 'plain';
    profile.trustServerCertificate = state.security === 'encrypt-trust';
  }
  if (seed?.group) profile.group = seed.group;
  // What the questions did not ask about (the color of a connection edited here, its limits…) is kept, not dropped.
  const { sshSecret, ...chosen } = state.advanced;
  const password = !remote ? '' : existing && state.password === '' ? undefined : state.password;
  return { profile: withAdvanced(profile, chosen), password, ...(sshSecret ? { sshSecret } : {}) };
}
