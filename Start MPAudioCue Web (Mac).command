#!/bin/bash
cd "$(dirname "$0")"
if command -v node >/dev/null 2>&1; then
  (sleep 1 && open "http://localhost:8080") &
  node server.mjs
elif command -v python3 >/dev/null 2>&1; then
  (sleep 1 && open "http://localhost:8080") &
  python3 -m http.server 8080 --bind 127.0.0.1
else
  echo "Neither Node.js nor Python 3 was found."
  read -n 1 -s
  exit 1
fi
