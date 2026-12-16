#!/usr/bin/env bash
# Run through: memguard -m 6 -t 1800 -s heavy:3 -- scripts/build-artefact-mac.sh
set -euo pipefail
cd "$(dirname "$0")/.."
source bin/activate-hermit
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
export PATH="$HOME/.appstoreconnect/tools/xbin:$PATH"
unset CARGO_TARGET_DIR CARGO_BUILD_TARGET RUSTUP_TOOLCHAIN
export CARGO_BUILD_JOBS=2
export CARGO_PROFILE_RELEASE_DEBUG=0
export CARGO_PROFILE_RELEASE_STRIP=symbols
export CARGO_INCREMENTAL=0
export BUZZ_DISTRIBUTION_NAMESPACE=au.artefact.buzz.mac
# These are build inputs, not runtime settings. Do not inherit an upstream feed.
export BUZZ_UPDATER_ENDPOINT= BUZZ_UPDATER_PUBLIC_KEY= BUZZ_UPDATER_CHANNELS=
unset BUZZ_BUILD_RELAY_POLICY
export BUZZ_RELAY_URL= BUZZ_DEV_VIEWER=
export BUZZ_BUILD_FEDERATED_IDENTITY_CONFIG= BUZZ_BUILDERLAB_URL=
# Unset, not empty: build.rs rejects an empty enterprise-auth value as "set".
unset BUZZ_BUILD_ENTERPRISE_AUTH_RELAYS BUZZ_BUILD_ENTERPRISE_AUTH_ADAPTER_BASE_URL
export BUZZ_NSEC_BACKUP_SERVICE_URL= BUZZ_NSEC_BACKUP_NAMESPACE= BUZZ_NSEC_BACKUP_CONSENT=
unset TAURI_CONFIG TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD
export APPLE_SIGNING_IDENTITY='Developer ID Application: Artefact Group Pty Ltd (55L5FLDNK4)'
# Notarization is performed separately so its submission IDs are retained.
unset APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH APPLE_ID APPLE_PASSWORD
pnpm tauri build --ci --bundles app --config src-tauri/tauri.artefact.conf.json -- --locked
