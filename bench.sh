#!/bin/sh
set -eu
export PORT=3197 BASE=http://127.0.0.1:3197 EVAL_ENABLED=true JWT_SECRET=$(node -p 'crypto.randomUUID()') WEBHOOK_SECRET=bench
tmp=$(mktemp -d)
DB="$tmp/test.db" node server.js &
pid=$!
trap 'kill "$pid" || true; rm -rf "$tmp"' EXIT
sleep 1
kill -0 "$pid"
node simulate.js "${1:-200}"
node audit-sim.js "$tmp/test.db" "${1:-200}"
