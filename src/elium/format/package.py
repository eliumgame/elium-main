"""
`.elium` package reader/writer (Python). ZIP/OPC layout identical to
elium-package.ts; encrypted profiles wrap the body in a v3 container.
"""

from __future__ import annotations

import io
import json
import uuid
import zipfile
from typing import Any

from elium import __version__
from elium.core.container import EliumContainer
from elium.core.exceptions import EliumError
from elium.crypto.recipients import (
    decrypt_as_recipient,
    encrypt_for_recipients,
    recipient_fingerprint,
)
from elium.format.canonical import now_iso, sha256_hex
from elium.format.journal import empty_journal
from elium.format.profiles import PROFILES, VALID_PROFILES
from elium.format.resources_crypto import (
    ResourcesCryptoError,
    open_sealed_resources,
    parse_sealed_resources,
    seal_resources,
)
from elium.format.seal import create_seal, verify_seal

ELIUM_FORMAT = "elium"
ELIUM_FORMAT_VERSION = 4
ELIUM_MIMETYPE = "application/x-elium"

ENTRY_MIMETYPE = "mimetype"
ENTRY_MANIFEST = "manifest.json"
ENTRY_CONTENT_PLAIN = "content/document.json"
ENTRY_CONTENT_ENC = "content/document.elium"
ENTRY_SIGNATURES = "signatures/signatures.json"
ENTRY_JOURNAL = "tracking/journal.json"
ENTRY_PARAPHEUR = "parapheur/circuit.json"
ENTRY_RESINDEX = "resources/index.json"
ENTRY_RGPD = "meta/rgpd.json"

# When metadata encryption is on, the sensitive fields (title, signatures,
# journal) ride INSIDE the encrypted content payload under this envelope, while
# the clear-text ZIP entries are redacted. Mirror of elium-package.ts.
SECURE_SCHEMA = "elium-secure/1"
REDACTED_TITLE = "Document chiffré"

_RGPD_NOTICE = (
    "Données traitées localement. Voir la Documentation. "
    "Aucune donnée n'est envoyée en ligne sans action explicite."
)


# Part of the unified EliumError hierarchy so callers can catch one base class.
class EliumPackageError(EliumError):
    pass


# Hard caps to bound memory when opening an attacker-supplied archive.
MAX_ENTRY_BYTES = 128 * 1024 * 1024   # 128 MiB per uncompressed entry
MAX_TOTAL_BYTES = 384 * 1024 * 1024   # 384 MiB total uncompressed
MAX_JSON_DEPTH = 200                  # reject pathologically nested JSON
MAX_ZIP_ENTRIES = 10_000              # reject archives with pathological entry counts


class EliumPasswordRequired(EliumPackageError):
    def __init__(self) -> None:
        super().__init__("Ce document est chiffré : un mot de passe est requis.")


class EliumRecipientKeyRequired(EliumPackageError):
    """Raised when a multi-recipient file is opened without a recipient key."""

    def __init__(self) -> None:
        super().__init__(
            "Ce document est chiffré pour des destinataires : votre clé de réception est requise."
        )


def _collect_personal_data(signatures: list[dict], parapheur: dict | None = None) -> list[str]:
    found: set[str] = set()
    for s in signatures:
        signer = s.get("signer") or {}
        if signer.get("name"):
            found.add("nom du signataire")
        if signer.get("role"):
            found.add("rôle du signataire")
        if signer.get("org"):
            found.add("organisation")
        if s.get("proof"):
            found.add("empreinte de clé publique")
    # The Parapheur (signature circuit) carries its own personal data — party
    # names/roles and the requester's name — independently of `signatures`. When
    # it travels in the clear (no encrypt_metadata), the RGPD notice must not
    # under-report it.
    if parapheur:
        # `parapheur` comes from parsed JSON (parapheur/circuit.json) that may be
        # attacker/corruption-controlled by the time it reaches here (e.g. via
        # doc-sign re-reading an untrusted archive) — a bare `.get()` on a
        # non-dict value would raise an unhandled AttributeError. Guard like the
        # resource-index entries are guarded in read_elium below.
        if not isinstance(parapheur, dict):
            raise EliumPackageError(
                "Circuit de signature (parapheur) invalide : structure inattendue."
            )
        parties = parapheur.get("parties") or []
        if not isinstance(parties, list):
            raise EliumPackageError(
                "Circuit de signature (parapheur) invalide : « parties » doit être une liste."
            )
        for party in parties:
            if not isinstance(party, dict):
                raise EliumPackageError(
                    "Circuit de signature (parapheur) invalide : partie malformée."
                )
            if party.get("name"):
                found.add("nom de partie du circuit de signature")
            if party.get("role"):
                found.add("rôle de partie du circuit de signature")
        if parapheur.get("requester"):
            found.add("nom du demandeur (circuit de signature)")
    return sorted(found)


