#!/usr/bin/env bash
# Installe la TSA Elium sur un VPS Debian/Ubuntu (root) : chrony, Docker (si absent), PKI, pare-feu, démarrage.
#   sudo TSA_DOMAIN=tsa.example.com ACME_EMAIL=admin@example.com bash install-tsa.sh
# Le DNS de TSA_DOMAIN doit déjà pointer vers ce VPS (Let's Encrypt).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Exécutez en root (sudo)." >&2; exit 1; }
cd "$(dirname "$0")"
: "${TSA_DOMAIN:?TSA_DOMAIN requis}"; : "${ACME_EMAIL:?ACME_EMAIL requis}"

echo "== 1/6 Horloge (chrony) =="
apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq chrony openssl curl ca-certificates >/dev/null
cat > /etc/chrony/conf.d/elium-tsa.conf <<'CONF'
# Plusieurs sources indépendantes : une source erronée est écartée par vote.
pool 2.debian.pool.ntp.org iburst maxsources 4
server time.cloudflare.com iburst nts
server ntp.ubuntu.com iburst
makestep 0.1 3
rtcsync
CONF
systemctl enable --now chrony >/dev/null && systemctl restart chrony
echo "   attente de la synchronisation…"; for _ in $(seq 1 30); do chronyc waitsync 1 0.05 >/dev/null 2>&1 && break || sleep 2; done
chronyc tracking | grep -E "Leap status|System time" || true
if [ "$(systemd-detect-virt 2>/dev/null || true)" = "openvz" ] || [ "$(systemd-detect-virt 2>/dev/null || true)" = "lxc" ]; then
  echo "⚠ Virtualisation $(systemd-detect-virt) : l'horloge du noyau est celle de l'hôte, chrony ne peut pas la régler. Prenez un VPS KVM." >&2
fi

echo "== 2/6 Docker =="
command -v docker >/dev/null || { curl -fsSL https://get.docker.com | sh; }
docker compose version >/dev/null

echo "== 3/6 Configuration =="
if [ ! -f .env ]; then
  cp .env.example .env
  sed -i "s|^TSA_DOMAIN=.*|TSA_DOMAIN=$TSA_DOMAIN|; s|^ACME_EMAIL=.*|ACME_EMAIL=$ACME_EMAIL|" .env
fi

echo "== 4/6 PKI =="
if [ ! -f data/tsa/tsa.crt ]; then
  if [ -z "${ROOT_KEY_PASS:-}" ]; then
    ROOT_KEY_PASS="$(openssl rand -base64 33)"; export ROOT_KEY_PASS
    echo
    echo "   ┌─────────────────────────────────────────────────────────────────────────┐"
    echo "   │ MOT DE PASSE DE LA CLÉ RACINE (affiché UNE seule fois — notez-le) :"
    echo "   │   $ROOT_KEY_PASS"
    echo "   └─────────────────────────────────────────────────────────────────────────┘"
  fi
  ./pki.sh init
fi

echo "== 5/6 Pare-feu =="
if command -v ufw >/dev/null; then ufw allow 22/tcp >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw --force enable >/dev/null; fi

echo "== 6/6 Démarrage =="
docker compose --env-file .env up -d --build
sleep 5
docker compose ps
echo
echo "Test :  bash verify.sh https://$TSA_DOMAIN"
echo "Puis :  bash pki.sh seal-root   (sortir la clé racine du serveur)"
echo "Dans Elium Drive (.env du serveur) :  TSA_ALLOWED_URLS=https://$TSA_DOMAIN/tsr"
