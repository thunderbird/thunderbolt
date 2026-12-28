#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Runs the src/ tests with coverage and prints the total, or N/A. The test log goes to stderr. Failing tests still
# give a total; other jobs report them. pr-metrics.yml compares a pull request's total with the one ci.yml saved on
# main, so a change to the command needs a new version in the baseline's cache key, in both files.
set -uo pipefail

log=$(mktemp)
trap 'rm -f "$log"' EXIT

# The three Office script suites are left out: the `office` job runs them, and they take most of the time. The large
# timeout means no limit, because `--timeout 0` hangs async tests; the job's own cap is the real one.
bun test --cwd=src --timeout 3600000 --parallel=4 --no-isolate --coverage \
  --path-ignore-patterns='office/office-script-*.test.ts' 2>&1 | tee "$log" >&2

# A crashed worker loses the coverage of the files it had finished, so the total is wrong.
if grep -qF '(worker crashed:' "$log"; then
  echo N/A
else
  total=$(grep -E '^ *All files +\|' "$log" | grep -oE '[0-9]+\.[0-9]+' | head -1)
  echo "${total:-N/A}"
fi
