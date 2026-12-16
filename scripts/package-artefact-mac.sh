#!/usr/bin/env bash
# Run after build-artefact-mac.sh through the same memguard heavy slot.
# Credentials stay outside the repository. Override these public key references as needed.
set -euo pipefail
cd "$(dirname "$0")/.."
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
export PATH="$HOME/.appstoreconnect/tools/xbin:$PATH"
identity='Developer ID Application: Artefact Group Pty Ltd (55L5FLDNK4)'
app="$PWD/target/release/bundle/macos/Artefact Buzz.app"
out="$PWD/target/release/bundle/artefact-release"
key="${APPLE_API_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_J76VUWZG62.p8}"
key_id="${APPLE_API_KEY:-J76VUWZG62}"
issuer="${APPLE_API_ISSUER:-0d71d5bd-692e-402b-8e0e-fc54442e1793}"
test -d "$app"
test -f "$key"
mkdir -p "$out"
# Explicitly sign bundled Mach-O helpers as well as the main bundle, as upstream's
# post-build signing service does. File contents and private keys are never logged.
python3 - "$app" "$identity" "$PWD/src-tauri/entitlements.plist" <<'PY'
from pathlib import Path
import subprocess,sys
app,identity,entitlements=sys.argv[1:]
for path in Path(app).rglob('*'):
    if not path.is_file() or path.is_symlink():
        continue
    with path.open('rb') as f:
        magic=f.read(4)
    if magic in (b'\xcf\xfa\xed\xfe', b'\xce\xfa\xed\xfe', b'\xca\xfe\xba\xbe', b'\xfe\xed\xfa\xcf'):
        subprocess.run(['codesign','--force','--sign',identity,'--options','runtime','--timestamp','--entitlements',entitlements,str(path)],check=True)
subprocess.run(['codesign','--force','--sign',identity,'--options','runtime','--timestamp','--entitlements',entitlements,app],check=True)
PY
codesign --verify --deep --strict "$app"
notarize() {
  local file="$1" label="$2"
  xcrun notarytool submit "$file" --key "$key" --key-id "$key_id" --issuer "$issuer" --wait --output-format json > "$out/notary-$label.json"
  test "$(plutil -extract status raw -o - "$out/notary-$label.json")" = Accepted
  xcrun stapler staple "$file"
  xcrun stapler validate "$file"
}
ditto -c -k --sequesterRsrc --keepParent "$app" "$out/Artefact-Buzz-1.0.19-app.zip"
xcrun notarytool submit "$out/Artefact-Buzz-1.0.19-app.zip" --key "$key" --key-id "$key_id" --issuer "$issuer" --wait --output-format json > "$out/notary-app.json"
test "$(plutil -extract status raw -o - "$out/notary-app.json")" = Accepted
xcrun stapler staple "$app"
xcrun stapler validate "$app"
spctl -a -vv -t execute "$app"
stage=$(mktemp -d "${TMPDIR:-/tmp}/artefact-buzz-dmg.XXXXXX")
trap 'python3 -c "import shutil,sys; shutil.rmtree(sys.argv[1])" "$stage"' EXIT
ditto "$app" "$stage/Artefact Buzz.app"
ln -s /Applications "$stage/Applications"
dmg="$out/Artefact-Buzz-1.0.19-arm64.dmg"
hdiutil create -srcfolder "$stage" -volname 'Artefact Buzz' -fs HFS+ -format UDZO -ov "$dmg"
codesign --force --sign "$identity" --timestamp "$dmg"
notarize "$dmg" dmg
spctl -a -vv -t open --context context:primary-signature "$dmg"
printf 'App: %s\nDMG: %s\n' "$app" "$dmg"
