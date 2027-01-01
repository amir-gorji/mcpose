#!/usr/bin/env bash
# Runs the recipe "Keep the agent away from the approval" of the package README
# in a container, and tries to get around it as the agent's user.
#
#   pnpm --filter @mcpose/hold separate-user
#
# It needs Docker and the network. CI does not run it.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$here/../.."
pnpm run build >/dev/null
pnpm pack --pack-destination "$work" >/dev/null
chmod 755 "$work"
docker run --rm -v "$work:/package:ro" -v "$here:/test:ro" \
  "${IMAGE:-node:24-bookworm}" bash /test/in-container.sh
