#!/usr/bin/env bash
# PKI de la TSA Elium : autorité racine + certificat de signature d'horodatage (EKU timeStamping critique).
#
#   pki.sh init       crée la racine (clé chiffrée) puis le certificat TSA
#   pki.sh renew      ré-émet le certificat TSA (nouvelle clé) avec la racine existante
#   pki.sh revoke     révoque le certificat TSA courant et régénère la CRL
#   pki.sh crl        régénère la CRL (à planifier : `openssl ca -gencrl`, validité 30 j)
#   pki.sh status     affiche dates d'expiration et alerte si < 60 jours
#   pki.sh seal-root  EXPORTE la clé racine vers un fichier chiffré à emporter hors ligne, puis l'EFFACE du serveur
#
# Variables : DATA_DIR (défaut ./data) · ROOT_KEY_PASS (mot de passe de la clé racine, obligatoire en non interactif)
#   TSA_KEY_PASS_FILE (si défini, la clé TSA est chiffrée avec ce mot de passe) · TSA_ORG · TSA_CN · ROOT_CN
#   TSA_DAYS (730) · ROOT_DAYS (3650) · TSA_KEY_ALG (rsa|ec, défaut rsa) · TSA_CRL_URL (URL publique de la CRL)
set -euo pipefail

DATA_DIR="${DATA_DIR:-$(cd "$(dirname "$0")" && pwd)/data}"
ROOT_DIR="$DATA_DIR/root"      # PRIVÉ : à sortir du serveur (seal-root)
TSA_DIR="$DATA_DIR/tsa"        # lu par le conteneur (clé TSA + certificats publics)
ORG="${TSA_ORG:-Elium}"
ROOT_CN="${ROOT_CN:-$ORG Time Stamping Root CA}"
TSA_CN="${TSA_CN:-$ORG Time Stamping Authority}"
TSA_DAYS="${TSA_DAYS:-730}"
ROOT_DAYS="${ROOT_DAYS:-3650}"
ALG="${TSA_KEY_ALG:-rsa}"
CRL_URL="${TSA_CRL_URL:-}"
UID_TSA="${TSA_UID:-10001}"   # utilisateur du conteneur

die() { echo "pki.sh: $*" >&2; exit 1; }
need_pass() {
  if [ -z "${ROOT_KEY_PASS:-}" ]; then
    [ -t 0 ] || die "ROOT_KEY_PASS requis en mode non interactif"
    read -rsp "Mot de passe de la clé racine : " ROOT_KEY_PASS; echo; export ROOT_KEY_PASS
  fi
}
genkey() { # genkey <fichier> [env:PASSVAR]
  local out="$1" pass="${2:-}" opts=()
  [ -n "$pass" ] && opts=(-aes256 -pass "$pass")
  if [ "$ALG" = ec ]; then openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 "${opts[@]}" -out "$out" 2>/dev/null
  else openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 "${opts[@]}" -out "$out" 2>/dev/null; fi
}

write_ca_conf() {
  cat > "$ROOT_DIR/ca.cnf" <<CNF
[ ca ]
default_ca = root
[ root ]
dir = $ROOT_DIR
database = \$dir/index.txt
new_certs_dir = \$dir/newcerts
serial = \$dir/serial
crlnumber = \$dir/crlnumber
certificate = \$dir/ca.crt
private_key = \$dir/ca.key
default_md = sha256
policy = pol
unique_subject = no
copy_extensions = none
default_crl_days = 30
[ pol ]
organizationName = supplied
commonName = supplied
[ v3_tsa ]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, nonRepudiation
extendedKeyUsage = critical, timeStamping
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid,issuer
$( [ -n "$CRL_URL" ] && echo "crlDistributionPoints = URI:$CRL_URL" )
[ v3_root ]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
CNF
}

issue_tsa() {
  need_pass
  [ -f "$ROOT_DIR/ca.key" ] || die "clé racine absente de $ROOT_DIR (réimportez-la depuis votre support hors ligne pour renouveler)"
  mkdir -p "$TSA_DIR"; umask 077
  write_ca_conf
  local passopt=()
  if [ -n "${TSA_KEY_PASS_FILE:-}" ]; then passopt=("file:$TSA_KEY_PASS_FILE"); fi
  genkey "$TSA_DIR/tsa.key.new" "${passopt[0]:-}"
  local pin=(); [ -n "${passopt[0]:-}" ] && pin=(-passin "${passopt[0]}")
  openssl req -new -key "$TSA_DIR/tsa.key.new" "${pin[@]}" -subj "/O=$ORG/CN=$TSA_CN" -out "$ROOT_DIR/tsa.csr"
  openssl ca -batch -config "$ROOT_DIR/ca.cnf" -extensions v3_tsa -days "$TSA_DAYS" -notext \
    -passin env:ROOT_KEY_PASS -in "$ROOT_DIR/tsa.csr" -out "$TSA_DIR/tsa.crt.new" 2>/dev/null
  # Contrôle de conformité avant mise en service : EKU critique timeStamping, sinon `openssl ts -verify` échoue.
  openssl x509 -in "$TSA_DIR/tsa.crt.new" -noout -text | grep -A1 "Extended Key Usage" | grep -q "critical" \
    || die "EKU non critique : certificat TSA invalide"
  mv "$TSA_DIR/tsa.key.new" "$TSA_DIR/tsa.key"; mv "$TSA_DIR/tsa.crt.new" "$TSA_DIR/tsa.crt"
  cp "$ROOT_DIR/ca.crt" "$TSA_DIR/ca.crt"; cp "$ROOT_DIR/ca.crt" "$TSA_DIR/chain.pem"
  rm -f "$ROOT_DIR/tsa.csr"
  chmod 600 "$TSA_DIR/tsa.key"; chmod 644 "$TSA_DIR/tsa.crt" "$TSA_DIR/ca.crt" "$TSA_DIR/chain.pem"
  if [ "$(id -u)" = 0 ]; then chown -R "$UID_TSA:$UID_TSA" "$TSA_DIR"; fi
  echo "Certificat TSA émis, valable $TSA_DAYS jours."
  openssl x509 -in "$TSA_DIR/tsa.crt" -noout -subject -enddate -fingerprint -sha256
}

