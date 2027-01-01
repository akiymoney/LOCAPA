"""Seller accounts on /sell. The seller's phone is the key: a passkey (WebAuthn), opened with the lock the phone already has.

No password exists, so none can be guessed, lost or stolen. The phone makes a key pair; the secret half never leaves it, and neither face,
fingerprint nor passcode is ever sent. We keep the name, the email, the phone number buyers call, and the public half of the key.
On a computer the browser itself shows a QR code and the phone answers it; for this server that is the same thing.

The keys belong to the public address in SITE, with and without www, and work nowhere else, so SITE is set once, on the final address.
Kept in LOCAPA's own database, in tables of their own that are made on first use. Nothing here is ever printed to the log.
"""
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import struct
import threading
import time
from urllib.parse import urlparse

from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa

import mail


class No(Exception):
    def __init__(self, status, text):
        super().__init__(text)
        self.status, self.text = status, text


def _site():
    """(the name keys belong to, the pages that may ask) from SITE, like https://www.locapa.com."""
    u = urlparse(os.environ.get("SITE", "").strip())
    host = (u.hostname or "").lower()
    if u.scheme not in ("https", "http") or not host:
        return "", ()
    rp = host[4:] if host.startswith("www.") else host
    port = ":%d" % u.port if u.port else ""
    return rp, tuple("%s://%s%s" % (u.scheme, h, port) for h in ("www." + rp, rp))


RP, ORIGINS = _site()                                                      # read once, when the server starts
WAIT = 377                                                                 # seconds a question to a phone stays good
MOST_WAITING = 2584                                                        # questions kept at once; the oldest goes first
DAYS = 34                                                                  # logged in on one device
HOUR = {"start": 55, "join": 8, "link": 8, "mail": 3}                     # per internet address and hour; links, per email
COOKIE = "locapa_seller"
TABLES = ("""CREATE TABLE IF NOT EXISTS sellers (id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE,
 phone text NOT NULL, round integer NOT NULL DEFAULT 1, made timestamptz NOT NULL DEFAULT now())""",
          """CREATE TABLE IF NOT EXISTS seller_keys (id text PRIMARY KEY, seller text NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
 pub text NOT NULL, uses bigint NOT NULL DEFAULT 0, made timestamptz NOT NULL DEFAULT now())""",
          """CREATE TABLE IF NOT EXISTS seller_links (id text PRIMARY KEY, seller text NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
 kind text NOT NULL, till bigint NOT NULL)""")
LINK = 13                                                                  # minutes a link from an email is good, once
_lock = threading.Lock()
_ready = [False]
_asked = {}                                                                # question -> what it was for. In memory only, each good once
_hits = {}
AGAIN = "That took too long. Try again"
UNKNOWN = "This phone has no account here yet"


def _open():
    url = os.environ.get("DATABASE_URL", "")
    if not url:
        raise No(503, "Selling is not set up yet")
    import psycopg
    from psycopg.rows import dict_row
    c = psycopg.connect(url, connect_timeout=5, row_factory=dict_row)
    if not _ready[0]:
        with _lock:                                                        # one first visitor makes the tables; the rest wait
            if not _ready[0]:
                try:
                    for q in TABLES:
                        c.execute(q)
                    c.commit()
                    _ready[0] = True
                except Exception:
                    c.close()
                    raise
    return c


def b64(b):
    return base64.urlsafe_b64encode(b).decode().rstrip("=")


def _raw(v, most=2048):
    if not isinstance(v, str) or not 0 < len(v) <= most * 2 or not re.fullmatch(r"[A-Za-z0-9_-]+", v):
        raise No(400, "That could not be read")
    try:
        return base64.urlsafe_b64decode(v + "=" * (-len(v) % 4))
    except ValueError:
        raise No(400, "That could not be read")


