#!/bin/sh
set -eu

if [ -n "${V2RAY_DNS_SERVER:-}" ]; then
  node /etc/v2ray/custom-dns.cjs
  exec v2ray run -config /tmp/v2ray-server.json
fi

exec v2ray run -config /etc/v2ray/server.json
