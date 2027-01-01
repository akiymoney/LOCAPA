"""A seller's parts and their photos. Nothing here is public yet: a new part waits, and so does an edited one.

The page makes the photos small before sending, which also removes where they were taken. The server checks everything
again anyway. Photos are kept in the database, in a table of their own so lists never load them, and all reading and
writing goes through this file, so they can move to a bucket later without the rest noticing.
"""
import base64
import binascii
import datetime
import secrets
import threading

import accounts
from accounts import No

CATS = ("Engines", "Transmissions", "Body panels", "Lights", "Electrical", "Interior", "Wheels & tires", "Suspension & brakes", "Cooling & A/C")
COUNTIES = ("Harris", "Brazoria", "Chambers", "Fort Bend", "Galveston", "Liberty", "Montgomery", "Waller")
MOST, BIG, SMALL = 5, 377 * 1024, 55 * 1024                                # photos per part; bytes each, big and small
TABLES = ("""CREATE TABLE IF NOT EXISTS parts (id text PRIMARY KEY, seller text NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
 title text NOT NULL, category text NOT NULL, make text NOT NULL, model text NOT NULL, from_year integer NOT NULL,
 to_year integer NOT NULL, price integer NOT NULL, county text NOT NULL, note text NOT NULL DEFAULT '',
 state text NOT NULL DEFAULT 'waiting', said text NOT NULL DEFAULT '', made timestamptz NOT NULL DEFAULT now())""",
          """CREATE TABLE IF NOT EXISTS part_photos (id text PRIMARY KEY, part text NOT NULL REFERENCES parts(id) ON DELETE CASCADE,
 pos integer NOT NULL, small bytea NOT NULL, big bytea NOT NULL, made timestamptz NOT NULL DEFAULT now())""",
          "CREATE INDEX IF NOT EXISTS parts_seller ON parts (seller, made DESC)",
          "CREATE INDEX IF NOT EXISTS part_photos_part ON part_photos (part, pos)")


_lock = threading.Lock()
_ready = [False]


def _ensure(c):
    if _ready[0]:
        return
    with _lock:                                                            # one first visitor makes the tables; the rest wait
        if not _ready[0]:
            for q in TABLES:
                c.execute(q)
            c.commit()
            _ready[0] = True


def _text(d, key, most, say, least=1):
    v = d.get(key)
    if not isinstance(v, str):
        raise No(400, say)
    v = " ".join(v.split()) if key != "note" else v.strip()
    if not least <= len(v) <= most:
        raise No(400, say)
    return v


def _whole(d, key, low, high, say):
    v = d.get(key)
    if not isinstance(v, int) or isinstance(v, bool) or not low <= v <= high:
        raise No(400, say)
    return v


def _picture(v, most):
    """One photo as the page sends it: a JPEG, small enough, and nothing else."""
    if not isinstance(v, str) or not v.startswith("data:image/jpeg;base64,"):
        raise No(400, "That photo could not be read")
    try:
        got = base64.b64decode(v[23:], validate=True)
    except (binascii.Error, ValueError):
        raise No(400, "That photo could not be read")
    if len(got) > most:
        raise No(400, "That photo is too big")
    if got[:3] != b"\xff\xd8\xff":
        raise No(400, "That photo could not be read")
    return got


def _checked(d):
    """Everything the page sent, checked again here. What comes back is ready to keep, photos and all."""
    if not isinstance(d, dict):
        raise No(400, "That could not be read")
    year = datetime.date.today().year + 2                                  # next year plus one, as the page allows
    part = {"title": _text(d, "title", 55, "What part is it?"),
            "category": d.get("category"),
            "make": _text(d, "make", 34, "Which make does it fit?"),
            "model": _text(d, "model", 34, "Which model does it fit?"),
            "from": _whole(d, "from", 1900, year, "The first year it fits, like 2015"),
            "to": _whole(d, "to", 1900, year, "The last year it fits, like 2020"),
            "price": _whole(d, "price", 1, 99999, "A price in whole dollars, please"),
            "county": d.get("county"),
            "note": _text(d, "note", 233, "That note is too long", least=0) if d.get("note") is not None else ""}
    if part["category"] not in CATS:
        raise No(400, "Pick a category")
    if part["county"] not in COUNTIES:
        raise No(400, "Pick your county")
    if part["from"] > part["to"]:
        raise No(400, "The last year it fits, like 2020")
    pics = d.get("photos")
    if not isinstance(pics, list) or not 1 <= len(pics) <= MOST:
        raise No(400, "Add a photo first" if not pics else "Five photos is the most")
    photos, kept = [], set()
    for p in pics:
        if not isinstance(p, dict):
            raise No(400, "That photo could not be read")
        if set(p) == {"keep"}:
            if not isinstance(p["keep"], str) or not p["keep"] or p["keep"] in kept:
                raise No(400, "That photo could not be read")
            kept.add(p["keep"])
            photos.append({"keep": p["keep"]})
        elif set(p) == {"big", "small"}:
            photos.append({"big": _picture(p["big"], BIG), "small": _picture(p["small"], SMALL)})
        else:
            raise No(400, "That photo could not be read")
    return part, photos


