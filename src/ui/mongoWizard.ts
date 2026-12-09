// The questions for a MongoDB connection: standard or SRV address, host, port, user and password, the authentication database, the database to start in,
// security and name, then the same menu of options as the other engines (SSH tunnel, environment and safety, certificates) without the SQL limits.
import type { SshSecret } from '../core/connectionStore.ts';
import { newId, uniqueName, validatePort, validateRequired } from '../core/profiles.ts';
import { DEFAULT_MONGO_PORT, type MongoProfile } from '../mongo/profile.ts';
import type { SslMode } from '../worker/protocol.ts';
import { runAdvancedOptions, type Advanced } from './advancedOptions.ts';
import type { PickItem, Prompter, StepInfo, StepResult } from './wizard.ts';

export interface MongoWizardOptions {
  existing?: MongoProfile;
  /** Answers from an earlier pass, to continue from after a failed connection test. */
  draft?: { profile: MongoProfile; password: string; sshSecret?: SshSecret };
  takenNames: string[];
  /** Values read from a `mongodb://` URL: the first questions start with them. */
  start?: { profile: MongoProfile; password: string };
}

export interface MongoWizardResult {
  profile: MongoProfile;
  /** `undefined` when editing and the password was left empty. */
  password: string | undefined;
  sshSecret?: SshSecret;
}

const SECURITY: PickItem<SslMode>[] = [
  { label: 'No TLS', description: 'Plain connection: the password and the data are not encrypted (for servers on this machine)', value: 'disable' },
  { label: 'TLS, verify certificate', description: 'Recommended for remote servers', value: 'verify' },
  { label: 'TLS, skip certificate verification', description: 'Encrypted, but accepts any certificate', value: 'no-verify' },
];

const KINDS: PickItem<'standard' | 'srv'>[] = [
  { label: 'Host and port', description: 'A server, or the members of a replica set (mongodb://)', value: 'standard' },
  { label: 'SRV record', description: 'A cluster found by its DNS name, like MongoDB Atlas (mongodb+srv://)', value: 'srv' },
];

const isLoopback = (host: string): boolean => /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i.test(host.trim());

interface Question {
  /** A question that does not apply to the answers so far is skipped, going forward and going back. */
  applies?: () => boolean;
  run: (info: StepInfo) => Promise<StepResult<unknown>>;
}

