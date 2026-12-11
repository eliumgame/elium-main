# Serveur d'horodatage Elium (TSA, RFC 3161)

Transforme un VPS en **autorité d'horodatage** pour les signatures de PDF d'Elium. Code : `deploy/tsa/`.

> **Statut : non qualifié.** Ce service produit des jetons RFC 3161 techniquement valides (PAdES-B-T), mais
> il n'est **pas** un prestataire qualifié eIDAS : un jeton non qualifié n'a pas la présomption légale
> d'exactitude de la date (art. 41 eIDAS). Il convient à la traçabilité, aux tests, aux usages internes et
> à la préparation de la certification. Voir « Vers la certification » plus bas.

## Ce que ça fait

```
Drive (navigateur) ─hash─► Drive API /api/tsa (relais) ─► https://tsa.<domaine>/tsr ─► jeton signé
```

Le client n'envoie que le **hash** du document. Le serveur répond par un jeton signé (heure UTC + hash + n° de
série unique + politique), à embarquer dans la signature PDF.

## Ce que le code garantit

| Exigence | Mise en œuvre |
|---|---|
| Pas de crypto maison | Signature par `openssl ts -reply` ; le service ne fait que valider/orchestrer |
| Algorithmes | SHA-256/384/512 ; SHA-1 refusé |
| Horloge fiable | `chrony` (4 sources) + refus de signer (503) si le noyau signale « non synchronisé » ou erreur > 500 ms |
| Numéros de série | Aléatoires au premier démarrage (127 bits), puis incrémentés sous verrou, jamais rejoués |
| Traçabilité | Journal `audit.jsonl` **chaîné par SHA-256** ; jeton rendu seulement après écriture + fsync ; démarrage refusé si la chaîne est rompue |
| Vie privée | Les IP ne sont journalisées que pseudonymisées (hash salé) ; le document n'est jamais reçu |
| Abus | Rate limit par client, corps ≤ 8 Ko, 16 signatures simultanées max, timeouts |
| Durcissement | Conteneur non-root, système de fichiers en lecture seule, `cap_drop: ALL`, port interne non publié, Caddy (TLS) en frontal, chemins filtrés |
| Certificat TSA | EKU `timeStamping` **critique**, `digitalSignature`+`nonRepudiation`, validité 2 ans, CRL |
| Racine | Clé chiffrée (AES-256) ; `pki.sh seal-root` l'exporte hors ligne puis l'efface du serveur |

## Installation (VPS Debian/Ubuntu **KVM**, DNS déjà pointé)

```bash
git clone … && cd elium-main/deploy/tsa
sudo TSA_DOMAIN=tsa.exemple.fr ACME_EMAIL=admin@exemple.fr bash install-tsa.sh
bash verify.sh https://tsa.exemple.fr          # test de bout en bout (doit finir par « Verification: OK »)
sudo bash pki.sh seal-root                     # sortir la clé racine du serveur (après l'avoir copiée hors ligne)
```

Notez le mot de passe racine affiché **une fois** par l'installateur. Un VPS OpenVZ/LXC ne convient pas : le
conteneur ne peut pas régler l'horloge du noyau.

## Brancher Elium

Le relais du Drive (`POST /api/tsa`) n'accepte que des URL en liste blanche. Dans le `.env` du serveur Drive :

```
TSA_ALLOWED_URLS=https://tsa.exemple.fr/tsr
```

(plusieurs URL séparées par des virgules ; `https://freetsa.org/tsr` reste la valeur par défaut). L'utilisateur
choisit ensuite cette URL dans les paramètres de signature. Pour que les vérificateurs fassent confiance aux jetons,
distribuez `https://tsa.exemple.fr/ca.pem` (la racine) dans leur magasin de confiance ; ne la faites pas confiance à
l'échelle de l'OS, uniquement dans Elium / Acrobat / vos outils de vérification. Empreinte à publier hors bande :
`openssl x509 -in data/tsa/ca.crt -noout -fingerprint -sha256`.

