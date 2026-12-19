import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { build, context } from 'esbuild';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');

const shared = { bundle: true, sourcemap: !production, minify: production, logLevel: 'info' };
// The drivers tell things apart by the names of classes and functions (errors, type handlers): minifying keeps them.
const node = { ...shared, platform: 'node', target: 'node22', format: 'cjs', keepNames: production };

// tedious pulls @azure/* for Entra ID auth. Only user/password auth is supported, so stub them to keep the worker small.
const stubAzure = {
  name: 'stub-azure',
  setup(b) {
    b.onResolve({ filter: /^@azure\// }, (args) => ({ path: args.path, namespace: 'stub-azure' }));
    b.onLoad({ filter: /.*/, namespace: 'stub-azure' }, () => ({
      contents:
        'module.exports = new Proxy({}, { get: (_, k) => k === "__esModule" ? false : function AzureAuthUnavailable() { throw new Error("Azure authentication is not bundled"); } });',
      loader: 'js',
    }));
    // mysql2 carries the certificates of Amazon RDS (about 180 KB) for `ssl: 'Amazon RDS'`, a name DBX never passes: it gives the
    // options themselves.
    b.onResolve({ filter: /^aws-ssl-profiles$/ }, (args) => ({ path: args.path, namespace: 'stub-aws' }));
    b.onLoad({ filter: /.*/, namespace: 'stub-aws' }, () => ({ contents: 'module.exports = { ca: [] };', loader: 'js' }));
  },
};

const web = {
  ...shared,
  platform: 'browser',
  target: 'chrome130',
  format: 'iife',
  define: { 'process.env.NODE_ENV': '"production"' },
  outdir: 'dist/webview',
};

const configs = [
  { ...node, external: ['vscode'], entryPoints: { extension: 'src/extension.ts' }, outdir: 'dist' },
  // IntelliSense is half of the extension and is loaded on first use (src/intellisense/index.ts), so it is a bundle of its own.
  { ...node, external: ['vscode'], entryPoints: { intellisense: 'src/intellisense/impl.ts' }, outdir: 'dist' },
  // So are the DDL commands (src/ddl/index.ts): scripts, definitions and the table designer's host side.
  { ...node, external: ['vscode'], entryPoints: { ddl: 'src/ddl/impl.ts' }, outdir: 'dist' },
  // And the export of tables to files (src/export/index.ts): loaded when the first export is opened.
  { ...node, external: ['vscode'], entryPoints: { export: 'src/export/impl.ts' }, outdir: 'dist' },
  // The SSH tunnel (src/core/connectionManager.ts): ssh2 is loaded when a connection that has a tunnel opens. Its optional native speed-ups are not used.
  { ...node, external: ['cpu-features', './crypto/build/Release/sshcrypto.node'], entryPoints: { ssh: 'src/core/sshTunnel.ts' }, outdir: 'dist' },
  // Redis (src/redis/manager.ts): ioredis is loaded when the first Redis connection opens.
  { ...node, entryPoints: { redis: 'src/redis/session.ts' }, outdir: 'dist' },
  // MongoDB (src/mongo/manager.ts): the driver is loaded when the first MongoDB connection opens. Its optional add-ons (native modules, cloud sign-in, proxies) are not used.
  { ...node, external: ['kerberos', '@mongodb-js/zstd', '@aws-sdk/credential-providers', 'gcp-metadata', 'snappy', 'socks', 'aws4', 'mongodb-client-encryption'], entryPoints: { mongo: 'src/mongo/session.ts' }, outdir: 'dist' },
  // import.meta.url is how the SQLite driver finds its thread's file when it runs as TypeScript (the tests); here it sits next to this bundle.
  { ...node, external: ['pg-native'], plugins: [stubAzure], define: { 'import.meta.url': 'undefined' }, entryPoints: { 'dataWorker.main': 'src/worker/dataWorker.ts' }, outdir: 'dist' },
  // Each SQLite connection runs in a thread of its own (node:sqlite cannot be interrupted): this is that thread.
  { ...node, entryPoints: { sqliteWorker: 'src/worker/sqliteWorker.ts' }, outdir: 'dist' },
  { ...node, external: ['vscode'], entryPoints: { 'spike-runner': 'src/spike/runner.ts', 'test-phase1': 'src/test/phase1.ts', 'test-phase2': 'src/test/phase2.ts' }, outdir: 'dist' },
  // The editing test looks at the databases directly, so it carries its own drivers.
  { ...node, external: ['vscode', 'pg-native'], plugins: [stubAzure], entryPoints: { 'test-phase2b': 'src/test/phase2b.ts', 'test-phase3': 'src/test/phase3.ts', 'test-phase4': 'src/test/phase4.ts', 'test-phase5': 'src/test/phase5.ts', 'test-phase6': 'src/test/phase6.ts', 'test-phase7': 'src/test/phase7.ts', 'test-phase8': 'src/test/phase8.ts' }, outdir: 'dist' },
  {
    ...web,
    entryPoints: {
      'bench-custom': 'bench/grid/entry-custom.ts',
      'bench-glide': 'bench/grid/entry-glide.ts',
      'bench-ag': 'bench/grid/entry-ag.ts',
      'bench-data-worker': 'bench/grid/dataWorker.ts',
      'bench-transport': 'bench/vscode/webview-main.ts',
      'table-viewer': 'src/webview/table/main.ts',
      'results-viewer': 'src/webview/results/main.ts',
      designer: 'src/webview/designer/main.ts',
      export: 'src/webview/export/main.ts',
      'plan-viewer': 'src/webview/plan/main.ts',
      'er-viewer': 'src/webview/er/main.ts',
      'redis-key': 'src/webview/redis/key.ts',
      'redis-console': 'src/webview/redis/console.ts',
      'mongo-coll': 'src/webview/mongo/coll.ts',
      settings: 'src/webview/settings/main.ts',
    },
  },
];

// The data worker's file is a stub in front of its bundle (dataWorker.main.js): it asks Node to keep what V8 compiled of the bundle
// (2 MB, nearly all of it drivers) in a folder, and the next start of the worker reads that instead of compiling again (about 25 ms of 50).
// Where the folder is comes from the host (workerData); threads started without one (an export's) just run the bundle.
await mkdir('dist', { recursive: true });
await writeFile(
  'dist/dataWorker.js',
  `try {
  const dir = require('node:worker_threads').workerData?.compileCacheDir;
  if (dir) require('node:module').enableCompileCache?.(dir);
} catch {}
require('./dataWorker.main.js');
`,
);

// The viewer's icon font is served next to its bundle (the page links it, the CSP only allows the webview's own origin).
await mkdir('dist/webview', { recursive: true });
for (const file of ['codicon.css', 'codicon.ttf']) await copyFile(`node_modules/@vscode/codicons/dist/${file}`, `dist/webview/${file}`);

if (watch) {
  for (const config of configs) await (await context(config)).watch();
} else {
  await Promise.all(configs.map((config) => build(config)));
}
