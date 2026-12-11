### Retouche (éditeur d'images)

Elium Retouche sert à retoucher une photo, nettoyer un scan, annoter une capture, détourer ou caviarder.
Tout reste sur votre ordinateur : aucune image n'est envoyée en ligne.
Retouche vit dans le même élément que Studio : un **visuel** peut contenir une page de mise en page (onglet **Studio**) et une image retouchable (onglet **Retouche**). Basculez de l'un à l'autre avec les onglets du haut ; rien n'est perdu en changeant d'onglet.

#### Créer ou ouvrir

- Tuile **Retouche** de l'accueil, ou palette de commandes (« Nouvelle retouche (image) »). La fenêtre propose des formats prêts à l'emploi (écran 1920 × 1080, photo 3000 × 2000, A4 300 dpi, scan 2480 × 3508, carré 1080), une taille personnalisée, la résolution et la couleur de fond.
- **Ouvrir une image** : PNG, JPEG, WebP, AVIF, BMP et TIFF (selon ce que décode votre navigateur ; le TIFF est lu par Elium), depuis l'accueil, le sélecteur de fichiers ou le Drive. L'orientation EXIF est appliquée aux pixels à l'ouverture ; le fichier d'origine n'est jamais modifié.
- Dans le Drive, un clic sur une image l'ouvre dans Retouche.

#### Espace de travail

- **Barre du haut** : onglets Studio / Retouche, annuler et rétablir, zoom, enregistrement, export.
- **Barre d'options** : réglages de l'outil actif (taille, dureté, opacité, débit du pinceau ; tolérance de la baguette ; ratio du recadrage…), menus **Image** et **Filtres**.
- **Rail gauche** : déplacement, rectangle et ellipse de sélection, lasso libre et polygonal, baguette magique, recadrage, pipette, pinceau, gomme, tampon de clonage, correcteur, dégradé, pot de peinture, texte, formes, main, zoom.
- **Panneaux de droite** : Calques, Réglages, Sélection, Historique.
- **Barre d'état** : dimensions, zoom, résolution, jauge de mémoire.

Raccourcis : V déplacer, M sélection, L lasso, W baguette, C recadrer, I pipette, B pinceau, E gomme, S tampon, J correcteur, G dégradé / pot de peinture, T texte, U formes, H main, Z zoom ; `[` et `]` taille du pinceau ; X permute les couleurs, D noir et blanc ; Ctrl+Z / Ctrl+Maj+Z annuler et rétablir ; Ctrl+A, Ctrl+D, Ctrl+Maj+I sélection ; Ctrl+J duplique le calque ; Ctrl+0 ajuste la vue, Ctrl+1 100 % ; Espace + glisser déplace la vue ; Alt+clic définit la source du tampon.

#### Calques et masques

Calques de pixels et **calques de réglage** (exposition, contraste, niveaux, courbes, teinte-saturation, balance des blancs, seuil, postérisation, netteté, flou, bruit) : un réglage s'applique à tout ce qui est en dessous, peut être détouré au calque inférieur, masqué ou modifié à tout moment sans toucher aux pixels. Chaque calque a visibilité, verrou, opacité, mode de fusion (normal, produit, écran, incrustation, obscurcir, éclaircir, lumière douce), étiquette de couleur et **masque** (peindre en noir et blanc, activer, supprimer, créer depuis la sélection). Fusion vers le bas et aplatissement sont annulables.

#### Sélections

Rectangle, ellipse, lasso, baguette magique (tolérance, contiguïté). Modes ajouter, soustraire, intersecter (Maj / Alt). Contour progressif, contraction, dilatation, lissage, inversion. Les « fourmis » marchent sur le contour. La sélection limite la peinture, les filtres, les réglages appliqués et l'export.

#### Réglages et filtres

Les réglages se prévisualisent en direct et s'**appliquent aux pixels** d'un clic, ou restent des calques de réglage. Filtres : flou gaussien, flou directionnel, netteté, masque flou, bruit, pixelisation, vignettage, réduction du bruit. Les filtres lourds tournent dans un processus séparé avec une barre de progression et un bouton Annuler : l'interface ne se fige pas.

#### Retouche documentaire (scans)

Menu **Filtres → Retouche documentaire…** :

