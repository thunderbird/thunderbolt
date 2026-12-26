#!/bin/bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
# Explicit, developer-only setup for the NOCA standalone computer controller.
# No browser/terminal service, Docker, login persistence or OS permission changes.
set -euo pipefail
umask 077
version=v0.0.1
root="$HOME/.local/share/thunderbolt-noca/$version"
bundle="$root/bundle"
tls="$root/tls"
token="$root/service-auth-token"
label=io.thunderbolt.local-noca.computer
job="gui/$(id -u)/$label"
plist="$root/$label.plist"

require_install() {
    [[ -x "$bundle/computer_controller" && -f "$token" && -f "$tls/ca.pem" && -f "$tls/server-cert.pem" && -f "$tls/server-key.pem" ]] || { echo 'Run install first.' >&2; exit 1; }
}

write_launch_plist() {
    # Launch the binary directly in the logged-in Aqua session. When launched
    # from a terminal, macOS TCC attributes permissions to the terminal app.
    # Do not persist this plist in ~/Library/LaunchAgents: the user explicitly
    # starts/stops this job, and it will not restart automatically.
    python3 - "$root" "$label" <<'PLIST'
import os, pathlib, plistlib, sys
root = pathlib.Path(sys.argv[1]); label = sys.argv[2]
bundle = root / 'bundle'; tls = root / 'tls'
config = {
    'Label': label,
    'ProgramArguments': [str(bundle / 'computer_controller')],
    'WorkingDirectory': str(bundle),
    'EnvironmentVariables': {
        'COMPUTER_INTERACTION_HOST': '127.0.0.1',
        'COMPUTER_INTERACTION_PORT': '8000',
        'NOCA_SERVICE_AUTH_TOKEN_FILE': str(root / 'service-auth-token'),
        'NOCA_SERVICE_TLS_CA_FILE': str(tls / 'ca.pem'),
        'NOCA_SERVICE_TLS_CERT_FILE': str(tls / 'server-cert.pem'),
        'NOCA_SERVICE_TLS_KEY_FILE': str(tls / 'server-key.pem'),
        'NOCA_SERVICE_AUTH_PUBLIC_DOCS': 'false',
    },
    'RunAtLoad': True,
    'KeepAlive': False,
    'ProcessType': 'Interactive',
    'LimitLoadToSessionType': 'Aqua',
    'StandardOutPath': str(root / 'controller.stdout.log'),
    'StandardErrorPath': str(root / 'controller.stderr.log'),
}
path = root / (label + '.plist')
with path.open('wb') as f: plistlib.dump(config, f)
os.chmod(path, 0o600)
PLIST
    plutil -lint "$plist"
}
archive="noca-controllers-macos-arm64-$version.tar.gz"
# Pinned published SHA-256 from NVIDIA/NOCA release v0.0.1. This checks
# integrity against the reviewed release, not a dynamically fetched checksum.
sha=4f7a333285fddca5b604dd27064ceb01f56a0562b95331c28bfb72b89d694249

case "${1:-help}" in
  help|-h|--help)
    printf 'Usage: bash scripts/setup-local-noca.sh install|start|stop|status|run|copy-token|copy-ca|path\n'
    exit 0 ;;
  install|start|stop|status|run|copy-token|copy-ca|path) ;;
  *) echo 'Unknown command; see help.' >&2; exit 2 ;;
esac
[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]] || { echo 'This setup helper supports Apple Silicon macOS. See the NOCA setup guide for other platforms.' >&2; exit 1; }

case "$1" in
  install)
    mkdir -p "$root"
    if [[ ! -d "$bundle" ]]; then
      temporary="$(mktemp -d "$root/.download.XXXXXX")"
      trap 'rm -rf -- "$temporary"' EXIT
      curl --fail --show-error --silent --location --output "$temporary/$archive" "https://github.com/NVIDIA/NOCA/releases/download/$version/$archive"
      (cd "$temporary" && printf '%s  %s\n' "$sha" "$archive" | shasum -a 256 -c -)
      mkdir "$temporary/bundle"
      tar -xzf "$temporary/$archive" -C "$temporary/bundle"
      codesign --verify --strict "$temporary/bundle/computer_controller"
      mv "$temporary/bundle" "$bundle"
    fi
    if [[ ! -d "$tls" && ! -e "$token" ]]; then
      # Generate an actual local CA and a separate localhost leaf certificate.
      # Do not add the CA to the system trust store, or overwrite existing keys.
      mkdir "$tls"
      cat > "$tls/ca.cnf" <<'CONF'
