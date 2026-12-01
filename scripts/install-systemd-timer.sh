#!/usr/bin/env bash
# Install one timer for the application-wide `footon sync run-due` command.
# The timer stays inactive until explicitly enabled with the printed command.
set -euo pipefail

usage() { echo "usage: install-systemd-timer.sh [--render]" >&2; exit 2; }
mode=install
case $# in
  0) ;;
  1) [ "$1" = "--render" ] && mode=render || usage ;;
  *) usage ;;
esac

fail() { echo "footon timer: $*" >&2; exit 1; }
validate_path() {
  case $1 in *$'\n'*|*$'\r'*|*$'\t'*) fail "paths containing control characters cannot be used in systemd units" ;; esac
}
systemd_quote() {
  local value=$1
  validate_path "$value"
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  value=${value//%/%%}
  printf '"%s"' "$value"
}

if [ -n "${FOOTON_HOME:-}" ]; then
  home=$FOOTON_HOME
elif [ -n "${XDG_DATA_HOME:-}" ] && [[ $XDG_DATA_HOME = /* ]]; then
  home=$XDG_DATA_HOME/footon
else
  home=$HOME/.local/share/footon
fi
validate_path "$home"
home=$(realpath -m -- "$home")
database=${FOOTON_DB_PATH:-$home/foot.sqlite}
[ "$database" != ":memory:" ] || fail "FOOTON_DB_PATH must name a persistent database"
validate_path "$database"
database=$(realpath -m -- "$database")

footon=$(command -v footon || true)
bun=$(command -v bun || true)
[ -n "$footon" ] || fail "footon is not installed; run scripts/install-cli.sh first"
[ -n "$bun" ] || fail "bun is not on PATH; the footon launcher needs it"

unit_id=$(printf '%s' "$home" | sha256sum | cut -c1-12)
service="footon-sync-$unit_id.service"
timer="footon-sync-$unit_id.timer"
service_content() {
  cat <<EOF
[Unit]
Description=Footon scheduled sync ($unit_id)

[Service]
Type=oneshot
Environment=$(systemd_quote "FOOTON_HOME=$home")
Environment=$(systemd_quote "FOOTON_DB_PATH=$database")
Environment=$(systemd_quote "PATH=$(dirname "$bun"):/usr/local/bin:/usr/bin:/bin")
ExecStart=$(systemd_quote "$footon") sync run-due --json
TimeoutStartSec=10min
TimeoutStopSec=10min
Nice=10
EOF
}
timer_content() {
  cat <<EOF
[Unit]
Description=Footon due-work timer ($unit_id)

[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
RandomizedDelaySec=30
Persistent=true
Unit=$service

[Install]
WantedBy=timers.target
EOF
}

if [ "$mode" = render ]; then
  printf '# %s\n' "$service"
  service_content
  printf '\n# %s\n' "$timer"
  timer_content
  exit 0
fi

unitdir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
case $unitdir in /*) ;; *) fail "XDG_CONFIG_HOME must be absolute" ;; esac
service_file=$unitdir/$service
timer_file=$unitdir/$timer
expected_db=$(systemd_quote "FOOTON_DB_PATH=$database")
if [ -e "$service_file" ] && ! grep -Fqx "Environment=$expected_db" "$service_file"; then
  fail "a scheduler already uses this credential home with a different database; use a separate FOOTON_HOME"
fi

mkdir -p "$unitdir"
service_tmp=$service_file.$$.tmp
timer_tmp=$timer_file.$$.tmp
trap 'rm -f "$service_tmp" "$timer_tmp"' EXIT HUP INT TERM
umask 022
service_content >"$service_tmp"
timer_content >"$timer_tmp"
mv -f -- "$service_tmp" "$service_file"
mv -f -- "$timer_tmp" "$timer_file"
systemctl --user daemon-reload
echo "installed inactive: $timer_file"
echo "if legacy footon-sync.timer is active, run 'systemctl --user disable --now footon-sync.timer' before enabling this timer; keep the old unit files for rollback"
echo "enable explicitly with: systemctl --user enable --now $timer"
