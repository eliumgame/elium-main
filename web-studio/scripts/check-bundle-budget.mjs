#!/usr/bin/env node
/**
 * Regression guard for `dist/assets/` after `vite build` — not a target to
 * hit, just a tripwire for silent bloat (e.g. a new heavy dependency that
 * isn't lazy-loaded, or an existing lazy chunk pulled into the eager path).
 *
 * Budgets are current measured size + ~20% headroom, rounded. The heaviest
 * chunks (pdf-lib, pdfjs, tiptap) are checked by name PREFIX since Vite
 * content-hashes filenames; a rename/refactor that changes the hash is fine,
 * one that meaningfully changes the size is what this catches. The overall
 * total catches growth spread across many small chunks that no single
 * per-chunk budget would flag.
 *
 * pdf.js exists twice — modern and legacy builds, picked at run time
 * (src/pdf/core/pdfjs.ts) — and a browser only ever downloads ONE of them:
 * each has its own budget, and the total counts the heavier one only.
 *
 * Run after `vite build` (see package.json's `build` script and CI).
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ASSETS_DIR = join(process.cwd(), "dist", "assets");

const CHUNK_BUDGETS = [
  { prefix: "vendor-pdf-lib-", limitBytes: 1_300_000 },
  { prefix: "vendor-tiptap-", limitBytes: 570_000 },
  { prefix: "vendor-pdfjs-", exclude: "vendor-pdfjs-legacy-", limitBytes: 520_000 },
  { prefix: "vendor-pdfjs-legacy-", limitBytes: 590_000 },
];

/** Chunk sets of which a browser loads exactly one (see the header). */
const ALTERNATIVES = [
  {
    modern: (n) => /^vendor-(pdfjs|pdfviewer)-/.test(n) && !/-legacy-/.test(n),
    legacy: (n) => /^vendor-(pdfjs|pdfviewer)-legacy-/.test(n),
  },
];
// 5,2 Mo → 5,35 Mo : le total compte désormais le jeu pdf.js LEGACY (le plus
// lourd, ~+65 Kio, que Chromium/Edge reçoivent tant qu'il leur manque
// Math.sumPrecise) plus la refonte PDF (enregistrement incrémental, formulaires).
// 5,35 Mo → 6,2 Mo : refonte PDF de niveau Acrobat (4.8.0), tout chargé à la
// demande par import() : OCR hors ligne, PDF/A, exports Word/Excel/PowerPoint,
// création depuis Office/HTML, signatures PAdES, comparaison, impression,
// palette et menus contextuels.
// 6,2 Mo → 6,6 Mo : refonte hors-ligne (4.10) — espace de travail local
// (catalogue, recherche, sauvegarde), i18n fr/en, trousseau de clés, Détecteur
// C2PA, balisage PDF/UA. À RÉDUIRE : le bundle principal (index-*.js) a doublé
// (~385 Ko → ~800 Ko) — repérer ce qui y est chargé en statique et le passer en
// import() dynamique.
// 6,6 Mo → 6,8 Mo : phase E2 (Documents / Tableur / Présentations) — moteur de
// tableaux dynamiques (LET/LAMBDA/spill), graphiques riches (mise en page pure +
// DrawingML), impression du Tableur, TCD persistant, tables nommées, masque et
// dispositions, médias, diagrammes, handouts, galerie de modèles, citations,
// vérificateur d'accessibilité. Les parties lourdes (PDF, handouts, impression)
// restent chargées à la demande par import() ; le reste vit dans les chunks de
// chaque module (Tableur, Présentations, éditeur).
// 6,8 Mo → 7,0 Mo : documentation intégrée réécrite pour la 4.10 (~230 Ko de Markdown dans
// le chunk DocumentationView, chargé seulement à l'ouverture de la page Documentation).
// 7,0 Mo → 7,1 Mo : module Passeport E4 (chunk à la demande, ~40 Ko avec le modèle Word embarqué) et
// sauvegarde de l'espace de travail dans le Drive (fournisseur de session Drive désormais à la racine,
// +~50 Ko dans le bundle principal).
// 7,1 Mo → 7,2 Mo : Passeport E4 — annexes, import et analyse des fiches, PDF fidèles (polices Carlito, moteur pdf-lib).
// 7,2 Mo → 8,2 Mo : garde-fous anti-gel (4.16 → 4.26) — lecteur XLSX en flux, Workers (import XLSX,
// images PDF du Détecteur ~430 Ko dont une copie du moteur, pdf-lib, recherche), helper Worker commun, portail
// du propriétaire, stockage en fichiers locaux, caches et découpages coopératifs. Les Workers ne chargent
// qu'à la demande ; à surveiller : le worker d'images du Détecteur embarque son propre moteur.
// 8,2 Mo → 9,7 Mo : le Worker pdf-lib (enregistrement, lecture et analyse des PDF hors du fil principal) embarque
// sa propre copie de pdf-lib et du code d'enregistrement (~1,25 Mo). Chargé à la demande, jamais au démarrage.
// 9,7 Mo → 9,8 Mo : 4.32 — 13 modèles de documents refaits (contenu d'exemple réaliste, ~30 Ko) et durcissement
// de sécurité (tickets WebSocket, preuves à docId, parité format Python/TS).
// 9,8 Mo → 10,0 Mo : 4.33 — éditeur de graphiques multi-séries (tableau de données, barres empilées, import/export PPTX),
// avis de premier usage des clés publiques, parcours SSO côté client, restauration de sauvegarde plus stricte et
// durcissements du Drive. Mesuré : 9 626 Kio (≈ 9,86 Mo) ; marge d'environ 1,5 %.
// 10,0 Mo → 10,2 Mo : Elium Studio (éditeur de visuels) — chunk VisualView (~190 Kio), chargé à la demande
// (import() dynamique depuis App.tsx), jamais au démarrage ; plus socle canvas-kit, ressources chiffrées et
// gabarits JSON. Mesuré : 9 880 Kio (≈ 10,12 Mo) ; marge d'environ 1,5 %.
// 10,2 Mo → 10,45 Mo : Elium Retouche (éditeur raster) — chunk RetouchView (~150 Kio) et NewRetouchDialog, chargés à
// la demande (import() dynamique depuis VisualView) ; moteur de tuiles, filtres, worker de filtres, codec PNG pur et
// panneaux (le décodeur TIFF utif2 et tesseract.js existaient déjà, OCR toujours lazy). Mesuré : 10 154 Kio
// (≈ 10,40 Mo) ; marge d'environ 1,5 %.
const TOTAL_JS_BUDGET_BYTES = 10_450_000;

