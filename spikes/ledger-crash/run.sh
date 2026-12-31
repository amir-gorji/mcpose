#!/bin/sh
# Runs every scenario on each Node binary given and writes the logs.
#
#   spikes/ledger-crash/run.sh /path/to/node-22.13/bin/node /path/to/node-24/bin/node
#
# Takes about 9 minutes per binary. Exit code 0 means that every assertion
# held and that the control run was caught.
set -u

if [ "$#" -lt 1 ]; then
  echo "usage: $0 <node binary>..." >&2
  exit 2
fi

here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$here/logs"
status=0
for node in "$@"; do
  version="$("$node" --version)"
  for scenario in kill shared contention full; do
    "$node" "$here/harness.mjs" "$scenario" \
      "$here/logs/$version-$scenario.jsonl" || status=1
  done
  # The control breaks the order on purpose, so a clean result is the failure.
  if "$node" "$here/harness.mjs" control \
    "$here/logs/$version-control.jsonl" 200; then
    echo "control run on $version was not caught" >&2
    status=1
  fi
done
exit "$status"
