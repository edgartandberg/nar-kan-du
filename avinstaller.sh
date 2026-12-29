#!/usr/bin/env bash
# Fjerner avstemningen. Svarene i /var/lib/private/avstemning blir liggende til du sletter dem selv.
set -euo pipefail
CADDY=${CADDY:-/etc/caddy}; UNITS=${UNITS:-/etc/systemd/system}; OPT=${OPT:-/opt/avstemning}
sed -i '/^import avstemning\.caddy$/d' "$CADDY/Caddyfile"
rm -f "$CADDY/avstemning.caddy"
systemctl reload caddy
systemctl disable --now avstemning
rm -rf "$UNITS/avstemning.service" "$OPT"
systemctl daemon-reload
echo "Avstemningen er fjernet."
