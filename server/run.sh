#!/usr/bin/env bash
# Run caminstrument on a Mac, Linux box, or Raspberry Pi.
#
#   ./run.sh                 -> camera source (webcam or CSI camera)
#   ./run.sh --synthetic     -> moving-blob demo (no camera needed)
#   HOST=0.0.0.0 ./run.sh    -> also reachable from other devices on the LAN
set -euo pipefail
cd "$(dirname "$0")"

# 1) Python environment
if [ ! -d .venv ]; then
  echo "Creating virtualenv (.venv)..."
  python3 -m venv .venv
fi
./.venv/bin/pip install --quiet --upgrade pip
./.venv/bin/pip install --quiet -r requirements.txt

# 2) Website build (once)
if [ ! -d ../site/dist ]; then
  echo "Building the website..."
  ( cd ../site && npm install && npm run build )
fi

# 3) Serve
exec ./.venv/bin/python server.py "$@"
