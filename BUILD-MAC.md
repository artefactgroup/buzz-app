# Building Artefact Buzz for macOS (local, unsigned)

This builds the **Artefact Buzz** Mac app on your own machine. It needs no
credentials and uploads nothing. You get an unsigned arm64 `.app`. Signing,
notarisation and the DMG are a separate step (see
[Still blocked](#still-blocked-signing-and-notarisation)).

## What it builds

- Source: branch `artefact/mac` (v1.0.19 plus the Artefact distribution
  commits) and two build-script commits:
  - `build(mac): build unsigned by default; keep all output in the checkout`
  - `build(mac): let CARGO_BUILD_JOBS be overridden for low-memory passes`
- Script: `scripts/build-artefact-mac.sh`. It runs
  `pnpm tauri build --ci --no-sign --bundles app --config src-tauri/tauri.artefact.conf.json -- --locked`.
  It sets bundle id `au.artefact.buzz.mac`, turns off the updater and leaves
  `buzz://` links alone. It also unsets every Apple signing and notarisation
  variable, so the build can't use a keychain identity even if your shell
  exports one.
- Output: `target/release/bundle/macos/Artefact Buzz.app` (157 MB, arm64),
  inside the checkout. `CARGO_TARGET_DIR` is pinned to the checkout's own
  `target/`, so a build in a worktree doesn't write to the main checkout.

## Prerequisites

- Apple silicon Mac (this was tested on macOS 26.5, arm64).
- Xcode at `/Applications/Xcode.app` (tested with Xcode 26.6, build 17F113).
  The script sets `DEVELOPER_DIR` to it.
- Hermit (`bin/activate-hermit`, in the repo). It pins Node, pnpm and Rust
  1.100.1.
- `memguard` on `PATH` (the machine's memory guard).
- About 10 GB of free disk. A cold build grew `target/` to 4.1 GB, and
  `node_modules` is 674 MB.
- Network access for crates, the pnpm store and the `goose-acp` release
  download. Nothing is uploaded.

## Steps

From the checkout root (a worktree or the main checkout):

```sh
df -g /System/Volumes/Data      # want at least 10 GB available
# Worktrees only: install dependencies. Pass the main checkout's path.
memguard -m 6 -t 1800 -s heavy:3 -- scripts/bootstrap-worktree.sh <path to main checkout>
# Build. Run it again while it exits 124 (timeout): Cargo's cache carries on.
memguard -m 6 -t 1800 -s heavy:3 -- scripts/build-artefact-mac.sh
```

If memguard kills a pass for memory (exit 137, or the log says "killed
(memory)"), carry on with one job:

```sh
CARGO_BUILD_JOBS=1 memguard -m 6 -t 1800 -s heavy:3 -- scripts/build-artefact-mac.sh
```

Use one job from the start if the build runs inside something that already
has a 6 GB memguard (for example an agent session). That cap counts the whole
process tree.

## Measured on 18 Dec 2026

Logs are in `.artefact-work/` (not committed).

| Step | Jobs | Time | Peak memory | Result |
|------|------|------|-------------|--------|
| Bootstrap (`pnpm install`, hermit) | – | 19 s | 1.17 GB | exit 0 |
| Pass 1, cold | 2 | 16 min 23 s (03:02:43–03:19:06) | 6.59 GB (whole agent tree) | killed by the agent's memguard while compiling the final `buzz` crate |
| Pass 2, resumed | 1 | 9 min 41 s (581 s) | 4.81 GB | exit 0, app bundled |
| **Cold total** | | **about 26 min** of build time (1,564 s) plus bootstrap | | |
| Warm rebuild, no changes | 2 | 2 min 12 s (132 s) | 5.06 GB | exit 0 |

- Pass 1 compiled about 1,065 crates and fetched `goose-acp` 1.62.0. It also
  built the bundled `buzz-agent-command` and `buzz` CLI (2 min 11 s) and the
  frontend (typecheck plus Vite).
- Disk: 44 GB free before the bootstrap, 40 GB after the build. `target/` is
  4.1 GB.
- A warm rebuild still recompiles the `Buzz` crate and `plugin-manager`.
  `beforeBuildCommand` restages `src-tauri/resources/bin`, and
  `src-tauri/build.rs` watches that folder.

## Errors met

The compiler raised no errors. The only failure was the memory kill in pass
1, and one job fixed it. The `Buzz` crate prints two upstream warnings: an
unused `zeroize::Zeroizing` import in `src-tauri/src/speech.rs` and a
`SignIn::Session` variant that is never built in
`src-tauri/src/decisions.rs`. Neither was changed here.

## Checks

These ran against the built app, from the checkout root:

```sh
app="target/release/bundle/macos/Artefact Buzz.app"
plutil -p "$app/Contents/Info.plist"   # au.artefact.buzz.mac, 1.0.19, "Artefact Buzz", executable Buzz, CFBundleURLTypes []
codesign -dv "$app" 2>&1               # Signature=adhoc (linker-signed), TeamIdentifier=not set
/usr/sbin/spctl -a -vv "$app" 2>&1     # rejected: unsigned on purpose
lipo -archs "$app/Contents/MacOS/Buzz" # arm64
for b in buzz buzz-agent-command goose-acp; do lipo -archs "$app/Contents/Resources/bin/$b"; done   # arm64 each
"$app/Contents/Resources/bin/buzz" --help >/dev/null && echo "bundled CLI runs"
```

Every check gave the expected result. Two more passed: the main checkout
still has no `target/`, and the installed `/Applications/Artefact Buzz.app`
still passes `spctl` as Notarized Developer ID. The unsigned build was **not
launched**. It shares its bundle id, data folder and keychain entries with the
signed app in `/Applications`.

## Still blocked: signing and notarisation

These steps need the Developer ID key and App Store Connect credentials, so
they are left for Wesley. They are all in `scripts/package-artefact-mac.sh`,
which this work didn't change. The script signs every Mach-O and the bundle
with the hardened runtime, zips the app, staples it, builds a DMG, signs it,
staples it and runs `spctl`.

**Gap:** the package script never *submits* anything to Apple. It expects
`target/release/bundle/artefact-release/notary-app.json` and
`notary-dmg.json` to exist already with `"status": "Accepted"`. Those files
came from manual submissions on 16 Dec and were deleted along with `target/`.
The DMG check can't pass in one run either, because the DMG is created after
the script's check of `notary-app.json`. Until the script gains a submit step,
sign and notarise in this order:

1. Build: run the steps above.
2. Sign: run the package script once. It signs, verifies and zips, then stops
   at the `notary-app.json` check.
3. Submit the app zip with your own stored notary profile, and save the
   result for the script:

   ```sh
   xcrun notarytool submit target/release/bundle/artefact-release/Artefact-Buzz-1.0.19-app.zip \
     --keychain-profile <your profile> --wait --output-format json \
     > target/release/bundle/artefact-release/notary-app.json
   ```

4. Run the package script again. It staples the app and builds and signs the
   DMG, then stops at `notary-dmg.json`.
5. Submit the DMG the same way, saving the result as `notary-dmg.json`.
6. Run the package script a third time. It staples and validates both files
   and runs `spctl`.

Every run re-signs the same binaries with the same identity and options, so
the code hashes Apple notarised stay the same. If `stapler validate` fails
anyway, submit again. The proper fix is to add the two `notarytool submit`
calls to the package script.

## Next build

These are out of scope here, and each is a product decision:

- The window title still says "Buzz", not "Artefact Buzz".
- `package-artefact-mac.sh` hard-codes `1.0.19` in its zip and DMG names.
- The package script needs the notary submit step (see above).
- Intel and universal builds aren't covered. This builds arm64 only.
- The branch is 188 commits behind upstream `main`. Rebasing means a new
  release.
