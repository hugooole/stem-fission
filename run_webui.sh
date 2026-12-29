#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
PORT="${PORT:-7860}"
HOST="${HOST:-0.0.0.0}"
exec ./.venv/bin/uvicorn webui.server:app --host "$HOST" --port "$PORT"