def _calm(what, address):
    """So nobody can fill the list of accounts or ask without end."""
    now = time.time()
    with _lock:
        if len(_hits) > 2584:
            for k in [k for k, v in _hits.items() if now - v[-1] > 3600]:
                del _hits[k]
        got = [t for t in _hits.get((what, address), ()) if now - t < 3600]
        if len(got) >= HOUR[what]:
            raise No(429, "That was a lot of tries. Wait an hour")
        _hits[(what, address)] = got + [now]


def _ask(**what):
    q, now = b64(secrets.token_bytes(32)), time.monotonic()
    with _lock:
        for k in [k for k, v in _asked.items() if v["till"] < now]:
            del _asked[k]
        while len(_asked) >= MOST_WAITING:
            del _asked[next(iter(_asked))]
        _asked[q] = dict(what, till=now + WAIT)
    return q


def _name(d):
    name = " ".join(str(d.get("name") or "").split())
    if not 1 <= len(name) <= 55:
        raise No(400, "Your name or shop, please")
    return name


def _email(d):
    mail_ = str(d.get("email") or "").strip().lower()
    if len(mail_) > 144 or not re.fullmatch(r"[^\s@<>\"',;:\\()\[\]]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}", mail_) or ".." in mail_:
        raise No(400, "That email does not look right")
    return mail_


def _phone(d):
    """A US number, kept as its 10 digits. Buyers see it on the part, to call or text."""
    got = re.fullmatch(r"(\+?1)?([2-9]\d{9})", re.sub(r"[\s().-]", "", str(d.get("phone") or "")))
    if not got:
        raise No(400, "That phone number does not look right")
    return got.group(2)


def shown_phone(digits):
    return "(%s) %s-%s" % (digits[:3], digits[3:6], digits[6:])


def join_start(d, address):
    _calm("start", address)
    name, mail_, phone = _name(d), _email(d), _phone(d)
    with _open() as c:
        if c.execute("SELECT 1 AS x FROM sellers WHERE email=%s", (mail_,)).fetchone():
            raise No(409, "This email already has an account. Log in")
    who = secrets.token_hex(16)
    return _create(_ask(kind="join", id=who, name=name, email=mail_, phone=phone), who, name, mail_)


def _create(q, who, name, mail_):
    return {"challenge": q, "rp": {"id": RP, "name": "LOCAPA"}, "user": {"id": b64(bytes.fromhex(who)), "name": mail_, "displayName": name},
            "pubKeyCredParams": [{"type": "public-key", "alg": -7}, {"type": "public-key", "alg": -257}], "timeout": WAIT * 1000,
            "authenticatorSelection": {"residentKey": "required", "requireResidentKey": True, "userVerification": "required"}, "attestation": "none"}


def open_start(d, address):
    _calm("start", address)
    return {"challenge": _ask(kind="open"), "rpId": RP, "userVerification": "required", "timeout": WAIT * 1000}


def _client(d, kind):
    """What the phone says it answered: our question, asked by our page, and only once."""
    raw = _raw(d.get("client"))
    try:
        said = json.loads(raw)
        q = said["challenge"]
        fine = said["type"] == {"join": "webauthn.create", "add": "webauthn.create", "open": "webauthn.get"}[kind] and said["origin"] in ORIGINS and not said.get("crossOrigin")
    except (ValueError, KeyError, TypeError):
        raise No(400, "That could not be read")
    with _lock:
        was = _asked.pop(q, None) if isinstance(q, str) else None
    if not was or was["till"] < time.monotonic() or was["kind"] != kind:
        raise No(400, AGAIN)
    if not fine:
        raise No(400, "That came from another page")
    return raw, was


def _auth(v):
    """The phone's own statement: which site, and that its owner unlocked it just now."""
    a = _raw(v)
    if len(a) < 37 or not hmac.compare_digest(a[:32], hashlib.sha256(RP.encode()).digest()):
        raise No(400, "That key belongs to another site")
    if a[32] & 5 != 5:                                                     # 1 = someone touched it, 4 = and unlocked it
        raise No(400, "The phone was not unlocked")
    return a, struct.unpack(">I", a[33:37])[0]


