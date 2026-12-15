#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Check that every Gecko child process of a running gecko-helper (tab, GPU,
# media, utility) is sandboxed, by asking the kernel (sandbox-check.c) rather
# than trusting prefs. Exits non-zero if any isn't.
#
#   check-sandboxes.sh [gecko-helper pid]
#
# Without a pid it takes the only running gecko-helper. Load a page first, so
# a tab process exists.
set -euo pipefail

TOOLS="$(cd "$(dirname "$0")" && pwd)"
CHECK="$(mktemp -d)/sandbox-check"
trap 'rm -rf "$(dirname "$CHECK")"' EXIT
clang -o "$CHECK" "$TOOLS/sandbox-check.c"

HELPER="${1:-}"
if [[ -z "$HELPER" ]]; then
  pids="$(pgrep -x gecko-helper || true)"
  [[ -n "$pids" ]] || { echo "no gecko-helper is running" >&2; exit 1; }
  [[ "$(wc -l <<<"$pids")" -eq 1 ]] || { echo "several gecko-helpers run; pass a pid" >&2; exit 1; }
  HELPER="$pids"
fi

children="$(pgrep -P "$HELPER" || true)"
[[ -n "$children" ]] || { echo "gecko-helper $HELPER has no child processes" >&2; exit 1; }

"$CHECK" "$HELPER" $children
echo
failed=0
for pid in $children; do
  if "$CHECK" "$pid" | grep -q 'NOT SANDBOXED'; then
    echo "FAIL: $(ps -o command= -p "$pid" | cut -c1-80) (pid $pid) is not sandboxed"
    failed=1
  fi
done
[[ "$failed" -eq 0 ]] && echo "all $(wc -w <<<"$children" | tr -d ' ') Gecko child processes are sandboxed"
exit "$failed"
