/**
 * Runtime configuration, read once from the environment. Fails fast on missing
 * critical values in production so misconfiguration never silently degrades
 * security (e.g. a default token secret).
 */

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== "") return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Variable d'environnement manquante : ${name}`);
}

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Variable d'environnement invalide (nombre) : ${name}`);
  return n;
}

const isProd = process.env.NODE_ENV === "production";

const tokenSecret = env("TOKEN_SECRET", isProd ? undefined : "dev-only-change-me-please-32bytes-minimum-secret");
if (isProd && tokenSecret.length < 32) {
  throw new Error("TOKEN_SECRET doit faire au moins 32 caractères en production.");
}

// Guard against a placeholder committed to the repo (deploy/.env.example,
// docker-compose.yml's `${VAR:-default}` fallbacks) slipping unedited into a
// real deployment — `cp deploy/.env.example .env` without editing it passes
// the length/presence checks above (the placeholder IS 32+ chars) but is a
// PUBLIC, grep-able string, so the deployment would be trivially crackable
// regardless of TOKEN_SECRET's nominal length.
const KNOWN_PLACEHOLDER_SUBSTRINGS = ["CHANGE_ME", "change-me", "change_me"];
if (isProd && KNOWN_PLACEHOLDER_SUBSTRINGS.some((p) => tokenSecret.includes(p))) {
  throw new Error(
    "TOKEN_SECRET est encore une valeur d'exemple (deploy/.env.example) — générez un vrai secret aléatoire (voir install.sh).",
  );
}

/**
 * `trustProxy` pour Fastify. `trustProxy: true` ferait confiance à un
 * `X-Forwarded-For` fourni par N'IMPORTE QUI : un client peut alors usurper son
 * IP et se donner un compartiment de rate-limit neuf à chaque requête,
 * contournant l'anti-brute-force par IP sur l'authentification. Un simple nombre
 * de sauts ne suffit pas non plus (un attaquant joignant l'API en direct est
 * alors traité comme le proxy de confiance). Défaut robuste : ne faire confiance
 * qu'aux proxys sur adresses PRIVÉES/loopback (le reverse-proxy Caddy
 * co-localisé) — une connexion publique directe voit son X-Forwarded-For ignoré
 * et retombe sur l'IP réelle de la socket. Surchargeable via TRUST_PROXY :
 * "false", "true", un nombre de sauts, ou une liste d'IP/sous-réseaux.
 */
