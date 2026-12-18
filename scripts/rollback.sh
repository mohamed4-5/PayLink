#!/usr/bin/env bash
# Rollback step: restarts the application containers on a previous image tag.
# Usage: scripts/rollback.sh <tag>   (default: the last good tag on this machine)
# Database migrations are additive and are not reverted automatically; if a
# migration must be undone, run "npm run db:migrate -- down" after reading it.
set -euo pipefail
cd "$(dirname "$0")/.."
STATE_DIR="${DEPLOY_STATE_DIR:-$HOME/.paylink-deploy}"
TAG="${1:-$(cat "$STATE_DIR/last-good-tag")}"
echo "Rolling back to $TAG"
export APP_TAG="$TAG"
docker compose up -d --no-build app notifications-worker reconciliation-worker mock-billers
./scripts/healthcheck.sh http://localhost:3000/health 60
echo "Rolled back to $TAG"