def _key(der):
    try:
        k = serialization.load_der_public_key(der)
    except (ValueError, TypeError, UnsupportedAlgorithm):
        k = None
    if isinstance(k, ec.EllipticCurvePublicKey) and k.curve.name == "secp256r1" or isinstance(k, rsa.RSAPublicKey) and 2048 <= k.key_size <= 4096:
        return k
    raise No(400, "This phone's key could not be read")


def _made(d, kind):
    """The new key a phone just made -> what it was asked for, the key's name, its public half, its count."""
    _, was = _client(d, kind)
    a, uses = _auth(d.get("auth"))
    if not a[32] & 64 or len(a) < 55:
        raise No(400, "That could not be read")
    size = struct.unpack(">H", a[53:55])[0]
    key = a[55:55 + size]
    if not 16 <= size <= 1023 or len(key) != size:
        raise No(400, "That could not be read")
    pub = _raw(d.get("pub"))
    _key(pub)
    return was, b64(key), b64(pub), uses


def join(d, address):
    was, key, pub, uses = _made(d, "join")
    _calm("join", address)
    with _open() as c:
        if not c.execute("INSERT INTO sellers (id,name,email,phone) VALUES (%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id",
                         (was["id"], was["name"], was["email"], was["phone"])).fetchone():
            raise No(409, "This email already has an account. Log in")
        if not c.execute("INSERT INTO seller_keys (id,seller,pub,uses) VALUES (%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id", (key, was["id"], pub, uses)).fetchone():
            raise No(409, "This phone already has an account. Log in")     # leaving here takes the new account back too
    return {"id": was["id"], "round": 1, "name": was["name"], "email": was["email"], "phone": was["phone"]}


def enter(d, address):
    raw, _ = _client(d, "open")
    a, uses = _auth(d.get("auth"))
    key, sig = b64(_raw(d.get("id"))), _raw(d.get("sig"))
    with _open() as c:
        m = c.execute("SELECT m.id, m.name, m.email, m.phone, m.round, k.pub, k.uses FROM seller_keys k JOIN sellers m ON m.id=k.seller WHERE k.id=%s", (key,)).fetchone()
        if not m or d.get("user") and _raw(d["user"]) != bytes.fromhex(m["id"]):
            raise No(404, UNKNOWN)
        k, said = _key(_raw(m["pub"])), a + hashlib.sha256(raw).digest()
        try:
            if isinstance(k, rsa.RSAPublicKey):
                k.verify(sig, said, padding.PKCS1v15(), hashes.SHA256())
            else:
                k.verify(sig, said, ec.ECDSA(hashes.SHA256()))
        except InvalidSignature:
            raise No(403, "That did not open. Try again")
        if (uses or m["uses"]) and uses <= m["uses"]:                       # a key that counts must count up; most phones never count
            raise No(403, "That did not open. Try again")
        if uses:
            c.execute("UPDATE seller_keys SET uses=%s WHERE id=%s", (uses, key))
    return {x: m[x] for x in ("id", "round", "name", "email", "phone")}


# ---- staying logged in: a signed note in a cookie that no script can read
def _seal(secret, body):
    return hmac.new(secret.encode(), ("seller|" + body).encode(), hashlib.sha256).hexdigest()


def note(secret, m):
    body = "%s.%d.%d" % (m["id"], m["round"], time.time() + DAYS * 86400)
    return body + "." + _seal(secret, body)


def read(secret, cookie):
    """Whose note this is: (id, round). None for anything else."""
    p = str(cookie or "").split(".")
    if not secret or len(p) != 4 or not re.fullmatch(r"[0-9a-f]{32}", p[0]) or not re.fullmatch(r"[0-9]{1,9}", p[1]) or not re.fullmatch(r"[0-9]{1,12}", p[2]):
        return None
    if not hmac.compare_digest(_seal(secret, ".".join(p[:3])).encode(), p[3].encode()) or int(p[2]) < time.time():
        return None
    return p[0], int(p[1])


