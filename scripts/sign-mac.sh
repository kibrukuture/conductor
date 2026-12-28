#!/usr/bin/env bash
# Signs the one file for a Mac, with the Developer ID in this computer's keychain:
#   bash scripts/sign-mac.sh dist/conduct
# `codesign --verify --strict` then tells whether a single byte of it was changed. macOS does not
# ask that by itself each time, so the file also belongs where only the system can write.
set -euo pipefail

file="$1"
here=$(cd "$(dirname "$0")" && pwd)
identity=$(security find-identity -v -p codesigning | awk '/Developer ID Application/ { print $2; exit }')
if [ -z "$identity" ]; then
  echo "there is no Developer ID in this keychain" >&2
  exit 1
fi
codesign --force --timestamp --options runtime,hard,kill --entitlements "$here/entitlements.plist" --sign "$identity" "$file"
codesign --verify --strict "$file"
shasum -a 256 "$file" | cut -d' ' -f1 >"$(dirname "$file")/conduct.sha256"
echo "signed: $file"
