#!/bin/bash
set -eu
cd -- "$(dirname -- "$0")/backend"
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
if [[ ! -x .venv/bin/python ]]; then
  echo "请先按 backend/README.md 安装后端依赖。" >&2
  exit 1
fi
exec .venv/bin/python scripts/start_monitor.py
