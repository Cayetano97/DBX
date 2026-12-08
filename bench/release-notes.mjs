// Prints the CHANGELOG.md entry of a version as the body of its GitHub release.
//   node bench/release-notes.mjs [version=X.Y.Z] [out=dist/release-notes.md]
// The version defaults to the one in package.json. It fails when the entry is missing or empty: a release
// must not go out with GitHub's generated "Full Changelog" link as its only note. docs/RELEASING.md has the steps.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((arg) => arg.split('=')));
const version = args.version ?? JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');

// An entry starts at "## [0.1.1] - 2026-12-08" and runs until the next version heading.
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const entry = new RegExp(`^## \\[${escaped}\\][^\\n]*$`, 'm').exec(changelog);
if (!entry) throw new Error(`CHANGELOG.md has no "## [${version}]" entry: write it before releasing`);
const rest = changelog.slice(entry.index + entry[0].length);
const next = /^## \[/m.exec(rest);
const notes = (next ? rest.slice(0, next.index) : rest).trim();
if (!notes) throw new Error(`The CHANGELOG.md entry for ${version} is empty: say what changed`);

if (args.out) {
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${notes}\n`);
  console.log(`Wrote ${args.out}`);
} else {
  console.log(notes);
}
