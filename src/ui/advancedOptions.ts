import type { SshSecret } from '../core/connectionStore.ts';
import { ENVIRONMENT_PRESETS, PROFILE_COLORS, SECURITY, presetOf, validatePort, type ConnectionLimits, type ConnectionProfile, type EnvironmentPreset, type ProfileColor, type Safety, type SshTunnel } from '../core/profiles.ts';
import type { EngineKind } from '../worker/protocol.ts';
import type { PickItem, Prompter, StepInfo, StepResult } from './wizard.ts';

/** What the wizard's last question (the options most connections do not need) edits. */
export interface Advanced {
  ssh?: SshTunnel;
  /** What was typed for the tunnel in this run; `undefined` keeps what is saved. */
  sshSecret?: SshSecret;
  sslCa?: string;
  sslCert?: string;
  sslKey?: string;
  environment?: string;
  color?: ProfileColor;
  confirmWrites?: boolean;
  readOnly?: boolean;
  limits?: ConnectionLimits;
}

export const advancedOf = (p: ConnectionProfile): Advanced => ({
  ...(p.ssh ? { ssh: { ...p.ssh } } : {}),
  ...(p.sslCa ? { sslCa: p.sslCa } : {}),
  ...(p.sslCert ? { sslCert: p.sslCert } : {}),
  ...(p.sslKey ? { sslKey: p.sslKey } : {}),
  ...(p.environment ? { environment: p.environment } : {}),
  ...(p.color ? { color: p.color } : {}),
  ...(p.confirmWrites ? { confirmWrites: true } : {}),
  ...(p.readOnly ? { readOnly: true } : {}),
  ...(p.limits ? { limits: { ...p.limits } } : {}),
});

/** Puts what was chosen on a profile, taking off what was switched off. */
export function withAdvanced(profile: ConnectionProfile, a: Advanced): ConnectionProfile {
  const { ssh, sslCa, sslCert, sslKey, environment, color, confirmWrites, readOnly, limits, ...rest } = profile;
  void [ssh, sslCa, sslCert, sslKey, environment, color, confirmWrites, readOnly, limits];
  const out: ConnectionProfile = { ...rest };
  if (a.ssh) out.ssh = a.ssh;
  if (a.sslCa) out.sslCa = a.sslCa;
  if (a.sslCert) out.sslCert = a.sslCert;
  if (a.sslKey) out.sslKey = a.sslKey;
  if (a.environment) out.environment = a.environment;
  if (a.color) out.color = a.color;
  if (a.confirmWrites) out.confirmWrites = true;
  if (a.readOnly) out.readOnly = true;
  if (a.limits && Object.keys(a.limits).length > 0) out.limits = a.limits;
  return out;
}

type Section = 'done' | 'ssh' | 'safety' | 'tls' | 'limits';

const fileOk = (what: string) => (value: string): string | undefined => (value.length > 400 ? `${what} is too long` : undefined);
const positiveOrEmpty = (value: string): string | undefined => (value.trim() === '' || /^[1-9]\d{0,8}$/.test(value.trim()) ? undefined : 'Enter a whole number greater than 0, or leave it empty');

/**
 * The menu of options behind "Done": SSH tunnel, environment and safety, certificates and limits. Each section asks its questions
 * and comes back to the menu; Back inside a section drops that section's answers.
 */
export async function runAdvancedOptions(prompter: Prompter, info: StepInfo, engine: EngineKind, start: Advanced, offer: { limits?: boolean } = {}): Promise<StepResult<Advanced>> {
  let a: Advanced = { ...start };
  const server = engine !== 'sqlite';
  for (;;) {
    const items: PickItem<Section>[] = [{ label: 'Done', description: 'Test and save the connection', value: 'done' }];
    if (server) items.push({ label: 'SSH tunnel', description: a.ssh ? `through ${a.ssh.user}@${a.ssh.host}:${a.ssh.port}` : 'off', value: 'ssh' });
    items.push({
      label: 'Environment and safety',
      description: [a.environment, a.color, a.readOnly ? 'read only' : a.confirmWrites ? 'asks before changing' : undefined].filter(Boolean).join(' · ') || 'none',
      value: 'safety',
    });
    if (server && SECURITY[engine] !== 'none') items.push({ label: 'SSL certificates', description: a.sslCa || a.sslCert || a.sslKey ? 'set' : 'none', value: 'tls' });
    if (offer.limits !== false) items.push({ label: 'Limits', description: a.limits && Object.keys(a.limits).length > 0 ? Object.entries(a.limits).map(([k, v]) => `${k} ${v}`).join(', ') : 'the settings', value: 'limits' });

    const choice = await prompter.pick(info, { placeholder: 'More options, or Done', items, active: 'done' });
    if ('cancel' in choice || 'back' in choice) return choice;
    if (choice.value === 'done') return { value: a };
    const next =
      choice.value === 'ssh' ? await askSsh(prompter, info, a) : choice.value === 'tls' ? await askTls(prompter, info, a) : choice.value === 'limits' ? await askLimits(prompter, info, a) : await askSafety(prompter, info, a);
    if ('cancel' in next) return next;
    if ('value' in next) a = next.value;
  }
}

