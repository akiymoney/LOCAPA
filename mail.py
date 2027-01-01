"""The one email LOCAPA writes for now, through Cloudflare: a sign-in link the seller just asked for.

Two settings turn it on, only ever in the server's settings: EMAIL_KEY (a key that can only send) and EMAIL_ACCOUNT.
Without them nothing is sent and nothing breaks. An email that fails never stops what it was about; the log says
that one failed, never to whom. SITE says where the link leads and whose name is on the letter.
"""
import html
import json
import os
import threading
import urllib.error
import urllib.request
from urllib.parse import urlparse

API = "https://api.cloudflare.com/client/v4/accounts/%s/email/sending/send"


def site():
    return os.environ.get("SITE", "").strip().rstrip("/")


def host():
    """The public name without www, or '' when SITE is not set right."""
    h = (urlparse(site()).hostname or "").lower()
    return h[4:] if h.startswith("www.") else h


def on():
    return bool(os.environ.get("EMAIL_KEY") and os.environ.get("EMAIL_ACCOUNT") and host())


def letter(head, lines, button=None):
    """The same words twice: plain, and dressed. Everything a stranger typed is only ever text."""
    e = html.escape
    plain = "\n\n".join([head, *lines] + (["%s: %s" % button] if button else []) + ["LOCAPA"])
    p = "".join('<p style="margin:13px 0 0;font-size:17px;line-height:1.6;color:#8db5ab">%s</p>' % e(x) for x in lines)
    b = '<a href="%s" style="display:inline-block;margin-top:34px;padding:13px 34px;border-radius:34px;background:#6ef4d3;color:#04130e;font-size:17px;font-weight:700;text-decoration:none">%s</a>' % (e(button[1]), e(button[0])) if button else ""
    return plain, ('<!doctype html><html lang="en"><body style="margin:0;background:#07100f"><div style="max-width:610px;margin:auto;padding:34px 21px;background:#07100f;color:#eafaf6;font-family:Manrope,-apple-system,Segoe UI,Roboto,sans-serif">'
                   '<div style="color:#6ef4d3;font-weight:600">LOCAPA</div><h1 style="margin:34px 0 0;font-size:34px;line-height:1.1;color:#eafaf6">%s</h1>%s%s</div></body></html>' % (e(head), p, b))


def _post(to, subject, plain, dressed):
    frm = {"address": "hello@" + host(), "name": "LOCAPA"}
    body = json.dumps({"to": to, "from": frm, "reply_to": "info@" + host(), "subject": subject, "text": plain, "html": dressed}).encode()
    q = urllib.request.Request(API % os.environ.get("EMAIL_ACCOUNT", "").strip(), body, {"Authorization": "Bearer " + os.environ.get("EMAIL_KEY", "").strip(), "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(q, timeout=21):
            pass
    except urllib.error.HTTPError as e:
        print("[mail] not sent: %s" % e.code)
    except OSError as e:
        print("[mail] not sent: %s" % type(e).__name__)


def send(to, subject, head, lines, button=None):
    """Off it goes, and nobody waits for it."""
    if on():
        threading.Thread(target=_post, args=(to, " ".join(subject.split())[:144], *letter(head, lines, button)), daemon=True).start()


def link(to, token, minutes):
    send(to, "Your link to LOCAPA", "Here is your way in.", ["This link works once, for %d minutes. If you did not ask for it, do nothing: nobody gets in without it." % minutes], ("Open my page", site() + "/sell#in=" + token))
