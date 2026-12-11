"""
Ressources chiffrées d'un `.elium` (schéma « elium-res/1 ») — miroir de
`web-studio/src/format/resources-crypto.ts`.

Une clé AES-256 aléatoire par fichier est rangée dans l'enveloppe chiffrée du
corps ; chaque ressource devient `resources/<nom aléatoire>` = IV(12) ‖ AES-GCM,
l'AAD étant `"elium-res/1:" + id` (id = sha256 des octets en clair). L'index vit
dans l'enveloppe ; `resources/index.json` reste `[]`.
"""

from __future__ import annotations

import os
import re
from collections.abc import Callable
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from elium.format.canonical import sha256_hex

RES_SCHEMA = "elium-res/1"
_AAD_PREFIX = f"{RES_SCHEMA}:"
_ENTRY_RE = re.compile(r"^[0-9a-f]{32}$")
_KEY_RE = re.compile(r"^[0-9a-f]{64}$")


class ResourcesCryptoError(ValueError):
    pass


def _aad(res_id: str) -> bytes:
    return (_AAD_PREFIX + res_id).encode("utf-8")


def seal_resources(
    index: list[dict], bytes_of: Callable[[str], bytes | None]
) -> tuple[dict[str, Any], dict[str, bytes]]:
    """Chiffre les ressources : (bloc d'enveloppe, {`resources/<entry>`: octets})."""
    key = os.urandom(32)
    aes = AESGCM(key)
    entries: list[dict[str, Any]] = []
    files: dict[str, bytes] = {}
    for res in index:
        res_id = res.get("id") if isinstance(res, dict) else None
        if not res_id:
            raise ResourcesCryptoError("Index de ressources invalide : entrée sans identifiant (id) exploitable.")
        plain = bytes_of(res_id)
        if plain is None:
            continue
        iv = os.urandom(12)
        ct = aes.encrypt(iv, plain, _aad(res_id))
        entry = os.urandom(16).hex()
        files[f"resources/{entry}"] = iv + ct
        entries.append({**res, "entry": entry})
    return {"schema": RES_SCHEMA, "key": key.hex(), "entries": entries}, files


def parse_sealed_resources(raw: Any) -> dict[str, Any]:
    if (
        not isinstance(raw, dict)
        or raw.get("schema") != RES_SCHEMA
        or not isinstance(raw.get("key"), str)
        or not _KEY_RE.match(raw["key"])
        or not isinstance(raw.get("entries"), list)
    ):
        raise ResourcesCryptoError("Bloc de ressources chiffrées invalide.")
    for e in raw["entries"]:
        if not isinstance(e, dict) or not isinstance(e.get("id"), str) or not _ENTRY_RE.match(str(e.get("entry"))):
            raise ResourcesCryptoError("Entrée de ressource chiffrée invalide.")
    return raw


def open_sealed_resources(
    sealed: dict[str, Any], read_entry: Callable[[str], bytes | None]
) -> tuple[list[dict], dict[str, bytes], list[str]]:
    """(index, ressources, altérées). Ce qui est altéré est listé et jamais chargé."""
    aes = AESGCM(bytes.fromhex(sealed["key"]))
    index: list[dict] = []
    resources: dict[str, bytes] = {}
    tampered: list[str] = []
    for e in sealed["entries"]:
        meta = {k: v for k, v in e.items() if k != "entry"}
        res_id = meta["id"]
        index.append(meta)
        raw = read_entry(f"resources/{e['entry']}")
        if raw is None or len(raw) < 12 + 16:
            tampered.append(res_id)
            continue
        try:
            plain = aes.decrypt(raw[:12], raw[12:], _aad(res_id))
        except InvalidTag:
            tampered.append(res_id)
            continue
        if sha256_hex(plain) == res_id:
            resources[res_id] = plain
        else:
            tampered.append(res_id)
    return index, resources, tampered