// The questions of a section are steps 2.. of a small flow of their own (the menu is step 1), so that Back is offered on all of them.
const sub = (info: StepInfo, name: string, step: number, of: number): StepInfo => ({ title: `${info.title} · ${name}`, step: step + 1, totalSteps: of + 1 });

async function askSsh(p: Prompter, info: StepInfo, a: Advanced): Promise<StepResult<Advanced>> {
  const use = await p.pick(sub(info, 'SSH tunnel', 1, 5), {
    placeholder: 'Reach the server through an SSH server?',
    items: [
      { label: 'No SSH tunnel', description: 'Connect to the server directly', value: 'no' },
      { label: 'Use an SSH tunnel', description: 'DBX opens it, and it closes with the connection', value: 'yes' },
    ],
    active: a.ssh ? 'yes' : 'no',
  });
  if ('cancel' in use || 'back' in use) return use;
  if (use.value === 'no') {
    const { ssh, sshSecret, ...rest } = a;
    void [ssh, sshSecret];
    return { value: rest };
  }
  const host = await p.text(sub(info, 'SSH tunnel', 2, 5), { prompt: 'SSH server host name or address', value: a.ssh?.host ?? '', validate: (v) => (v.trim() === '' ? 'Host is required' : undefined) });
  if (!('value' in host)) return host;
  const port = await p.text(sub(info, 'SSH tunnel', 3, 5), { prompt: 'SSH server port', value: String(a.ssh?.port ?? 22), validate: validatePort });
  if (!('value' in port)) return port;
  const user = await p.text(sub(info, 'SSH tunnel', 4, 5), { prompt: 'SSH user name', value: a.ssh?.user ?? '', validate: (v) => (v.trim() === '' ? 'User is required' : undefined) });
  if (!('value' in user)) return user;
  const key = await p.text(sub(info, 'SSH tunnel', 5, 5), {
    prompt: 'Path of the private key file (empty to sign in with a password)',
    value: a.ssh?.privateKey ?? '',
    placeholder: '~/.ssh/id_ed25519',
    validate: fileOk('The path'),
  });
  if (!('value' in key)) return key;
  const privateKey = key.value.trim();
  const secret = await p.text(sub(info, 'SSH tunnel', 5, 5), {
    prompt: privateKey ? 'Passphrase of the key (saved in the system keychain; empty if it has none)' : 'Password for the SSH server (saved in the system keychain; empty keeps the saved one)',
    value: '',
    password: true,
  });
  if (!('value' in secret)) return secret;
  const ssh: SshTunnel = { host: host.value.trim(), port: Number(port.value), user: user.value.trim(), ...(privateKey ? { privateKey } : {}) };
  const typed = secret.value !== '';
  return { value: { ...a, ssh, sshSecret: typed ? (privateKey ? { passphrase: secret.value } : { password: secret.value }) : a.sshSecret } };
}

async function askTls(p: Prompter, info: StepInfo, a: Advanced): Promise<StepResult<Advanced>> {
  const ask = async (step: number, prompt: string, value: string | undefined): Promise<StepResult<string>> => p.text(sub(info, 'SSL certificates', step, 3), { prompt, value: value ?? '', validate: fileOk('The path') });
  const ca = await ask(1, 'CA certificate file, for a server whose certificate no public authority signed (empty for none)', a.sslCa);
  if (!('value' in ca)) return ca;
  const cert = await ask(2, 'Client certificate file (empty for none)', a.sslCert);
  if (!('value' in cert)) return cert;
  const key = await ask(3, 'Client key file (empty for none)', a.sslKey);
  if (!('value' in key)) return key;
  const { sslCa, sslCert, sslKey, ...rest } = a;
  void [sslCa, sslCert, sslKey];
  return { value: { ...rest, ...(ca.value.trim() ? { sslCa: ca.value.trim() } : {}), ...(cert.value.trim() ? { sslCert: cert.value.trim() } : {}), ...(key.value.trim() ? { sslKey: key.value.trim() } : {}) } };
}

// (whole sentences, so that each one can be translated)
const PRESET_LABEL: Record<EnvironmentPreset['id'], string> = { production: 'Production', 'production-readonly': 'Production, read only', staging: 'Staging', development: 'Development' };
const PRESET_TEXT: Record<EnvironmentPreset['id'], string> = {
  production: 'Red, asks before changing anything',
  'production-readonly': 'Red, nothing can be changed',
  staging: 'Orange, asks before changing anything',
  development: 'Green, anything may be changed',
};

type Kind = EnvironmentPreset['id'] | 'none' | 'custom';