export const TRUSTED_LOCAL_PROXIES = ["loopback", "linklocal", "uniquelocal"];
export function parseTrustProxy(raw: string | undefined): boolean | number | string[] {
  if (raw === undefined) return TRUSTED_LOCAL_PROXIES; // défaut : proxys privés/loopback
  const v = raw.trim();
  if (v === "" || v === "false") return false;
  if (v === "true") return true;
  if (/^\d+$/.test(v)) return Number(v);
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const databaseUrl = env("DATABASE_URL", "postgres://elium:elium@localhost:5432/elium");
if (isProd && /:(elium|CHANGE_ME[^@]*|change-me[^@]*)@/i.test(databaseUrl)) {
  throw new Error(
    "DATABASE_URL utilise encore un mot de passe par défaut/exemple — définissez POSTGRES_PASSWORD dans .env (voir install.sh).",
  );
}

// Stockage S3 : les mêmes défauts de développement existent qu'au-dessus
// (fsRoot/S3_* non définis) pour qu'un `npm run dev` sans .env démarre quand
// même. Le chemin docker-compose force déjà S3_SECRET_KEY via `${VAR:?...}`,
// mais un démarrage en production PAR UN AUTRE MOYEN (process manager, image
// maison) ne passe pas par Compose et accepterait silencieusement ces valeurs
// d'exemple — accès en écriture à TOUS les blobs chiffrés avec un identifiant
// public. Seul le driver "s3" est concerné : "fs" ignore ces variables.
const storageDriver = env("STORAGE_DRIVER", "fs") as "fs" | "s3";
const s3AccessKey = env("S3_ACCESS_KEY", "elium");
const s3SecretKey = env("S3_SECRET_KEY", "elium-secret");
if (isProd && storageDriver === "s3") {
  const S3_PLACEHOLDER_VALUES = ["elium", "elium-secret", "minioadmin", "minioadmin123"];
  if (
    S3_PLACEHOLDER_VALUES.includes(s3AccessKey) ||
    S3_PLACEHOLDER_VALUES.includes(s3SecretKey) ||
    KNOWN_PLACEHOLDER_SUBSTRINGS.some((p) => s3SecretKey.includes(p))
  ) {
    throw new Error(
      "S3_ACCESS_KEY/S3_SECRET_KEY sont encore des valeurs d'exemple — définissez de vrais identifiants S3 en production.",
    );
  }
}

export const config = {
  isProd,
  // Deployed application version, stamped into .env by install.sh (from
  // src/elium/__init__.py) and surfaced at /api/health so operators — and the
  // VPS auto-updater — can confirm which version is actually running. "dev"
  // when unset (local `npm run dev`).
  version: env("ELIUM_VERSION", "dev"),
  port: num("PORT", 8787),
  host: env("HOST", "0.0.0.0"),
  corsOrigins: env("CORS_ORIGINS", "http://localhost:3100,http://localhost:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),

  databaseUrl,
  // Durée maximale d'une requête SQL (ms) : une requête pathologique (boucle, scan géant) ne peut pas
  // monopoliser une des 10 connexions du pool. 0 = sans limite. Les migrations s'en affranchissent.
  dbStatementTimeoutMs: num("DB_STATEMENT_TIMEOUT_MS", 30_000),

  // COMPATIBILITÉ TRANSITOIRE pour UNE version (variable LEGACY_CLIENT_COMPAT) : accepte les anciens
  // clients (onglets ouverts, application de bureau dont l'overlay web est ancien) qui n'envoient pas
  // x-base-version-id/x-key-epoch, orgKeyEpoch ni groupPublicHex ; le serveur déduit alors la base de
  // l'état courant (sous verrou), conserve TOUJOURS l'historique et répond x-elium-deprecated.
  // À passer à false quand les anciens clients ont disparu (alors 428 `client_outdated`).
  legacyClientCompat: env("LEGACY_CLIENT_COMPAT", "true").trim().toLowerCase() !== "false",

  // Défaut : ne faire confiance qu'aux proxys privés/loopback — voir parseTrustProxy.
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),

  tokenSecret,
  accessTokenTtl: num("ACCESS_TOKEN_TTL_SECONDS", 900),
  refreshTokenTtl: num("REFRESH_TOKEN_TTL_SECONDS", 2592000),

  storage: {
    driver: storageDriver,
    fsRoot: env("STORAGE_FS_ROOT", "./data/blobs"),
    s3: {
      endpoint: env("S3_ENDPOINT", "http://localhost:9000"),
      region: env("S3_REGION", "us-east-1"),
      bucket: env("S3_BUCKET", "elium-blobs"),
      accessKey: s3AccessKey,
      secretKey: s3SecretKey,
      forcePathStyle: env("S3_FORCE_PATH_STYLE", "true") === "true",
    },
  },

  maxBlobBytes: num("MAX_BLOB_BYTES", 2 * 1024 * 1024 * 1024),
  maxJsonBytes: num("MAX_JSON_BYTES", 1024 * 1024),
  // Écriture-retour de signature (POST /links/:token/sign) : route PUBLIQUE,
  // non authentifiée, scellée par un simple token — un plafond dédié, bien en
  // deçà du blob générique (2 Go), limite l'exposition (stockage/CPU de
  // rechiffrement) qu'un token de signature qui fuiterait pourrait consommer.
  // Un document signé (.elium ou PDF/PAdES) tient très large sous 50 Mo.
  maxSignArtifactBytes: num("MAX_SIGN_ARTIFACT_BYTES", 50 * 1024 * 1024),
  // Exact endpoints; the anonymous relay must not become a general POST proxy.
  tsaAllowedUrls: env("TSA_ALLOWED_URLS", "https://tsa.nmty.fr/tsr,https://freetsa.org/tsr")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),

  // Bornes du relais collaboratif (anti-DoS). Un update chiffré est plafonné en
  // octets (le ciphertext hex fait 2× cette taille sur le fil) ; le débit de
  // messages par connexion est plafonné (bien au-dessus d'une frappe humaine)
  // pour qu'un pair ne puisse pas inonder le relais et la base.
  maxCollabMessageBytes: num("MAX_COLLAB_MESSAGE_BYTES", 512 * 1024),
  maxCollabMessagesPerSec: num("MAX_COLLAB_MESSAGES_PER_SEC", 300),
  // Connexions WS collab simultanées par utilisateur (anti-épuisement). Large
  // pour un usage réel (onglets/appareils/documents multiples).
  maxCollabConnectionsPerUser: num("MAX_COLLAB_CONNECTIONS_PER_USER", 40),
  // Volume d'updates collab qu'un utilisateur peut faire persister par minute
  // (toutes connexions de l'instance confondues). Le plafond en messages ne
  // borne pas les OCTETS : sans ceci, 40 sockets × 300 msg/s × 512 Kio
  // gonflaient Postgres de plusieurs Go par minute. Une saisie humaine, même
  // un gros collage, reste très loin de 64 Mio/min.
  maxCollabBytesPerUserPerMinute: num("MAX_COLLAB_BYTES_PER_USER_PER_MINUTE", 64 * 1024 * 1024),
  // Transition CLIENT-10 : accepter encore le JWT d'accès en `?token=` sur les WebSockets (anciens clients).
  // Mettre WS_ALLOW_QUERY_TOKEN=false une fois tous les clients passés au ticket `?ticket=` (POST /api/ws-ticket).
  wsAllowQueryToken: env("WS_ALLOW_QUERY_TOKEN", "true") !== "false",

  // WebAuthn (2e facteur / passkeys). `rpId` = domaine effectif (SANS schéma ni
  // port ; "localhost" en dev). L'origine ATTENDUE lors des cérémonies est la
  // liste des origines web autorisées (corsOrigins), car c'est là que
  // `navigator.credentials` s'exécute. Le rpId prod doit être le domaine du
  // Drive (ex. "edit.nmty.fr").
  webauthnRpId: env("WEBAUTHN_RP_ID", "localhost"),
  webauthnRpName: env("WEBAUTHN_RP_NAME", "Elium Drive"),

  // Scalabilité horizontale (OPTIONNELLE). Sans `REDIS_URL`, le serveur tourne en
  // mono-instance : le relais collab, le canal d'événements org et le rate-limit
  // vivent en mémoire de processus (comportement historique). Avec `REDIS_URL`,
  // un backplane Redis (pub/sub) propage broadcast/kick/notifyOrg à TOUTES les
  // instances et le rate-limit devient partagé → déploiement multi-instance sûr
  // (un pair révoqué connecté ailleurs est bien éjecté, le rate-limit n'est plus
  // contournable en répartissant les requêtes). Ex. "redis://127.0.0.1:6379".
  redisUrl: env("REDIS_URL", ""),

  // Portail du propriétaire — valeurs de DÉPART (les réglages enregistrés en base
  // depuis l'interface les remplacent, voir lib/site-settings.ts) et réglages de
  // déploiement qui ne se changent pas depuis l'interface :
  //  - SINGLE_DRIVE : un déploiement = un Drive unique (une seule organisation) ;
  //  - OWNER_EMAIL  : si défini, seul ce compte peut s'inscrire tant que le Drive
  //    n'a pas de propriétaire (empêche qu'un inconnu prenne la main entre le
  //    déploiement et la création du compte propriétaire).
  site: {
    singleDrive: env("SINGLE_DRIVE", "false") === "true",
    ownerEmail: env("OWNER_EMAIL", "").trim().toLowerCase(),
    // Code d'activation imposé (sinon généré au démarrage et affiché dans les journaux).
    activationCode: env("ACTIVATION_CODE", "").trim(),
    activationTtlHours: num("ACTIVATION_TTL_HOURS", 72),
    defaults: {
      signupMode: env("SIGNUP_MODE", "open") as "open" | "closed" | "invite",
      defaultRoleKey: env("DEFAULT_ROLE_KEY", "editor"),
      mfaPolicy: env("MFA_POLICY", "optional") as "optional" | "required",
      passwordMinLength: num("PASSWORD_MIN_LENGTH", 8),
    },
  },
} as const;

export type Config = typeof config;
