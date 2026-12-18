#!/usr/bin/env bash
# Local deployment used by the pipeline on main (self-hosted runner).
# Builds images tagged with the commit, starts the stack, runs the health check
# and the smoke test, and rolls back to the last good tag if anything fails.
set -euo pipefail
cd "$(dirname "$0")/.."

TAG="${1:-$(git rev-parse --short HEAD)}"
STATE_DIR="${DEPLOY_STATE_DIR:-$HOME/.paylink-deploy}"
mkdir -p "$STATE_DIR"
LAST_GOOD="$(cat "$STATE_DIR/last-good-tag" 2>/dev/null || echo '')"

echo "Deploying tag $TAG (last good: ${LAST_GOOD:-none})"
export APP_TAG="$TAG"
docker compose build
docker compose up -d --remove-orphans

if ./scripts/healthcheck.sh http://localhost:3000/health 60 && node scripts/smoke.mjs http://localhost:3000 http://localhost:4010; then
  echo "$TAG" > "$STATE_DIR/last-good-tag"
  echo "Deployment of $TAG is healthy"
else
  echo "Deployment of $TAG failed the health check" >&2
  if [ -n "$LAST_GOOD" ]; then
    ./scripts/rollback.sh "$LAST_GOOD"
  fi
  exit 1
fi
