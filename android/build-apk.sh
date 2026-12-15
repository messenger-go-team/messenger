#!/usr/bin/env bash
# Builds and signs a staging-only Trusted Web Activity launcher. No web dist required.
set -euo pipefail
: "${ANDROID_HOME:?Android SDK is required}"
: "${JAVA_HOME:?JDK is required}"
: "${APK_KEYSTORE:?Signing keystore is required}"
: "${APK_PASSWORD_FILE:?Passphrase file is required}"
OUT="$(realpath -m "${1:?Pass output APK path}")"
APK_KEYSTORE="$(realpath "$APK_KEYSTORE")"
APK_PASSWORD_FILE="$(realpath "$APK_PASSWORD_FILE")"
cd "$(dirname "$0")"
export PATH="$JAVA_HOME/bin:$PATH"
TOOLS="$ANDROID_HOME/build-tools/35.0.1"
UNSIGNED="app/build/outputs/apk/release/app-release-unsigned.apk"

# Use the same public certificate as the rootless staging gateway. Never publish a
# differently signed APK, even if its signature itself is valid.
EXPECTED="$(python3 - ../deploy/staging-rootless/assetlinks-location.conf <<'PY'
import json
from pathlib import Path
import re
import sys

source = Path(sys.argv[1]).read_text(encoding="utf-8")
match = re.search(r"return\s+200\s+'(.*?)'\s*;", source, re.DOTALL)
if not match:
    sys.exit("Missing DAL response in staging Nginx configuration")
matches = [
    statement["target"]
    for statement in json.loads(match.group(1))
    if "delegate_permission/common.handle_all_urls" in statement.get("relation", [])
    and statement.get("target", {}).get("namespace") == "android_app"
    and statement["target"].get("package_name") == "ru.tidingm.staging"
]
if len(matches) != 1:
    sys.exit("Expected one DAL target for ru.tidingm.staging")
fingerprints = matches[0].get("sha256_cert_fingerprints", [])
if len(fingerprints) != 1 or not re.fullmatch(r"(?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}", fingerprints[0]):
    sys.exit("Expected one SHA-256 staging signing fingerprint")
print(fingerprints[0].replace(":", "").lower())
PY
)"

./gradlew --no-daemon :app:assembleRelease
"$TOOLS/zipalign" -c -P 16 4 "$UNSIGNED"
mkdir -p "$(dirname "$OUT")"
TEMP_DIR="$(mktemp -d "$(dirname "$OUT")/.tiding-sign.XXXXXXXX")"
trap 'rm -f -- "$TEMP_DIR/signed.apk"; rmdir -- "$TEMP_DIR"' EXIT
SIGNED="$TEMP_DIR/signed.apk"
"$TOOLS/apksigner" sign --ks "$APK_KEYSTORE" --ks-key-alias "${APK_KEY_ALIAS:-tiding-staging}" \
    --ks-pass "file:$APK_PASSWORD_FILE" --v4-signing-enabled false --out "$SIGNED" "$UNSIGNED"
VERIFICATION="$(LC_ALL=C "$TOOLS/apksigner" verify --verbose --print-certs "$SIGNED")"
ACTUAL="$(printf '%s\n' "$VERIFICATION" | awk '/^Signer #[0-9]+ certificate SHA-256 digest: / { print tolower($NF) }')"
if [[ "$ACTUAL" != "$EXPECTED" ]]; then
    printf '%s\n' "APK signer does not match staging Digital Asset Links; no APK published." >&2
    exit 1
fi
printf '%s\n' "$VERIFICATION"
"$TOOLS/aapt2" dump badging "$SIGNED"
mv -f -- "$SIGNED" "$OUT"
sha256sum "$OUT"
