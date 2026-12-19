// Everything that checks the extension, in one command, in the order in which a failure is cheapest to find.
//   profile=fast  needs no database server: type check, build, unit tests, the SQLite driver, the package and what is inside it.
//                 What a machine without Docker (a hosted runner, say) can do.
//   profile=full  (the default) also the databases (started if they are not running, and stopped again if this started them), the
//                 integration suites inside a real VS Code and the UI scripts, which drive that VS Code with a real keyboard and mouse.
// Usage: node bench/ci.mjs [profile=fast|full] [only=unit,db,ui-viewer] [skip=ui-smoke] [keep=1] [bail=1]
//   only / skip: step names; keep=1: leave the containers running; bail=1: stop at the first step that fails.
// What each step printed is in bench/results/ci/<step>.log, and the summary in bench/results/ci.json.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const profile = args.profile ?? 'full';
if (!['fast', 'full'].includes(profile)) throw new Error('profile is fast or full');
const only = args.only ? new Set(args.only.split(',')) : undefined;
const skip = new Set((args.skip ?? '').split(',').filter(Boolean));
const logs = join(root, 'bench', 'results', 'ci');
mkdirSync(logs, { recursive: true });

/** Runs a command line and gives back what it printed; the whole output goes to the step's log. */
function sh(command, { timeoutMin = 40, step } = {}) {
  const started = Date.now();
  const run = spawnSync(command, { cwd: root, shell: true, encoding: 'utf8', timeout: timeoutMin * 60_000, maxBuffer: 256 * 1024 * 1024 });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  if (step) writeFileSync(join(logs, `${step}.log`), output);
  return { status: run.status, output, seconds: (Date.now() - started) / 1000 };
}

const lastLines = (text, n = 12) => text.trim().split(/\r?\n/).slice(-n).join('\n');
/** `ℹ pass 297` and the like, from the output of `node --test`. */
const counted = (output, name) => Number(new RegExp(`^ℹ ${name} (\\d+)`, 'm').exec(output)?.[1] ?? 0);
/** "28 passed, 0 failed", as the scripts of bench/ print it. */
const tally = (output) => {
  const found = /(\d+) passed, (\d+) failed/.exec(output);
  return found ? { passed: Number(found[1]), failed: Number(found[2]) } : undefined;
};

// ---- the steps ----
const containers = { startedByUs: false, moreStartedByUs: false };
const steps = [];
const step = (name, group, run, retry = false) => steps.push({ name, group, run, retry });

step('typecheck', 'basic', async () => {
  const r = sh('npm run typecheck', { step: 'typecheck' });
  return { ok: r.status === 0, detail: r.status === 0 ? '' : lastLines(r.output), seconds: r.seconds };
});
step('build', 'basic', async () => {
  const r = sh('npm run build -- --production', { step: 'build' });
  return { ok: r.status === 0, detail: r.status === 0 ? '' : lastLines(r.output), seconds: r.seconds };
});
step('unit', 'fast', async () => {
  const r = sh('npm test', { step: 'unit' });
  const [pass, fail] = [counted(r.output, 'pass'), counted(r.output, 'fail')];
  return { ok: r.status === 0 && fail === 0 && pass > 0, detail: `${pass} tests${fail ? `, ${fail} failed` : ''}`, seconds: r.seconds };
});
step('sqlite', 'fast', async () => {
  const r = sh('npm run test:sqlite', { step: 'sqlite' });
  const [pass, fail, skipped] = [counted(r.output, 'pass'), counted(r.output, 'fail'), counted(r.output, 'skipped')];
  return { ok: r.status === 0 && fail === 0 && pass > 0, detail: `${pass} tests${skipped ? `, ${skipped} skipped` : ''}${fail ? `, ${fail} failed` : ''}`, seconds: r.seconds };
});
step('package', 'fast', async () => {
  const r = sh('npm run package', { step: 'package' });
  return { ok: r.status === 0 && existsSync(join(root, 'dist', 'dbx.vsix')), detail: r.status === 0 ? `${(statSync(join(root, 'dist', 'dbx.vsix')).size / 1024).toFixed(0)} KB` : lastLines(r.output), seconds: r.seconds };
});
step('vsix', 'fast', async () => {
  const r = sh('node bench/check-vsix.mjs', { step: 'vsix' });
  const t = tally(r.output);
  return { ok: r.status === 0 && t?.failed === 0, detail: t ? `${t.passed} checks${t.failed ? `, ${t.failed} failed` : ''}` : lastLines(r.output), seconds: r.seconds };
});

