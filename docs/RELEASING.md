# Releasing DBX

A release is one commit that bumps the version, a CHANGELOG entry, a `vX.Y.Z` tag and a GitHub Release whose body is that entry. Publishing the Release triggers `.github/workflows/publish.yml`, which publishes the packaged VSIX to the VS Code Marketplace and to Open VSX through Trusted Publishing (OIDC). No token is stored anywhere.

## Before you start

- You are on `main` with a clean working tree and CI is green.
- The Trusted Publishing policy on the Marketplace publisher (`CayetanoLopez`) names this repository (`Cayetano97/DBX`), the workflow `publish.yml`, and no environment.
- Open VSX is set up: namespace `CayetanoLopez` verified, 0.2.0 published (the first version, uploaded by hand), and the trusted publisher for `CayetanoLopez.dbx` registered with owner `Cayetano97`, repository `DBX`, workflow `publish.yml`, no environment. The [Open VSX](#open-vsx) section keeps the steps for reference.
- The version is **greater** than the one on the Marketplace: a version can never be reused and `vsce` fails if it already exists.

## Quick path

1. Pick the version (semver: `patch` fixes, `minor` features, `major` breaking changes).
2. Bump the version (updates `package.json` and the lockfile, no commit or tag):
   ```powershell
   npm version <X.Y.Z> --no-git-tag-version
   ```
3. Add the entry at the top of `CHANGELOG.md` (Keep a Changelog format, newest first).
4. Run the same checks CI runs:
   ```powershell
   node bench/ci.mjs profile=fast
   ```
5. Commit and push:
   ```powershell
   git add package.json package-lock.json CHANGELOG.md
   git commit -m "chore(release): <X.Y.Z>"
   git push
   ```
6. Tag and create the GitHub Release. **This is what publishes:**
   ```powershell
   git tag v<X.Y.Z>
   git push origin v<X.Y.Z>
   node bench/release-notes.mjs out=dist/release-notes.md
   gh release create v<X.Y.Z> --title "v<X.Y.Z>" --notes-file dist/release-notes.md
   ```
   `bench/release-notes.mjs` turns the `CHANGELOG.md` entry of the version into the Release body (what the Releases tab shows) and fails when the entry is missing or empty.
7. Watch the workflow:
   ```powershell
   gh run list --workflow publish.yml
   gh run watch <run-id>
   ```
8. Verify the new version on https://marketplace.visualstudio.com/items?itemName=CayetanoLopez.dbx and on https://open-vsx.org/extension/CayetanoLopez/dbx (Open VSX processing is asynchronous, so the version may show as inactive briefly).

## Open VSX

Open VSX (VSCodium and other VS Code forks) is published from the same workflow, with the same VSIX, right after the Marketplace step. The one-time setup is done; it is kept here because the semantics are easy to trip over:

1. An Eclipse account (GitHub Username `Cayetano97`) linked in the open-vsx.org profile (https://open-vsx.org/user-settings/profile), with the Publisher Agreement signed (not the ECA).
2. Namespace `CayetanoLopez` (exact case, the `publisher` in `package.json`) created, ownership claimed in EclipseFdn/open-vsx.org issue #17323 and granted: the namespace is **verified**.
3. First version (0.2.0) published by hand from https://open-vsx.org/publish. Trusted publishing cannot publish the first version: a trusted-publisher registration is rejected until the extension exists with an active version.
4. Trusted publisher registered at https://open-vsx.org/user-settings/trusted-publishers for `CayetanoLopez.dbx`: GitHub Actions, organization/user `Cayetano97`, repository `DBX`, workflow filename `publish.yml`, environment empty (the job declares none, like the Marketplace policy).

A trusted publisher is a registration per extension, made by a namespace owner; it cannot be edited, only deleted and recreated. Renaming `publish.yml`, adding an environment to the job, or deleting every active version of the extension stops it from matching. Do not add an `OVSX_PAT` secret: a PAT takes precedence over trusted publishing in ovsx.

## Rules

| Rule | Why |
|---|---|
| The tag is `v` + the `package.json` version, exactly | The workflow fails on purpose otherwise: `vsce` publishes the `package.json` version, not the tag. |
| Never reuse a version | The Marketplace rejects it. `--skip-duplicate` makes a re-run pass silently. |
| Pre-releases do not publish | The workflow skips `prerelease == true`; they only exist on GitHub. |
| Do not rename `publish.yml` | The Trusted Publishing policies on both registries are bound to the file name (and environment). |
| Release from a tag, never from a branch | The workflow checks out `release.tag_name`. |
| The Release body is the `CHANGELOG.md` entry, never `--generate-notes` | Commits land on `main` without pull requests, so GitHub's generated notes are only the *Full Changelog* link: the summary has to be written, and it is already in the changelog. |

## What the workflow does

`.github/workflows/publish.yml`, on `release: published`:

1. Checks out the released tag.
2. `npm ci` with Node 24.
3. Fails if the tag and `package.json` disagree.
4. `node bench/ci.mjs profile=fast` (types, tests, build, VSIX content checks) → `dist/dbx.vsix`.
5. `npx @vscode/vsce publish --oidc --skip-duplicate --packagePath dist/dbx.vsix`.
6. The same VSIX to Open VSX: `npx ovsx publish dist/dbx.vsix --trusted-publishing --skip-duplicate`.

The OIDC token is exchanged for a 15-minute Marketplace session token at publish time, so nothing long-lived touches the runner.

## When something fails

| Symptom | Fix |
|---|---|
| Tag/version mismatch | Delete the release and the tag (`git tag -d`, `git push --delete origin v<X.Y.Z>`), bump correctly and repeat. |
| OIDC exchange fails (401/403) | Check the policy fields on the publisher page (owner, repo, workflow, environment) and that the job has `id-token: write`. |
| Open VSX: `No trusted publisher matches the presented token` | The trusted publisher registration for `CayetanoLopez.dbx` does not match: check `Cayetano97` / `DBX` / `publish.yml` / no environment, that the namespace is verified and that at least one version is active. The Marketplace version is already out; fix it and re-run the workflow (`--skip-duplicate` passes the Marketplace step). |
| Open VSX: extension stays inactive or under review | A matching VS Code Marketplace extension in an unverified namespace is quarantined; claim ownership in [Open VSX](#open-vsx) so the namespace is verified. |
| Version already on the Marketplace | Bump to a higher version; never re-release the same number. |
| Publish job skipped | The release was marked as a pre-release. |
| A Release has no summary (only the *Full Changelog* link) | Write the notes from the changelog and edit the release: `node bench/release-notes.mjs version=<X.Y.Z> out=dist/release-notes.md`, then `gh release edit v<X.Y.Z> --notes-file dist/release-notes.md`. Editing does not publish again. |

## Checklist

- [ ] `package.json` version bumped and lockfile updated
- [ ] `CHANGELOG.md` entry added
- [ ] `node bench/ci.mjs profile=fast` passes locally
- [ ] Commit pushed to `main`
- [ ] Tag pushed and Release published (not a draft, not a pre-release)
- [ ] Release body has the `CHANGELOG.md` summary (`node bench/release-notes.mjs` prints it)
- [ ] `publish.yml` run is green
- [ ] New version visible on the Marketplace page
- [ ] New version visible on Open VSX