/** What a preset puts on the connection: its label, its color and its guard (the rest of the options are left alone). */
function withPreset(a: Advanced, preset: EnvironmentPreset | undefined): Advanced {
  const { environment, color, confirmWrites, readOnly, ...rest } = a;
  void [environment, color, confirmWrites, readOnly];
  if (!preset) return rest;
  return { ...rest, environment: preset.environment, color: preset.color, ...(preset.safety === 'ask' ? { confirmWrites: true } : {}), ...(preset.safety === 'readonly' ? { readOnly: true } : {}) };
}

async function askSafety(p: Prompter, info: StepInfo, a: Advanced): Promise<StepResult<Advanced>> {
  // Most servers are one of a few kinds, and a kind says what to call it, how to color it and what to guard: one question.
  const current = presetOf(a);
  const custom = !current && (a.environment !== undefined || a.color !== undefined || a.readOnly === true || a.confirmWrites === true);
  const kind = await p.pick<Kind>(sub(info, 'Environment and safety', 1, 4), {
    placeholder: 'What kind of server is this?',
    items: [
      ...ENVIRONMENT_PRESETS.map((preset): PickItem<Kind> => ({ label: PRESET_LABEL[preset.id], description: PRESET_TEXT[preset.id], value: preset.id })),
      { label: 'Custom…', description: 'Choose the label, the color and what may be changed', value: 'custom' },
      { label: 'Nothing special', description: 'No label, no color, nothing guarded', value: 'none' },
    ],
    active: current?.id ?? (custom ? 'custom' : 'none'),
  });
  if (!('value' in kind)) return kind;
  if (kind.value === 'none') return { value: withPreset(a, undefined) };
  if (kind.value !== 'custom') return { value: withPreset(a, ENVIRONMENT_PRESETS.find((preset) => preset.id === kind.value)) };
  const environment = await p.text(sub(info, 'Environment and safety', 2, 4), { prompt: 'Environment of this server (production, staging…; empty for none)', value: a.environment ?? '', validate: (v) => (v.length > 40 ? 'At most 40 characters' : undefined) });
  if (!('value' in environment)) return environment;
  const color = await p.pick<ProfileColor | 'none'>(sub(info, 'Environment and safety', 3, 4), {
    placeholder: 'Color of the connection in the DBX view',
    items: [{ label: 'No color', value: 'none' }, ...PROFILE_COLORS.map((value): PickItem<ProfileColor> => ({ label: value[0].toUpperCase() + value.slice(1), value }))],
    active: a.color ?? 'none',
  });
  if (!('value' in color)) return color;
  const safety = await p.pick<Safety>(sub(info, 'Environment and safety', 4, 4), {
    placeholder: 'What may be changed on this connection?',
    items: [
      { label: 'Anything', description: 'No questions asked', value: 'normal' },
      { label: 'Ask before changing anything', description: 'Saving a table, applying a design, running a statement that is not a query', value: 'ask' },
      { label: 'Read only', description: 'Tables cannot be edited or designed, and SQL editors only run queries', value: 'readonly' },
    ],
    active: a.readOnly ? 'readonly' : a.confirmWrites ? 'ask' : 'normal',
  });
  if (!('value' in safety)) return safety;
  const { environment: e, color: c, confirmWrites, readOnly, ...rest } = a;
  void [e, c, confirmWrites, readOnly];
  return {
    value: {
      ...rest,
      ...(environment.value.trim() ? { environment: environment.value.trim() } : {}),
      ...(color.value !== 'none' ? { color: color.value } : {}),
      ...(safety.value === 'ask' ? { confirmWrites: true } : {}),
      ...(safety.value === 'readonly' ? { readOnly: true } : {}),
    },
  };
}

async function askLimits(p: Prompter, info: StepInfo, a: Advanced): Promise<StepResult<Advanced>> {
  const fields = [
    ['timeoutSeconds', 'Seconds to wait for the connection to open'],
    ['queryTimeoutSeconds', 'Seconds a query may run before it is stopped'],
    ['maxRows', 'Most rows kept per query result'],
    ['maxResultMB', 'Most memory a query result may use, in MB'],
    ['maxCellChars', 'Characters read per cell when a table is shown'],
  ] as const;
  const limits: ConnectionLimits = {};
  for (const [index, [key, prompt]] of fields.entries()) {
    const answer = await p.text(sub(info, 'Limits', index + 1, fields.length), { prompt: `${prompt} (empty uses the setting)`, value: a.limits?.[key] === undefined ? '' : String(a.limits[key]), validate: positiveOrEmpty });
    if (!('value' in answer)) return answer;
    if (answer.value.trim() !== '') limits[key] = Number(answer.value.trim());
  }
  const { limits: old, ...rest } = a;
  void old;
  return { value: { ...rest, ...(Object.keys(limits).length > 0 ? { limits } : {}) } };
}
