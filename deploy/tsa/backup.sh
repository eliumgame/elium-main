#!/usr/bin/env bash
# Sauvegarde chiffrée (age ou gpg) de data/tsa : clé TSA, certificats, journal d'audit, compteur de série.
# Le journal d'audit est une PREUVE : la perte du compteur `tsaserial` ferait risquer des doublons de série.
#   BACKUP_RECIPIENT=age1...  backup.sh [destination]      (ou BACKUP_GPG_RECIPIENT=adresse@gpg)
set -euo pipefail
cd "$(dirname "$0")"
dest="${1:-./backups}"; mkdir -p "$dest"; umask 077
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
python3 tsa_server.py verify-log data/tsa/audit.jsonl >/dev/null 2>&1 || { echo "journal d'audit invalide : sauvegarde annulée" >&2; exit 1; }
if [ -n "${BACKUP_RECIPIENT:-}" ] && command -v age >/dev/null; then
  tar -C data -cz tsa | age -r "$BACKUP_RECIPIENT" > "$dest/tsa-$stamp.tar.gz.age"; echo "$dest/tsa-$stamp.tar.gz.age"
elif [ -n "${BACKUP_GPG_RECIPIENT:-}" ] && command -v gpg >/dev/null; then
  tar -C data -cz tsa | gpg --encrypt --recipient "$BACKUP_GPG_RECIPIENT" > "$dest/tsa-$stamp.tar.gz.gpg"; echo "$dest/tsa-$stamp.tar.gz.gpg"
else
  echo "Aucun chiffrement configuré (BACKUP_RECIPIENT pour age, BACKUP_GPG_RECIPIENT pour gpg) : la clé TSA ne doit pas être sauvegardée en clair." >&2
  exit 1
fi
