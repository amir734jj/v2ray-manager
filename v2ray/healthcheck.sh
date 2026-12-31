#!/bin/sh
set -eu

kill -0 1
ports=$(node -e "const { inbounds } = require('/etc/v2ray/server.json'); console.log(inbounds.map((inbound) => inbound.port).join(' '));")
for port in $ports; do
  netstat -lnt | grep -qE ":${port}[[:space:]].*LISTEN" || exit 1
done