def _build_manifest(
    profile: str,
    title: str,
    language: str,
    created_at: str,
    content_hash: str,
    content_entry: str,
    signatures: list[dict],
    journal: dict,
    keyfile_required: bool,
    resources_count: int,
    metadata_encrypted: bool = False,
    recipient_fprs: list[str] | None = None,
    doc_id: str | None = None,
    parapheur: dict | None = None,
    access_expires_at: str | None = None,
) -> dict[str, Any]:
    p = PROFILES[profile]
    protection = {
        "encrypted": p["encrypted"],
        "locked": p["locked"],
        "keyfileRequired": keyfile_required,
        "contentEntry": content_entry,
    }
    if metadata_encrypted:
        protection["metadataEncrypted"] = True
    if recipient_fprs:
        # Only the fingerprints are stored in the clear; the wrapped keys live in
        # the recipients envelope inside the encrypted content entry.
        protection["recipients"] = recipient_fprs
    manifest = {
        "format": ELIUM_FORMAT,
        "formatVersion": ELIUM_FORMAT_VERSION,
        "profile": profile,
        "generator": f"elium-py/{__version__}",
        # Stable unique document id (mirror of elium-package.ts). Local index key;
        # NOT part of the signed seal subset.
        "docId": doc_id or str(uuid.uuid4()),
        "createdAt": created_at,
        "modifiedAt": now_iso(),
        "title": title,
        "language": language,
        "protection": protection,
        "integrity": {"algorithm": "sha-256", "contentHash": content_hash},
        "features": {
            "signatures": len(signatures) > 0,
            "tracking": p["tracking"] or len(journal.get("events", [])) > 0,
            "resources": resources_count,
        },
        "rgpd": {
            "localOnly": True,
            "storedPersonalData": _collect_personal_data(signatures, parapheur),
            "notice": _RGPD_NOTICE,
        },
    }
    if access_expires_at:
        manifest["accessExpiresAt"] = access_expires_at
    return manifest


