#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

export PREVIEW_PORT="${PREVIEW_PORT:-18466}"
export PREVIEW_HOST="${PREVIEW_HOST:-http://127.0.0.1:${PREVIEW_PORT}}"
export KRAFTCAST_STANDALONE=1

PY_BIN="${KRAFTCAST_PYTHON:-}"
if [ -z "$PY_BIN" ]; then
  if [ -x "$ROOT_DIR/.venv/bin/python" ]; then
    PY_BIN="$ROOT_DIR/.venv/bin/python"
  else
    PY_BIN="$(command -v python3)"
  fi
fi

echo "==> Starting KRAFTCAST Standalone on ${PREVIEW_HOST}"
exec "$PY_BIN" "$ROOT_DIR/server.py"
