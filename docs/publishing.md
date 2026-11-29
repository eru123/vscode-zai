# Publishing a release

ZAI ships as a `.vsix` built from this repository, attached to a GitHub Release and published to [Open VSX](https://open-vsx.org), which is where VSCodium's extension marketplace looks. The `release` workflow does both from a git tag; this page is the checklist around it.

## One-time Open VSX setup

The extension's `publisher` in `package.json` is `eru123`, so that is the Open VSX namespace it lives in.

1. Create an [eclipse.org account](https://accounts.eclipse.org/user/register) and fill in the GitHub Username field with the same GitHub account you use to log in to open-vsx.org.
2. Log in to [open-vsx.org](https://open-vsx.org) with GitHub. On the profile page (avatar, then Settings), click **Log in with Eclipse**, then **Show Publisher Agreement** and agree to it.
3. On the same profile page, open **Access Tokens** and generate one. The value is shown once; copy it.
4. Create the namespace once, with the token:

   ```bash
   npx ovsx create-namespace eru123 -p <token>
   ```

   Creating the namespace does not by itself make you its verified owner; if you want the check mark, claim ownership as described in the [Open VSX namespace access wiki](https://github.com/eclipse/openvsx/wiki/Namespace-Access).
5. Add the token to the repository as a secret named `OVSX_PAT` (Settings, Secrets and variables, Actions). The workflow reads it from there; nothing else needs the token.

Check that `publisher` in `package.json` still matches the namespace before the first release. A mismatch fails the upload with a namespace error.

## Each release

1. Bump `version` in `package.json` (for example `0.3.0`). Open VSX never reuses a version number, even after an unpublish, so pick a new one every time.
2. Add the entry to `CHANGELOG.md` under `## <version>`.
3. Build and test from a clean checkout:

   ```bash
   npm ci
   npm run build
   npm test
   npm run test:ui
   ```

4. Package and install the result locally in VSCodium to check it for real:

   ```bash
   npx vsce package
   codium --install-extension vscode-zai-<version>.vsix
   ```

   Open the chat, send a message in Agent mode, and run a command through it. Reload the window once to confirm the saved sessions come back.
5. Commit the version bump and the changelog, then push a tag of the form `v<version>`:

   ```bash
   git tag v0.3.0
   git push origin v0.3.0
   ```

The tag runs `.github/workflows/release.yml`: it installs, runs the host and webview tests, checks that the tag equals `v<version>` in `package.json`, packages with `vsce`, creates a GitHub Release with the `.vsix` attached and generated notes, and publishes the same file to Open VSX:

```bash
npx ovsx publish *.vsix -p "$OVSX_PAT"
```

The Open VSX step is skipped when `OVSX_PAT` is empty, so a release without the secret still produces the GitHub Release. Check the [releases page](https://github.com/eru123/vscode-zai/releases) and the [Open VSX page](https://open-vsx.org/extension/eru123/vscode-zai) afterwards; VSCodium picks up the new version on its next extension refresh.

## Manual publishing

If the workflow did not run, or you need to publish from your machine, the same two steps work by hand:

```bash
npm run build && npx vsce package
gh release create v<version> vscode-zai-<version>.vsix --generate-release-notes
npx ovsx publish vscode-zai-<version>.vsix -p <token>
```

`ovsx` takes one file per call and does not expand wildcards itself; pass the exact file name (or let the shell expand `*.vsix` when only one exists). It has no dry-run flag: `npx vsce package` is the rehearsal, since it validates the manifest, the README, and the files that go into the package without uploading anything.

## What the workflow checks

- `npm test` compiles with `tsc` and runs the host tests under `test/` with `node --test`.
- `npm run test:ui` runs the webview tests under `ui/src` with vitest and jsdom.
- `npx vsce package` runs `vscode:prepublish` (the esbuild bundle and the Vite webview build) and packs everything `.vscodeignore` leaves in: the built `dist/`, the icons, `README.md`, `CHANGELOG.md`, `LICENSE`, and this `docs/` folder. `src/`, `ui/`, `test/`, `out/`, `node_modules/`, `.vscode/`, and `.github/` stay out.
- The tag must match `package.json`, or the job stops before anything is published.

The `build` workflow (`.github/workflows/build.yml`) runs the same tests and packaging on every push to `main` and on pull requests, and uploads the `.vsix` as an artifact for a quick local install.
