"""Sell: a phone made of code opens the door, a seller's parts stay theirs, and every rule is checked again on the server."""
import base64
import datetime
import hashlib
import json
import os
import sqlite3
import struct
import time
from pathlib import Path

os.environ["SITE"] = "https://www.locapa.com"
os.environ["LOCAPA_SECRET"] = "test-secret"
os.environ.pop("DATABASE_URL", None)
os.environ.pop("EMAIL_KEY", None)
os.environ.pop("EMAIL_ACCOUNT", None)

import accounts as A
import mail
import parts as P

HERE = Path(__file__).resolve().parent
SITE = "https://www.locapa.com"
assert A.RP == "locapa.com" and A.ORIGINS == (SITE, "https://locapa.com")
assert mail.host() == "locapa.com" and not mail.on()


def no(status, f, *a):
    try:
        f(*a)
    except A.No as e:
        assert e.status == status, (e.status, e.text)
        return e.text
    raise AssertionError("allowed")


no(503, A._open)                                                                   # no database: said plainly


class Db:
    """A real little database that takes the same questions, starting empty."""
    file = sqlite3.connect(":memory:", check_same_thread=False)
    file.row_factory = lambda c, r: {d[0]: v for d, v in zip(c.description, r)}
    made = False

    def __init__(self):
        if not Db.made:
            for q in A.TABLES:
                self.execute(q)
            Db.made = True
            Db.file.commit()

    def execute(self, q, a=()):
        q = (q.replace("%s", "?").replace("bytea", "blob")
              .replace("timestamptz NOT NULL DEFAULT now()", "text NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))"))
        return Db.file.execute(q, a)

    def commit(self):
        Db.file.commit()

    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, t, *_):
        Db.file.rollback() if t else Db.file.commit()


Db.file.execute("PRAGMA foreign_keys=ON")
A._open = Db
os.environ["DATABASE_URL"] = "postgres://unused-in-tests"                          # main only checks it is set; Db answers instead


class Phone:
    def __init__(self):
        from cryptography.hazmat.primitives.asymmetric import ec
        self.k = ec.generate_private_key(ec.SECP256R1())
        self.id, self.user = os.urandom(32), b""

    def say(self, kind, q, origin=SITE):
        return json.dumps({"type": kind, "challenge": q, "origin": origin, "crossOrigin": False}).encode()

    def state(self, flags=5):
        return hashlib.sha256(A.RP.encode()).digest() + bytes([flags]) + struct.pack(">I", 0)

    def make(self, o):
        from cryptography.hazmat.primitives import serialization
        self.user = A._raw(o["user"]["id"])
        pub = self.k.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        return {"client": A.b64(self.say("webauthn.create", o["challenge"])),
                "auth": A.b64(self.state(0x45) + bytes(16) + struct.pack(">H", 32) + self.id + b"\xa0"), "pub": A.b64(pub)}

    def open(self, o):
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import ec
        c, a = self.say("webauthn.get", o["challenge"]), self.state()
        sig = self.k.sign(a + hashlib.sha256(c).digest(), ec.ECDSA(hashes.SHA256()))
        return {"id": A.b64(self.id), "client": A.b64(c), "auth": A.b64(a), "sig": A.b64(sig), "user": A.b64(self.user)}


def fresh():
    A._hits.clear()


def join(email="one@shop.example", name="One Shop", phone="(713) 555-0100"):
    fresh()
    o = A.join_start({"name": name, "email": email, "phone": phone}, "1")
    p = Phone()
    return p, A.join(p.make(o), "1")


# what may be typed
for d, say in (({"name": "", "email": "a@b.co", "phone": "7135550100"}, "Your name or shop, please"),
               ({"name": "x" * 56, "email": "a@b.co", "phone": "7135550100"}, "Your name or shop, please"),
               ({"name": "A", "email": "a@b", "phone": "7135550100"}, "That email does not look right"),
               ({"name": "A", "email": "a@b.co", "phone": "555-0100"}, "That phone number does not look right"),
               ({"name": "A", "email": "a@b.co", "phone": "0135550100"}, "That phone number does not look right"),
               ({"name": "A", "email": "a@b.co", "phone": "+44 20 7946 0958"}, "That phone number does not look right")):
    fresh()
    assert no(400, A.join_start, d, "1") == say
