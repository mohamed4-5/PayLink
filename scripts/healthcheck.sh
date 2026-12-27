#!/usr/bin/env bash
# Waits until the URL answers 200, for at most N seconds.
set -euo pipefail
URL="${1:-http://localhost:3000/health}"
TIMEOUT="${2:-60}"
for _ in $(seq 1 "$TIMEOUT"); do
  if curl -fsS "$URL" >/dev/null 2>&1; then
    echo "healthy: $URL"
    exit 0
  fi
  sleep 1
done
echo "unhealthy after ${TIMEOUT}s: $URL" >&2
exit 1
