#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Run the stage 2 host once: launch, wait for the page to finish loading (or a
# crash), screenshot only the host's own window, then quit.
#
#   OBJDIR=~/Websites/firefox/obj-gv-macos GV_URL=https://example.com ./run.sh [log] [png]
set -uo pipefail

OBJDIR="${OBJDIR:-$HOME/Websites/firefox/obj-gv-macos}"
LOG="${1:-/tmp/gv-host.log}"
PNG="${2:-/tmp/gv-host.png}"
HOST="$OBJDIR/dist/GeckoViewHost.app/Contents/MacOS/geckoview-host"
URL="${GV_URL:-https://example.com}"

rm -f "$LOG" "$PNG"
GV_URL="$URL" "$HOST" >"$LOG" 2>&1 &
PID=$!

wait_for() { # pattern, half-seconds
  for _ in $(seq 1 "$2"); do
    grep -q -E "$1" "$LOG" && return 0
    kill -0 "$PID" 2>/dev/null || return 1
    perl -e 'select(undef,undef,undef,0.5)'
  done
  return 1
}

# The first PageStop is the initial about:blank; wait for the second.
wait_for "Assertion failure|Hit MOZ_CRASH" 1 || true
for _ in $(seq 1 60); do
  [ "$(grep -c 'GeckoView:PageStop' "$LOG")" -ge 2 ] && break
  grep -q -E "Assertion failure|Hit MOZ_CRASH" "$LOG" && break
  kill -0 "$PID" 2>/dev/null || break
  perl -e 'select(undef,undef,undef,0.5)'
done
perl -e 'select(undef,undef,undef,1.5)' # let the first frame composite

WINDOW_ID="$(grep -oE '\[host\] window id [0-9]+' "$LOG" | grep -oE '[0-9]+$' | head -1)"
if [ -n "$WINDOW_ID" ] && kill -0 "$PID" 2>/dev/null; then
  screencapture -x -o -l"$WINDOW_ID" "$PNG" && echo "screenshot: $PNG"
fi

kill "$PID" 2>/dev/null
wait "$PID" 2>/dev/null
echo "log: $LOG"
