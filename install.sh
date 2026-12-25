#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

echo "==> Checking KRAFTCAST Standalone prerequisites..."
command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 is required"; exit 1; }
command -v ffmpeg >/dev/null 2>&1 || echo "WARN: ffmpeg not found in PATH (needed for Timeline Export & Waveform)"
command -v ffprobe >/dev/null 2>&1 || echo "WARN: ffprobe not found in PATH"

mkdir -p "$ROOT_DIR/jobs"
touch "$ROOT_DIR/jobs/.gitkeep"

if [ ! -f "$ROOT_DIR/engine-settings.json" ]; then
  cp "$ROOT_DIR/engine-settings.example.json" "$ROOT_DIR/engine-settings.json"
  chmod 600 "$ROOT_DIR/engine-settings.json"
  echo "==> Created engine-settings.json from template"
fi

if command -v npm >/dev/null 2>&1; then
  echo "==> Installing Remotion renderer runtime dependencies..."
  (cd "$ROOT_DIR/renderer" && npm install --no-audit --no-fund)
else
  echo "WARN: npm/node not found. Install Node.js >= 20 to enable Remotion render runtime."
fi

echo "==> KRAFTCAST install complete. Run ./start.sh to launch."
