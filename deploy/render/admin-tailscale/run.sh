#!/bin/bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Joins the tailnet, publishes the admin server there over HTTPS, and supervises
# both. A Render worker has no public URL and the server listens on loopback
# only. Userspace networking still forwards tailnet connections to loopback
# ports, so the tailnet policy must allow nothing but port 443 (README.md).
#
# This script stays in the foreground as the supervisor: when either child
# exits, or Render sends SIGTERM, it stops the other and logs the node out, so
# the ephemeral node and its name are freed at once. A child exiting makes the
# script exit non-zero, and Render restarts the worker.

set -euo pipefail

: "${TS_AUTHKEY:?Set TS_AUTHKEY to an ephemeral, tagged Tailscale auth key (see README.md)}"

socket=/tmp/tailscaled.sock
ts() { tailscale --socket="$socket" "$@"; }

# The key reaches `tailscale up` through a file (mktemp makes it 0600), never an
# argument, and no long-running process inherits it.
keyfile=$(mktemp)
printf '%s' "$TS_AUTHKEY" > "$keyfile"
unset TS_AUTHKEY

tailscaled_pid=""
admin_pid=""

stop() {
  trap - TERM INT
  if [ -n "$admin_pid" ]; then
    kill -TERM "$admin_pid" 2>/dev/null || true
    wait "$admin_pid" 2>/dev/null || true
  fi
  rm -f "$keyfile"
  if [ -n "$tailscaled_pid" ]; then
    ts logout 2>/dev/null || true
    kill -TERM "$tailscaled_pid" 2>/dev/null || true
    wait "$tailscaled_pid" 2>/dev/null || true
  fi
}
trap 'stop; exit 143' TERM
trap 'stop; exit 130' INT

# Userspace networking needs neither root nor a TUN device. Node state lives in
# memory, so every boot joins as a new ephemeral node. The state dir, which holds
# the HTTPS certificate, is on the worker's disk: a boot reuses the last
# certificate instead of spending one of Let's Encrypt's five a week (README.md).
env -u TS_AUTHKEY tailscaled --tun=userspace-networking --state=mem: --statedir=/var/data/tailscale --socket="$socket" &
tailscaled_pid=$!

retries=0
until [ -S "$socket" ]; do
  retries=$((retries + 1))
  if [ "$retries" -gt 100 ] || ! kill -0 "$tailscaled_pid" 2>/dev/null; then
    echo "tailscaled did not start" >&2
    stop
    exit 1
  fi
  sleep 0.1
done

up_args=(--auth-key="file:$keyfile" --hostname="${TS_HOSTNAME:-thunderbolt-admin}" --timeout=60s)
if [ -n "${TS_TAGS:-}" ]; then
  up_args+=(--advertise-tags="$TS_TAGS")
fi
if ! ts up "${up_args[@]}"; then
  echo "tailscale up failed" >&2
  stop
  exit 1
fi
rm -f "$keyfile"

# HTTPS on https://<hostname>.<tailnet>.ts.net, with a certificate Tailscale issues.
if ! ts serve --bg --https=443 http://127.0.0.1:8001; then
  echo "tailscale serve failed" >&2
  stop
  exit 1
fi

HOST=127.0.0.1 /app/backend/entrypoint.sh admin &
admin_pid=$!

status=0
wait -n "$tailscaled_pid" "$admin_pid" || status=$?
echo "tailscaled or the admin server exited (status $status); stopping" >&2
stop
exit $((status == 0 ? 1 : status))
