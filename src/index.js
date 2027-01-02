// LOCAPA Worker: the sellers' own page behind their phone's lock, the owner's approval desk, and the
// buyers' open search. Cloudflare itself serves /, /sell, /desk, /find and /part from public/; this
// Worker gets everything else: /api/sell/*, /api/desk*, /api/capa*, /api/parts, /api/part, /photo/*, /health, and
// 404 for the rest.
//
// Settings, only ever in the Worker's secrets: DATABASE_URL (LOCAPA's own database), LOCAPA_SECRET (signs
// the login cookie), and optionally EMAIL_KEY and EMAIL_ACCOUNT for sign-in links. The address comes from
// the request. Without the database or the secret, selling answers 503 and the pages still work.
import * as accounts from "./accounts.js";
import * as capa from "./capa.js";
import * as chat from "./chat.js";
import * as parts from "./parts.js";
import { No } from "./accounts.js";

export { Live } from "./live.js";

function context(request, env, ctx) {
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  const rp = host.startsWith("www.") ? host.slice(4) : host;
  const local = rp === "localhost" || rp === "127.0.0.1";
  const origins = [`https://www.${rp}`, `https://${rp}`];
  // On localhost only, http too, on whatever port the local server chose.
  const originOk = (origin) => origins.includes(origin)
    || (local && new RegExp(`^https?://(www\\.)?${rp.replace(/\./g, "\\.")}(:\\d+)?$`).test(origin || ""));
  return {
    env,
    rp,
    origins,
    originOk,
    origin: url.origin,
    local,
    address: (request.headers.get("cf-connecting-ip") || "?").slice(0, 55), // never X-Forwarded-For: anyone can write that
    photos: env.PHOTOS,
    waitUntil: (p) => ctx.waitUntil(p),
    cookies: [],
    sql: null,
  };
}

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
});
const fail = (e) => {
  if (e instanceof No) return json({ detail: e.text }, e.status);
  console.log("[sell] %s", e && e.name ? e.name : "Error");
  return json({ detail: "Our side did not answer. Try again" }, 503);
};

async function body(request, most) {
  const length = Number(request.headers.get("content-length") || 0);
  if (!Number.isFinite(length) || length > most) throw new No(413, "That is too big");
  const chunks = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > most) { await reader.cancel().catch(() => {}); throw new No(413, "That is too big"); }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.length; }
  return bytes;
}

async function sell(request, c, work, { login = false, most = 13000, need = true, form = false } = {}) {
  // One door for everything under /api/sell: only our own page may ask, answers are never kept by a browser.
  if (need && !(c.env.LOCAPA_SECRET && c.env.DATABASE_URL)) throw new No(503, "Selling is not set up yet");
  if (request.method === "POST" && !c.originOk(request.headers.get("origin"))) {
    throw new No(403, `Open ${c.rp}/sell`);
  }
  let d = {};
  if (form) {
    // The login is checked before the form is read: work receives a way to read it, not the form itself.
    const length = Number(request.headers.get("content-length") || 0);
    if (!Number.isFinite(length) || length > most) throw new No(413, "That is too big");
    d = async () => {
      const bytes = await body(request, most);
      try {
        return await new Response(bytes, { headers: request.headers }).formData();
      } catch {
        throw new No(400, "That could not be read");
      }
    };
  } else if (request.method === "POST") {
    const bytes = await body(request, most);
    try {
      d = JSON.parse(new TextDecoder().decode(bytes) || "{}");
      if (!d || typeof d !== "object" || Array.isArray(d)) throw 0;
    } catch {
      throw new No(400, "That could not be read");
    }
  }
  const got = await work(d);
  const headers = {};
  const respCookies = [...(c.cookies || [])];
  if (login) {
    headers["Set-Cookie"] = `${accounts.COOKIE}=${await accounts.note(c.env.LOCAPA_SECRET, got)}; Max-Age=${accounts.DAYS * 86400}; Path=/; HttpOnly; ${c.local ? "" : "Secure; "}SameSite=Lax`;
  }
  const resp = json(login ? accounts.shown(got) : got, 200, headers);
  for (const value of respCookies) resp.headers.append("Set-Cookie", value);
  return resp;
}

