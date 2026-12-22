#!/usr/bin/env bash
# pm2 entry: loads the testnet-only demo Core key from its private file, so pm2 never stores it.
set -euo pipefail
cd "$(dirname "$0")"
set -a; . "$HOME/.doggy-pfm-demo.env"; set +a
export NODE_ENV=production
exec bun server.ts
