# Étude de faisabilité : remplacer la coque Python par Tauri (Rust)

Date : 2026-11-06 · Base : Elium 4.33.0 (commit `5bcbf7f`) · Statut : étude, rien n'est implémenté.

## 1. Constat sur l'existant

La coque Windows actuelle est faite de deux fichiers Python (`installer/`) empaquetés par PyInstaller :

| Fichier | Lignes | Rôle |
|---|---|---|
| `elium_launcher.py` | 2 133 | serveur HTTP loopback + lancement de la fenêtre |
| `updater.py` | 2 126 | auto-mise à jour signée (overlay LocalAppData + handoff d'exe) |
| `local_files.py` | 200 | dossier de travail local (miroir des documents) |

Deux faits importants, vérifiés dans le code, qui corrigent ce que j'ai dit plus tôt :

- **L'exécutable pèse 17 Mo** (`installer/staging/Elium.exe`). Il n'embarque pas de navigateur.
- **La fenêtre est un Edge ou Chrome déjà installé**, lancé en `--app=<url>` avec un profil dédié `%LOCALAPPDATA%\Elium\WebProfile` (`find_app_browser`, `app_profile_dir`). Le web (48 Mo de build) est servi par le serveur loopback sur `127.0.0.1:3000-3100`.

Donc Tauri ne ferait **pas** gagner de poids. Les vrais gains sont : plus de serveur local, plus de dépendance à Edge/Chrome, une fenêtre native contrôlée, et une route possible vers le mobile (Tauri 2).

## 2. Ce que fait le lanceur, et son équivalent Tauri

| Fonction actuelle | Équivalent Tauri | Difficulté |
|---|---|---|
| Servir le build web sur loopback (`QuietHandler`, ticket de démarrage, cookie de session, anti DNS-rebinding) | Protocole interne de l'appli (`tauri://`), aucun port : toute cette sécurité disparaît | Faible, et gain de sécurité net |
| Types MIME fixés (`.js`, `.wasm`…) | Géré par Tauri | Nulle |
| CSP stricte, avec origine du Drive ajoutée dynamiquement à `connect-src` | CSP fixe dans la config + gestionnaire de protocole personnalisé pour ajouter l'en-tête dynamique | Moyenne |
| `/__files__/*` (info, list, read, write, remove, corbeille) | Commandes Tauri en Rust (port de `local_files.py`) | Moyenne |
| `/__keystore__/wrap|unwrap` (DPAPI) | Crate `windows` (`CryptProtectData`), même entropie `elium-keystore/v1` | Moyenne |
| `/__tsa__` (relais d'horodatage, filtrage SSRF : IP privées, loopback, CGNAT…) | `reqwest` avec les mêmes contrôles d'IP | Moyenne, à tester soigneusement |
| `/__fetch_font__` (liste blanche d'URL, limite de débit) | Commande Rust équivalente | Faible |
| Instance unique + ouverture d'un `.elium` par double-clic (`/__open__`, inbox) | `tauri-plugin-single-instance` + arguments de lancement | Faible |
| Choix et épinglage du port (`/__ports__`, `resolve_port`) | Disparaît | Nulle |
| Mises à jour (`updater.py`, `/__update__*`, rollback, canal stable/beta, quarantaine) | Voir §4 | Élevée |
| Fenêtre `--app` Edge/Chrome | WebView2 via Tauri | Faible |

## 3. Données locales : le risque principal, plus faible que prévu

IndexedDB et localStorage sont rangés par origine. Aujourd'hui l'origine est `http://127.0.0.1:<port>` dans le profil `WebProfile`. Avec Tauri, l'origine et le dossier de profil changent : **les données existantes deviennent invisibles** pour la nouvelle appli.

Bonne nouvelle : `web-studio/src/storage/file-mirror.ts` fait déjà ce qu'il faut. Il recopie le catalogue, le contenu de chaque élément et plusieurs « extras » (passeport, brouillons, versions, polices, réglages) dans un dossier de travail via l'API fichiers du lanceur. Au démarrage, il **réimporte** ce qui est présent en fichiers mais absent d'IndexedDB (son commentaire cite le cas « port changé »). Il fait aussi une copie complète au premier lancement (`Sauvegardes/avant-migration-*`). Le coffre local reste scellé sur disque.

À vérifier avant de se lancer (non confirmé dans ce relevé) :
- que le **trousseau et l'identité de signature** (clés privées, carnet de confiance) sont bien couverts par le miroir ou une sauvegarde ; sinon une version de transition doit les exporter ;
- que les bases `elium-vault`, `elium-parapheur` et les réglages sont dans les extras ;
- le comportement avec un coffre local actif, dont le secret vit en mémoire.

Plan de transition proposé :
1. Une version de l'appli **actuelle** (4.x) force une synchronisation complète du miroir et propose une sauvegarde `.elium` du trousseau.
2. La première version Tauri détecte l'absence de données locales, lit le dossier de travail et réimporte (mécanisme existant).
3. Le profil `WebProfile` n'est pas supprimé : il reste comme filet de sécurité tant que l'utilisateur ne l'a pas validé.

## 4. Mises à jour : la vraie décision

`updater.py` fait des choses que Tauri ne fait pas nativement : mise à jour **web seule** (overlay léger sans toucher à l'exe), pack d'assets partagé (polices, pdf.js, OCR), vérification d'arborescence au lancement, garde anti boucle de plantage, quarantaine de versions, rollback.

Deux options :

- **A. Plugin updater de Tauri** : signature intégrée, remplace environ 90 % du code. Chaque mise à jour retélécharge l'appli complète (pas de delta), donc quelques dizaines de Mo à chaque version. Perte : mises à jour web seules, rollback fin, canal beta tel qu'il est. Coût : environ 1,5 à 2,5 semaines.
- **B. Porter l'overlay en Rust** : garde le comportement actuel (le protocole interne lit d'abord l'overlay vérifié dans LocalAppData). Coût : environ 4 semaines ou plus, avec un risque de régression sur un système aujourd'hui éprouvé.

Recommandation : **A**, sauf si la taille des mises à jour devient un problème pour vos utilisateurs.

## 5. Packaging, CI, serveur Drive

- **MSI** : `elium.wxs` gère per-machine et per-user, les associations `.elium` et `.eliumupdate`, le nettoyage à la désinstallation. Tauri produit du MSI (WiX) et du NSIS ; la variante per-user passe plutôt par NSIS. Il faut **conserver les `UpgradeCode` existants** pour que l'installation mette à niveau l'ancienne version au lieu de s'installer à côté.
- **WebView2** : présent par défaut sur Windows 10/11 récents ; prévoir l'installeur autonome pour les postes sans accès réseau.
- **CI** : `release.yml` doit installer la chaîne Rust, compiler Tauri, signer. Builds plus longs. Pas de certificat Authenticode aujourd'hui (SmartScreen inchangé).
- **Tests** : `installer/smoke_test.py`, `installer/tests/` et `playwright.winapp.config.ts` sont à réécrire.
- **Serveur Drive** : `CORS_ORIGINS` doit autoriser l'origine Tauri (stable, sans port) au lieu de `http://127.0.0.1:<port>`. C'est un avantage : plus besoin d'épingler le port.

## 6. Estimation (une personne à l'aise avec Rust)

| Phase | Durée |
|---|---|
| 0. Spike : fenêtre Tauri qui charge le build, CSP, un `.elium` ouvert, une commande fichiers | 3 à 5 jours |
| 1. Coque complète : fichiers, DPAPI, TSA, polices, instance unique, associations | 2 à 3 semaines |
| 2. Mises à jour (option A) | 1,5 à 2,5 semaines |
| 3. Installeur, signature, CI | 1 semaine |
| 4. Transition des données, version relais, tests de migration | 1 à 1,5 semaine |
| 5. Recette et durcissement | 1 à 2 semaines |
| **Total** | **environ 6 à 9 semaines** (option B : + 3 semaines) |

Ce sont des ordres de grandeur, non mesurés ; le spike de la phase 0 sert à les resserrer.

## 7. Verdict

- **Pertinent si** : vous voulez supprimer le serveur loopback et sa surface d'attaque, ne plus dépendre d'Edge/Chrome, et envisager Tauri 2 pour le mobile (à comparer au plan PWA puis Capacitor déjà décidé).
- **Pas rentable si** : l'objectif est seulement un gain de taille ou de performance. L'appli actuelle est déjà légère et l'interface web ne changera pas.
- **Prochaine étape recommandée** : le spike de la phase 0, avec comme critères de réussite : la CSP actuelle fonctionne telle quelle (WASM Argon2id, pdf.js, OCR), un `.elium` s'ouvre par double-clic, et les données d'un profil existant se réimportent via le miroir.
