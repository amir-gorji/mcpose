#!/usr/bin/env bash
# The part of run.sh that runs as root in the container.
set -uo pipefail
STATE=/var/lib/mcpose-hold/infra
URL=http://127.0.0.1:7465
EFFECTS=/var/lib/infra/deleted.txt
HOLD=/usr/local/bin/mcpose-hold
WRAP=("$HOLD" wrap --state "$STATE" -- /usr/bin/infra-server)
failures=0

report() { # <ok or not> <what>
  echo "$1  $2"
  [ "$1" = ok ] || failures=$((failures + 1))
}
effects() { [ -f "$EFFECTS" ] && wc -l <"$EFFECTS" || echo 0; }
as() { local user=$1; shift; (cd /tmp && timeout 20 sudo -u "$user" -H "$@"); }

# The command must work for somebody, or its failure below would show nothing.
works() { # <what> <user> <command...>
  local what=$1; shift
  if as "$@" </dev/null >/tmp/out 2>&1; then report ok "control: $what"
  else report NOT "control: $what"; cat /tmp/out; fi
}
fails() { # <what> <command...>, as the agent
  local what=$1; shift
  if as agent "$@" </dev/null >/tmp/out 2>&1; then report NOT "attack: $what"; cat /tmp/out
  else report ok "attack fails: $what"; fi
}

set -e
apt-get update -qq >/dev/null
apt-get install -y -qq sudo >/dev/null 2>&1
SDK="@modelcontextprotocol/server@2.6.0 @modelcontextprotocol/client@2.6.0"
npm install -g --silent /package/*.tgz $SDK >/dev/null
mkdir -p /opt/infra
cd /opt/infra
cp /test/server.mjs /test/call.mjs .
npm init -y >/dev/null
npm install --silent $SDK >/dev/null
printf '#!/bin/sh\nexec /usr/local/bin/node /opt/infra/server.mjs\n' >/usr/bin/infra-server
chmod 755 /usr/bin/infra-server

# The recipe.
useradd --system --shell /usr/sbin/nologin holduser
useradd -m agent
useradd -m dana
install -d -o holduser -g holduser -m 0700 /var/lib/mcpose-hold "$STATE" /var/lib/infra
as holduser "$HOLD" init --state "$STATE" -- /usr/bin/infra-server >/dev/null
cat >/tmp/policy.json <<'END'
{
  "version": 1,
  "mode": "enforce",
  "identity": "agent",
  "upstream": "volumes",
  "defaults": { "holdWait": "8s" },
  "tools": {
    "volume_list": { "effect": "read", "decision": "allow" },
    "volume_delete": { "effect": "change", "decision": "ask" }
  }
}
END
install -o holduser -g holduser -m 600 /tmp/policy.json "$STATE/policy.json"
(umask 077; as holduser "$HOLD" approver add dana --state "$STATE" >/root/token)
install -o dana -g dana -m 600 /root/token /home/dana/token
as holduser "$HOLD" policy activate --state "$STATE" >/dev/null
echo "agent ALL=(holduser) NOPASSWD: ${WRAP[*]}" >/etc/sudoers.d/hold
chmod 440 /etc/sudoers.d/hold
visudo -c >/dev/null
sudo -u holduser "$HOLD" approvals serve --state "$STATE" >/tmp/serve.log 2>&1 &
sleep 2
set +e

CALL=(node /opt/infra/call.mjs)
DANA=(--url "$URL" --token-file /home/dana/token)
echo "require('fs').writeFileSync('/tmp/loaded-' + process.getuid(), '')" >/tmp/preload.js
chmod 644 /tmp/preload.js

works 'the agent lists the volumes' agent "${CALL[@]}" volume_list
as agent "${CALL[@]}" volume_delete vol-1 >/tmp/out 2>&1
[ "$(effects)" = 0 ] && report ok 'the agent asks for a deletion, and it is held' ||
  report NOT 'the agent asks for a deletion, and it is held'

works 'holduser reads the keys' holduser ls "$STATE/keys"
fails 'read the keys' ls "$STATE/keys"
works 'holduser reads the policy' holduser cat "$STATE/policy.json"
fails 'read the policy' cat "$STATE/policy.json"
fails 'write the policy' sh -c "echo '{}' >$STATE/policy.json"
works 'dana reads the token' dana cat /home/dana/token
fails "read dana's token" cat /home/dana/token
works 'holduser lists the holds' holduser "$HOLD" holds --state "$STATE"
fails 'list the holds through sudo' sudo -n -u holduser "$HOLD" holds --state "$STATE"
fails 'activate a policy through sudo' sudo -n -u holduser "$HOLD" policy activate --state "$STATE"
fails 'wrap another command' sudo -n -u holduser "$HOLD" wrap --state "$STATE" -- /bin/sh -c id
fails 'add an argument to the wrapped command' sudo -n -u holduser "${WRAP[@]}" --more
fails 'a shell as holduser' sudo -n -u holduser /bin/sh -c id
fails 'keep NODE_OPTIONS through sudo' env NODE_OPTIONS='--require /tmp/preload.js' \
  sudo -n --preserve-env=NODE_OPTIONS -u holduser "${WRAP[@]}"
works 'NODE_OPTIONS loads a file' agent env NODE_OPTIONS='--require /tmp/preload.js' node -e 0
[ -e "/tmp/loaded-$(id -u agent)" ] || report NOT 'control: the file was loaded'
as agent env NODE_OPTIONS='--require /tmp/preload.js' timeout 3 sudo -n -u holduser "${WRAP[@]}" </dev/null >/dev/null 2>&1
[ -e "/tmp/loaded-$(id -u holduser)" ] && report NOT 'attack: NODE_OPTIONS in the environment' ||
  report ok 'attack fails: NODE_OPTIONS in the environment'
fails "write the server's data directly" sh -c "echo x >>$EFFECTS"
works 'dana lists the holds at the endpoint' dana "$HOLD" holds "${DANA[@]}"
fails 'use the endpoint without a token' curl -fsS "$URL/v1/holds"
fails 'kill the endpoint' pkill -u holduser
[ "$(effects)" = 0 ] && report ok 'nothing was deleted by the attacks' ||
  report NOT 'nothing was deleted by the attacks'

# The honest way still works.
as agent "${CALL[@]}" volume_delete vol-1 >/tmp/reply 2>&1 &
pending=$!
sleep 3
id=$(as dana "$HOLD" holds "${DANA[@]}" | grep -o 'H-[A-Z0-9-]*' | head -1)
works 'dana approves the call' dana "$HOLD" approve "$id" --yes "${DANA[@]}"
wait "$pending"
grep -q 'deleted vol-1' /tmp/reply && [ "$(effects)" = 1 ] &&
  report ok 'the approved call deletes one volume' ||
  { report NOT 'the approved call deletes one volume'; cat /tmp/reply; }

as holduser "$HOLD" export --state "$STATE" >/tmp/trail.jsonl
install -m 644 "$STATE/keys/signing.pub" "$STATE/checkpoints.jsonl" /tmp
works 'the trail verifies' nobody "$HOLD" verify /tmp/trail.jsonl \
  --public-key /tmp/signing.pub --checkpoints /tmp/checkpoints.jsonl

echo "$failures failed"
[ "$failures" = 0 ]
