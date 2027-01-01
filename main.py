"""LOCAPA server: the homepage, the Sell page, and the sellers' own page behind their phone's lock.

Settings, only ever in the server's settings: DATABASE_URL (LOCAPA's own database), LOCAPA_SECRET (signs the login
cookie), SITE (the public address the keys belong to), and optionally EMAIL_KEY and EMAIL_ACCOUNT for sign-in links.
Without the database or the secret the homepage still works and selling answers 503.
"""
import json
import os
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import HTMLResponse, JSONResponse, Response

import accounts
import parts

BASE = Path(__file__).parent
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)


def _page(name, headers=None):
    return HTMLResponse((BASE / name).read_text(encoding="utf-8"), headers=headers)


@app.get("/")
def home():
    return _page("index.html")


@app.get("/sell")
def sell():
    return _page("sell.html", {"X-Frame-Options": "DENY", "Cache-Control": "private, no-store"})


@app.get("/health")
def health():
    return {"ok": True}


def _secret():
    return os.environ.get("LOCAPA_SECRET", "")


def _address(request):
    ahead = request.headers.get("x-forwarded-for", "").split(",")[0].strip()[:55]
    return ahead or (request.client.host if request.client else "?")


def _whose(request):
    return accounts.read(_secret(), request.cookies.get(accounts.COOKIE))


async def _sell(request, work, login=False, most=13_000, need=True):
    """One door for everything under /api/sell: only our own page may ask, answers are never kept by a browser."""
    if need and not (_secret() and os.environ.get("DATABASE_URL") and accounts.RP):
        raise HTTPException(503, "Selling is not set up yet")
    if request.method == "POST" and accounts.ORIGINS and request.headers.get("origin") not in accounts.ORIGINS:
        raise HTTPException(403, "Open %s/sell" % accounts.RP)
    try:
        length = int(request.headers.get("content-length") or 0)
    except ValueError:
        length = most + 1
    if length > most:
        raise HTTPException(413, "That is too big")
    d = {}
    if request.method == "POST":
        body = b""
        async for piece in request.stream():
            body += piece
            if len(body) > most:
                raise HTTPException(413, "That is too big")
        try:
            d = json.loads(body or b"{}")
            if not isinstance(d, dict):
                raise ValueError
        except ValueError:
            raise HTTPException(400, "That could not be read")
    try:
        got = await run_in_threadpool(work, d)
    except accounts.No as e:
        raise HTTPException(e.status, e.text)
    except Exception as e:
        print("[sell] %s" % type(e).__name__)
        raise HTTPException(503, "Our side did not answer. Try again")
    resp = JSONResponse(accounts.shown(got) if login else got, headers={"Cache-Control": "no-store"})
    if login:
        resp.set_cookie(accounts.COOKIE, accounts.note(_secret(), got), max_age=accounts.DAYS * 86400, httponly=True, secure=True, samesite="lax", path="/")
    return resp


def _gone(resp):
    resp.delete_cookie(accounts.COOKIE, path="/", httponly=True, secure=True, samesite="lax")
    return resp


@app.post("/api/sell/join/start")
async def join_start(request: Request):
    return await _sell(request, lambda d: accounts.join_start(d, _address(request)))


@app.post("/api/sell/join")
async def join(request: Request):
    return await _sell(request, lambda d: accounts.join(d, _address(request)), login=True)


@app.post("/api/sell/open/start")
async def open_start(request: Request):
    return await _sell(request, lambda d: accounts.open_start(d, _address(request)))


@app.post("/api/sell/open")
async def open_(request: Request):
    return await _sell(request, lambda d: accounts.enter(d, _address(request)), login=True)


@app.post("/api/sell/link")
async def link(request: Request):
    return await _sell(request, lambda d: accounts.link_ask(d, _address(request)))


@app.post("/api/sell/link/open")
async def link_open(request: Request):
    return await _sell(request, lambda d: accounts.link_open(d, _address(request)), login=True)


@app.post("/api/sell/lost")
async def lost(request: Request):
    return await _sell(request, lambda d: accounts.lost(d, _address(request)), login=True)


@app.post("/api/sell/add/start")
async def add_start(request: Request):
    return await _sell(request, lambda d: accounts.add_start(d, _address(request)))


@app.post("/api/sell/add")
async def add(request: Request):
    return await _sell(request, lambda d: accounts.add(d, _address(request)), login=True)


@app.get("/api/sell/me")
async def me(request: Request):
    return await _sell(request, lambda d: parts.page(accounts.me(_whose(request))))


@app.post("/api/sell/part")
async def part(request: Request):
    return await _sell(request, lambda d: parts.save(accounts.me(_whose(request)), d), most=3_000_000)


@app.post("/api/sell/part/sold")
async def part_sold(request: Request):
    return await _sell(request, lambda d: parts.sold(accounts.me(_whose(request)), d))


@app.post("/api/sell/part/delete")
async def part_delete(request: Request):
    return await _sell(request, lambda d: parts.delete(accounts.me(_whose(request)), d))


@app.post("/api/sell/out")
async def out(request: Request):
    return _gone(await _sell(request, lambda d: {}, need=False))


@app.post("/api/sell/delete")
async def delete(request: Request):
    return _gone(await _sell(request, lambda d: accounts.remove(_whose(request))))


@app.get("/photo/{pid}/{size}")
async def photo(request: Request, pid: str, size: str):
    who = _whose(request)
    seller_id = None
    if who and _secret() and os.environ.get("DATABASE_URL"):
        try:
            seller_id = await run_in_threadpool(lambda: accounts.me(who)["id"])
        except Exception:
            seller_id = None                                               # an old login opens nothing private
    try:
        data, live = await run_in_threadpool(parts.photo, pid, size, seller_id)
    except accounts.No as e:
        raise HTTPException(e.status, e.text)
    except Exception as e:
        print("[sell] %s" % type(e).__name__)
        raise HTTPException(404, "That photo is gone")
    return Response(data, media_type="image/jpeg", headers={
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "public, max-age=86400" if live else "private, no-store"})