const gone = (c, response) => {
  response.headers.append("Set-Cookie",
    `${accounts.COOKIE}=; Max-Age=0; Path=/; HttpOnly; ${c.local ? "" : "Secure; "}SameSite=Lax`);
  return response;
};

const cookie = (request, name = accounts.COOKIE) => {
  for (const piece of (request.headers.get("cookie") || "").split(";")) {
    const [k, ...v] = piece.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
};
const person = async (request, c) => chat.person(c, await whoOrNull(request, c), cookie(request, chat.BUYER_COOKIE));
const whose = (request, c) => accounts.read(c.env.LOCAPA_SECRET || "", cookie(request));
const seller = async (request, c) => accounts.me(c, await whose(request, c));
async function whoOrNull(request, c) {
  // Capa's login is optional: a good cookie gives who, a missing or old one means visitor, not 401.
  if (!(c.env.LOCAPA_SECRET && c.env.DATABASE_URL)) return null;
  try {
    return await seller(request, c);
  } catch (e) {
    if (e instanceof No) return null;
    throw e;
  }
}

// The doors that read a raw or small body themselves, because the login (and for the desk, the owner)
// is checked before the body is read. Origin first, as everywhere.
function ownPage(request, c) {
  if (!(c.env.LOCAPA_SECRET && c.env.DATABASE_URL)) throw new No(503, "Selling is not set up yet");
  if (!c.originOk(request.headers.get("origin"))) throw new No(403, `Open ${c.rp}/sell`);
}
async function owner(request, c) {
  const who = await seller(request, c); // 401 when not logged in
  if (!who.owner) throw new No(404, "Not Found"); // for everyone else the desk does not exist
  return who;
}
async function deskCall(request, c, work) {
  if (request.method === "POST") ownPage(request, c);
  else if (!(c.env.LOCAPA_SECRET && c.env.DATABASE_URL)) throw new No(503, "Selling is not set up yet");
  await owner(request, c);
  let d = {};
  if (request.method === "POST") {
    const bytes = await body(request, 13000);
    try {
      d = JSON.parse(new TextDecoder().decode(bytes) || "{}");
      if (!d || typeof d !== "object" || Array.isArray(d)) throw 0;
    } catch {
      throw new No(400, "That could not be read");
    }
  }
  return json(await work(d)); // no-store, as every answer here
}

const STUDIO_MOST = 987 * 1024;
async function studio(request, c) {
  // The cut-out: the photo streams to Cloudflare Images and the answer streams back. Nothing is read
  // into memory and nothing is kept. Anything wrong on that side is 503 and the page quietly uses
  // the original photo.
  ownPage(request, c);
  const who = await seller(request, c); // login first, before the body is read
  const length = Number(request.headers.get("content-length") || 0);
  if (!Number.isFinite(length) || length > STUDIO_MOST) throw new No(413, "That is too big");
  await accounts.calmStudio(c, who.id); // at most 55 an hour per seller, counted like photo uploads
  if (!c.env.IMAGES || !request.body) throw new No(503, "Our side did not answer. Try again");
  let seen = 0, tooBig = false;
  const counted = new TransformStream({
    transform(chunk, out) {
      seen += chunk.byteLength;
      if (seen > STUDIO_MOST) { tooBig = true; throw new No(413, "That is too big"); }
      out.enqueue(chunk);
    },
  });
  let answer;
  try {
    const cut = await c.env.IMAGES.input(request.body.pipeThrough(counted))
      .transform({ segment: "foreground" }).output({ format: "image/webp" });
    answer = cut.response();
  } catch (e) {
    if (tooBig || e instanceof No) throw new No(413, "That is too big");
    console.log("[sell] %s", e && e.name ? e.name : "Error");
    throw new No(503, "Our side did not answer. Try again");
  }
  if (!answer || !answer.ok || !answer.body) throw new No(503, "Our side did not answer. Try again");
  const headers = new Headers(answer.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(answer.body, { status: 200, headers });
}

const ROUTES = {
  "POST /api/sell/join/start": (r, c) => sell(r, c, (d) => accounts.joinStart(c, d)),
  "POST /api/sell/join": (r, c) => sell(r, c, (d) => accounts.join(c, d), { login: true }),
  "POST /api/sell/open/start": (r, c) => sell(r, c, () => accounts.openStart(c)),
  "POST /api/sell/open": (r, c) => sell(r, c, (d) => accounts.enter(c, d), { login: true }),
  "POST /api/sell/link": (r, c) => sell(r, c, (d) => accounts.linkAsk(c, d)),
  "POST /api/sell/link/open": (r, c) => sell(r, c, (d) => accounts.linkOpen(c, d), { login: true }),
  "POST /api/sell/lost": (r, c) => sell(r, c, (d) => accounts.lost(c, d), { login: true }),
  "POST /api/sell/add/start": (r, c) => sell(r, c, (d) => accounts.addStart(c, d)),
  "POST /api/sell/add": (r, c) => sell(r, c, (d) => accounts.add(c, d), { login: true }),
  "GET /api/sell/me": (r, c) => sell(r, c, async () => parts.page(c, await seller(r, c))),
  "POST /api/sell/studio": (r, c) => studio(r, c),
  "GET /api/desk": (r, c) => deskCall(r, c, () => parts.desk(c)),
  "POST /api/desk/live": (r, c) => deskCall(r, c, (d) => parts.deskLive(c, d)),
  "POST /api/desk/no": (r, c) => deskCall(r, c, (d) => parts.deskNo(c, d)),
  "POST /api/sell/photo": (r, c) => sell(r, c, async (readForm) => {
    const who = await seller(r, c); // login first, before reading the form
    return parts.upload(c, who, await readForm());
  }, { most: 500000, form: true }),
  "POST /api/sell/part": (r, c) => sell(r, c, async (d) => parts.save(c, await seller(r, c), d)),
  "POST /api/sell/part/sold": (r, c) => sell(r, c, async (d) => parts.sold(c, await seller(r, c), d)),
  "POST /api/sell/part/delete": (r, c) => sell(r, c, async (d) => parts.removePart(c, await seller(r, c), d)),
  "POST /api/sell/out": (r, c) => sell(r, c, () => ({}), { need: false }).then((resp) => gone(c, resp)),
  "POST /api/sell/delete": (r, c) => sell(r, c, async () => {
    const who = await whose(r, c);
    await accounts.me(c, who); // logged in, before anything goes
    await chat.forgetSeller(c, who[0]);
    return accounts.remove(c, who);
  }).then((resp) => gone(c, resp)),
  "GET /api/capa": (r, c) => sell(r, c, async () => {
    const who = await whoOrNull(r, c);
    if (who && c.env.DATABASE_URL) await person(r, c); // a visitor's chats join the account
    return capa.hello(c, who);
  }, { need: false }),
  "POST /api/capa": (r, c) => sell(r, c, async (d) => {
    const who = await whoOrNull(r, c);
    const me = c.env.DATABASE_URL && c.env.LOCAPA_SECRET ? await person(r, c) : null;
    return capa.talk(c, who, d, me);
  }, { most: 377 * 1024 }),
  "GET /api/chats/new": (r, c) => sell(r, c, async () => chat.fresh(c, await person(r, c))),
  "GET /api/chats": (r, c) => sell(r, c, async () => chat.list(c, await person(r, c))),
  "GET /api/chat": (r, c) => sell(r, c, async () =>
    chat.one(c, await person(r, c), new URL(r.url).searchParams)),
  "POST /api/chat/say": (r, c) => sell(r, c, async (d) => chat.say(c, await person(r, c), d)),
  "POST /api/chat/seen": (r, c) => sell(r, c, async (d) => chat.seen(c, await person(r, c), d)),
  "POST /api/chat/delete": (r, c) => sell(r, c, async (d) => chat.remove(c, await person(r, c), d)),
  "GET /api/push": (r, c) => sell(r, c, async () => chat.pushKey(c)),
  "POST /api/push": (r, c) => sell(r, c, async (d) => chat.pushAdd(c, await person(r, c), d)),
  "POST /api/capa/forget": (r, c) => sell(r, c, async (d) => capa.forget(c, await seller(r, c), d)),
};

async function photo(request, c, pid, size) {
  if (request.method !== "GET") throw new No(404, "Not Found");
  let sellerId = null, isOwner = false;
  if (c.env.LOCAPA_SECRET && c.env.DATABASE_URL) {
    try {
      const who = await seller(request, c);
      sellerId = who.id; isOwner = who.owner;
    } catch { sellerId = null; } // an old login opens nothing private
  }
  let live;
  try {
    live = await parts.photo(c, pid, size, sellerId, isOwner);
  } catch (e) {
    if (e instanceof No) throw e;
    console.log("[sell] %s", e && e.name ? e.name : "Error");
    throw new No(404, "That photo is gone");
  }
  const object = c.photos && await c.photos.get(`${pid}/${size}`).catch(() => null);
  if (!object) throw new No(404, "That photo is gone");
  return new Response(object.body, { // streamed from the bucket, never read into memory
    headers: {
      "Content-Type": "image/jpeg",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": live ? "public, max-age=86400" : "private, no-store",
    },
  });
}

async function openParts(request, c, work) {
  // The buyers' calls: no login, no cookie read, and no secret needed. Without a database, 503.
  if (!c.env.DATABASE_URL) throw new No(503, "Our side did not answer. Try again");
  return json(await work(new URL(request.url).searchParams), 200, { "Cache-Control": "public, max-age=55" });
}

async function live(request, c) {
  if (!(c.env.LOCAPA_SECRET && c.env.DATABASE_URL)) throw new No(503, "Selling is not set up yet");
  if (!c.originOk(request.headers.get("origin"))) throw new No(403, `Open ${c.rp}/sell`);
  if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
    return json({ detail: "That needs a live line" }, 426);
  }
  const target = await chat.liveTarget(c, await person(request, c), new URL(request.url).searchParams);
  const stub = chat.liveStub(c, target.seller);
  if (!stub) throw new No(503, "Our side did not answer. Try again");
  // The Worker sets these itself; any the browser sent are dropped.
  const headers = new Headers(request.headers);
  headers.delete("x-locapa-side"); headers.delete("x-locapa-peer");
  headers.set("x-locapa-side", target.side);
  if (target.peer) headers.set("x-locapa-peer", target.peer);
  return stub.fetch(new Request(request.url, { headers }));
}

export default {
  async fetch(request, env, ctx) {
    const c = context(request, env, ctx);
    const path = new URL(request.url).pathname;
    try {
      if (path === "/health" && request.method === "GET") return json({ ok: true });
      if (path === "/api/parts" && request.method === "GET") return await openParts(request, c, (u) => parts.search(c, u));
      if (path === "/api/part" && request.method === "GET") return await openParts(request, c, (u) => parts.detail(c, u.get("id")));
      if (path === "/api/live" && request.method === "GET") return await live(request, c);
      const route = ROUTES[`${request.method} ${path}`];
      if (route) return await route(request, c);
      const m = /^\/photo\/([^/]+)\/([^/]+)$/.exec(path);
      if (m) {
        let pid;
        try { pid = decodeURIComponent(m[1]); } catch { return json({ detail: "Not Found" }, 404); }
        return await photo(request, c, pid, m[2]);
      }
      return json({ detail: "Not Found" }, 404);
    } catch (e) {
      return fail(e);
    }
  },
};