// (`docker compose` is a plugin; a machine that only has the stand-alone `docker-compose` is served by that)
const compose = sh('docker compose version').status === 0 ? 'docker compose' : 'docker-compose';
const composeUp = compose + ' -f dev/docker-compose.yml --env-file dev/.env --profile mssql --profile mysql --profile mariadb --profile oracle --profile redis --profile mongodb';
/** The containers of the engines that came after PostgreSQL and SQL Server: they report their own health. */
const MORE = ['dbx-spike-mysql', 'dbx-spike-mariadb', 'dbx-spike-oracle', 'dbx-spike-redis', 'dbx-spike-mongodb'];
step('containers', 'full', async () => {
  const running = sh('docker ps --format {{.Names}}').output.split(/\r?\n/);
  const wanted = ['dbx-spike-pg', 'dbx-spike-mssql'];
  containers.startedByUs = wanted.some((name) => !running.includes(name));
  containers.moreStartedByUs = MORE.some((name) => !running.includes(name));
  const up = sh(`${composeUp} up -d`, { step: 'containers', timeoutMin: 10 });
  if (up.status !== 0) return { ok: false, detail: lastLines(up.output), seconds: up.seconds };
  // (the ports take a while to answer after a start)
  const env = Object.fromEntries(readFileSync(join(root, 'dev', '.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const started = Date.now();
  let pg = false;
  let mssql = false;
  while (Date.now() - started < 180_000 && !(pg && mssql)) {
    pg = pg || sh('docker exec dbx-spike-pg pg_isready -U dbx -d dbx').status === 0;
    mssql = mssql || sh(`docker exec -e SQLCMDPASSWORD=${env.DBX_MSSQL_PASSWORD} dbx-spike-mssql /opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -Q "select 1"`).status === 0;
    if (!(pg && mssql)) await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  if (pg && mssql && containers.startedByUs) {
    // A database that has just started reads the big table from disk: the first deep jump of the viewer then takes longer than the
    // suite waits for it. One pass over the table in each, and they are as they are on any other day.
    sh('docker exec dbx-spike-pg psql -U dbx -d dbx -At -c "select count(*) from public.bench_rows"');
    sh(`docker exec -e SQLCMDPASSWORD=${env.DBX_MSSQL_PASSWORD} dbx-spike-mssql /opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -d dbx -Q "select count_big(*) from dbo.bench_rows"`);
  }
  // (the others say when they are healthy; Oracle takes the longest)
  const waiting = new Set(MORE);
  while (Date.now() - started < 600_000 && waiting.size > 0) {
    for (const name of [...waiting]) if (sh(`docker inspect -f {{.State.Health.Status}} ${name}`).output.trim() === 'healthy') waiting.delete(name);
    if (waiting.size > 0) await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  const ok = pg && mssql && waiting.size === 0;
  return { ok, detail: ok ? (containers.startedByUs || containers.moreStartedByUs ? 'started, and the big table read once' : 'were running') : `not ready: ${pg ? '' : 'postgres '}${mssql ? '' : 'sql server '}${[...waiting].join(' ')}`.trim(), seconds: (Date.now() - started) / 1000 };
});
step('db', 'full', async () => {
  const r = sh('npm run test:db', { step: 'db' });
  const [pass, fail, skipped] = [counted(r.output, 'pass'), counted(r.output, 'fail'), counted(r.output, 'skipped')];
  return { ok: r.status === 0 && fail === 0 && pass > 0, detail: `${pass} passed${skipped ? `, ${skipped} skipped` : ''}${fail ? `, ${fail} failed` : ''}`, seconds: r.seconds };
});
for (const n of ['1', '2', '2b', '3', '4', '5', '6', '7', '8']) {
  step(`phase${n}`, 'full', async () => {
    // (a suite that cannot start leaves the file of the last run, which would pass again: it is deleted first)
    const file = join(root, 'bench', 'results', `phase${n}.json`);
    rmSync(file, { force: true });
    const r = sh(`node bench/run-vscode.mjs suite=phase${n} out=phase${n}.json`, { step: `phase${n}` });
    if (!existsSync(file)) return { ok: false, detail: `no result file: ${lastLines(r.output, 6)}`, seconds: r.seconds };
    const result = JSON.parse(readFileSync(file, 'utf8'));
    return { ok: result.failed === 0 && result.passed > 0 && !result.fatal, detail: `${result.passed} checks${result.failed ? `, ${result.failed} failed (${result.failures?.[0]?.name ?? '?'})` : ''}${result.fatal ? `, fatal: ${String(result.fatal).slice(0, 120)}` : ''}`, seconds: r.seconds };
  }, true);
}
for (const name of ['ui-smoke', 'ui-viewer', 'ui-view', 'ui-edit', 'ui-sql', 'ui-intellisense', 'ui-designer', 'ui-a11y', 'ui-improvements', 'ui-theme', 'ui-settings', 'ui-redis', 'ui-mongo', 'ui-vsix']) {
  step(name, 'full', async () => {
    const r = sh(`node bench/${name}.mjs`, { step: name });
    const t = tally(r.output);
    const failed = r.status !== 0 || /^FAILED/m.test(r.output) || (t?.failed ?? 0) > 0;
    // (ui-smoke walks through the wizard and takes pictures: it has no checks to count)
    const first = /^(?:FAIL|FAILED).*/m.exec(r.output)?.[0].slice(0, 160);
    return { ok: !failed, detail: t ? `${t.passed} checks${failed ? `, ${t.failed} failed${first ? ` (${first})` : ''}` : ''}` : failed ? lastLines(r.output, 6) : 'ran to the end', seconds: r.seconds };
  }, true);
}
step('stop', 'full', async () => {
  if (!(containers.startedByUs || containers.moreStartedByUs) || args.keep === '1') return { ok: true, detail: 'left as found', seconds: 0 };
  const r = sh(`${composeUp} stop`, { step: 'stop', timeoutMin: 5 });
  return { ok: r.status === 0, detail: 'stopped', seconds: r.seconds };
});

// ---- the run ----
const wanted = steps.filter((s) => (profile === 'full' || s.group !== 'full') && (!only || only.has(s.name) || s.name === 'containers' || s.name === 'stop') && !skip.has(s.name));
const outcome = [];
const started = Date.now();
let stopped = false;
for (const s of wanted) {
  if (stopped && s.name !== 'stop') {
    outcome.push({ name: s.name, ok: null, detail: 'not run', seconds: 0 });
    continue;
  }
  // (nothing needs the databases when no step that does is going to run)
  if ((s.name === 'containers' || s.name === 'stop') && !wanted.some((w) => w.group === 'full' && !['containers', 'stop'].includes(w.name))) continue;
  process.stdout.write(`${s.name.padEnd(16)}`);
  const attempt = async () => {
    try {
      return await s.run();
    } catch (err) {
      return { ok: false, detail: String(err.message), seconds: 0 };
    }
  };
  let result = await attempt();
  // (what is measured against a budget, and what drives a window, is subject to the machine: a second try, and it is said that there was one)
  if (!result.ok && s.retry) {
    const first = result;
    const why = first.detail.split('\n')[0];
    console.log(`FAILED ${`${first.seconds.toFixed(1)} s`.padStart(8)}  ${why}\n${''.padEnd(16)}trying again`);
    result = await attempt();
    result.seconds += first.seconds;
    result.retried = why;
    if (result.ok) result.detail += ` (at the second try; the first: ${why})`;
  }
  console.log(`${result.ok ? 'ok    ' : 'FAILED'} ${`${result.seconds.toFixed(1)} s`.padStart(8)}  ${result.detail.includes('\n') ? `\n${result.detail}` : result.detail}`);
  outcome.push({ name: s.name, ...result });
  if (!result.ok && (s.group === 'basic' || args.bail === '1')) stopped = true;
}

const failed = outcome.filter((o) => o.ok === false);
const minutes = (Date.now() - started) / 60_000;
writeFileSync(join(root, 'bench', 'results', 'ci.json'), JSON.stringify({ profile, finished: new Date().toISOString(), minutes: Number(minutes.toFixed(1)), failed: failed.length, steps: outcome }, null, 2));
console.log(failed.length === 0 ? `CI ${profile}: all ${outcome.length} steps ok in ${minutes.toFixed(1)} min` : `CI ${profile}: ${failed.length} of ${outcome.length} steps failed (${failed.map((f) => f.name).join(', ')}) after ${minutes.toFixed(1)} min`);
process.exitCode = failed.length === 0 ? 0 : 1;
