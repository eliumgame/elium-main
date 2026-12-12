/*
 * Elium offline service worker.
 * Elium est hors-ligne d'abord : une fois installé, tout fonctionne sans réseau.
 *
 * `scripts/gen-precache.mjs` (lancé après `vite build`) remplace les deux
 * marqueurs ci-dessous par la liste réelle des fichiers de dist/ et par un
 * identifiant de build. Deux niveaux de précache :
 *   - CORE  : le shell et tous les chunks JS/CSS → mis en cache à l'installation
 *             (l'application est utilisable hors-ligne dès que le SW est actif) ;
 *   - HEAVY : polices, modèles OCR, cœur WASM → mis en cache à l'activation, en
 *             tâche de fond, sans bloquer le démarrage.
 * Navigations : réseau d'abord, repli sur le shell. Assets : cache d'abord.
 * Le cross-origin n'est jamais touché.
 */
const BUILD = "__BUILD_ID__";
const CACHE = "elium-cache-" + BUILD;
const CORE = /*__PRECACHE_CORE__*/ [];
const HEAVY = /*__PRECACHE_HEAVY__*/ [];

function isShellPath(path) {
  // Le routeur applicatif est dans le fragment ; les vrais fichiers ne sont pas le shell.
  return path === "/" || path === "/index.html";
}

function cacheable(path, res) {
  if (!res || !res.ok || res.redirected) return false;
  const html = (res.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase() === "text/html";
  return isShellPath(path) ? html : !html;
}

async function warm(urls) {
  const cache = await caches.open(CACHE);
  await Promise.allSettled(
    urls.map(async (u) => {
      if (await cache.match(u)) return;
      const res = await fetch(u, { cache: "reload" });
      if (cacheable(new URL(u, self.location.origin).pathname, res)) await cache.put(u, res);
    }),
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(warm(["/index.html", ...CORE]).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
      await warm(HEAVY);
    })(),
  );
});

self.addEventListener("message", (event) => {
  // Déconnexion : vider le cache pour qu'un prochain compte sur ce profil
  // navigateur ne réutilise jamais une réponse mise en cache par le précédent.
  if (event.data === "clear-cache") {
    event.waitUntil(caches.delete(CACHE));
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // don't touch cross-origin
  // Endpoints dynamiques du lanceur de bureau (/__update__, /__open__ …) : jamais en cache.
  if (url.pathname.startsWith("/__")) return;
  // Identité du build + dernière version publiée : toujours frais (jamais servis depuis le cache).
  if (url.pathname === "/release.json") return;
  // Réponses d'API : jamais mises en cache (données par compte, potentiellement sensibles).
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return;

  if (req.mode === "navigate") {
    if (!isShellPath(url.pathname)) return;
    event.respondWith(
      (async () => {
        try {
          // « no-cache » : revalide TOUJOURS auprès du serveur. Sans cela le cache HTTP du navigateur
          // peut resservir une ancienne index.html (sans Cache-Control, un fichier à date de modification
          // ancienne reste « frais » des jours, voire des mois) qui référence des fichiers d'une version
          // précédente supprimés du serveur : écran blanc après une mise à jour.
          const fresh = await fetch(req, { cache: "no-cache" });
          const cache = await caches.open(CACHE);
          if (cacheable(url.pathname, fresh)) await cache.put("/index.html", fresh.clone());
          return fresh;
        } catch {
          const cache = await caches.open(CACHE);
          return (await cache.match("/index.html")) || (await cache.match(req)) || Response.error();
        }
      })(),
    );
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(req);
      if (cached) {
        // Les fichiers hashés sont immuables ; les autres sont rafraîchis en tâche de fond.
        if (!/\/assets\//.test(url.pathname) && !/\/(fonts|tesseract|tessdata|pdfjs)\//.test(url.pathname)) {
          event.waitUntil(fetch(req)
            .then((res) => {
              if (cacheable(url.pathname, res)) return cache.put(req, res.clone());
            })
            .catch(() => {}));
        }
        return cached;
      }
      try {
        const res = await fetch(req);
        if (cacheable(url.pathname, res)) await cache.put(req, res.clone());
        return res;
      } catch {
        return Response.error();
      }
    })(),
  );
});
