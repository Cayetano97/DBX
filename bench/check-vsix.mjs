// Looks inside the package (dist/dbx.vsix, made by `npm run package`) and says whether it is the one to hand out: everything the
// extension loads at run time is there, nothing from the source tree or the development setup is, the files package.json points to
// exist, the version is the one in package.json, no password of the dev containers is in it, and it is as small as it was.
// Usage: node bench/check-vsix.mjs [file=dist/dbx.vsix]
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const file = join(root, args.file ?? 'dist/dbx.vsix');
if (!existsSync(file)) {
  console.log(`FAILED: ${file} does not exist (npm run package makes it)`);
  process.exit(1);
}

// ---- the zip, read as far as a list of names and sizes and the content of any of them ----
const zip = readFileSync(file);
let eocd = zip.length - 22;
while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--;
if (eocd < 0) throw new Error('not a zip file');
const entries = new Map();
for (let n = zip.readUInt16LE(eocd + 10), pos = zip.readUInt32LE(eocd + 16); n > 0; n--) {
  const nameLength = zip.readUInt16LE(pos + 28);
  const name = zip.toString('utf8', pos + 46, pos + 46 + nameLength);
  entries.set(name, { method: zip.readUInt16LE(pos + 10), packed: zip.readUInt32LE(pos + 20), size: zip.readUInt32LE(pos + 24), local: zip.readUInt32LE(pos + 42) });
  pos += 46 + nameLength + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
}
const read = (name) => {
  const entry = entries.get(name);
  if (!entry) return undefined;
  const start = entry.local + 30 + zip.readUInt16LE(entry.local + 26) + zip.readUInt16LE(entry.local + 28);
  const data = zip.subarray(start, start + entry.packed);
  return entry.method === 0 ? data : inflateRawSync(data);
};

const results = {};
const check = (name, ok, detail = '') => {
  results[name] = ok;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
};
const names = [...entries.keys()];
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// ---- what has to be in it ----
const needed = [
  'extension.vsixmanifest',
  'extension/package.json',
  'extension/readme.md',
  'extension/LICENSE.txt',
  'extension/dist/extension.js',
  // loaded when first used
  'extension/dist/dataWorker.js',
  'extension/dist/dataWorker.main.js',
  'extension/dist/sqliteWorker.js',
  'extension/dist/ddl.js',
  'extension/dist/export.js',
  'extension/dist/ssh.js',
  'extension/dist/redis.js',
  'extension/dist/mongo.js',
  'extension/dist/intellisense.js',
  // the pages
  ...['table-viewer', 'results-viewer', 'designer', 'export', 'plan-viewer', 'redis-key', 'redis-console', 'mongo-coll', 'er-viewer', 'settings'].flatMap((page) => [`extension/dist/webview/${page}.js`, `extension/dist/webview/${page}.css`]),
  'extension/dist/webview/codicon.css',
  'extension/dist/webview/codicon.ttf',
  // the language bundles the pages and the workers read, and the engine logos the tree and the Settings cards show
  ...['de', 'es', 'fr', 'it', 'ja', 'ko', 'ru', 'zh-cn'].map((locale) => `extension/l10n/bundle.l10n.${locale}.json`),
  ...['pg', 'mssql', 'mysql', 'sqlite', 'oracle', 'redis', 'mongodb'].map((engine) => `extension/media/engines/${engine}.svg`),
  'extension/media/engines/NOTICES.md',
];
const missing = needed.filter((name) => !entries.has(name));
check('everything the extension loads is in the package', missing.length === 0, missing);

// the files package.json says (main, the icon, the icons of the views and of the commands)
const mentioned = new Set([pkg.main, pkg.icon]);
const contributes = pkg.contributes ?? {};
for (const group of Object.values(contributes.viewsContainers ?? {})) for (const c of group) mentioned.add(c.icon);
for (const group of Object.values(contributes.views ?? {})) for (const v of group) mentioned.add(v.icon);
for (const command of contributes.commands ?? []) if (typeof command.icon === 'string' && !command.icon.startsWith('$(')) mentioned.add(command.icon);
const dangling = [...mentioned].filter((path) => path && !entries.has(`extension/${path.replace(/^\.\//, '')}`));
check('the files package.json points to are in it', dangling.length === 0, dangling);