cmd_init() {
  [ -e "$ROOT_DIR/ca.crt" ] && die "PKI déjà initialisée dans $ROOT_DIR (utilisez renew)"
  need_pass; umask 077
  mkdir -p "$ROOT_DIR/newcerts"; : > "$ROOT_DIR/index.txt"; echo 1000 > "$ROOT_DIR/serial"; echo 1000 > "$ROOT_DIR/crlnumber"
  write_ca_conf
  genkey "$ROOT_DIR/ca.key" env:ROOT_KEY_PASS
  openssl req -new -x509 -key "$ROOT_DIR/ca.key" -passin env:ROOT_KEY_PASS -sha256 -days "$ROOT_DAYS" \
    -subj "/O=$ORG/CN=$ROOT_CN" -config "$ROOT_DIR/ca.cnf" -extensions v3_root -out "$ROOT_DIR/ca.crt"
  chmod 644 "$ROOT_DIR/ca.crt"
  echo "Racine créée : $(openssl x509 -in "$ROOT_DIR/ca.crt" -noout -subject -enddate)"
  issue_tsa
  cmd_crl
  cat <<MSG

Étape suivante (recommandée en production) : \`pki.sh seal-root\` exporte puis EFFACE la clé racine du serveur.
Sans elle, un attaquant qui prend le serveur ne peut pas émettre d'autres certificats TSA.
MSG
}

cmd_renew() { issue_tsa; cmd_crl; }

cmd_revoke() {
  need_pass; write_ca_conf
  openssl ca -config "$ROOT_DIR/ca.cnf" -passin env:ROOT_KEY_PASS -revoke "$TSA_DIR/tsa.crt" -crl_reason "${REASON:-keyCompromise}"
  cmd_crl
}

cmd_crl() {
  need_pass; write_ca_conf
  openssl ca -config "$ROOT_DIR/ca.cnf" -passin env:ROOT_KEY_PASS -gencrl -out "$TSA_DIR/ca.crl" 2>/dev/null
  chmod 644 "$TSA_DIR/ca.crl"
  [ "$(id -u)" = 0 ] && chown "$UID_TSA:$UID_TSA" "$TSA_DIR/ca.crl" || true
  echo "CRL régénérée (valable 30 jours) : $TSA_DIR/ca.crl"
}

cmd_status() {
  local warn=0 f
  for f in "$TSA_DIR/tsa.crt" "$TSA_DIR/ca.crt"; do
    [ -f "$f" ] || die "$f absent"
    printf '%-28s %s\n' "$(basename "$f")" "$(openssl x509 -in "$f" -noout -enddate)"
    openssl x509 -in "$f" -noout -checkend $((60*86400)) >/dev/null || { echo "  ⚠ expire dans moins de 60 jours"; warn=1; }
  done
  if [ -f "$ROOT_DIR/ca.key" ]; then echo "Clé racine : PRÉSENTE sur ce serveur (voir seal-root)"; else echo "Clé racine : absente (hors ligne) ✔"; fi
  openssl x509 -in "$TSA_DIR/tsa.crt" -noout -ext extendedKeyUsage 2>/dev/null | tail -n +2 | sed 's/^ */EKU : /'
  return $warn
}

cmd_seal_root() {
  [ -f "$ROOT_DIR/ca.key" ] || die "clé racine déjà absente"
  local out="${1:-$DATA_DIR/root-offline-$(date +%Y%m%d).tar.gz}"
  umask 077
  tar -C "$ROOT_DIR" -czf "$out" .   # ca.key reste chiffrée par ROOT_KEY_PASS : le tar n'ajoute pas de secret en clair
  echo "Archive créée : $out"
  echo "→ COPIEZ-LA MAINTENANT hors du serveur (scp vers un poste, coffre, clé USB chiffrée), puis confirmez."
  [ -t 0 ] && { read -rp "Copie faite et vérifiée ? Tapez EFFACER : " ans; [ "$ans" = EFFACER ] || die "abandon, rien n'a été effacé"; } \
    || [ "${CONFIRM_SEAL:-}" = yes ] || die "mode non interactif : exportez CONFIRM_SEAL=yes pour confirmer"
  shred -u "$ROOT_DIR/ca.key" 2>/dev/null || rm -f "$ROOT_DIR/ca.key"
  echo "Clé racine effacée de $ROOT_DIR."
  echo "⚠ L'archive $out contient encore la clé (chiffrée) : SUPPRIMEZ-LA du serveur après l'avoir copiée (shred -u)."
  echo "Pour renouveler le certificat TSA, restaurez l'archive dans $ROOT_DIR."
}

case "${1:-}" in
  init) cmd_init ;; renew) cmd_renew ;; revoke) cmd_revoke ;; crl) cmd_crl ;; status) cmd_status ;;
  seal-root) shift; cmd_seal_root "$@" ;;
  *) sed -n '2,13p' "$0"; exit 2 ;;
esac
