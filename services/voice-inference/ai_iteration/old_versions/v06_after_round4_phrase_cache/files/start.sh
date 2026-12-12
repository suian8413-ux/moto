#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

PY="${PY:-python3}"
if [ -x "/c/Users/岁安/AppData/Local/Programs/Python/Python311/python.exe" ]; then
  PY="/c/Users/岁安/AppData/Local/Programs/Python/Python311/python.exe"
fi

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8000}"

echo "=== 配置自检 ==="
"$PY" tools/check_env.py
echo

echo "启动服务：http://$HOST:$PORT （Ctrl+C 停止）"
exec "$PY" -m uvicorn server:app --host "$HOST" --port "$PORT"
