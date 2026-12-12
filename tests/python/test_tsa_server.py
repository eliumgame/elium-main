"""Tests du serveur d'horodatage RFC 3161 (deploy/tsa) : PKI réelle + OpenSSL réel, de bout en bout."""
import hashlib
import http.client
import importlib.util
import json
import os
import shutil
import subprocess
import threading
from pathlib import Path

import pytest

TSA_DIR = Path(__file__).resolve().parents[2] / "deploy" / "tsa"
pytestmark = pytest.mark.skipif(
    shutil.which("openssl") is None or shutil.which("bash") is None or os.name == "nt",
    reason="openssl/bash requis (le serveur TSA est déployé sous Linux)",
)


def _load():
    spec = importlib.util.spec_from_file_location("tsa_server", TSA_DIR / "tsa_server.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


tsa = _load()


@pytest.fixture(scope="module")
def pki(tmp_path_factory):
    data = tmp_path_factory.mktemp("pki")
    env = {**os.environ, "DATA_DIR": str(data), "ROOT_KEY_PASS": "test-pass", "TSA_UID": str(os.getuid())}
    subprocess.run(["bash", str(TSA_DIR / "pki.sh"), "init"], env=env, check=True, capture_output=True)  # noqa: S603,S607
    return data / "tsa"


@pytest.fixture()
def server(pki, tmp_path, monkeypatch):
    work = tmp_path / "tsa"
    shutil.copytree(pki, work)
    env = {
        "TSA_DIR": str(work), "TSA_CONF": str(TSA_DIR / "openssl-tsa.cnf"), "TSA_REQUIRE_SYNC": "false",
        "TSA_RATE_PER_MIN": "6000", "TSA_RATE_BURST": "1000",
    }
    svc = tsa.TsaService(env)
    tsa.Handler.service = svc
    srv = tsa.Server(("127.0.0.1", 0), tsa.Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield svc, srv.server_address[1], work
    srv.shutdown()
    srv.server_close()


def _query(path: Path, alg="sha256"):
    out = path.with_suffix(".tsq")
    subprocess.run(  # noqa: S603
        ["openssl", "ts", "-query", "-data", str(path), f"-{alg}", "-cert", "-out", str(out)],  # noqa: S607
        check=True, capture_output=True)
    return out.read_bytes(), out


def _post(port, body, ctype="application/timestamp-query", path="/tsr", headers=None):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    c.request("POST", path, body=body, headers={"Content-Type": ctype, **(headers or {})})
    r = c.getresponse()
    return r.status, r.read(), r.getheader("Content-Type")


def test_token_is_valid_and_verifiable(server, tmp_path):
    svc, port, work = server
    doc = tmp_path / "doc.pdf"
    doc.write_bytes(b"%PDF-1.7 contenu de test")
    q, qfile = _query(doc)
    status, body, ctype = _post(port, q)
    assert status == 200 and ctype == "application/timestamp-reply"
    reply = tmp_path / "r.tsr"
    reply.write_bytes(body)
    res = subprocess.run(  # noqa: S603
        ["openssl", "ts", "-verify", "-in", str(reply), "-queryfile", str(qfile), "-CAfile", str(work / "ca.crt")],  # noqa: S607
        capture_output=True, text=True)
    assert res.returncode == 0, res.stderr
    assert "Verification: OK" in res.stdout + res.stderr
    txt = subprocess.run(["openssl", "ts", "-reply", "-in", str(reply), "-text"],  # noqa: S603,S607
                         capture_output=True, text=True).stdout
    assert "Status: Granted" in txt and "Policy OID: 1.3.6.1.4.1.99999.1.1" in txt


@pytest.mark.parametrize("alg", ["sha256", "sha384", "sha512"])
def test_all_sha2_algorithms(server, tmp_path, alg):
    _, port, work = server
    doc = tmp_path / "d.bin"
    doc.write_bytes(os.urandom(64))
    q, _ = _query(doc, alg)
    status, body, _ = _post(port, q)
    assert status == 200 and tsa.response_status(body) == 0


def test_sha1_is_refused(server, tmp_path):
    _, port, _ = server
    doc = tmp_path / "d.bin"
    doc.write_bytes(b"x")
    q, _ = _query(doc, "sha1")
    status, body, _ = _post(port, q)
    assert status == 400 and b"non autoris" in body


@pytest.mark.parametrize("body", [b"", b"\x30\x00", b"\x30\x03\x02\x01\x02", b"hello", b"\x30\x84\xff\xff\xff\xff"])
def test_garbage_is_rejected(server, body):
    _, port, _ = server
    status, _, _ = _post(port, body or b"\x00")
    assert status == 400


def test_wrong_content_type_and_size(server):
    _, port, _ = server
    assert _post(port, b"abc", ctype="text/plain")[0] == 415
    assert _post(port, b"\x30" * (tsa.MAX_REQUEST + 1))[0] == 413
    assert _post(port, b"abc", path="/autre")[0] == 404


def test_serials_are_unique_and_increasing(server, tmp_path):
    svc, port, _ = server
    doc = tmp_path / "d.bin"
    doc.write_bytes(b"serial")
    q, _ = _query(doc)
    for _i in range(5):
        assert _post(port, q)[0] == 200
    lines = [json.loads(x) for x in (svc.dir / "audit.jsonl").read_text().splitlines()]
    serials = [int(x["serial"], 16) for x in lines]
    assert len(set(serials)) == 5 and serials == sorted(serials)


def test_audit_serial_matches_token(server, tmp_path):
    svc, port, _ = server
    doc = tmp_path / "d.bin"
    doc.write_bytes(b"match")
    q, _ = _query(doc)
    _, body, _ = _post(port, q)
    reply = tmp_path / "r.tsr"
    reply.write_bytes(body)
    txt = subprocess.run(["openssl", "ts", "-reply", "-in", str(reply), "-text"],  # noqa: S603,S607
                         capture_output=True, text=True).stdout
    line = next(x for x in txt.splitlines() if x.startswith("Serial number:"))
    token_serial = int(line.split(":")[1].strip(), 16)
    last = json.loads((svc.dir / "audit.jsonl").read_text().splitlines()[-1])
    assert int(last["serial"], 16) == token_serial
    assert last["token_sha256"] == hashlib.sha256(body).hexdigest()


def test_audit_chain_detects_tampering(server, tmp_path):
    svc, port, _ = server
    doc = tmp_path / "d.bin"
    doc.write_bytes(b"chain")
    q, _ = _query(doc)
    for _i in range(3):
        _post(port, q)
    path = svc.dir / "audit.jsonl"
    assert tsa.verify_log(path)[0]
    lines = path.read_text().splitlines()
    # altération du contenu
    bad = json.loads(lines[1])
    bad["imprint"] = "00" * 32
    path.write_text("\n".join([lines[0], json.dumps(bad), lines[2]]) + "\n")
    assert not tsa.verify_log(path)[0]
    # suppression d'une ligne au milieu
    path.write_text("\n".join([lines[0], lines[2]]) + "\n")
    assert not tsa.verify_log(path)[0]
    # le serveur refuse de démarrer sur un journal corrompu
    with pytest.raises(SystemExit):
        tsa.AuditLog(path)


def test_refuses_when_clock_unsynchronized(server, tmp_path):
    svc, port, _ = server
    svc.clock = tsa.ClockGuard(True, 500, probe=lambda: (False, 0.0))
    doc = tmp_path / "d.bin"
    doc.write_bytes(b"clock")
    q, _ = _query(doc)
    status, body, _ = _post(port, q)
    assert status == 503 and b"horloge" in body
    svc.clock = tsa.ClockGuard(True, 500, probe=lambda: (True, 9000.0))
    assert _post(port, q)[0] == 503
    svc.clock = tsa.ClockGuard(True, 500, probe=lambda: (True, 12.0))
    assert _post(port, q)[0] == 200


def test_rate_limit(server, tmp_path):
    svc, port, _ = server
    svc.limiter = tsa.RateLimiter(1, 2)
    doc = tmp_path / "d.bin"
    doc.write_bytes(b"rate")
    q, _ = _query(doc)
    codes = [_post(port, q)[0] for _ in range(4)]
    assert codes[:2] == [200, 200] and 429 in codes[2:]


def test_proxy_header_only_trusted_when_configured(server, tmp_path):
    svc, port, _ = server
    svc.limiter = tsa.RateLimiter(0.0001, 1)
    doc = tmp_path / "d.bin"
    doc.write_bytes(b"xff")
    q, _ = _query(doc)
    # sans proxy de confiance, X-Forwarded-For est ignoré : un client ne peut pas contourner la limite
    assert _post(port, q, headers={"X-Forwarded-For": "1.1.1.1"})[0] == 200
    assert _post(port, q, headers={"X-Forwarded-For": "2.2.2.2"})[0] == 429


def test_public_endpoints(server):
    _, port, work = server
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    c.request("GET", "/ca.pem")
    r = c.getresponse()
    assert r.status == 200 and r.read() == (work / "ca.crt").read_bytes()
    c.close()
    for path, code in (("/healthz", 200), ("/tsa.key", 404)):
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        c.request("GET", path)
        r = c.getresponse()
        r.read()
        assert r.status == code


def test_client_ip_is_pseudonymised(server, tmp_path):
    svc, port, _ = server
    doc = tmp_path / "d.bin"
    doc.write_bytes(b"priv")
    q, _ = _query(doc)
    _post(port, q)
    assert "127.0.0.1" not in (svc.dir / "audit.jsonl").read_text()