export async function runMongoWizard(prompter: Prompter, options: MongoWizardOptions): Promise<MongoWizardResult | undefined> {
  const { existing, draft, start } = options;
  const seed = draft?.profile ?? existing ?? start?.profile;
  const state = {
    kind: (seed?.srv ? 'srv' : 'standard') as 'standard' | 'srv',
    host: seed?.host ?? 'localhost',
    port: String(seed?.port ?? DEFAULT_MONGO_PORT),
    user: seed?.user ?? '',
    password: draft?.password ?? start?.password ?? '',
    authSource: seed?.authSource ?? '',
    database: seed?.database ?? '',
    security: (seed?.ssl ?? 'disable') as SslMode,
    securityChosen: seed !== undefined,
    name: seed?.name ?? '',
    suggestion: '',
    advanced: {
      ...(seed?.ssh ? { ssh: { ...seed.ssh } } : {}),
      ...(seed?.sslCa ? { sslCa: seed.sslCa } : {}),
      ...(seed?.sslCert ? { sslCert: seed.sslCert } : {}),
      ...(seed?.sslKey ? { sslKey: seed.sslKey } : {}),
      ...(seed?.environment ? { environment: seed.environment } : {}),
      ...(seed?.color ? { color: seed.color } : {}),
      ...(seed?.confirmWrites ? { confirmWrites: true } : {}),
      ...(seed?.readOnly ? { readOnly: true } : {}),
      ...(draft?.sshSecret ? { sshSecret: draft.sshSecret } : {}),
    } as Advanced,
    replicaSet: seed?.replicaSet,
    pageSize: seed?.pageSize,
  };
  const title = existing ? `Edit MongoDB connection: ${existing.name}` : 'Add MongoDB connection';
  const taken = new Set(options.takenNames);
  /** One host with no port of its own: the port question belongs to it. */
  const singleHost = (): boolean => state.kind === 'standard' && !state.host.includes(',') && !/:\d+$/.test(state.host);

  const text = (key: 'host' | 'port' | 'user' | 'authSource' | 'database', prompt: string, validate: ((v: string) => string | undefined) | undefined, applies?: () => boolean): Question => ({
    ...(applies ? { applies } : {}),
    run: async (info) => {
      const result = await prompter.text(info, { prompt, value: state[key], ...(validate ? { validate } : {}) });
      if ('value' in result) state[key] = result.value.trim();
      return result;
    },
  });

  const steps: Question[] = [
    {
      run: async (info) => {
        const result = await prompter.pick<'standard' | 'srv'>(info, { placeholder: 'How to reach the server', items: KINDS, active: state.kind });
        if ('value' in result) state.kind = result.value;
        return result;
      },
    },
    {
      run: async (info) => {
        const result = await prompter.text(info, {
          prompt: state.kind === 'srv' ? 'DNS name of the cluster (cluster0.abcde.mongodb.net)' : 'Server host name or address (host, host:port; several separated by commas for a replica set)',
          value: state.host,
          validate: (v) => validateRequired('Host')(v) ?? (state.kind === 'srv' && /[,:/]/.test(v) ? 'An SRV name is only a host name, with no port or commas' : undefined),
        });
        if ('value' in result) state.host = result.value.trim();
        return result;
      },
    },
    text('port', 'Port', validatePort, singleHost),
    text('user', 'User name (empty if the server needs none)', undefined),
    {
      applies: () => state.user !== '',
      run: async (info) => {
        const result = await prompter.text(info, { prompt: existing ? 'Password (empty keeps the saved one)' : 'Password (saved in the system keychain)', value: state.password, password: true });
        if ('value' in result) state.password = result.value;
        return result;
      },
    },
    text('authSource', 'Authentication database (empty: the default, which is admin when there is a user)', undefined, () => state.user !== ''),
    text('database', 'Database to start in (empty: the tree lists every database)', undefined),
    {
      run: async (info) => {
        const current = state.securityChosen ? state.security : state.kind === 'srv' ? 'verify' : isLoopback(state.host) ? 'disable' : 'verify';
        const result = await prompter.pick<SslMode>(info, { placeholder: 'Connection security', items: SECURITY, active: current });
        if ('value' in result) {
          state.security = result.value;
          state.securityChosen = true;
        }
        return result;
      },
    },
    {
      run: async (info) => {
        const first = state.host.split(',')[0].trim();
        const suggestion = uniqueName(`${first}${state.kind === 'standard' && singleHost() && Number(state.port) !== DEFAULT_MONGO_PORT ? `:${state.port}` : ''} (MongoDB${state.database ? ` ${state.database}` : ''})`, taken);
        const typed = state.name !== '' && state.name !== state.suggestion;
        const result = await prompter.text(info, {
          prompt: 'Name shown in the DBX view',
          value: typed ? state.name : suggestion,
          validate: (value) => (value.trim() === '' ? 'Name is required' : value.trim() !== existing?.name && taken.has(value.trim()) ? 'Another connection already uses this name' : undefined),
        });
        state.suggestion = suggestion;
        if ('value' in result) state.name = result.value.trim();
        return result;
      },
    },
    {
      run: async (info) => {
        const result = await runAdvancedOptions(prompter, info, 'pg', state.advanced, { limits: false });
        if ('value' in result) {
          state.advanced = result.value;
          return { value: undefined };
        }
        return result;
      },
    },
  ];

  const active = (): Question[] => steps.filter((s) => s.applies?.() !== false);
  let index = 0;
  while (index < steps.length) {
    const step = steps[index];
    if (step.applies && !step.applies()) {
      index++;
      continue;
    }
    // the numbers the person sees count only the questions that are asked
    const asked = active();
    const result = await step.run({ title, step: asked.indexOf(step) + 1, totalSteps: asked.length });
    if ('cancel' in result) return undefined;
    if ('back' in result) {
      index--;
      while (index > 0 && steps[index].applies && !steps[index].applies?.()) index--;
      index = Math.max(0, index);
    } else index++;
  }

  const { sshSecret, ...chosen } = state.advanced;
  const srv = state.kind === 'srv';
  const profile: MongoProfile = {
    id: existing?.id ?? draft?.profile.id ?? newId(),
    name: state.name,
    engine: 'mongodb',
    host: state.host,
    port: singleHost() ? Number(state.port) : DEFAULT_MONGO_PORT,
    ...(srv ? { srv: true } : {}),
    user: state.user,
    ...(state.user !== '' && state.authSource !== '' ? { authSource: state.authSource } : {}),
    database: state.database,
    ...(state.replicaSet ? { replicaSet: state.replicaSet } : {}),
    ssl: state.security,
    ...(chosen.sslCa ? { sslCa: chosen.sslCa } : {}),
    ...(chosen.sslCert ? { sslCert: chosen.sslCert } : {}),
    ...(chosen.sslKey ? { sslKey: chosen.sslKey } : {}),
    ...(chosen.ssh ? { ssh: chosen.ssh } : {}),
    ...(chosen.readOnly ? { readOnly: true } : {}),
    ...(chosen.confirmWrites ? { confirmWrites: true } : {}),
    ...(chosen.environment ? { environment: chosen.environment } : {}),
    ...(chosen.color ? { color: chosen.color } : {}),
    ...(seed?.group ? { group: seed.group } : {}),
    ...(state.pageSize ? { pageSize: state.pageSize } : {}),
  };
  const password = state.user === '' ? '' : existing && state.password === '' ? undefined : state.password;
  return { profile, password, ...(sshSecret ? { sshSecret } : {}) };
}
