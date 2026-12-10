#!/usr/bin/env python3
"""Serveur d'horodatage RFC 3161 (TSA) d'Elium.

Un client (le Drive d'Elium, pyHanko, iText, Adobe…) envoie le HASH d'un document dans une
requête `application/timestamp-query` ; le serveur répond par un jeton signé (`application/
timestamp-reply`) qui atteste que ce hash existait à l'instant T. Le document ne quitte jamais
le client.

La cryptographie (construction et signature du jeton) est confiée à OpenSSL (`openssl ts -reply`) :
on n'écrit PAS de code de signature maison. Ce module ajoute ce qu'OpenSSL ne fait pas :

  * validation stricte de la requête (DER, taille, algorithme de hash autorisé, longueur du hash) ;
  * refus de répondre si l'horloge du noyau n'est pas synchronisée (NTP/chrony) ou trop imprécise ;
  * numéros de série uniques, aléatoires au départ, jamais rejoués (verrou + fichier fsync) ;
  * journal d'audit append-only CHAÎNÉ par hachage (toute altération/suppression est détectable) ;
    un jeton n'est rendu au client qu'une fois sa ligne d'audit écrite sur disque ;
  * limitation de débit par client et plafond de requêtes simultanées ;
  * un point de santé `/healthz` et la publication des certificats publics.

Aucune dépendance hors bibliothèque standard Python + binaire `openssl`.

Variables d'environnement (voir .env.example) : TSA_DIR, TSA_CONF, TSA_POLICY_OID, TSA_BIND,
TSA_PORT, TSA_TRUST_PROXY, TSA_REQUIRE_SYNC, TSA_MAX_CLOCK_ERROR_MS, TSA_RATE_PER_MIN,
TSA_RATE_BURST, TSA_MAX_INFLIGHT, TSA_KEY_PASS_FILE, TSA_AUDIT_SALT_FILE.

Sous-commandes : `serve` (défaut) · `verify-log [fichier]` (vérifie la chaîne d'audit).
"""
from __future__ import annotations

import ctypes
import fcntl
import hashlib
import http.server
import json
import os
import secrets
import socketserver
import subprocess  # noqa: S404 - appel d'OpenSSL, arguments fixes, jamais de shell
import sys
import tempfile
import threading
import time
from pathlib import Path

SHM = "/dev/shm" if os.path.isdir("/dev/shm") else None  # noqa: S108 - requêtes en RAM, jamais sur disque
MAX_REQUEST = 8 * 1024
OPENSSL_TIMEOUT_S = 10
SOCKET_TIMEOUT_S = 10

# OID des algorithmes de hash acceptés (SHA-1 volontairement absent).
HASH_OIDS = {
    "2.16.840.1.101.3.4.2.1": ("sha256", 32),
    "2.16.840.1.101.3.4.2.2": ("sha384", 48),
    "2.16.840.1.101.3.4.2.3": ("sha512", 64),
}

# PKIStatus RFC 3161 : 0 granted, 1 grantedWithMods, 2 rejection, 3 waiting, 4/5 revocation*
STATUS_GRANTED = (0, 1)


# --------------------------------------------------------------------------- DER minimal
class DerError(ValueError):
    pass


def _read_tlv(buf: bytes, pos: int) -> tuple[int, int, int, int]:
    """Lit un TLV DER à `pos`. Retourne (tag, début_valeur, fin_valeur, fin_tlv). Longueurs minimales exigées."""
    if pos + 2 > len(buf):
        raise DerError("tronqué")
    tag = buf[pos]
    first = buf[pos + 1]
    if first < 0x80:
        size, start = first, pos + 2
    else:
        count = first & 0x7F
        if count == 0 or count > 3 or pos + 2 + count > len(buf) or buf[pos + 2] == 0:
            raise DerError("longueur invalide")
        size = int.from_bytes(buf[pos + 2 : pos + 2 + count], "big")
        if size < 0x80:
            raise DerError("longueur non minimale")
        start = pos + 2 + count
    end = start + size
    if end > len(buf):
        raise DerError("tronqué")
    return tag, start, end, end


