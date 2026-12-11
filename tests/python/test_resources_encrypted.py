"""Ressources chiffrées d'un .elium (elium-res/1) : pas de fuite en clair, altération détectée."""

import io
import json
import zipfile

import pytest

from elium.format.canonical import sha256_hex
from elium.format.document import create_document_model, text_to_doc
from elium.format.package import EliumPackageError, read_elium, write_elium

SECRET = b"PNG-FAKE-SECRET-IMAGE-" + b"x" * 300
PW = "mot-de-passe-solide"


def _blob(profile="encrypted"):
    rid = sha256_hex(SECRET)
    model = create_document_model(text_to_doc("bonjour"))
    blob = write_elium(
        model,
        profile=profile,
        title="confidentiel",
        password=PW,
        resource_index=[
            {"id": rid, "name": "logo-secret.png", "mime": "image/png", "size": len(SECRET), "kind": "image"}
        ],
        resources={rid: SECRET},
    )
    return rid, blob


def _entries(blob):
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        return {n: z.read(n) for n in z.namelist()}


def _zip(entries):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for n, d in entries.items():
            z.writestr(n, d)
    return out.getvalue()


def test_aucune_fuite_en_clair():
    rid, blob = _blob()
    entries = _entries(blob)
    assert not any(rid in n for n in entries)
    for name, data in entries.items():
        assert SECRET not in data, name
        assert b"logo-secret" not in data, name
    assert json.loads(entries["resources/index.json"]) == []
    assert json.loads(entries["manifest.json"])["features"]["resources"] == 0


def test_relecture_avec_mot_de_passe():
    rid, blob = _blob(profile="secure_max")
    r = read_elium(blob, password=PW)
    assert r["resources"][rid] == SECRET
    assert r["resourceIndex"][0]["name"] == "logo-secret.png"
    assert r["integrity"]["resourcesTampered"] == []


def test_octet_altere_ou_entree_supprimee():
    rid, blob = _blob()
    entries = _entries(blob)
    name = next(n for n in entries if n.startswith("resources/") and n != "resources/index.json")
    flipped = dict(entries)
    flipped[name] = bytes(b ^ 1 if i == 40 else b for i, b in enumerate(entries[name]))
    r = read_elium(_zip(flipped), password=PW)
    assert rid in r["integrity"]["resourcesTampered"]
    assert rid not in r["resources"]

    gone = {n: d for n, d in entries.items() if n != name}
    r = read_elium(_zip(gone), password=PW)
    assert rid in r["integrity"]["resourcesTampered"]


def test_ressource_injectee_en_clair_ignoree():
    _, blob = _blob()
    entries = _entries(blob)
    evil = b"evil"
    eid = sha256_hex(evil)
    entries["resources/index.json"] = json.dumps(
        [{"id": eid, "name": "evil.png", "mime": "image/png", "size": 4, "kind": "image"}]
    ).encode()
    entries[f"resources/{eid}"] = evil
    r = read_elium(_zip(entries), password=PW)
    assert eid not in r["resources"]


def test_profil_standard_inchange():
    model = create_document_model(text_to_doc("x"))
    rid = sha256_hex(SECRET)
    blob = write_elium(
        model,
        profile="standard",
        title="t",
        resource_index=[{"id": rid, "name": "a.png", "mime": "image/png", "size": len(SECRET), "kind": "image"}],
        resources={rid: SECRET},
    )
    assert _entries(blob)[f"resources/{rid}"] == SECRET
    assert read_elium(blob)["resources"][rid] == SECRET


def test_index_sans_id_refuse_proprement():
    model = create_document_model(text_to_doc("x"))
    with pytest.raises(EliumPackageError):
        write_elium(
            model, profile="encrypted", title="t", password=PW, resource_index=[{"name": "sans-id"}], resources={}
        )
