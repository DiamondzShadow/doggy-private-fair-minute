#!/usr/bin/env bash
# pm2 entry: loads the testnet-only demo Core key from its private file, so pm2 never stores it.
set -euo pipefail
cd "$(dirname "$0")"
set -a; . "$HOME/.doggy-pfm-demo.env"; set +a
export NODE_ENV=production
export TRUSTED_IPS=34.7.217.89  # this server (screen recordings); site-wide budgets still apply
exec bun server.ts