Autres clients : pyHanko `TimeStamper("https://tsa.exemple.fr/tsr")`, iText `TSAClientBouncyCastle`, EU DSS
`OnlineTSPSource`, `openssl ts`.

## Exploitation

| Tâche | Commande | Fréquence |
|---|---|---|
| État / expiration | `pki.sh status` | hebdo (alerte < 60 j) |
| CRL | `pki.sh crl` (clé racine requise) | tous les 25 jours |
| Renouvellement TSA | restaurer la racine, `pki.sh renew`, `docker compose restart tsa` | avant 2 ans |
| Sauvegarde chiffrée | `BACKUP_RECIPIENT=age1… backup.sh` | quotidienne, hors site |
| Intégrité du journal | `python3 tsa_server.py verify-log data/tsa/audit.jsonl` | quotidienne + à chaque sauvegarde |
| Santé | `GET /healthz` (503 si horloge KO) | supervision externe (UptimeKuma…) |

Les jetons déjà émis restent valides après renouvellement (ils portent le certificat de l'époque) ; conservez
les anciennes racines tant que des documents signés s'y réfèrent. **Perdre `tsaserial` ou restaurer une vieille
sauvegarde** peut rejouer des numéros de série : après restauration, avancez-le manuellement.

## Limites connues (honnêteté)

- **Clé TSA sur disque** (chiffrable avec `TSA_KEY_PASS_FILE`, mais déchiffrée en mémoire) : pas de HSM.
- **Une seule instance, un seul fournisseur d'horloge réseau** : pas de redondance ni de source GNSS/PTP.
- **Pas d'authentification des clients** (service public limité en débit). Pour un usage fermé, restreindre au bord (Caddy `remote_ip`).
- **OCSP absent** (CRL seulement), politique OID d'exemple, aucune déclaration de pratiques (CPS).
- **Mono-processus** : un processus `openssl` par signature (débit non mesuré ici), prévu pour des signatures de documents, pas pour de l’horodatage massif.

## Vers la certification (ETSI EN 319 421/422, eIDAS)

Ce qu'il manque pour devenir un service d'horodatage qualifié, par ordre de dépendance :

1. **Organisation** : personne morale, assurance, politique de sécurité (ISO 27001 recommandée), plan de continuité et de fin d'activité.
2. **Documents** : *Time-Stamp Policy / Practice Statement* (EN 319 421) avec un OID de votre PEN IANA, conditions générales, politique de conservation des journaux.
3. **Clés** : racine hors ligne (cérémonie de génération documentée) ; clé TSA dans un **HSM certifié** (Common Criteria EAL4+/FIPS 140-2 L3) via PKCS#11 — `openssl ts` accepte un moteur/provider PKCS#11, aucune réécriture du service n'est requise.
4. **Horloge** : au moins 2 sources indépendantes avec exactitude démontrée ≤ 1 s par rapport à UTC, supervision et journal de dérive, calibrage/étalonnage ; idéalement GNSS + NTP.
5. **Disponibilité et audit** : redondance, journal d'audit horodaté/scellé et conservé (≥ 10 ans selon les lignes directrices), alertes.
6. **Évaluation** : audit par un organisme d'évaluation de la conformité (CAB) accrédité, puis notification à l'organe de contrôle national (en France : l'ANSSI, inscription sur la liste de confiance).

Alternative pragmatique : garder ce service pour l'interne et acheter l'horodatage qualifié d'un QTSP (URL à mettre dans `TSA_ALLOWED_URLS`) — le choix se fait par jeton, sans changement de code.

## Tests

`pytest tests/python/test_tsa_server.py` — PKI réelle + OpenSSL réel : jeton vérifié par `openssl ts -verify`,
SHA-1 refusé, requêtes malformées, série unique, chaîne d'audit (altération/suppression détectées), horloge non
synchronisée, rate limit, pseudonymisation des IP.
