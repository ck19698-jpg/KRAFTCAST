#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

echo "==> Checking KRAFTCAST Standalone prerequisites..."
PY_BIN=""
for cand in python3.12 python3.11 python3.10 /opt/homebrew/opt/python@3.11/bin/python3.11 python3; do
  if command -v "$cand" >/dev/null 2>&1; then
    PY_BIN="$(command -v "$cand")"
    break
  elif [ -x "$cand" ]; then
    PY_BIN="$cand"
    break
  fi
done
[ -n "$PY_BIN" ] || { echo "ERROR: python3 (>=3.10) is required"; exit 1; }
echo "==> Using Python: $($PY_BIN --version)"

command -v ffmpeg >/dev/null 2>&1 || echo "WARN: ffmpeg not found in PATH (needed for Timeline Export & Waveform)"
command -v ffprobe >/dev/null 2>&1 || echo "WARN: ffprobe not found in PATH"

mkdir -p "$ROOT_DIR/jobs"
touch "$ROOT_DIR/jobs/.gitkeep"
chmod +x "$ROOT_DIR/engines/earshot-k06/bin/earshot" 2>/dev/null || true

if [ ! -f "$ROOT_DIR/engine-settings.json" ]; then
  cp "$ROOT_DIR/engine-settings.example.json" "$ROOT_DIR/engine-settings.json"
  chmod 600 "$ROOT_DIR/engine-settings.json"
  echo "==> Created engine-settings.json from template"
fi

echo "==> Setting up Python .venv for KRAFTCAST + Earshot K06 v1.0.0..."
if [ ! -d "$ROOT_DIR/.venv" ]; then
  "$PY_BIN" -m venv "$ROOT_DIR/.venv"
fi
if command -v uv >/dev/null 2>&1; then
  uv pip install --python "$ROOT_DIR/.venv/bin/python" -r "$ROOT_DIR/requirements.txt"
else
  "$ROOT_DIR/.venv/bin/python" -m pip install --upgrade pip
  "$ROOT_DIR/.venv/bin/pip" install -r "$ROOT_DIR/requirements.txt"
fi

if command -v npm >/dev/null 2>&1; then
  echo "==> Installing Remotion renderer runtime dependencies..."
  (cd "$ROOT_DIR/renderer" && npm install --no-audit --no-fund)
else
  echo "WARN: npm/node not found. Install Node.js >= 20 to enable Remotion render runtime."
fi

echo "==> KRAFTCAST install complete. Run ./start.sh to launch."
