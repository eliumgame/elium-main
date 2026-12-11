# PLAN — Elium Studio (prompt 1)

Branche de travail : `feat/elium-visuel-socle` (le socle, le Studio et la suite sont empilés dans la même branche).
Prérequis (« prompt 0 », absent du dépôt, déduit puis construit) : ressources chiffrées `elium-res/1`, nœud `eliumVisual`, `canvas-kit`, type `visual` / store `visuals`.

## Lots et dépendances

| Lot | Contenu | Dépend de | État |
|---|---|---|---|
| 0 | Socle : `canvas-kit`, `resources-crypto` (TS + Python), `eliumVisual`, `visual-store`, workspace (types, model, service, backup, drive-sync, content, search, local-wipe) | — | fait |
| 1 | Modèle `visual/model/*` (units, assets, nodes, doc, ops), validation, limites | 0 | fait |
| 2 | Store + hook `useVisualStore` (undo 100 pas, reprise, anti-écrasement) | 1 | fait |
| 3 | Canevas DOM/SVG (`design/*`), zoom/pan, règles, guides, poignées | 1, 2 | fait |
| 4 | Panneaux (propriétés, calques, pages, images, gabarits), barre d'outils, feuille de raccourcis | 3 | fait |
| 5 | Export PNG/JPEG/WebP/SVG/PDF, import images/SVG, vignettes | 1 | fait |
| 6 | Gabarits intégrés (8) + gabarits utilisateur | 1, 4 | fait |
| 7 | Intégration App/Home/Library/Trash/Search/Drive (`.visuel.elium`, TIFF/AVIF) | 0, 2 | fait |
| 8 | Tests (unitaires, intégration, axe, parcours e2e, perf) et documentation | tous | fait |

## Décisions

- Géométrie des nœuds en px CSS (96 dpi) ; l'artboard peut être en mm, les conversions sont dans `model/units.ts`.
- Format d'artboard commun à toutes les pages (limite V1, documentée).
- Assets : sha256 → octets chiffrés dans le store `assets` de chaque visuel ; dans un `.elium` ce sont des ressources chiffrées. Jamais de base64 dans le JSON.
- Deux niveaux de persistance : copie de reprise (800 ms, store `recovery`) et enregistrement (Ctrl+S, fermeture, 30 s). Jamais `drafts-store`.
- PDF : raster à la résolution choisie (texte non vectoriel) — limite documentée.
- Budget bundle : total relevé à 10,25 Mo (chunk Studio paresseux, ~190 Kio).

## Mesures (Chromium, banc `visual-perf.spec.ts`)

1 000 objets : 60 im/s (un objet), 38 im/s (sélection entière). 5 000 objets : 38 im/s, 13 im/s.

## Reste / limites connues

- Texte non vectoriel dans le PDF ; format d'artboard unique ; gabarits en JSON embarqués (pas de place de marché).
- Vignettes de bibliothèque : icône pour l'instant (la vignette 256 px est générée et stockée, son affichage dans la bibliothèque reste à brancher).
- Test sur le lanceur Windows non exécuté dans cet environnement.