def _shown(c, seller):
    """The seller's own page: who they are, and their parts, newest first. Photo addresses, never the photos."""
    rows = c.execute("SELECT id, title, category, make, model, from_year, to_year, price, county, note, state, said "
                     "FROM parts WHERE seller=%s ORDER BY made DESC, id DESC", (seller["id"],)).fetchall()
    pics = {}
    if rows:
        for p in c.execute("SELECT ph.id, ph.part FROM part_photos ph JOIN parts pa ON pa.id=ph.part WHERE pa.seller=%s ORDER BY ph.pos", (seller["id"],)).fetchall():
            pics.setdefault(p["part"], []).append({"id": p["id"], "small": "/photo/%s/small" % p["id"], "big": "/photo/%s/big" % p["id"]})
    return {"name": seller["name"], "email": seller["email"], "phone": accounts.shown_phone(seller["phone"]),
            "parts": [{"id": r["id"], "title": r["title"], "category": r["category"], "make": r["make"], "model": r["model"],
                       "from": r["from_year"], "to": r["to_year"], "price": r["price"], "county": r["county"], "note": r["note"],
                       "state": r["state"], "said": r["said"], "photos": pics.get(r["id"], [])} for r in rows]}


def page(seller):
    with accounts._open() as c:
        _ensure(c)
        return _shown(c, seller)


def _own(c, seller, d):
    """One of this seller's parts, or nothing. Somebody else's part is not there at all."""
    pid = d.get("id") if isinstance(d, dict) else None
    row = c.execute("SELECT id, state FROM parts WHERE id=%s AND seller=%s", (pid, seller["id"])).fetchone() if isinstance(pid, str) and pid else None
    if not row:
        raise No(404, "That part is gone")
    return row


def save(seller, d):
    part, photos = _checked(d)
    pid = d.get("id")
    if pid is not None and not isinstance(pid, str):
        raise No(404, "That part is gone")
    with accounts._open() as c:
        _ensure(c)
        if pid:
            was = _own(c, seller, d)
            if was["state"] == "sold":
                raise No(409, "A sold part cannot be changed")
            mine = {r["id"] for r in c.execute("SELECT id FROM part_photos WHERE part=%s", (pid,)).fetchall()}
            if any("keep" in p and p["keep"] not in mine for p in photos):
                raise No(400, "That photo could not be read")
            c.execute("UPDATE parts SET title=%s, category=%s, make=%s, model=%s, from_year=%s, to_year=%s, price=%s, county=%s, note=%s, "
                      "state='waiting', said='' WHERE id=%s AND seller=%s",
                      (part["title"], part["category"], part["make"], part["model"], part["from"], part["to"], part["price"],
                       part["county"], part["note"], pid, seller["id"]))
        else:
            if any("keep" in p for p in photos):
                raise No(400, "That photo could not be read")
            pid = secrets.token_hex(16)
            c.execute("INSERT INTO parts (id,seller,title,category,make,model,from_year,to_year,price,county,note) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                      (pid, seller["id"], part["title"], part["category"], part["make"], part["model"], part["from"], part["to"],
                       part["price"], part["county"], part["note"]))
        keep = [p["keep"] for p in photos if "keep" in p]
        if keep:
            c.execute("DELETE FROM part_photos WHERE part=%s AND id NOT IN (%s)" % ("%s", ",".join(["%s"] * len(keep))), (pid, *keep))
        else:
            c.execute("DELETE FROM part_photos WHERE part=%s", (pid,))
        for pos, p in enumerate(photos):
            if "keep" in p:
                c.execute("UPDATE part_photos SET pos=%s WHERE id=%s AND part=%s", (pos, p["keep"], pid))
            else:
                c.execute("INSERT INTO part_photos (id,part,pos,small,big) VALUES (%s,%s,%s,%s,%s)",
                          (accounts.b64(secrets.token_bytes(24)), pid, pos, p["small"], p["big"]))
        return _shown(c, seller)


def sold(seller, d):
    with accounts._open() as c:
        _ensure(c)
        was = _own(c, seller, d)
        if was["state"] != "live":
            raise No(409, "Only a live part can be marked sold")
        c.execute("UPDATE parts SET state='sold' WHERE id=%s AND seller=%s", (was["id"], seller["id"]))
        return _shown(c, seller)


def delete(seller, d):
    with accounts._open() as c:
        _ensure(c)
        was = _own(c, seller, d)
        c.execute("DELETE FROM parts WHERE id=%s AND seller=%s", (was["id"], seller["id"]))   # its photos go with it
        return _shown(c, seller)


def photo(pid, size, seller_id):
    """One photo's bytes, and whether it is live. While a part is not live, only its seller may open its photos."""
    if size not in ("small", "big") or not isinstance(pid, str) or not pid:
        raise No(404, "That photo is gone")
    with accounts._open() as c:
        _ensure(c)
        row = c.execute("SELECT pa.state, pa.seller, ph.%s AS bytes FROM part_photos ph JOIN parts pa ON pa.id=ph.part WHERE ph.id=%%s" % size, (pid,)).fetchone()
    if not row or row["state"] != "live" and row["seller"] != seller_id:
        raise No(404, "That photo is gone")
    return bytes(row["bytes"]), row["state"] == "live"
