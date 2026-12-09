#!/usr/bin/env bash
# One-time setup of a stable local self-signed Code Signing certificate ("Agenta Local Dev")
# so macOS TCC keeps Documents/Desktop folder permissions across rebuilds of Agenta.app.
set -euo pipefail

IDENTITY_NAME="Agenta Local Dev"
KEYCHAIN="${HOME}/Library/Keychains/login.keychain-db"

if security find-identity -v -p codesigning 2>/dev/null | grep -q "\"${IDENTITY_NAME}\""; then
  echo "Ready: ${IDENTITY_NAME}"
  exit 0
fi

OPENSSL_BIN="/usr/bin/openssl"
if [[ ! -x "$OPENSSL_BIN" ]]; then
  OPENSSL_BIN="openssl"
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agenta-local-signing.XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR" 2>/dev/null || true
}
trap cleanup EXIT

cat > "${WORK_DIR}/cert.cnf" <<EOF
[req]
distinguished_name = req_distinguished_name
x509_extensions = v3_codesign
prompt = no

[req_distinguished_name]
CN = ${IDENTITY_NAME}
O = Agenta Local

[v3_codesign]
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always, issuer
EOF

echo "Generating 10-year self-signed code signing certificate (${IDENTITY_NAME})..."
"$OPENSSL_BIN" req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout "${WORK_DIR}/dev.key" \
  -out "${WORK_DIR}/dev.crt" \
  -config "${WORK_DIR}/cert.cnf" \
  -extensions v3_codesign

P12_PASS="agenta-local-dev"
"$OPENSSL_BIN" pkcs12 -export \
  -inkey "${WORK_DIR}/dev.key" \
  -in "${WORK_DIR}/dev.crt" \
  -out "${WORK_DIR}/dev.p12" \
  -passout "pass:${P12_PASS}"

echo "Importing identity into ${KEYCHAIN}..."
security import "${WORK_DIR}/dev.p12" \
  -k "$KEYCHAIN" \
  -P "$P12_PASS" \
  -T /usr/bin/codesign

echo "Trusting certificate for Code Signing (macOS may prompt once for password)..."
security add-trusted-cert -r trustRoot -p codeSign -k "$KEYCHAIN" "${WORK_DIR}/dev.crt"

if security find-identity -v -p codesigning 2>/dev/null | grep -q "\"${IDENTITY_NAME}\""; then
  echo "Ready: ${IDENTITY_NAME}"
  echo "You can now run ./scripts/install-local-app.sh --release without changing the app's TCC Designated Requirement."
else
  echo "Certificate imported, but '${IDENTITY_NAME}' was not listed under valid codesigning identities yet." >&2
  echo "Open Keychain Access -> login -> '${IDENTITY_NAME}' -> Get Info -> Trust -> Code Signing -> Always Trust." >&2
  exit 1
fi
