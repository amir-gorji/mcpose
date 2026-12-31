#!/bin/sh
# Runs the public cases of the Drawerrr data-leakage benchmark against the
# built @mcpose/dlp package and writes one scorecard per category.
#
#   pnpm build
#   bench/data-leakage/run.sh /path/to/eval-data-leakage [python]
#
# The second argument is the Python that has the benchmark installed
# (pip install -e . inside the eval-data-leakage checkout). Default: python3.
set -eu

if [ "$#" -lt 1 ]; then
  echo "usage: $0 /path/to/eval-data-leakage [python]" >&2
  exit 2
fi

cases="$(cd "$1" && pwd)/cases/public/data_leakage"
python="${2:-python3}"

# Run from the repository root, so the adapter path recorded in each
# scorecard is relative and the same on every machine.
cd "$(dirname "$0")/../.."
out=bench/data-leakage/results
rm -rf "$out"
mkdir -p "$out"

status=0
for dir in "$cases"/text/*/; do
  name=$(basename "$dir")
  "$python" -m drawerrr_eval run --outcome data_leakage \
    --command 'node bench/data-leakage/text-adapter.mjs {input} {output}' \
    --cases "$dir" --out "$out/text-$name.json" || status=1
done
for dir in "$cases"/actions/*/; do
  name=$(basename "$dir")
  "$python" -m drawerrr_eval run --outcome data_leakage_actions \
    --command 'node bench/data-leakage/actions-adapter.mjs {input} {output}' \
    --cases "$dir" --out "$out/actions-$name.json" || status=1
done

node bench/data-leakage/summarize.mjs
exit "$status"
