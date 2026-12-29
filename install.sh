#!/usr/bin/env bash
# Legger avstemningen ved siden av det som allerede kjører på serveren.
# Bruk: sudo bash install.sh [vertsnavn.no]
# Uten vertsnavn brukes narkandu.<adressen>.sslip.io, hvis Caddyfile alt har en sslip.io-adresse.
# Installerer eller oppgraderer ingen systempakker, og endrer bare én linje i Caddyfile.
set -euo pipefail

SITE=${1:-}
PORT=8787
OPT=${OPT:-/opt/avstemning}
CADDY=${CADDY:-/etc/caddy}
UNITS=${UNITS:-/etc/systemd/system}
SRC=$(cd "$(dirname "$0")" && pwd)
LINE='import avstemning.caddy'
stopp() { echo "STOPP: $*" >&2; exit 1; }

# 1. Sjekk alt før noe endres.
[ "$(id -u)" = 0 ] || stopp "Kjør skriptet som root."
[ -f "$CADDY/Caddyfile" ] || stopp "Fant ikke $CADDY/Caddyfile."
if [ -z "$SITE" ]; then
  IP=$(grep -oE '[0-9]+-[0-9]+-[0-9]+-[0-9]+\.sslip\.io' "$CADDY/Caddyfile" | head -1 || true)
  [ -n "$IP" ] && SITE="narkandu.$IP"
fi
[[ $SITE =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z0-9-]+$ ]] || stopp "Skriv vertsnavnet etter kommandoen, for eksempel: bash install.sh navn.no"
systemctl is-active --quiet caddy || stopp "Caddy kjører ikke som en vanlig tjeneste her."
systemctl cat caddy | grep -q "$CADDY/Caddyfile" || stopp "Caddy bruker en annen konfigurasjonsfil enn $CADDY/Caddyfile."
if grep -qF -- "$SITE" "$CADDY/Caddyfile"; then stopp "$SITE er allerede i bruk i Caddyfile."; fi
if ! systemctl is-active --quiet avstemning && ss -tln | grep -q ":$PORT "; then stopp "Port $PORT er opptatt."; fi
case $(uname -m) in x86_64) ARCH=x64;; aarch64) ARCH=arm64;; *) stopp "Ukjent prosessortype.";; esac

# 2. Egen kopi av Node, bare for avstemningen.
mkdir -p "$OPT/app"
if [ ! -x "$OPT/node/bin/node" ]; then
  echo "Henter Node ..."
  TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
  URL=https://nodejs.org/dist/latest-v24.x
  curl -fsS "$URL/SHASUMS256.txt" -o "$TMP/sums"
  FILE=$(awk '{print $2}' "$TMP/sums" | grep -E "^node-v24[0-9.]*-linux-$ARCH\.tar\.gz$")
  curl -fsS "$URL/$FILE" -o "$TMP/$FILE"
  (cd "$TMP" && grep " $FILE\$" sums | sha256sum -c --quiet)
  mkdir "$TMP/node" && tar -xzf "$TMP/$FILE" -C "$TMP/node" --strip-components=1 --no-same-owner
  chmod 755 "$TMP/node"
  mv "$TMP/node" "$OPT/node"
fi

# 3. Selve programmet, som en tjeneste med egen bruker og uten tilgang til resten av serveren.
install -m 644 "$SRC/server.ts" "$OPT/app/server.ts"
install -m 644 "$SRC/index.html" "$OPT/app/index.html"
cat > "$UNITS/avstemning.service" <<UNIT
[Unit]
Description=Når kan du? (avstemning)
After=network.target

[Service]
ExecStart=$OPT/node/bin/node --disable-warning=ExperimentalWarning $OPT/app/server.ts
Environment=HOST=127.0.0.1 PORT=$PORT DATA_DIR=/var/lib/avstemning TRUST_PROXY=1
DynamicUser=yes
StateDirectory=avstemning
Restart=always
RestartSec=3
MemoryMax=256M
ProtectSystem=strict
ProtectHome=yes
PrivateDevices=yes
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --quiet avstemning
systemctl restart avstemning
for i in $(seq 20); do curl -fs "http://127.0.0.1:$PORT/" >/dev/null && break; [ "$i" = 20 ] && stopp "Programmet startet ikke. Se: journalctl -u avstemning"; sleep 1; done

# 4. Én linje i Caddyfile. Ruller tilbake hvis Caddy ikke godtar den.
COPY="$CADDY/Caddyfile.for-avstemning"
[ -f "$COPY" ] || cp -p "$CADDY/Caddyfile" "$COPY"
BEFORE=$(mktemp); cp -p "$CADDY/Caddyfile" "$BEFORE"
OLD=$(cat "$CADDY/avstemning.caddy" 2>/dev/null || true)
angre() {
  cat "$BEFORE" > "$CADDY/Caddyfile"
  if [ -n "$OLD" ]; then printf '%s\n' "$OLD" > "$CADDY/avstemning.caddy"; else rm -f "$CADDY/avstemning.caddy"; fi
  rm -f "$BEFORE"
}
printf '%s {\n\treverse_proxy 127.0.0.1:%s\n}\n' "$SITE" "$PORT" > "$CADDY/avstemning.caddy"
chmod 644 "$CADDY/avstemning.caddy"
grep -qxF "$LINE" "$CADDY/Caddyfile" || printf '\n%s\n' "$LINE" >> "$CADDY/Caddyfile"
if ! systemctl reload caddy; then
  angre; systemctl reload caddy || true
  stopp "Caddy godtok ikke endringen. Caddyfile er satt tilbake slik den var."
fi
rm -f "$BEFORE"
echo "Ferdig. Åpne https://$SITE (det kan ta et minutt første gang)."