- **Redressement** : détection automatique de l'inclinaison, angle modifiable ;
- **Noir et blanc** : seuil automatique (Otsu) ou manuel ;
- **Nettoyage** du fond et suppression des taches ;
- **Perspective** : quatre poignées pour redresser une page photographiée ;
- **Annotations** : flèches, encadrés, surlignage, texte ;
- **Caviardage irréversible** : la zone devient un aplat noir **dans les pixels** de tous les calques et de leurs masques ; le texte reconnu par l'OCR est effacé et l'historique est purgé. Ce n'est pas un rectangle que l'on peut supprimer ensuite. Une case de confirmation est obligatoire ;
- **OCR** (reconnaissance de texte) : action explicite, jamais automatique. Le texte extrait est rangé dans le document et sert à la recherche de l'espace de travail.

#### Historique

Chaque geste (un trait de pinceau, un remplissage, un filtre) est **une seule entrée**. L'historique garde les zones modifiées avant et après (pas une copie du document) : 100 étapes ou 256 Mio, les plus anciennes sont abandonnées en premier. Le panneau Historique permet de revenir à n'importe quel état.

#### Exporter

Formats : PNG, JPEG, WebP, TIFF, PDF. Qualité JPEG et WebP réglable, largeur de sortie (les proportions sont gardées), résolution, fond transparent ou couleur, zone (document, sélection, calque). Les **métadonnées de la photo** (appareil, date, position GPS) sont **retirées par défaut** ; la fenêtre montre ce qui sera retiré ou conservé. Le PDF est une image à la résolution choisie.

#### Limites et mémoire

| Limite | Valeur |
|---|---|
| Taille d'un calque | 40 mégapixels |
| Calques par document | 16 |
| Mémoire d'un document | 512 Mio |
| Historique | 100 étapes ou 256 Mio |

Au-delà, Elium prévient et bloque proprement (aplatir, réduire la taille) au lieu de planter. La jauge de la barre d'état suit la mémoire utilisée.

#### Enregistrement et Drive

Les pixels de chaque calque et de chaque masque sont enregistrés comme **ressources chiffrées** du `.elium` (une par calque) : le JSON du document ne contient jamais d'image, et un `.elium` chiffré ne laisse aucune ressource en clair. Une ressource altérée est signalée ; les autres calques s'ouvrent normalement. Une **vignette** de 256 px est produite à l'enregistrement, pour l'aperçu de la bibliothèque et du Drive. L'élément suit le même circuit que Studio : bibliothèque, recherche, corbeille, sauvegarde et restauration du Drive.

#### Performances mesurées

Banc d'essai reproductible (`npx vitest run raster-perf --disable-console-intercept`, Node, sans carte graphique ni processus séparé, poste de développement) :

| Mesure | Résultat |
|---|---|
| Photo 24 Mpx : mise en tuiles | 52 ms |
| Photo 24 Mpx : composition d'une fenêtre 1920 × 1080 | 31 ms |
| Photo 24 Mpx : composition complète (96 tuiles) | 295 ms |
| Pinceau, zone 2 000 × 2 000, taille 60 | 8 à 10 ms par déplacement (≈ 100 à 120 mises à jour/s) |
| PNG 4 Mpx de bruit (pire cas) : encodage / décodage | 1,0 s / 0,5 s |
| Export PNG 24 Mpx (aplat) | 1,6 s |
| 16 calques 2 000 × 2 000 : composition complète | 0,9 s (≈ 174 Mio de tuiles) |

Les objectifs « pinceau à 60 images/s » et « export 24 Mpx en moins de 5 s » sont atteints dans ce banc. Le décodage d'un JPEG 24 Mpx dépend du navigateur (décodeur natif) et n'est pas couvert par ce banc.

#### Limites connues de cette version

- Pas de PSD, de CMYK, de 16 bits, d'objets liés, de 3D, de génération d'images par IA. Le détourage par IA est prévu pour une version ultérieure.
- 8 bits par canal, espace sRGB.
- **Pas de groupes de calques** ; la sélection n'est pas enregistrée dans le fichier (elle disparaît à la fermeture) ; le correcteur agit au clic (pas au pinceau).
- Le redimensionnement, la rotation et la perspective d'un très grand document s'exécutent sur le fil principal et peuvent le figer brièvement.
- L'aperçu des filtres ne tient pas compte de la sélection (l'application, elle, la respecte).
- Pas de chemin WebGL2 : la composition et les réglages sont calculés par le processeur.
- Le HEIC n'est ouvert que si votre navigateur sait le décoder ; sinon Elium propose de le convertir en JPEG ou PNG.