fresh()
o = A.join_start({"name": " One   Shop ", "email": " One@Shop.example ", "phone": "+1 713.555.0100"}, "1")
assert o["rp"] == {"id": "locapa.com", "name": "LOCAPA"} and o["user"]["displayName"] == "One Shop"
phone1 = Phone()
one = A.join(phone1.make(o), "1")
assert one["phone"] == "7135550100" and A.shown(one)["phone"] == "(713) 555-0100"
assert A.enter(phone1.open(A.open_start({}, "1")), "1") == one
fresh()
no(409, A.join_start, {"name": "Again", "email": "one@shop.example", "phone": "7135550101"}, "1")
no(404, A.enter, Phone().open(A.open_start({}, "1")), "1")                         # a phone nobody knows
who = A.read("test-secret", A.note("test-secret", one))
assert who == (one["id"], 1) and A.me(who)["email"] == "one@shop.example"
assert A.read("other", A.note("test-secret", one)) is None and A.read("test-secret", "x") is None
phone2, two = join("two@shop.example", "Two Shop", "8325550102")

# parts: the happy road
def pic(n=100):
    raw = b"\xff\xd8\xff" + bytes([n % 251]) * (n - 3)
    return "data:image/jpeg;base64," + base64.b64encode(raw).decode()


def part(**x):
    d = {"id": "", "title": "Alternator", "category": "Electrical", "make": "Ford", "model": "F-150",
         "from": 2015, "to": 2020, "price": 89, "county": "Harris", "note": "Pulled from a running truck.",
         "photos": [{"big": pic(1000), "small": pic(200)}, {"big": pic(900), "small": pic(190)}]}
    d.update(x)
    return d


mine = P.save(one, part())
assert mine["name"] == "One Shop" and mine["phone"] == "(713) 555-0100" and len(mine["parts"]) == 1
p1 = mine["parts"][0]
assert p1["state"] == "waiting" and p1["from"] == 2015 and len(p1["photos"]) == 2
assert p1["photos"][0]["small"] == "/photo/%s/small" % p1["photos"][0]["id"]
data, live = P.photo(p1["photos"][0]["id"], "small", one["id"])
assert data[:3] == b"\xff\xd8\xff" and not live
no(404, P.photo, p1["photos"][0]["id"], "small", None)                             # not live: nobody else
no(404, P.photo, p1["photos"][0]["id"], "small", two["id"])
no(404, P.photo, p1["photos"][0]["id"], "huge", one["id"])
time.sleep(0.02)
mine = P.save(one, part(title="Headlight", category="Lights"))
assert [p["title"] for p in mine["parts"]] == ["Headlight", "Alternator"]          # newest first
p2 = mine["parts"][0]
P.delete(one, {"id": p2["id"]})
assert [p["title"] for p in P.page(one)["parts"]] == ["Alternator"]
no(404, P.photo, p2["photos"][0]["id"], "big", one["id"])                          # its photos went with it

# every rule in the spec, checked again here
year = datetime.date.today().year
for bad in (part(title=""), part(title="x" * 56), part(category="Engines "), part(category="Wings"),
            part(make=""), part(make="x" * 35), part(model=""), part(model="x" * 35),
            part(**{"from": 1899}), part(**{"from": year + 3}), part(**{"to": year + 3}),
            part(**{"from": 2021, "to": 2020}), part(**{"from": "2015"}), part(price=0), part(price=100000),
            part(price=89.5), part(price=True), part(county="Travis"), part(note="x" * 234),
            part(photos=[]), part(photos=[{"big": pic(), "small": pic()}] * 6),
            part(photos=[{"keep": "nope"}]), part(photos=[{"big": pic(), "small": "data:image/png;base64,AAAA"}]),
            part(photos=[{"big": "data:image/jpeg;base64,AAAA", "small": pic()}]),
            part(photos=[{"big": pic(P.BIG + 1), "small": pic()}]), part(photos=[{"big": pic(), "small": pic(P.SMALL + 1)}]),
            part(photos=[{"big": pic(), "small": pic(), "keep": "x"}]), part(photos=["x"])):
    no(400, P.save, one, bad)
