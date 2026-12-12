#!/usr/bin/env bash
# Vérifie un serveur TSA de bout en bout, comme le ferait un client : hash d'un fichier -> jeton -> openssl ts -verify.
#   verify.sh https://tsa.example.com [fichier]      (sans fichier : un fichier d'essai est généré)
set -euo pipefail
URL="${1:?usage: verify.sh https://tsa.example.com [fichier]}"; URL="${URL%/}"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
file="${2:-$tmp/essai.bin}"; [ -f "$file" ] || head -c 4096 /dev/urandom > "$file"
curl -fsS "$URL/ca.pem" -o "$tmp/ca.pem"
curl -fsS "$URL/healthz" | tee "$tmp/health.json"; echo
openssl ts -query -data "$file" -sha256 -cert -out "$tmp/q.tsq"
curl -fsS -H 'Content-Type: application/timestamp-query' --data-binary "@$tmp/q.tsq" "$URL/tsr" -o "$tmp/r.tsr"
openssl ts -verify -in "$tmp/r.tsr" -queryfile "$tmp/q.tsq" -CAfile "$tmp/ca.pem"
openssl ts -reply -in "$tmp/r.tsr" -text | grep -E "Status:|Policy OID|Serial number|Time stamp:|TSA:"
