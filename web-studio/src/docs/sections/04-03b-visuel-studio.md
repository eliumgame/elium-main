### Visuel (Studio)

Elium Studio produit une attestation, une affiche, un post LinkedIn, une story, un badge ou une carte de visite.
Tout reste sur votre ordinateur : aucune image n'est envoyée en ligne, aucune police n'est téléchargée.
Un visuel est un élément de la bibliothèque (icône palette), enregistré en `.elium` comme les autres modules.

#### Créer un visuel

Tuile **Visuel** de l'accueil, ou palette de commandes (« Nouveau visuel »). La fenêtre propose :

- des formats prêts à l'emploi : A4 portrait et paysage, A3, A5, carré 1080, story 1080 × 1920, LinkedIn 1200 × 628, badge 85 × 55 mm (300 dpi), carte de visite ;
- une **taille personnalisée** en pixels ou en millimètres, la résolution (72 à 600 dpi), la couleur de fond et la marge de **fonds perdus** ;
- un **gabarit** de départ (voir plus bas).

**Limite de la V1 : toutes les pages d'un document partagent le même format.** Pour un autre format, créez un autre visuel.

#### Espace de travail

- **Barre du haut** : nom, annuler / rétablir, zoom, grille, règles (px ou mm), aimantation, raccourcis (`?`), enregistrement, export.
- **Rail gauche** : sélection, main, texte, rectangle, ellipse, ligne, formes (les 13 formes des Présentations), image, tableau, graphique.
- **Panneaux de droite** : Propriétés, Calques, Pages, Images, Gabarits.
- **Barre d'état** : dimensions, zoom, couleur sous le curseur, poids des images.

Le zoom et le déplacement de la vue ne modifient pas les coordonnées des objets. Le rendu est du SVG et du HTML : le texte reste sélectionnable.

#### Objets

- **Formes** : remplissage uni, dégradé linéaire ou radial, contour (épaisseur, pointillés, extrémités de flèche), rayon d'arrondi.
- **Effets** : ombre portée, flou, contour, opacité. **Modes de fusion** : normal, multiplier, écran, incrustation, obscurcir, éclaircir.
- **Texte** : double-clic pour écrire sur place. Gras, italique, souligné, barré, exposant, indice, listes, liens, alignements, interligne, espacement des lettres, couleur, police, taille, ombre. Les polices sont celles embarquées dans Elium. Les **styles de texte** (titre, sous-titre, corps, légende) sont enregistrés dans le document.
- **Images** : glisser-déposer, sélecteur ou collage. PNG, JPEG, WebP, SVG, AVIF et TIFF. Recadrage, ajustement (couvrir, contenir, remplir), remplacement, texte alternatif. Une image est enregistrée une seule fois, même utilisée plusieurs fois.
- **Calques** : groupes, ordre par glisser-déposer, renommage, visibilité, verrouillage, opacité. Sélection multiple, alignement, distribution, même taille, retournement.
- **Transformations** : poignées aux 8 points, rotation libre avec aimantation tous les 15°, `Maj` pour conserver les proportions. Guides magnétiques vers les bords, les centres, les autres objets et la grille.

#### Raccourcis

| Action | Raccourci |
|---|---|
| Sélection, texte, rectangle, ellipse, ligne, main | V, T, R, O, L, H |
| Grille | G |
| Annuler, rétablir | Ctrl+Z, Ctrl+Maj+Z |
| Dupliquer | Ctrl+D |
| Grouper, dissocier | Ctrl+G, Ctrl+Maj+G |
| Supprimer | Suppr |
| Déplacer d'un pixel, de dix pixels | Flèches, Maj+flèches |
| Enregistrer | Ctrl+S |
| Zoom, déplacement de la vue | Ctrl + molette, Espace + glisser |

La feuille complète s'ouvre avec le bouton **?** de la barre du haut.

#### Enregistrement, annulation et reprise

- **100 pas** d'annulation. Un déplacement, un redimensionnement ou une rotation compte pour un seul pas.
- **Copie de reprise** toutes les 800 ms, dans un magasin séparé des brouillons. L'enregistrement définitif a lieu sur Ctrl+S, à la fermeture, au changement d'onglet et au plus tard toutes les 30 secondes.
- Après une fermeture inattendue, Elium propose **Restaurer** ou **Ignorer** la copie plus récente. Tant que vous n'avez pas choisi, rien n'est écrasé.
- Si le coffre local est verrouillé ou le mot de passe incorrect, le visuel **n'est pas ouvert à vide** : un message explicite s'affiche et le contenu reste intact.
- Un visuel neuf, resté vierge, n'est pas enregistré.

#### Gabarits et charte

Huit gabarits intégrés (attestation A4 paysage, affiche A3, post LinkedIn, carré Instagram, story, badge, carte de visite, couverture de présentation), sans réseau. Remplacez les textes et les images, puis **Enregistrer comme gabarit** pour garder votre mise en page dans cet ordinateur. La charte (couleurs, polices, logos) est conservée dans le document.

#### Export

- **PNG, JPEG, WebP** : échelle 1×, 2× ou 3×, page au choix, fond transparent (PNG, WebP) ou coloré, qualité pour JPEG et WebP.
- **SVG** : les objets sont sérialisés, le texte reste du texte. Un avertissement signale toute police non embarquée.
- **PDF** : toutes les pages ou une sélection, 72, 150 ou 300 dpi, fonds perdus et repères de coupe. **Le PDF est rastérisé à la résolution choisie** : le texte n'y est pas vectoriel.
- Plafond d'export : 16 384 px de côté et 120 mégapixels. Au-delà, l'export est refusé avant toute allocation.

#### Limites et sauvegarde

- Par image : **40 mégapixels** ; par visuel : **100 images** et **256 Mio**.
- Les images sont stockées chiffrées dans le fichier `.elium`, jamais en clair ni en base64 dans le contenu. Un fichier chiffré ne laisse aucune ressource lisible.
- **Corbeille, recherche, sauvegarde et Drive** : un visuel suit le même chemin que les autres éléments. Il est retrouvé par son titre et par le texte de ses zones de texte. Dans le Drive, un fichier `Titre [id].visuel.elium` est reconnu comme visuel (filtre « Visuels »).
- **Hors périmètre** : vidéo, 3D, PSD, CMYK, génération d'images par IA, collaboration en temps réel, polices en ligne, place de marché de gabarits.

#### Performances mesurées

Banc d'essai reproductible (`npx playwright test visual-perf.spec.ts`, Chromium, page A4 de formes et de textes mélangés, déplacement continu à la souris) :

| Objets sur la page | Déplacement d'un objet | Déplacement de toute la sélection |
|---|---|---|
| 1 000 | 60 images/s | 38 images/s |
| 5 000 | 38 images/s (pire image : 133 ms) | 13 images/s (pire image : 533 ms) |

L'objectif de 30 images/s à 1 000 objets est atteint ; à 5 000 objets l'éditeur reste utilisable, avec une fluidité réduite pour les déplacements en bloc.
