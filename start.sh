#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

export PREVIEW_PORT="${PREVIEW_PORT:-18466}"
export PREVIEW_HOST="${PREVIEW_HOST:-http://127.0.0.1:${PREVIEW_PORT}}"
export KRAFTCAST_STANDALONE=1

echo "==> Starting KRAFTCAST Standalone on ${PREVIEW_HOST}"
exec python3 "$ROOT_DIR/server.py"