ok = P._checked(part(title="x" * 55, make="x" * 34, note="x" * 233, price=99999, **{"from": 1900, "to": year + 2},
                     photos=[{"big": pic(P.BIG), "small": pic(P.SMALL)}]))
assert ok[0]["price"] == 99999 and len(ok[1][0]["big"]) == P.BIG
for cat in P.CATS:
    P._checked(part(category=cat))
for county in P.COUNTIES:
    P._checked(part(county=county))
assert len(P.CATS) == 9 and len(P.COUNTIES) == 8

# one seller cannot see or change another's part
theirs = P.save(two, part(title="Transmission", category="Transmissions"))["parts"][0]
no(404, P.save, one, part(id=theirs["id"]))
no(404, P.sold, one, {"id": theirs["id"]})
no(404, P.delete, one, {"id": theirs["id"]})
no(400, P.save, one, part(id=p1["id"], photos=[{"keep": theirs["photos"][0]["id"]}]))
assert P.page(one)["parts"][0]["title"] == "Alternator"

# edit keeps, drops and reorders photos, and waits again
Db().execute("UPDATE parts SET state='live', said='old reason' WHERE id=?", (p1["id"],)); Db.file.commit()
data, live = P.photo(p1["photos"][0]["id"], "big", None)
assert live                                                                        # live photos are public
keep = p1["photos"][1]["id"]
mine = P.save(one, part(id=p1["id"], title="Alternator, tested", photos=[{"keep": keep}, {"big": pic(800), "small": pic(180)}]))
p1 = mine["parts"][0]
assert p1["state"] == "waiting" and p1["said"] == "" and p1["photos"][0]["id"] == keep and len(p1["photos"]) == 2
no(400, P.save, one, part(id=p1["id"], photos=[{"keep": keep}, {"keep": keep}]))
no(409, P.sold, one, {"id": p1["id"]})                                             # only a live part can be sold
Db().execute("UPDATE parts SET state='live' WHERE id=?", (p1["id"],)); Db.file.commit()
assert P.sold(one, {"id": p1["id"]})["parts"][0]["state"] == "sold"
no(409, P.save, one, part(id=p1["id"]))                                            # a sold part cannot be edited
no(409, P.sold, one, {"id": p1["id"]})

# the email link: once, and a lost phone is locked out
fresh()
assert no(503, A.link_ask, {"email": "one@shop.example"}, "1") == "Email is not set up yet"
sent = []
A.mail.on = lambda: True
real_link = mail.link
A.mail.link = lambda to, token, minutes: sent.append((to, token, minutes))
fresh()
assert A.link_ask({"email": "nobody@shop.example"}, "1") == {} and not sent        # same answer either way
fresh()
assert A.link_ask({"email": "one@shop.example"}, "1") == {} and sent[0][0] == "one@shop.example" and sent[0][2] == 13
back = A.link_open({"link": sent[0][1]}, "1")
assert back["id"] == one["id"] and back["fresh"]
no(403, A.link_open, {"link": sent[0][1]}, "1")                                    # never twice
one = A.lost({"fresh": back["fresh"]}, "1")
assert one["round"] == 2
no(401, A.me, who)                                                                 # every old login ends
fresh()
no(404, A.enter, phone1.open(A.open_start({}, "1")), "1")                          # and the lost key with it
new_phone = Phone()
one = A.add({**new_phone.make(A.add_start({"fresh": back["fresh"]}, "1")), "fresh": back["fresh"]}, "1")
assert A.enter(new_phone.open(A.open_start({}, "1")), "1")["id"] == one["id"]
letters = []
mail.send = lambda *a: letters.append(a)
os.environ["EMAIL_KEY"] = os.environ["EMAIL_ACCOUNT"] = "x"
real_link("one@shop.example", "tok", 13)
assert letters and letters[0][4] == ("Open my page", SITE + "/sell#in=tok")
del os.environ["EMAIL_KEY"], os.environ["EMAIL_ACCOUNT"]