def _oid_to_str(raw: bytes) -> str:
    if not raw:
        raise DerError("OID vide")
    arcs = [raw[0] // 40, raw[0] % 40]
    val = 0
    for b in raw[1:]:
        val = (val << 7) | (b & 0x7F)
        if not b & 0x80:
            arcs.append(val)
            val = 0
    if raw[-1] & 0x80:
        raise DerError("OID tronqué")
    return ".".join(str(a) for a in arcs)


def parse_timestamp_request(body: bytes) -> dict:
    """Valide une TimeStampReq (RFC 3161 §2.4.1) et en extrait l'empreinte.

    Retourne {"alg": "sha256", "imprint": bytes}. Lève DerError si la requête est mal formée ou si
    l'algorithme n'est pas autorisé.
    """
    tag, s, e, end = _read_tlv(body, 0)
    if tag != 0x30 or end != len(body):
        raise DerError("la requête n'est pas une SEQUENCE unique")
    pos = s
    tag, vs, ve, pos = _read_tlv(body, pos)  # version
    if tag != 0x02 or body[vs:ve] != b"\x01":
        raise DerError("version non supportée (attendu 1)")
    tag, mis, mie, pos = _read_tlv(body, pos)  # messageImprint
    if tag != 0x30:
        raise DerError("messageImprint absent")
    tag, ais, aie, p2 = _read_tlv(body, mis)  # AlgorithmIdentifier
    if tag != 0x30:
        raise DerError("AlgorithmIdentifier invalide")
    tag, os_, oe, _ = _read_tlv(body, ais)  # OID
    if tag != 0x06:
        raise DerError("OID d'algorithme attendu")
    oid = _oid_to_str(body[os_:oe])
    if oid not in HASH_OIDS:
        raise DerError("algorithme de hash non autorisé (SHA-256/384/512 uniquement)")
    tag, hs, he, p3 = _read_tlv(body, p2)  # hashedMessage
    if tag != 0x04 or p3 != mie:
        raise DerError("hashedMessage invalide")
    name, length = HASH_OIDS[oid]
    if he - hs != length:
        raise DerError("longueur du hash incohérente avec l'algorithme")
    return {"alg": name, "imprint": body[hs:he]}


def response_status(reply: bytes) -> int:
    """PKIStatus d'une TimeStampResp : SEQUENCE { SEQUENCE { INTEGER status ... } ... }."""
    tag, s, _, _ = _read_tlv(reply, 0)
    if tag != 0x30:
        raise DerError("réponse invalide")
    tag, s2, _, _ = _read_tlv(reply, s)
    if tag != 0x30:
        raise DerError("PKIStatusInfo invalide")
    tag, vs, ve, _ = _read_tlv(reply, s2)
    if tag != 0x02 or ve - vs != 1:
        raise DerError("PKIStatus invalide")
    return reply[vs]


# --------------------------------------------------------------------------- horloge
class _Timex(ctypes.Structure):
    _fields_ = [
        ("modes", ctypes.c_uint),
        ("offset", ctypes.c_long),
        ("freq", ctypes.c_long),
        ("maxerror", ctypes.c_long),
        ("esterror", ctypes.c_long),
        ("status", ctypes.c_int),
        ("constant", ctypes.c_long),
        ("precision", ctypes.c_long),
        ("tolerance", ctypes.c_long),
        ("time_sec", ctypes.c_long),
        ("time_usec", ctypes.c_long),
        ("tick", ctypes.c_long),
        ("ppsfreq", ctypes.c_long),
        ("jitter", ctypes.c_long),
        ("shift", ctypes.c_int),
        ("stabil", ctypes.c_long),
        ("jitcnt", ctypes.c_long),
        ("calcnt", ctypes.c_long),
        ("errcnt", ctypes.c_long),
        ("stbcnt", ctypes.c_long),
        ("tai", ctypes.c_int),
        ("_pad", ctypes.c_int * 11),
    ]


def kernel_clock_state() -> tuple[bool, float]:
    """(synchronisée, erreur_max_ms) d'après le noyau (adjtimex en lecture seule, modes=0).

    chrony/ntpd maintiennent cet état : TIME_ERROR (5) = horloge non synchronisée.
    Lecture possible depuis un conteneur non privilégié.
    """
    libc = ctypes.CDLL(None, use_errno=True)
    tx = _Timex()
    tx.modes = 0
    state = libc.adjtimex(ctypes.byref(tx))
    if state < 0:
        raise OSError(ctypes.get_errno(), "adjtimex a échoué")
    return state != 5, tx.maxerror / 1000.0  # maxerror en microsecondes


class ClockGuard:
    """Refuse de signer si l'horloge n'est pas fiable (mise en cache 1 s)."""

    def __init__(self, require_sync: bool, max_error_ms: float, probe=kernel_clock_state):
        self.require_sync, self.max_error_ms, self._probe = require_sync, max_error_ms, probe
        self._at = 0.0
        self._value: tuple[bool, str] = (True, "")
        self._lock = threading.Lock()

    def check(self) -> tuple[bool, str]:
        if not self.require_sync:
            return True, "contrôle d'horloge désactivé"
        with self._lock:
            now = time.monotonic()
            if now - self._at < 1.0:
                return self._value
            try:
                synced, err_ms = self._probe()
                if not synced:
                    self._value = (False, "horloge non synchronisée (NTP/chrony)")
                elif err_ms > self.max_error_ms:
                    self._value = (False, f"erreur d'horloge trop grande ({err_ms:.0f} ms)")
                else:
                    self._value = (True, f"horloge synchronisée (erreur max {err_ms:.1f} ms)")
            except OSError as exc:
                self._value = (False, f"état d'horloge illisible : {exc}")
            self._at = now
            return self._value


# --------------------------------------------------------------------------- journal d'audit
GENESIS = "0" * 64


def _record_hash(prev: str, record: dict) -> str:
    canon = json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256((prev + canon).encode()).hexdigest()


class AuditLog:
    """JSONL append-only ; chaque ligne contient le hash de la précédente."""

    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.Lock()
        self.seq, self.last = self._load_tail()

    def _load_tail(self) -> tuple[int, str]:
        if not self.path.exists():
            return 0, GENESIS
        ok, n, msg = verify_log(self.path)
        if not ok:
            raise SystemExit(f"journal d'audit corrompu, démarrage refusé : {msg}")
        last = GENESIS
        with open(self.path, "rb") as fh:
            for line in fh:
                if line.strip():
                    last = json.loads(line)["hash"]
        return n, last

    def append(self, fields: dict) -> None:
        with self._lock:
            record = {"seq": self.seq + 1, **fields, "prev": self.last}
            record["hash"] = _record_hash(self.last, {k: v for k, v in record.items() if k != "hash"})
            line = (json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n").encode()
            fd = os.open(self.path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX)
                os.write(fd, line)
                os.fsync(fd)
            finally:
                os.close(fd)
            self.seq, self.last = record["seq"], record["hash"]


def verify_log(path: Path) -> tuple[bool, int, str]:
    """Vérifie la chaîne. Retourne (ok, nb_lignes, message)."""
    prev, n = GENESIS, 0
    try:
        with open(path, "rb") as fh:
            for raw in fh:
                if not raw.strip():
                    continue
                n += 1
                rec = json.loads(raw)
                if rec.get("seq") != n:
                    return False, n, f"ligne {n} : numéro de séquence {rec.get('seq')} (trou ou doublon)"
                if rec.get("prev") != prev:
                    return False, n, f"ligne {n} : chaînage rompu"
                body = {k: v for k, v in rec.items() if k != "hash"}
                if _record_hash(prev, body) != rec.get("hash"):
                    return False, n, f"ligne {n} : contenu altéré"
                prev = rec["hash"]
    except (OSError, ValueError) as exc:
        return False, n, f"lecture impossible : {exc}"
    return True, n, "chaîne intègre"


# --------------------------------------------------------------------------- limitation de débit
class RateLimiter:
    def __init__(self, per_min: float, burst: int):
        self.rate, self.burst = per_min / 60.0, float(burst)
        self._b: dict[str, tuple[float, float]] = {}
        self._lock = threading.Lock()

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            tokens, at = self._b.get(key, (self.burst, now))
            tokens = min(self.burst, tokens + (now - at) * self.rate)
            if tokens < 1.0:
                self._b[key] = (tokens, now)
                return False
            self._b[key] = (tokens - 1.0, now)
            if len(self._b) > 50_000:  # borne mémoire : on oublie les plus anciens
                for k in sorted(self._b, key=lambda x: self._b[x][1])[:10_000]:
                    self._b.pop(k, None)
            return True


# --------------------------------------------------------------------------- service
class TsaService:
    def __init__(self, env=os.environ):
        self.dir = Path(env.get("TSA_DIR", "/var/lib/tsa"))
        self.conf = env.get("TSA_CONF", str(Path(__file__).with_name("openssl-tsa.cnf")))
        self.policy = env.get("TSA_POLICY_OID", "1.3.6.1.4.1.99999.1.1")
        self.key_pass_file = env.get("TSA_KEY_PASS_FILE", "")
        self.trust_proxy = env.get("TSA_TRUST_PROXY", "false").lower() == "true"
        salt_file = env.get("TSA_AUDIT_SALT_FILE", str(self.dir / "audit.salt"))
        self.audit = AuditLog(self.dir / "audit.jsonl")
        self.salt = self._load_salt(Path(salt_file))
        self.clock = ClockGuard(
            env.get("TSA_REQUIRE_SYNC", "true").lower() == "true",
            float(env.get("TSA_MAX_CLOCK_ERROR_MS", "500")),
        )
        self.limiter = RateLimiter(float(env.get("TSA_RATE_PER_MIN", "120")), int(env.get("TSA_RATE_BURST", "30")))
        self.inflight = threading.BoundedSemaphore(int(env.get("TSA_MAX_INFLIGHT", "16")))
        self._sign_lock = threading.Lock()  # sérialise l'usage du fichier de série
        self._serial_path = self.dir / "tsaserial"
        self._init_serial()
        for name in ("tsa.key", "tsa.crt", "chain.pem"):
            if not (self.dir / name).is_file():
                raise SystemExit(f"{self.dir / name} introuvable : lancez `pki.sh init` d'abord")

    # -- initialisation
    def _load_salt(self, path: Path) -> bytes:
        """Sel local : l'adresse IP du client n'est journalisée que sous forme de pseudonyme salé."""
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as fh:
                fh.write(secrets.token_bytes(32))
        return path.read_bytes()

    def _init_serial(self) -> None:
        """Premier démarrage : série initial aléatoire de 127 bits (non devinable, sans collision pratique)."""
        if self._serial_path.exists():
            return
        start = secrets.randbits(127) | (1 << 126)
        tmp = self._serial_path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            fh.write(f"{start:032X}\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, self._serial_path)

    # -- horodatage
    def client_id(self, ip: str) -> str:
        return hashlib.sha256(self.salt + ip.encode()).hexdigest()[:16]

    def stamp(self, body: bytes, client: str) -> tuple[int, bytes, str]:
        """Traite une requête. Retourne (code_http, corps, type_mime)."""
        try:
            req = parse_timestamp_request(body)
        except DerError as exc:
            return 400, f"requête d'horodatage invalide : {exc}\n".encode(), "text/plain; charset=utf-8"
        ok, why = self.clock.check()
        if not ok:
            return 503, f"service indisponible : {why}\n".encode(), "text/plain; charset=utf-8"

        env = {**os.environ, "TSA_DIR": str(self.dir), "TSA_POLICY_OID": self.policy}
        with tempfile.TemporaryDirectory(prefix="tsa-", dir=SHM) as tmp:
            qf, rf = Path(tmp, "q.tsq"), Path(tmp, "r.tsr")
            qf.write_bytes(body)
            cmd = ["openssl", "ts", "-reply", "-config", self.conf, "-section", "tsa_config1",
                   "-queryfile", str(qf), "-out", str(rf)]
            if self.key_pass_file:
                cmd += ["-passin", f"file:{self.key_pass_file}"]
            with self._sign_lock:
                try:
                    proc = subprocess.run(cmd, env=env, capture_output=True, timeout=OPENSSL_TIMEOUT_S, check=False)  # noqa: S603
                except subprocess.TimeoutExpired:
                    return 504, b"delai de signature depasse\n", "text/plain; charset=utf-8"
                if proc.returncode != 0 or not rf.exists():
                    sys.stderr.write(f"openssl ts a échoué : {proc.stderr.decode(errors='replace')[:500]}\n")
                    return 500, b"erreur interne de signature\n", "text/plain; charset=utf-8"
                reply = rf.read_bytes()
                # OpenSSL incrémente le fichier de série PUIS signe avec la valeur lue : le numéro émis
                # est donc la valeur courante du fichier (lecture sous le même verrou).
                serial_used = self._serial_path.read_text().strip()
        try:
            status = response_status(reply)
        except DerError:
            return 500, b"reponse de signature invalide\n", "text/plain; charset=utf-8"
        granted = status in STATUS_GRANTED
        try:
            self.audit.append({
                "t": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "serial": serial_used if granted else None,
                "status": status,
                "alg": req["alg"],
                "imprint": req["imprint"].hex(),
                "client": client,
                "token_sha256": hashlib.sha256(reply).hexdigest(),
            })
        except OSError as exc:  # pas de trace = pas de jeton
            sys.stderr.write(f"écriture du journal d'audit impossible : {exc}\n")
            return 500, b"journal d'audit indisponible\n", "text/plain; charset=utf-8"
        return 200, reply, "application/timestamp-reply"


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "EliumTSA"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    service: TsaService  # injecté

    def log_message(self, fmt, *args):  # journal d'accès minimal, sans IP
        sys.stderr.write(f"{self.command} {self.path.split('?')[0]} -> {fmt % args}\n")

    def _send(self, code: int, body: bytes, ctype: str, extra: dict | None = None) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _client_ip(self) -> str:
        if self.service.trust_proxy:
            fwd = self.headers.get("X-Forwarded-For", "")
            if fwd:
                return fwd.split(",")[-1].strip()  # dernier saut = celui ajouté par NOTRE proxy
        return self.client_address[0]

    def do_GET(self):  # noqa: N802
        path = self.path.split("?")[0]
        svc = self.service
        if path == "/healthz":
            ok, why = svc.clock.check()
            body = json.dumps({"ok": ok, "clock": why, "audit_entries": svc.audit.seq}).encode()
            return self._send(200 if ok else 503, body, "application/json")
        files = {"/ca.pem": "ca.crt", "/tsa.pem": "tsa.crt", "/chain.pem": "chain.pem"}
        if path in files and (svc.dir / files[path]).is_file():
            return self._send(200, (svc.dir / files[path]).read_bytes(), "application/x-pem-file")
        if path == "/":
            msg = b"Elium TSA (RFC 3161). POST /tsr avec application/timestamp-query.\n"
            return self._send(200, msg, "text/plain; charset=utf-8")
        return self._send(404, b"introuvable\n", "text/plain; charset=utf-8")

    def do_POST(self):  # noqa: N802
        svc = self.service
        if self.path.split("?")[0] not in ("/", "/tsr"):
            return self._send(404, b"introuvable\n", "text/plain; charset=utf-8")
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if ctype != "application/timestamp-query":
            return self._send(415, b"Content-Type attendu : application/timestamp-query\n", "text/plain; charset=utf-8")
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self._send(411, b"Content-Length requis\n", "text/plain; charset=utf-8")
        if length <= 0 or length > MAX_REQUEST:
            self.close_connection = True
            return self._send(413, b"requete trop grande\n", "text/plain; charset=utf-8")
        ip = self._client_ip()
        if not svc.limiter.allow(ip):
            return self._send(429, b"trop de requetes\n", "text/plain; charset=utf-8", {"Retry-After": "5"})
        body = self.rfile.read(length)
        if not svc.inflight.acquire(blocking=False):
            return self._send(503, b"serveur sature\n", "text/plain; charset=utf-8", {"Retry-After": "2"})
        try:
            code, out, mime = svc.stamp(body, svc.client_id(ip))
        finally:
            svc.inflight.release()
        self._send(code, out, mime)

    def setup(self):
        super().setup()
        self.connection.settimeout(SOCKET_TIMEOUT_S)


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    request_queue_size = 64


def main(argv: list[str]) -> int:
    cmd = argv[1] if len(argv) > 1 else "serve"
    if cmd == "verify-log":
        path = Path(argv[2]) if len(argv) > 2 else Path(os.environ.get("TSA_DIR", "/var/lib/tsa")) / "audit.jsonl"
        ok, n, msg = verify_log(path)
        print(f"{'OK' if ok else 'ÉCHEC'} — {n} entrée(s) — {msg}")
        return 0 if ok else 1
    if cmd != "serve":
        print(__doc__)
        return 2
    Handler.service = TsaService()
    host = os.environ.get("TSA_BIND", "0.0.0.0")  # noqa: S104 - dans le conteneur ; port non publié, Caddy en frontal
    port = int(os.environ.get("TSA_PORT", "8318"))
    srv = Server((host, port), Handler)
    sys.stderr.write(f"TSA à l'écoute sur {host}:{port} (politique {Handler.service.policy})\n")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
