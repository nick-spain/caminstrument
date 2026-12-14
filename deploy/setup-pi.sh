#!/usr/bin/env bash
# One-time setup on the Raspberry Pi. Run as your normal user (not root):
#
#   git clone https://github.com/nick-spain/caminstrument.git
#   cd caminstrument
#   ./deploy/setup-pi.sh
#
# It installs Python + Node deps, builds the site, and writes a systemd unit
# (caminstrument.generated.service) filled in with your username and paths.
# Enable it with the steps it prints at the end.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
SERVER="$ROOT/server"
SVC_USER="$(whoami)"

echo "==> Python deps (headless OpenCV - the Pi usually has no display)"
if [ ! -d "$SERVER/.venv" ]; then
  python3 -m venv "$SERVER/.venv"
fi
"$SERVER/.venv/bin/pip" install --quiet --upgrade pip
"$SERVER/.venv/bin/pip" install --quiet -r "$SERVER/requirements-headless.txt"

echo "==> Website build"
if [ ! -d "$ROOT/site/dist" ]; then
  ( cd "$ROOT/site" && npm install && npm run build )
fi

echo "==> Writing systemd unit -> deploy/caminstrument.generated.service"
cat > "$ROOT/deploy/caminstrument.generated.service" <<EOF
[Unit]
Description=caminstrument - camera motion to sound
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SVC_USER
WorkingDirectory=$SERVER
Environment=HOST=0.0.0.0
Environment=PORT=5000
EnvironmentFile=-$ROOT/.env
ExecStart=$SERVER/.venv/bin/python $SERVER/server.py
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

echo
echo "Setup complete. Next, enable it:"
echo "  sudo cp $ROOT/deploy/caminstrument.generated.service /etc/systemd/system/caminstrument.service"
echo "  sudo systemctl daemon-reload"
echo "  sudo systemctl enable --now caminstrument"
echo "  journalctl -u caminstrument -f          # watch it start"
echo
echo "Then open  http://<pi-ip>:5000/caminstrument  from any device on your WiFi."
echo "(Find the Pi's IP with:  hostname -I )"