def me(who):
    if not who:
        raise No(401, "Log in first")
    with _open() as c:
        m = c.execute("SELECT id, name, email, phone, round FROM sellers WHERE id=%s", (who[0],)).fetchone()
    if not m or m["round"] != who[1]:                                       # a new round ends every login of the old one
        raise No(401, "Log in first")
    return dict(m)


def remove(who):
    m = me(who)
    with _open() as c:
        c.execute("DELETE FROM sellers WHERE id=%s", (m["id"],))            # its keys, links, parts and photos go with it
    return {}


def shown(m):
    out = {k: m[k] for k in ("name", "email", "fresh") if k in m}
    if m.get("phone"):
        out["phone"] = shown_phone(m["phone"])
    return out


# ---- trouble signing in: a link to the email on file. It works once. Whoever comes in that way may lock a lost phone out
def _hide(t):
    return hashlib.sha256(str(t).encode()).hexdigest()                     # the table never holds what opens the door


def _give(c, seller, kind):
    t = b64(secrets.token_bytes(32))
    c.execute("INSERT INTO seller_links (id,seller,kind,till) VALUES (%s,%s,%s,%s)", (_hide(t), seller, kind, int(time.time()) + LINK * 60))
    return t


def link_ask(d, address):
    """The same answer whether the email is known or not."""
    if not mail.on():
        raise No(503, "Email is not set up yet")
    _calm("link", address)
    to = _email(d)
    _calm("mail", to)
    with _open() as c:
        m = c.execute("SELECT id FROM sellers WHERE email=%s", (to,)).fetchone()
        c.execute("DELETE FROM seller_links WHERE till<%s", (int(time.time()),))
        t = _give(c, m["id"], "in") if m else ""
    if t:
        mail.link(to, t, LINK)
    return {}


def link_open(d, address):
    _calm("start", address)
    with _open() as c:
        k = c.execute("DELETE FROM seller_links WHERE id=%s AND kind='in' AND till>=%s RETURNING seller", (_hide(d.get("link")), int(time.time()))).fetchone()
        if not k:
            raise No(403, "This link was used already, or its time is up. Ask for a new one")
        c.execute("DELETE FROM seller_links WHERE seller=%s", (k["seller"],))
        m = dict(c.execute("SELECT id, name, email, phone, round FROM sellers WHERE id=%s", (k["seller"],)).fetchone())
        m["fresh"] = _give(c, m["id"], "fresh")                            # for the next minutes this page may change the keys
    return m


def _fresh(c, d):
    k = c.execute("SELECT seller FROM seller_links WHERE id=%s AND kind='fresh' AND till>=%s", (_hide(d.get("fresh")), int(time.time()))).fetchone()
    if not k:
        raise No(403, "That took too long. Ask for a new link")
    return k["seller"]


def lost(d, address):
    """The lost phone: its key is gone, and so is every login anywhere."""
    with _open() as c:
        who = _fresh(c, d)
        c.execute("DELETE FROM seller_keys WHERE seller=%s", (who,))
        return dict(c.execute("UPDATE sellers SET round=round+1 WHERE id=%s RETURNING id, name, email, phone, round", (who,)).fetchone())


def add_start(d, address):
    _calm("start", address)
    with _open() as c:
        m = c.execute("SELECT id, name, email FROM sellers WHERE id=%s", (_fresh(c, d),)).fetchone()
    return _create(_ask(kind="add", id=m["id"]), m["id"], m["name"], m["email"])


def add(d, address):
    was, key, pub, uses = _made(d, "add")
    with _open() as c:
        if _fresh(c, d) != was["id"]:
            raise No(403, "That took too long. Ask for a new link")
        if not c.execute("INSERT INTO seller_keys (id,seller,pub,uses) VALUES (%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id", (key, was["id"], pub, uses)).fetchone():
            raise No(409, "This phone already has an account. Log in")
        c.execute("DELETE FROM seller_links WHERE seller=%s", (was["id"],))
        return dict(c.execute("SELECT id, name, email, phone, round FROM sellers WHERE id=%s", (was["id"],)).fetchone())