// ---- what must not be ----
const OUT = [/^extension\/(src|test|bench|dev|docs|node_modules|\.vscode|\.github)\//, /\.map$/, /\.env/, /\.node$/, /\.tsx?$/, /(^|\/)(tsconfig|package-lock)\.json$/, /esbuild\.mjs$/, /dist\/(spike-runner|test-phase\d)\.js$/, /dist\/webview\/bench-/];
const strays = names.filter((name) => OUT.some((pattern) => pattern.test(name)));
check('nothing of the source tree, the tests or the dev setup is in it', strays.length === 0, strays);
check('no native module is in it (one package for every platform)', !names.some((name) => /\.(node|dll|so|dylib)$/.test(name)), names.filter((n) => /\.(node|dll|so|dylib)$/.test(n)));

// the passwords of the dev containers, if this machine has them, are in no file of the package
const devEnv = join(root, 'dev', '.env');
if (existsSync(devEnv)) {
  const secrets = readFileSync(devEnv, 'utf8')
    .split(/\r?\n/)
    .filter((line) => /PASSWORD/.test(line) && line.includes('='))
    .map((line) => line.slice(line.indexOf('=') + 1).trim())
    .filter((value) => value.length >= 6);
  const leaks = names.filter((name) => !name.endsWith('/') && secrets.some((secret) => read(name)?.includes(secret)));
  check('no password of the dev containers is in any file', leaks.length === 0, leaks);
}

// ---- which one it is, and how big ----
const manifest = read('extension.vsixmanifest')?.toString('utf8') ?? '';
const packed = read('extension/package.json') ? JSON.parse(read('extension/package.json').toString('utf8')) : {};
check('the package is version ' + pkg.version, new RegExp(`Version="${pkg.version.replaceAll('.', '\\.')}"`).test(manifest) && packed.version === pkg.version, manifest.match(/Version="[^"]*"/)?.[0] ?? 'no version');
// (The data worker carries the drivers of five engines: mysql2 and oracledb are most of it. It loads each driver when the first connection
// of that engine opens, so what the budget is about, the cost of PostgreSQL's and SQL Server's first connection, did not change.)
// (Redis adds ioredis, half a megabyte in a bundle of its own that is read when the first Redis connection opens: nobody else pays for it.)
// (MongoDB adds the official driver, about 1 MB unpacked, in a bundle of its own read when the first MongoDB connection opens.)
// (The language bundles add about 185 KB compressed: the manifest and the pages in seven languages.)
// (The language bundles are complete now: the whole UI — pages, wizard, designer plans, worker, DDL and session errors,
// dialogs and validation — is translated in eight languages. That takes about 406 KB compressed; the limit moved from
// 1800 to 1900 KB and then to 1960 KB with that change.)
const MAX_VSIX_KB = 1960;
const MAX_WORKER_KB = 2500;
const kb = zip.length / 1024;
const workerKb = (entries.get('extension/dist/dataWorker.main.js')?.size ?? 0) / 1024;
check(`the package is under ${MAX_VSIX_KB} KB (it is ${kb.toFixed(0)} KB, ${names.filter((n) => !n.endsWith('/')).length} files)`, kb <= MAX_VSIX_KB);
check(`the data worker is under ${MAX_WORKER_KB} KB (it is ${workerKb.toFixed(0)} KB)`, workerKb <= MAX_WORKER_KB);

// `npm run package` builds for production: minified, and with no pointer to a source map that is not in the package.
const unminified = names.filter((name) => /dist\/.*\.js$/.test(name) && read(name)?.includes('sourceMappingURL='));
check('the bundles are the production build (minified, no source map asked for)', unminified.length === 0, unminified);

const failed = Object.entries(results).filter(([, ok]) => !ok);
console.log(`${Object.keys(results).length - failed.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