[req]
distinguished_name=dn
x509_extensions=v3_ca
prompt=no
[dn]
CN=Thunderbolt local NOCA CA
[v3_ca]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
CONF
      cat > "$tls/server.cnf" <<'CONF'
[req]
distinguished_name=dn
prompt=no
[dn]
CN=localhost
[v3_server]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1
CONF
      openssl req -new -x509 -newkey rsa:2048 -nodes -days 365 -config "$tls/ca.cnf" -keyout "$tls/ca-key.pem" -out "$tls/ca.pem"
      openssl req -new -newkey rsa:2048 -nodes -config "$tls/server.cnf" -keyout "$tls/server-key.pem" -out "$tls/server.csr"
      openssl x509 -req -in "$tls/server.csr" -CA "$tls/ca.pem" -CAkey "$tls/ca-key.pem" -CAcreateserial -days 365 -extfile "$tls/server.cnf" -extensions v3_server -out "$tls/server-cert.pem"
      printf '%s\t%s\n' "$(openssl rand -hex 32)" 'computer.observe.semantic,computer.observe.visual,computer.act.semantic,computer.act.visual' > "$token"
      chmod 600 "$token" "$tls/ca-key.pem" "$tls/server-key.pem"
    fi
    [[ -f "$tls/ca.pem" && -f "$tls/server-cert.pem" && -f "$tls/server-key.pem" && -f "$token" ]] || { echo 'Partial TLS setup; inspect the local install directory. Existing credentials were not overwritten.' >&2; exit 1; }
    echo "Installed controller at: $bundle/computer_controller"
    echo 'Grant only that executable Accessibility and Screen & System Audio Recording in System Settings, then use the start command.'
    ;;
  start)
    require_install
    if launchctl print "$job" >/dev/null 2>&1; then
      echo 'The NOCA user service is already registered. Use status or stop first.'
      exit 0
    fi
    if lsof -nP -iTCP:8000 -sTCP:LISTEN >/dev/null 2>&1; then
      echo 'Port 8000 is in use. Stop the foreground NOCA controller (Ctrl-C) or other port owner before starting.' >&2
      exit 1
    fi
    write_launch_plist
    launchctl bootstrap "gui/$(id -u)" "$plist"
    echo 'NOCA user service registered; run status or reconnect in Thunderbolt after it starts.'
    ;;
  stop)
    if launchctl print "$job" >/dev/null 2>&1; then
      launchctl bootout "$job"
      echo 'NOCA user service stopped.'
    else
      echo 'NOCA user service is not registered.'
    fi
    ;;
  status)
    if launchctl print "$job" >/dev/null 2>&1; then
      launchctl print "$job" | grep -E '^[[:space:]]*(state|pid|last exit code) =' || true
      echo "Controller logs: $root/controller.stdout.log and $root/controller.stderr.log"
    else
      echo 'NOCA user service is not registered.'
    fi
    ;;
  run)
    require_install
    cd "$bundle"
    export COMPUTER_INTERACTION_HOST=127.0.0.1 COMPUTER_INTERACTION_PORT=8000
    export NOCA_SERVICE_AUTH_TOKEN_FILE="$token" NOCA_SERVICE_TLS_CA_FILE="$tls/ca.pem" NOCA_SERVICE_TLS_CERT_FILE="$tls/server-cert.pem" NOCA_SERVICE_TLS_KEY_FILE="$tls/server-key.pem" NOCA_SERVICE_AUTH_PUBLIC_DOCS=false
    echo 'Foreground diagnostic mode can attribute macOS permissions to your terminal. Prefer start. Use Ctrl-C to stop.'
    exec "$bundle/computer_controller"
    ;;
  copy-token) [[ -f "$token" ]] || { echo 'Run install first.' >&2; exit 1; }; cut -f1 "$token" | tr -d '\n' | pbcopy; echo 'Token copied locally. Paste it into Thunderbolt only.' ;;
  copy-ca) [[ -f "$tls/ca.pem" ]] || { echo 'Run install first.' >&2; exit 1; }; pbcopy < "$tls/ca.pem"; echo 'CA certificate copied locally.' ;;
  path) printf '%s\n' "$bundle/computer_controller" ;;
esac
