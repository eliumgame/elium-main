# PLAN — Elium Retouche (prompt 2)

Même branche que Studio. Le mode `retouch` vit dans le même `VisualDoc` (`mode: "retouch"`, champ `raster`), le même store `visuals`, le même `.elium`.

## Architecture retenue

- **Pixels = tampons RGBA purs** (`Uint8ClampedArray`) découpés en tuiles 512×512 (`model/tiles.ts`). Aucune dépendance au DOM : tout le cœur (fusion, sélections, filtres, pinceau, historique) est testable sous Node et exécutable dans un Worker.
- Calques : un `TileGrid` par calque raster ; masque = `TileGrid` alpha ; calque de réglage = paramètres seulement.
- Composition CPU par rectangle sale (`engine/engine.ts`), affichage par `putImageData` sur un `<canvas>` 2D. Le chemin WebGL2 (`engine/gl.ts`) était prévu comme aperçu temps réel optionnel : **non réalisé en V1** (décision : la composition par tuiles tient les cibles de performance sur CPU, voir la doc ; à reprendre si un besoin d'aperçu plus rapide apparaît).
- Filtres lourds : fonctions pures `(buffer, params, progress, signal)` appelées dans `engine/worker.ts` (annulation coopérative).
- Historique : instantanés « avant/après » des seules tuiles modifiées, budget mémoire, 100 pas.
- Persistance : chaque calque est sérialisé en PNG → asset sha256 du visuel (chiffré dans le `.elium`), masque = asset alpha séparé ; le JSON du document ne contient que métadonnées et ids.

## Lots et dépendances

| Lot | Contenu | Dépend de | Qui |
|---|---|---|---|
| R1 | Modèle : `doc`, `tiles`, `selection`, `history` + tests | — | principal |
| R2 | Pixels purs : `blend`, `color`, `filters/*` (réglages, flous, netteté, bruit, pixelisation, vignettage, seuil, documentaire) + tests | — | sous-agent |
| R3 | Moteur : composition, calques, masques, outils (pinceau, gomme, clone, correcteur, pot de peinture, dégradé, baguette, lasso, recadrage…) | R1, R2 | principal |
| R4 | UI : onglet Retouche, barre d'outils/options, calques, réglages, historique, sélection | R3 | principal |
| R5 | E/S : ouverture (EXIF), export (PNG/JPEG/WebP/PDF, suppression des métadonnées), persistance dans `VisualDoc.raster`, intégration Drive/bibliothèque | R1, R3 | principal |
| R6 | Documentaire : caviardage irréversible, redressement, seuil, nettoyage, OCR explicite | R2, R3 | principal |
| R7 | Tests (pixels, intégration, e2e, perf, axe) + documentation + journal | tous | principal |

## Hors périmètre V1 (respecté)

PSD, CMYK, 16/32 bits, objets dynamiques, IA générative, détourage IA (V2 derrière un drapeau), collaboration temps réel, TIFF/HEIC/AVIF seulement si un décodeur est déjà présent.

## État final (Retouche)

Livré : R1 à R7. Écarts assumés, documentés dans l'aide (« Limites connues ») : pas de WebGL2, pas de groupes de calques, sélection non enregistrée dans le fichier, redimensionnement / rotation / perspective synchrones sur le fil principal, correcteur au clic. Tests : `raster-*` (unité, pixels, intégration `.elium` chiffré/scellé/corrompu, perf), Playwright (parcours, axe).
