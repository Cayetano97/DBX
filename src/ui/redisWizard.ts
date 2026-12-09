// The questions for a Redis connection: server, port, user (most servers have none), password, database number, security and name, then the same menu of
// options as the other engines (SSH tunnel, environment and safety, certificates) without the SQL limits. Runs under the same prompter as the SQL wizard.
import type { SshSecret } from '../core/connectionStore.ts';
import { newId, uniqueName, validatePort, validateRequired } from '../core/profiles.ts';
import { DEFAULT_REDIS_PORT, type RedisProfile } from '../redis/profile.ts';
import type { SslMode } from '../worker/protocol.ts';
import { runAdvancedOptions, type Advanced } from './advancedOptions.ts';
import type { PickItem, Prompter, StepInfo, StepResult } from './wizard.ts';

export interface RedisWizardOptions {
  existing?: RedisProfile;
  /** Answers from an earlier pass, to continue from after a failed connection test. */
  draft?: { profile: RedisProfile; password: string; sshSecret?: SshSecret };
  takenNames: string[];
  /** Values read from a `redis://` URL: the first questions start with them. */
  start?: { profile: RedisProfile; password: string };
}

export interface RedisWizardResult {
  profile: RedisProfile;
  /** `undefined` when editing and the password was left empty. */
  password: string | undefined;
  sshSecret?: SshSecret;
}

const SECURITY: PickItem<SslMode>[] = [
  { label: 'No TLS', description: 'Plain connection: the password and the data are not encrypted (for servers on this machine)', value: 'disable' },
  { label: 'TLS, verify certificate', description: 'Recommended for remote servers', value: 'verify' },
  { label: 'TLS, skip certificate verification', description: 'Encrypted, but accepts any certificate', value: 'no-verify' },
];

const isLoopback = (host: string): boolean => /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i.test(host.trim());

const validateDatabase = (value: string): string | undefined => (/^\d{1,3}$/.test(value.trim()) && Number(value) <= 255 ? undefined : 'A whole number from 0 to 255 (0 to 15 on a default server)');

/** Redis keys its connections by name; a short readable default. */
const defaultRedisName = (host: string, port: number, database: number): string => `${host}${port === DEFAULT_REDIS_PORT ? '' : `:${port}`} (Redis${database === 0 ? '' : ` db${database}`})`;

interface Question {
  run: (info: StepInfo) => Promise<StepResult<unknown>>;
}

export async function runRedisWizard(prompter: Prompter, options: RedisWizardOptions): Promise<RedisWizardResult | undefined> {
  const { existing, draft, start } = options;
  const seed = draft?.profile ?? existing ?? start?.profile;
  const state = {
    host: seed?.host ?? 'localhost',
    port: String(seed?.port ?? DEFAULT_REDIS_PORT),
    user: seed?.user ?? '',
    password: draft?.password ?? start?.password ?? '',
    database: String(seed?.database ?? 0),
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
    keyDelimiter: seed?.keyDelimiter,
    scanLimit: seed?.scanLimit,
  };
  const title = existing ? `Edit Redis connection: ${existing.name}` : 'Add Redis connection';
  const taken = new Set(options.takenNames);

  const text = (key: 'host' | 'port' | 'user' | 'database', prompt: string, validate: ((v: string) => string | undefined) | undefined, extra: { placeholder?: string } = {}): Question => ({
    run: async (info) => {
      const result = await prompter.text(info, { prompt, value: state[key], ...(validate ? { validate } : {}), ...extra });
      if ('value' in result) state[key] = result.value.trim();
      return result;
    },
  });

  const steps: Question[] = [
    text('host', 'Server host name or address', validateRequired('Host')),
    text('port', 'Port', validatePort),
    text('user', 'ACL user name (empty for the default user: most servers have no other)', undefined),
    {
      run: async (info) => {
        const result = await prompter.text(info, { prompt: existing ? 'Password (empty keeps the saved one)' : 'Password (saved in the system keychain; empty if none)', value: state.password, password: true });
        if ('value' in result) state.password = result.value;
        return result;
      },
    },
    text('database', 'Database number to start in (the tree lists every database that has keys)', validateDatabase),
    {
      run: async (info) => {
        const current = state.securityChosen ? state.security : isLoopback(state.host) ? 'disable' : 'verify';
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
        const suggestion = uniqueName(defaultRedisName(state.host, Number(state.port), Number(state.database)), taken);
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

  let index = 0;
  while (index < steps.length) {
    const result = await steps[index].run({ title, step: index + 1, totalSteps: steps.length });
    if ('cancel' in result) return undefined;
    index = 'back' in result ? Math.max(0, index - 1) : index + 1;
  }

  const { sshSecret, ...chosen } = state.advanced;
  const profile: RedisProfile = {
    id: existing?.id ?? draft?.profile.id ?? newId(),
    name: state.name,
    engine: 'redis',
    host: state.host,
    port: Number(state.port),
    database: Number(state.database),
    user: state.user,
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
    ...(state.keyDelimiter ? { keyDelimiter: state.keyDelimiter } : {}),
    ...(state.scanLimit ? { scanLimit: state.scanLimit } : {}),
  };
  const password = existing && state.password === '' ? undefined : state.password;
  return { profile, password, ...(sshSecret ? { sshSecret } : {}) };
}