# the doors in main.py
from fastapi.testclient import TestClient
import main

del os.environ["LOCAPA_SECRET"]
c = TestClient(main.app, base_url=SITE)
assert c.get("/").status_code == 200 and c.get("/health").json() == {"ok": True}
assert c.get("/api/sell/me").status_code == 503                                    # no secret: selling is off, the homepage is not
os.environ["LOCAPA_SECRET"] = "test-secret"
r = c.get("/sell")
assert r.status_code == 200 and r.headers["x-frame-options"] == "DENY"
assert c.get("/nope").status_code == 404 and c.get("/docs").status_code == 404
assert c.post("/api/sell/open/start", json={}, headers={"Origin": "https://evil.example"}).status_code == 403
assert c.post("/api/sell/open/start", json={}).status_code == 403                   # no origin, no answer
assert c.get("/api/sell/me").status_code == 401
c.cookies.set(A.COOKIE, A.note("test-secret", one))
me = c.get("/api/sell/me")
assert me.status_code == 200 and me.headers["cache-control"] == "no-store" and me.json()["parts"][0]["state"] == "sold"
big = c.post("/api/sell/part", content=b"x" * 3_000_001, headers={"Origin": SITE, "Content-Type": "application/json"})
assert big.status_code == 413
made = c.post("/api/sell/part", json=part(title="Wheel", category="Wheels & tires"), headers={"Origin": SITE})
assert made.status_code == 200 and made.json()["parts"][0]["title"] == "Wheel"
shot = made.json()["parts"][0]["photos"][0]["small"]
r = c.get(shot)
assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg" and r.headers["x-content-type-options"] == "nosniff"
assert r.headers["cache-control"] == "private, no-store"
assert TestClient(main.app, base_url=SITE).get(shot).status_code == 404
out = c.post("/api/sell/out", json={}, headers={"Origin": SITE})
assert out.status_code == 200 and "locapa_seller=" in out.headers["set-cookie"]
c.cookies.set(A.COOKIE, A.note("test-secret", two))
gone = c.post("/api/sell/delete", json={}, headers={"Origin": SITE})
assert gone.status_code == 200
assert not Db().execute("SELECT 1 AS x FROM sellers WHERE id=?", (two["id"],)).fetchone()
assert not Db().execute("SELECT 1 AS x FROM parts WHERE seller=?", (two["id"],)).fetchone()
assert not Db().execute("SELECT 1 AS x FROM part_photos WHERE part=?", (theirs["id"],)).fetchone()
assert not Db().execute("SELECT 1 AS x FROM seller_keys WHERE seller=?", (two["id"],)).fetchone()

# the pages and the box it ships in
home = (HERE / "index.html").read_text(encoding="utf-8")
assert "Take a photo, name your price. Buyers near you call or text." in home and '<a class="btn" href="/sell">' in home
assert "Seller registration is coming soon." not in home
assert 'fetch(\'/api/sell/\' + u' in (HERE / "sell.html").read_text(encoding="utf-8") or "/api/sell/" in (HERE / "sell.html").read_text(encoding="utf-8")
docker = (HERE / "Dockerfile").read_text()
assert "python:3.11-slim" in docker and "uvicorn main:app" in docker and "${PORT:-10000}" in docker
assert (HERE / "requirements.txt").read_text().split() == ["fastapi", "uvicorn[standard]", "psycopg[binary]", "cryptography"]
assert "print(" not in (HERE / "accounts.py").read_text() and "print(" not in (HERE / "parts.py").read_text()
print("sell: ok")
