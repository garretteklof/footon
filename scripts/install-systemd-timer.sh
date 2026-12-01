#!/usr/bin/env bash
# Installs a per-user systemd timer that runs `footon garmin sync` unattended.
# Usage: scripts/install-systemd-timer.sh <athlete-id> [interval]   (default 30min)
set -euo pipefail

athlete=${1:?usage: install-systemd-timer.sh <athlete-id> [interval]}
interval=${2:-30min}
state=${FOOTON_HOME:-$HOME/.local/share/footon}
footon=$(command -v footon || true)
bun=$(command -v bun || true)

[ -n "$footon" ] || { echo "footon is not installed; run scripts/install-cli.sh first" >&2; exit 1; }
[ -n "$bun" ] || { echo "bun is not on PATH; the footon launcher needs it" >&2; exit 1; }
unitdir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
mkdir -p "$unitdir"

cat >"$unitdir/footon-sync.service" <<EOF
[Unit]
Description=Footon Garmin sync ($athlete)

[Service]
Type=oneshot
Environment=FOOTON_HOME=$state
Environment=PATH=$(dirname "$bun"):/usr/local/bin:/usr/bin:/bin
ExecStart=$footon garmin sync --athlete $athlete --json
TimeoutStartSec=10min
Nice=10
EOF

cat >"$unitdir/footon-sync.timer" <<EOF
[Unit]
Description=Footon Garmin sync every $interval

[Timer]
OnBootSec=3min
OnUnitActiveSec=$interval
RandomizedDelaySec=60
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now footon-sync.timer
echo "installed: $unitdir/footon-sync.timer ($athlete, every $interval, FOOTON_HOME=$state)"