def write_elium(
    document: dict,
    *,
    profile: str = "standard",
    title: str = "document",
    language: str = "fr",
    signatures: list[dict] | None = None,
    journal: dict | None = None,
    resource_index: list[dict] | None = None,
    resources: dict[str, bytes] | None = None,
    parapheur: dict | None = None,
    created_at: str | None = None,
    doc_id: str | None = None,
    access_expires_at: str | None = None,
    password: str | None = None,
    keyfile: bytes | None = None,
    recipients: list[str] | None = None,
    seal_private_key_hex: str | None = None,
    encrypt_metadata: bool | None = None,
) -> bytes:
    if profile not in VALID_PROFILES:
        raise EliumPackageError(f"Profil inconnu : {profile}")

    # Guard against a silent-plaintext foot-gun: passing `recipients` on a
    # profile that isn't encrypted used to be accepted silently, writing the
    # document in the clear as if no recipients had been requested at all.
    if recipients and not PROFILES[profile]["encrypted"]:
        raise EliumPackageError(
            f"Le profil « {profile} » n'est pas chiffré : des destinataires ont été "
            "fournis mais seraient ignorés et le document serait écrit EN CLAIR. "
            "Utilisez un profil chiffré (protected, encrypted ou secure_max)."
        )

    signatures = signatures or []
    journal = journal or empty_journal()
    resource_index = resource_index or []
    resources = resources or {}
    created_at = created_at or now_iso()

    document_json = json.dumps(document, separators=(",", ":"), ensure_ascii=False).encode("utf-8")

    # Metadata encryption only applies to encrypted profiles. CORE-05 : par défaut
    # (encrypt_metadata=None) elle est ACTIVE sur les profils chiffrés — titre,
    # signataires et journal ne restent plus lisibles en clair ; passer
    # encrypt_metadata=False la désactive explicitement. La lecture des anciens
    # fichiers (métadonnées en clair) est inchangée.
    if encrypt_metadata is None:
        encrypt_metadata = True
    secure_meta = bool(encrypt_metadata) and PROFILES[profile]["encrypted"]
    # Multi-recipient (P-256 ECDH-ES) replaces the password container as the body
    # cipher on encrypted profiles. Mirror of elium-package.ts.
    use_recipients = bool(recipients) and PROFILES[profile]["encrypted"]
    recipient_fprs: list[str] | None = None

    # Ressources chiffrées (elium-res/1) quand les métadonnées le sont : octets, noms et types
    # ne restent plus lisibles sans le secret. Miroir de elium-package.ts.
    sealed_res: dict[str, Any] | None = None
    sealed_files: dict[str, bytes] = {}
    if secure_meta:
        for res in resource_index:
            if not (isinstance(res, dict) and res.get("id")):
                raise EliumPackageError(
                    "Index de ressources invalide : entrée sans identifiant (id) exploitable."
                )
        sealed_res, sealed_files = seal_resources(resource_index, resources.get)

    if PROFILES[profile]["encrypted"]:
        if secure_meta:
            # The sensitive metadata travels inside the encrypted payload.
            envelope = {
                "schema": SECURE_SCHEMA,
                "document": document,
                "title": title,
                "signatures": signatures,
                "journal": journal,
                "resources": sealed_res,
            }
            if parapheur is not None:
                envelope["parapheur"] = parapheur
            payload = json.dumps(envelope, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        else:
            payload = document_json
        if use_recipients:
            # secure_max additionally cascades a ChaCha20-Poly1305 layer on top
            # of AES-256-GCM, same as the password path (EliumContainer.encode
            # below) — the profile's protection level must not silently drop
            # to single-layer AEAD just because recipients were used instead
            # of a password.
            content_bytes = encrypt_for_recipients(  # type: ignore[arg-type]
                payload, recipients, cascade=(profile == "secure_max")
            )
            recipient_fprs = [recipient_fingerprint(p) for p in recipients]  # type: ignore[union-attr]
        else:
            # A keyfile can stand in for the password entirely (mirrors
            # elium-package.ts's `!opts.password && !opts.keyfile` guard): only
            # reject when NEITHER was supplied.
            if not password and not keyfile:
                raise EliumPasswordRequired()
            content_bytes = EliumContainer.encode(
                payload=payload,
                password=password or "",
                manifest_meta={"files": [{"name": "content.json"}]},
                keyfile=keyfile,
                cascade=(profile == "secure_max"),
            )
        content_entry = ENTRY_CONTENT_ENC
    else:
        content_bytes = document_json
        content_entry = ENTRY_CONTENT_PLAIN

    content_hash = sha256_hex(content_bytes)

    # Clear (on-disk) metadata is redacted when metadata encryption is on, so a
    # file opened without the password leaks nothing sensitive. The real values
    # live (AEAD-protected) inside the encrypted envelope and are bound by the
    # content hash, which the seal covers.
    clear_title = REDACTED_TITLE if secure_meta else title
    clear_signatures = [] if secure_meta else signatures
    clear_journal = empty_journal() if secure_meta else journal
    clear_parapheur = None if secure_meta else parapheur

    manifest = _build_manifest(
        profile, clear_title, language, created_at, content_hash, content_entry,
        clear_signatures, clear_journal, keyfile is not None, 0 if secure_meta else len(resource_index),
        metadata_encrypted=secure_meta,
        recipient_fprs=recipient_fprs,
        doc_id=doc_id,
        parapheur=clear_parapheur,
        access_expires_at=access_expires_at,
    )

    # Optional cryptographic seal: one Ed25519 anchor over the integrity-critical
    # parts (manifest subset + signatures + journal). Makes silent tampering of
    # any of those parts detectable. See seal.py. With metadata encryption the
    # seal signs the redacted clear entries; the encrypted metadata is bound via
    # integrity.contentHash and protected by the AEAD container.
    if seal_private_key_hex:
        manifest["seal"] = create_seal(manifest, clear_signatures, clear_journal, seal_private_key_hex)

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(ENTRY_MIMETYPE, ELIUM_MIMETYPE, compress_type=zipfile.ZIP_STORED)
        zf.writestr(ENTRY_MANIFEST, json.dumps(manifest, indent=2, ensure_ascii=False))
        zf.writestr(content_entry, content_bytes)
        zf.writestr(ENTRY_SIGNATURES, json.dumps(clear_signatures, indent=2, ensure_ascii=False))
        zf.writestr(ENTRY_JOURNAL, json.dumps(clear_journal, indent=2, ensure_ascii=False))
        if clear_parapheur is not None:
            zf.writestr(ENTRY_PARAPHEUR, json.dumps(clear_parapheur, indent=2, ensure_ascii=False))
        zf.writestr(ENTRY_RESINDEX, json.dumps([] if secure_meta else resource_index, indent=2, ensure_ascii=False))
        zf.writestr(ENTRY_RGPD, json.dumps(manifest["rgpd"], indent=2, ensure_ascii=False))
        for name, data in sealed_files.items():
            zf.writestr(name, data, compress_type=zipfile.ZIP_STORED)
        for res in ([] if secure_meta else resource_index):
            # Mirror the guard in read_elium's resource loop: `resource_index`
            # can now carry an untrusted, re-read `resourceIndex` (doc-sign
            # forwards it verbatim from a possibly-corrupted archive), so an
            # entry that isn't a dict or lacks "id" must not raise a bare
            # KeyError — surface a clean, typed error instead.
            res_id = res.get("id") if isinstance(res, dict) else None
            if not res_id:
                raise EliumPackageError(
                    "Index de ressources invalide : entrée sans identifiant (id) exploitable."
                )
            data = resources.get(res_id)
            if data is not None:
                zf.writestr(f"resources/{res_id}", data)

    return buf.getvalue()


def _check_archive_limits(zf: zipfile.ZipFile) -> None:
    """Structural guards applied BEFORE any entry is read: bound the declared
    uncompressed size (DoS) and reject duplicate entry names.

    Duplicate names are a parser-confusion vector: ``ZipFile.open(name)`` resolves
    to the LAST central-directory entry with that name, so another tool could read
    a different occurrence than the one the hash/seal covers. Mirror of the
    duplicate guard in elium-package.ts (readEliumPackage filter)."""
    infolist = zf.infolist()
    if len(infolist) > MAX_ZIP_ENTRIES:
        raise EliumPackageError("Trop d'entrées dans l'archive .elium (protection DoS).")
    total = 0
    seen: set[str] = set()
    for info in infolist:
        if info.filename in seen:
            raise EliumPackageError("Entrée d'archive .elium dupliquée (fichier suspect).")
        seen.add(info.filename)
        if info.file_size > MAX_ENTRY_BYTES:
            raise EliumPackageError("Entrée trop volumineuse dans le fichier .elium (protection DoS).")
        total += info.file_size
    if total > MAX_TOTAL_BYTES:
        raise EliumPackageError("Archive .elium trop volumineuse (protection DoS).")


def _json_depth_ok(data: bytes, limit: int = MAX_JSON_DEPTH) -> bool:
    """Cheap nesting-depth guard (ignores brackets inside strings)."""
    depth = 0
    in_str = False
    escape = False
    for b in data:
        if in_str:
            if escape:
                escape = False
            elif b == 0x5C:  # backslash
                escape = True
            elif b == 0x22:  # "
                in_str = False
            continue
        if b == 0x22:
            in_str = True
        elif b in (0x7B, 0x5B):  # { [
            depth += 1
            if depth > limit:
                return False
        elif b in (0x7D, 0x5D):  # } ]
            depth -= 1
    return True


def _safe_json_loads(data: bytes, what: str) -> Any:
    """Parse JSON, converting structural/recursion failures into typed errors."""
    if not _json_depth_ok(data):
        raise EliumPackageError(f"Structure JSON trop imbriquée ({what}).")
    try:
        return json.loads(data)
    except (json.JSONDecodeError, UnicodeDecodeError, RecursionError) as e:
        raise EliumPackageError(f"JSON invalide ({what}).") from e


def _check_manifest_coherence(manifest: Any) -> None:
    """CORE-04: the manifest's declared `profile` must agree with its `protection`
    block (encrypted / locked / contentEntry), as written by `_build_manifest`.
    An incoherent manifest is a tampered or forged file: reject with a typed error
    instead of mis-parsing ciphertext as JSON or showing a spoofed badge."""
    if not isinstance(manifest, dict):
        raise EliumPackageError("Manifeste invalide : structure inattendue.")
    prot = manifest.get("protection")
    if not isinstance(prot, dict):
        raise EliumPackageError("Manifeste invalide : bloc « protection » manquant.")
    profile = manifest.get("profile")
    if not isinstance(profile, str) or profile not in PROFILES:
        raise EliumPackageError(f"Profil inconnu dans le manifeste : {profile!r}.")
    p = PROFILES[profile]
    if bool(prot.get("encrypted")) != p["encrypted"] or bool(prot.get("locked")) != p["locked"]:
        raise EliumPackageError(
            f"Manifeste incohérent : la protection déclarée ne correspond pas au profil « {profile} » (fichier altéré)."
        )
    expected = ENTRY_CONTENT_ENC if p["encrypted"] else ENTRY_CONTENT_PLAIN
    if prot.get("contentEntry") != expected:
        raise EliumPackageError(
            f"Manifeste incohérent : entrée de contenu inattendue pour le profil « {profile} » (fichier altéré)."
        )
    if not isinstance(manifest.get("integrity", {}), dict):
        raise EliumPackageError("Manifeste invalide : bloc « integrity » malformé.")


def read_elium(
    blob: bytes,
    *,
    password: str | None = None,
    keyfile: bytes | None = None,
    recipient_private_hex: str | None = None,
    trusted_key_hex: str | None = None,
) -> dict[str, Any]:
    try:
        zf = zipfile.ZipFile(io.BytesIO(blob))
    except zipfile.BadZipFile as e:
        raise EliumPackageError("Fichier .elium illisible (archive corrompue).") from e

    # Cheap first pass on the (attacker-declared) central-directory sizes.
    _check_archive_limits(zf)

    # Real defense: never trust the declared `file_size`. Read each entry through
    # a hard byte cap, so a lying header (tiny declared size, huge inflate) cannot
    # exhaust memory. zipfile stops decompressing once `cap + 1` bytes are out.
    total_read = 0

    def _read_capped(name: str) -> bytes:
        nonlocal total_read
        with zf.open(name) as fh:
            data = fh.read(MAX_ENTRY_BYTES + 1)
            if len(data) > MAX_ENTRY_BYTES:
                raise EliumPackageError("Entrée trop volumineuse dans le fichier .elium (protection DoS).")
        total_read += len(data)
        if total_read > MAX_TOTAL_BYTES:
            raise EliumPackageError("Archive .elium trop volumineuse (protection DoS).")
        return data

    # Contrat OPC : l'entrée `mimetype` doit exister et valoir la valeur exacte —
    # refuse une archive ZIP quelconque renommée .elium (sniffing fiable). Mirror
    # of elium-package.ts (readEliumPackage).
    try:
        mimetype_raw = _read_capped(ENTRY_MIMETYPE)
    except KeyError as e:
        raise EliumPackageError(
            "Ce fichier n'est pas un document Elium (mimetype OPC absent ou invalide)."
        ) from e
    if mimetype_raw.decode("utf-8", "replace").strip() != ELIUM_MIMETYPE:
        raise EliumPackageError(
            "Ce fichier n'est pas un document Elium (mimetype OPC absent ou invalide)."
        )

    try:
        manifest_raw = _read_capped(ENTRY_MANIFEST)
    except KeyError as e:
        raise EliumPackageError("Manifeste manquant : fichier .elium invalide.") from e
    manifest = _safe_json_loads(manifest_raw, "manifeste")
    if not isinstance(manifest, dict):
        raise EliumPackageError("Manifeste invalide : structure inattendue.")

    if manifest.get("format") != ELIUM_FORMAT:
        raise EliumPackageError("Ce fichier n'est pas un document Elium.")
    if manifest.get("formatVersion", 0) > ELIUM_FORMAT_VERSION:
        raise EliumPackageError(
            f"Version de format {manifest['formatVersion']} non prise en charge."
        )

    _check_manifest_coherence(manifest)
    content_entry = manifest["protection"]["contentEntry"]
    try:
        content_bytes = _read_capped(content_entry)
    except KeyError as e:
        raise EliumPackageError("Contenu du document manquant.") from e

    recorded = manifest.get("integrity", {}).get("contentHash")
    if recorded:
        content_intact = sha256_hex(content_bytes) == recorded
        integrity = {"contentIntact": content_intact, "unchecked": False, "resourcesTampered": []}
    else:
        integrity = {"contentIntact": True, "unchecked": True, "resourcesTampered": []}

    secure_meta = bool(manifest.get("protection", {}).get("metadataEncrypted"))
    use_recipients = bool(manifest.get("protection", {}).get("recipients"))
    env_title = env_sigs = env_journal = None
    env_parapheur: Any = None
    has_env_parapheur = False
    env_resources: dict[str, Any] | None = None

    if manifest["protection"]["encrypted"]:
        if use_recipients:
            if not recipient_private_hex:
                raise EliumRecipientKeyRequired()
            payload = decrypt_as_recipient(content_bytes, recipient_private_hex)
        else:
            # Mirror of write_elium / elium-package.ts: a keyfile alone is a
            # valid credential, so only reject when neither password nor
            # keyfile is given.
            if not password and not keyfile:
                raise EliumPasswordRequired()
            payload, _manifest, _header = EliumContainer.decode(content_bytes, password or "", keyfile=keyfile)
        if secure_meta:
            envelope = _safe_json_loads(payload, "contenu")
            if not isinstance(envelope, dict) or envelope.get("schema") != SECURE_SCHEMA:
                raise EliumPackageError("Enveloppe de métadonnées chiffrées invalide.")
            document = envelope.get("document")
            env_title = envelope.get("title")
            env_sigs = envelope.get("signatures") or []
            env_journal = envelope.get("journal") or empty_journal()
            if "parapheur" in envelope:
                env_parapheur = envelope.get("parapheur")
                has_env_parapheur = True
            if envelope.get("resources") is not None:
                try:
                    env_resources = parse_sealed_resources(envelope["resources"])
                except ResourcesCryptoError as e:
                    raise EliumPackageError(str(e)) from e
        else:
            document = _safe_json_loads(payload, "contenu")
            if isinstance(document, dict) and document.get("schema") == SECURE_SCHEMA:
                raise EliumPackageError(
                    "Enveloppe de métadonnées chiffrées sans drapeau metadataEncrypted : fichier altéré."
                )
    else:
        document = _safe_json_loads(content_bytes, "contenu")

    def _read_json(name: str, default: Any) -> Any:
        try:
            raw = _read_capped(name)
        except KeyError:
            return default
        return _safe_json_loads(raw, name)

    signatures = _read_json(ENTRY_SIGNATURES, [])
    journal = _read_json(ENTRY_JOURNAL, empty_journal())
    parapheur = _read_json(ENTRY_PARAPHEUR, None)
    # Ressources chiffrées : l'enveloppe fait foi, l'index clair est ignoré (injection possible).
    resource_index = [] if env_resources is not None else _read_json(ENTRY_RESINDEX, [])

    # Ressources content-addressed : l'`id` DOIT valoir sha256(octets). Une
    # ressource dont le hash ne correspond pas a été substituée/corrompue — on ne
    # la charge PAS (anti-falsification d'image/tampon/police, y compris dans un
    # document scellé où le sceau ne couvre pas les octets des ressources). Les
    # fichiers valides passent (id écrit = sha256 à l'ajout). Mirror of
    # elium-package.ts (readEliumPackage).
    resources: dict[str, bytes] = {}
    resources_tampered: list[str] = []
    if env_resources is not None:
        def _entry_or_none(name: str) -> bytes | None:
            try:
                return _read_capped(name)
            except KeyError:
                return None

        resource_index, resources, resources_tampered = open_sealed_resources(
            env_resources, _entry_or_none
        )
    for res in ([] if env_resources is not None else resource_index):
        res_id = res.get("id") if isinstance(res, dict) else None
        if not res_id:
            continue
        try:
            data = _read_capped(f"resources/{res_id}")
        except KeyError:
            # Listed in the index but absent from the ZIP: removed/substituted
            # entry (CORE-06) — report it like a hash mismatch instead of ignoring.
            resources_tampered.append(res_id)
            continue
        if sha256_hex(data) == res_id:
            resources[res_id] = data
        else:
            resources_tampered.append(res_id)
    if resources_tampered:
        integrity = {**integrity, "resourcesTampered": resources_tampered}

    # The seal is verified over the clear (redacted, when secure) entries.
    seal_verdict = verify_seal(manifest, signatures, journal, trusted_key_hex=trusted_key_hex)

    # With metadata encryption, surface the REAL decrypted metadata to callers.
    if secure_meta and env_sigs is not None:
        signatures = env_sigs
        journal = env_journal
        if has_env_parapheur:
            parapheur = env_parapheur
        if env_title is not None:
            manifest = {**manifest, "title": env_title}

    return {
        "manifest": manifest,
        "document": document,
        "signatures": signatures,
        "journal": journal,
        "parapheur": parapheur,
        "resourceIndex": resource_index,
        "resources": resources,
        "integrity": integrity,
        "seal": {"verdict": seal_verdict, "fingerprint": manifest["seal"].get("fingerprint")
                 if isinstance(manifest.get("seal"), dict) else None},
    }
