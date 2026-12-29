# Når kan du?

Avstemning for å finne tid til øving. Én TypeScript-fil, én HTML-fil og SQLite. Ingen npm-pakker.

- Prøv lokalt (Node 22.18 eller nyere): `node server.ts`, og åpne http://127.0.0.1:8787
- Legg på en server der Caddy allerede kjører: `sudo bash install.sh vertsnavn.no`. Uten vertsnavn lages en gratis sslip.io-adresse, hvis serveren alt bruker en
- Hent og installer eller oppdater i ett steg, som root: `curl -L https://github.com/edgartandberg/nar-kan-du/raw/main/i | bash`
- Fjern igjen: `sudo bash avinstaller.sh`

Skriptet legger én linje nederst i `/etc/caddy/Caddyfile`, og tar først en kopi i `Caddyfile.for-avstemning`. Caddy lastes på nytt, men startes ikke på nytt. Godtar ikke Caddy endringen, settes filen tilbake.

Avstemninger slettes 30 dager etter siste foreslåtte dato. Hver dag tas en kopi av databasen, og de sju siste beholdes. Kopiene ligger på samme server, så de hjelper ikke hvis selve serveren går tapt.