function fmtKiB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function main() {
  let files;
  try {
    files = readdirSync(ASSETS_DIR);
  } catch {
    console.error(`check-bundle-budget: ${ASSETS_DIR} introuvable — lancez d'abord "vite build".`);
    process.exit(1);
  }

  const jsFiles = files.filter((f) => f.endsWith(".js"));
  const sizes = jsFiles.map((f) => ({ name: f, bytes: statSync(join(ASSETS_DIR, f)).size }));
  let totalBytes = sizes.reduce((sum, f) => sum + f.bytes, 0);
  for (const { modern, legacy } of ALTERNATIVES) {
    const sum = (test) => sizes.filter((f) => test(f.name)).reduce((acc, f) => acc + f.bytes, 0);
    totalBytes -= Math.min(sum(modern), sum(legacy));
  }

  const failures = [];

  for (const { prefix, exclude, limitBytes } of CHUNK_BUDGETS) {
    const matches = sizes.filter((f) => f.name.startsWith(prefix) && !(exclude && f.name.startsWith(exclude)));
    if (matches.length === 0) {
      console.warn(`check-bundle-budget: aucun chunk "${prefix}*" trouvé — budget ignoré (renommage ?).`);
      continue;
    }
    const bytes = matches.reduce((sum, f) => sum + f.bytes, 0);
    const status = bytes > limitBytes ? "DÉPASSÉ" : "ok";
    console.log(`  ${prefix.padEnd(20)} ${fmtKiB(bytes).padStart(12)} / ${fmtKiB(limitBytes)} budget  [${status}]`);
    if (bytes > limitBytes) {
      failures.push(`${prefix}* : ${fmtKiB(bytes)} > budget ${fmtKiB(limitBytes)}`);
    }
  }

  const totalStatus = totalBytes > TOTAL_JS_BUDGET_BYTES ? "DÉPASSÉ" : "ok";
  console.log(
    `  ${"TOTAL JS".padEnd(20)} ${fmtKiB(totalBytes).padStart(12)} / ${fmtKiB(TOTAL_JS_BUDGET_BYTES)} budget  [${totalStatus}]`,
  );
  if (totalBytes > TOTAL_JS_BUDGET_BYTES) {
    failures.push(`Total JS : ${fmtKiB(totalBytes)} > budget ${fmtKiB(TOTAL_JS_BUDGET_BYTES)}`);
  }

  if (failures.length) {
    console.error("\ncheck-bundle-budget: budget dépassé —\n" + failures.map((f) => `  - ${f}`).join("\n"));
    console.error(
      "\nSi c'est justifié (nouvelle fonctionnalité substantielle), relevez le budget correspondant dans " +
        "scripts/check-bundle-budget.mjs avec une explication ; sinon, vérifiez qu'un nouveau module lourd est " +
        "bien chargé en lazy (import() dynamique) plutôt qu'ajouté au bundle principal.",
    );
    process.exit(1);
  }
  console.log("\ncheck-bundle-budget: tous les budgets respectés.");
}

main();
