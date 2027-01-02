// Live chat between buyer and seller. A buyer needs no account: a first name with the first
// message makes a buyer row and a signed cookie. A logged-in seller asking about somebody
// else's part is a buyer too. What people write is never logged.
//
// A person is "s:<seller id>" or "b:<buyer id>" in the tables. A page never sees either: the
// seller side gets a peer mark, the first 21 hex of an HMAC of the buyer's person, and that
// is all the Live object knows of a buyer either.
import { No, b64, calmChatLine, calmChatNew, dbKey, open } from "./accounts.js";
import * as parts from "./parts.js";

export const BUYER_COOKIE = "locapa_buyer";
const GONE = "That chat is gone";
const enc = new TextEncoder();
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (s) => Uint8Array.from(s.match(/../g) || [], (h) => parseInt(h, 16));
const randHex = () => hex(crypto.getRandomValues(new Uint8Array(16)));
const hmacKey = (secret) => crypto.subtle.importKey("raw", enc.encode(secret),
  { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
async function hmac(secret, text) {
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(text))));
}
export const peerOf = async (ctx, person) =>
  (await hmac(ctx.env.LOCAPA_SECRET, "peer|" + person)).slice(0, 21);

export const TABLES = [
  `CREATE TABLE IF NOT EXISTS buyers (id text PRIMARY KEY, name text NOT NULL,
   made timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS chats (id text PRIMARY KEY,
   part text REFERENCES parts(id) ON DELETE SET NULL, title text NOT NULL, price integer NOT NULL,
   seller text NOT NULL REFERENCES sellers(id) ON DELETE CASCADE, buyer text NOT NULL, name text NOT NULL,
   seen_s bigint NOT NULL DEFAULT 0, seen_b bigint NOT NULL DEFAULT 0,
   made timestamptz NOT NULL DEFAULT now(), last timestamptz NOT NULL DEFAULT now(),
   UNIQUE (part, buyer))`,
  `CREATE TABLE IF NOT EXISTS chat_lines (id bigserial PRIMARY KEY,
   chat text NOT NULL REFERENCES chats(id) ON DELETE CASCADE, side text NOT NULL, text text NOT NULL,
   key text NOT NULL, at timestamptz NOT NULL DEFAULT now(), UNIQUE (chat, key))`,
  "CREATE INDEX IF NOT EXISTS chat_lines_chat ON chat_lines (chat, id)",
  `CREATE TABLE IF NOT EXISTS push_to (endpoint text PRIMARY KEY, person text NOT NULL,
   made timestamptz NOT NULL DEFAULT now())`,
  "CREATE INDEX IF NOT EXISTS push_to_person ON push_to (person)",
  `CREATE TABLE IF NOT EXISTS push_key (one integer PRIMARY KEY CHECK (one = 1),
   pub text NOT NULL, priv text NOT NULL)`,
];
const ready = new Map();
export async function tables(ctx) {
  await parts.tables(ctx); // sellers and parts first: chats point at both
  const sql = await open(ctx);
  const key = await dbKey(ctx);
  if (!ready.get(key)) {
    await sql.transaction([
      sql.query("SELECT pg_advisory_xact_lock(20270101)"), // the accounts lock
      ...TABLES.map((q) => sql.query(q)),
    ]);
    ready.set(key, true);
  }
  return sql;
}

// ---- who is asking
async function buyerOf(ctx, cookie) {
  // The cookie is the id and an HMAC of buyer|<id>, compared in constant time by verify.
  const p = String(cookie || "").split(".");
  if (!ctx.env.LOCAPA_SECRET || p.length !== 2 || !/^[0-9a-f]{32}$/.test(p[0])
      || !/^[0-9a-f]{64}$/.test(p[1])) return null;
  const good = await crypto.subtle.verify("HMAC", await hmacKey(ctx.env.LOCAPA_SECRET),
    unhex(p[1]), enc.encode("buyer|" + p[0]));
  if (!good) return null;
  const sql = await tables(ctx);
  const row = (await sql`SELECT id, name FROM buyers WHERE id = ${p[0]}`)[0];
  return row ? { id: row.id, name: row.name } : null;
}
const buyerCookie = (ctx, value, days) =>
  `${BUYER_COOKIE}=${value}; Max-Age=${days * 86400}; Path=/; HttpOnly; ${ctx.local ? "" : "Secure; "}SameSite=Lax`;

export async function person(ctx, who, cookie) {
  // who: the logged-in seller or null. With both a login and a good buyer cookie, the
  // visitor's chats move to the account and the cookie is cleared.
  const buyer = await buyerOf(ctx, cookie);
  if (who && buyer) {
    const sql = await tables(ctx);
    const from = "b:" + buyer.id, to = "s:" + who.id;
    await sql.transaction([
      // Drop the ones on their own parts, and ones that would be double.
      sql`DELETE FROM chats WHERE buyer = ${from} AND (seller = ${who.id} OR part IN
            (SELECT part FROM chats WHERE buyer = ${to} AND part IS NOT NULL))`,
      sql`UPDATE chats SET buyer = ${to}, name = ${who.name} WHERE buyer = ${from}`,
      sql`UPDATE push_to SET person = ${to} WHERE person = ${from}`,
      sql`DELETE FROM buyers WHERE id = ${buyer.id}`,
    ]);
    (ctx.cookies ||= []).push(buyerCookie(ctx, "", 0));
    return { person: to, name: who.name, seller: who };
  }
  if (who) return { person: "s:" + who.id, name: who.name, seller: who };
  if (buyer) return { person: "b:" + buyer.id, name: buyer.name, seller: null };
  return null;
}

// ---- the Live object for one seller; if it fails, live is simply false
function stub(ctx, sellerId) {
  if (!ctx.env.LIVE) return null;
  try { return ctx.env.LIVE.get(ctx.env.LIVE.idFromName(sellerId)); } catch { return null; }
}
async function presence(ctx, sellerIds) {
  // One question to each Live object needed, at most 21 objects; the rest live: false.
  const out = new Map();
  for (const id of [...new Set(sellerIds)].slice(0, 21)) {
    const s = stub(ctx, id);
    if (!s) continue;
    try { out.set(id, await s.who()); } catch { /* live is false */ }
  }
  return out;
}
const isLive = (pres, row, side, peer) => {
  const p = pres.get(row.seller);
  if (!p) return false;
  return side === "s" ? (p.peers || []).includes(peer) : p.seller === true;
};

// ---- a chat as a page may see it
const CHAT_SQL = `SELECT c.id, c.part, c.title, c.price, c.seller, c.buyer, c.name,
    c.seen_s, c.seen_b, s.name AS seller_name, pa.state AS part_state,
    (SELECT x.id FROM part_photos x WHERE x.part = c.part ORDER BY x.pos LIMIT 1) AS photo,
    (SELECT l.text FROM chat_lines l WHERE l.chat = c.id ORDER BY l.id DESC LIMIT 1) AS last_text,
    (SELECT l.side FROM chat_lines l WHERE l.chat = c.id ORDER BY l.id DESC LIMIT 1) AS last_side,
    (SELECT l.at FROM chat_lines l WHERE l.chat = c.id ORDER BY l.id DESC LIMIT 1) AS last_at,
    (SELECT l.id FROM chat_lines l WHERE l.chat = c.id ORDER BY l.id DESC LIMIT 1) AS last_id
  FROM chats c JOIN sellers s ON s.id = c.seller LEFT JOIN parts pa ON pa.id = c.part`;
const sideOf = (row, me) => {
  if (!me) return null;
  if (me.seller && row.seller === me.seller.id) return "s";
  if (row.buyer === me.person) return "b";
  return null;
};
async function shown(ctx, row, me, pres) {
  const side = sideOf(row, me);
  const peer = side === "s" ? await peerOf(ctx, row.buyer) : null;
  const sql = await tables(ctx);
  const seen = Number(side === "s" ? row.seen_s : row.seen_b);
  const n = (await sql`SELECT count(*) AS n FROM chat_lines
    WHERE chat = ${row.id} AND side <> ${side} AND id > ${seen}`)[0].n;
  const livePart = row.part_state === "live";
  return {
    id: row.id,
    name: side === "s" ? row.name : row.seller_name,
    peer,
    title: row.title, price: Number(row.price),
    photo: livePart && row.photo ? `/photo/${row.photo}/small` : null,
    part: livePart ? row.part : null,
    live: isLive(pres, row, side, peer),
    last: row.last_id ? {
      text: row.last_text, mine: row.last_side === side,
      at: new Date(row.last_at).toISOString(),
    } : null,
    new: Number(n),
  };
}
async function mine(ctx, me, id) {
  // One of this person's chats, or 404: someone who is not in a chat never learns it exists.
  const sql = await tables(ctx);
  const row = me && typeof id === "string" && id
    ? (await sql.query(CHAT_SQL + " WHERE c.id = $1", [id]))[0] : null;
  if (!row || !sideOf(row, me)) throw new No(404, GONE);
  return row;
}
const lineOf = (row, side) => ({
  id: Number(row.id), text: row.text, at: new Date(row.at).toISOString(), mine: row.side === side,
});

export async function fresh(ctx, me) {
  if (!me) return { any: false, n: 0 };
  const sql = await tables(ctx);
  const rows = await sql`SELECT
      (SELECT count(*) FROM chats WHERE seller = ${me.seller ? me.seller.id : ""} OR buyer = ${me.person}) AS chats,
      (SELECT count(*) FROM chat_lines l JOIN chats c ON c.id = l.chat
        WHERE (c.seller = ${me.seller ? me.seller.id : ""} AND l.side = 'b' AND l.id > c.seen_s)
           OR (c.buyer = ${me.person} AND l.side = 's' AND l.id > c.seen_b)) AS n`;
  return { any: Boolean(me.seller) || Number(rows[0].chats) > 0, n: Number(rows[0].n) };
}

export async function list(ctx, me, most = 89) {
  if (!me) return { chats: [] };
  const sql = await tables(ctx);
  const rows = await sql.query(CHAT_SQL + `
    WHERE c.seller = $1 OR c.buyer = $2
    ORDER BY (SELECT max(id) FROM chat_lines WHERE chat = c.id) DESC NULLS LAST, c.last DESC
    LIMIT $3`, [me.seller ? me.seller.id : "", me.person, most]);
  const pres = await presence(ctx, rows.map((r) => r.seller));
  const chats = [];
  for (const row of rows) chats.push(await shown(ctx, row, me, pres));
  return { chats };
}

async function partRow(ctx, pid) {
  const sql = await tables(ctx);
  return typeof pid === "string" && pid
    ? (await sql`SELECT p.id, p.title, p.price, p.seller, p.state, s.name AS seller_name,
        (SELECT x.id FROM part_photos x WHERE x.part = p.id ORDER BY x.pos LIMIT 1) AS photo
      FROM parts p JOIN sellers s ON s.id = p.seller WHERE p.id = ${pid}`)[0] : null;
}

export async function one(ctx, me, u) {
  const sql = await tables(ctx);
  if (u.get("id")) {
    const row = await mine(ctx, me, u.get("id"));
    const side = sideOf(row, me);
    const afterText = String(u.get("after") ?? "");
    const after = /^\d+$/.test(afterText) ? Number(afterText) : 0;
    const lines = (await sql`SELECT id, side, text, at FROM chat_lines
      WHERE chat = ${row.id} AND id > ${after} ORDER BY id DESC LIMIT 233`).reverse();
    const pres = await presence(ctx, [row.seller]);
    return {
      me: { name: me.name },
      chat: await shown(ctx, row, me, pres),
      lines: lines.map((l) => lineOf(l, side)),
    };
  }
  const part = await partRow(ctx, u.get("part") || "");
  if (me && part) {
    const row = (await sql.query(CHAT_SQL + " WHERE c.part = $1 AND c.buyer = $2",
      [part.id, me.person]))[0];
    if (row) { // the chat they already have, even when the part is sold now
      const side = sideOf(row, me);
      const lines = (await sql`SELECT id, side, text, at FROM chat_lines
        WHERE chat = ${row.id} ORDER BY id DESC LIMIT 233`).reverse();
      const pres = await presence(ctx, [row.seller]);
      return { me: { name: me.name }, chat: await shown(ctx, row, me, pres),
               lines: lines.map((l) => lineOf(l, side)) };
    }
  }
  if (!part || part.state !== "live") throw new No(404, "That part is gone");
  if (me && me.seller && part.seller === me.seller.id) throw new No(409, "This is your own part");
  const pres = await presence(ctx, [part.seller]);
  const p = pres.get(part.seller);
  return {
    me: me ? { name: me.name } : null,
    chat: {
      id: null, name: part.seller_name, peer: null, title: part.title, price: Number(part.price),
      photo: part.photo ? `/photo/${part.photo}/small` : null, part: part.id,
      live: Boolean(p && p.seller), last: null, new: 0,
    },
    lines: [],
  };
}

export async function say(ctx, me, d) {
  const text = d && typeof d.text === "string" ? d.text.trim() : "";
  if (!(1 <= text.length && text.length <= 987)) throw new No(400, "Write a message first");
  const key = d && typeof d.key === "string" ? d.key : "";
  if (!/^[A-Za-z0-9-]{8,55}$/.test(key)) throw new No(400, "That could not be read");
  const sql = await tables(ctx);
  let row = null, part = null;
  if (d.id) {
    row = await mine(ctx, me, d.id);
  } else if (d.part) {
    part = await partRow(ctx, d.part);
    if (me && part) {
      row = (await sql.query(CHAT_SQL + " WHERE c.part = $1 AND c.buyer = $2",
        [part.id, me.person]))[0] || null;
    }
    if (!row) {
      if (!part || part.state !== "live") throw new No(404, "That part is gone");
      if (me && me.seller && part.seller === me.seller.id) throw new No(409, "This is your own part");
    }
  } else {
    throw new No(404, GONE);
  }
  if (row) {
    // The same key again gives the first answer again and adds nothing.
    const was = (await sql`SELECT id, side, text, at FROM chat_lines
      WHERE chat = ${row.id} AND key = ${key}`)[0];
    if (was) return { id: row.id, line: lineOf(was, sideOf(row, me)) };
  }
  if (!me) {
    // A visitor needs no account, only a first name with the first message.
    const name = d && typeof d.name === "string"
      ? d.name.split(/\s+/).filter(Boolean).join(" ") : "";
    if (!(1 <= name.length && name.length <= 55)) throw new No(400, "Your first name, please");
    const id = randHex();
    await sql`INSERT INTO buyers (id, name) VALUES (${id}, ${name})`;
    me = { person: "b:" + id, name, seller: null };
    (ctx.cookies ||= []).push(buyerCookie(ctx, `${id}.${await hmac(ctx.env.LOCAPA_SECRET, "buyer|" + id)}`, 377));
  }
  await calmChatLine(ctx, me.person); // 144 lines a person an hour
  if (!row) {
    await calmChatNew(ctx, ctx.address); // 8 new chats an address an hour
    const id = randHex();
    const made = await sql`INSERT INTO chats (id, part, title, price, seller, buyer, name)
      VALUES (${id}, ${part.id}, ${part.title}, ${part.price}, ${part.seller}, ${me.person}, ${me.name})
      ON CONFLICT (part, buyer) DO NOTHING RETURNING id`;
    const got = made.length ? id
      : (await sql`SELECT id FROM chats WHERE part = ${part.id} AND buyer = ${me.person}`)[0]?.id;
    if (!got) throw new No(503, "Our side did not answer. Try again");
    row = await mine(ctx, me, got);
    const was = (await sql`SELECT id, side, text, at FROM chat_lines
      WHERE chat = ${row.id} AND key = ${key}`)[0];
    if (was) return { id: row.id, line: lineOf(was, sideOf(row, me)) };
  }
  const side = sideOf(row, me);
  const inserted = await sql`INSERT INTO chat_lines (chat, side, text, key)
    VALUES (${row.id}, ${side}, ${text}, ${key})
    ON CONFLICT (chat, key) DO NOTHING RETURNING id, side, text, at`;
  if (!inserted.length) { // the same key at the same moment
    const was = (await sql`SELECT id, side, text, at FROM chat_lines
      WHERE chat = ${row.id} AND key = ${key}`)[0];
    return { id: row.id, line: lineOf(was, side) };
  }
  const line = inserted[0];
  await sql.query(
    `UPDATE chats SET last = now(), seen_${side} = GREATEST(seen_${side}, $2) WHERE id = $1`,
    [row.id, line.id]);
  const peer = await peerOf(ctx, row.buyer);
  const other = side === "s" ? row.buyer : "s:" + row.seller;
  ctx.waitUntil((async () => {
    try {
      const s = stub(ctx, row.seller);
      let otherLive = false;
      if (s) {
        try {
          await s.line({ chat: row.id, id: Number(line.id), text, at: new Date(line.at).toISOString(),
                         key, side, peer });
        } catch { /* say still succeeded */ }
        try {
          const p = await s.who();
          otherLive = side === "s" ? (p.peers || []).includes(peer) : p.seller === true;
        } catch { /* away, then */ }
      }
      if (!otherLive) {
        const seenOther = Number(side === "s" ? row.seen_b : row.seen_s);
        const unread = (await sql`SELECT count(*) AS n FROM chat_lines
          WHERE chat = ${row.id} AND side = ${side} AND id > ${seenOther}`)[0].n;
        if (Number(unread) === 1) await pushAway(ctx, other); // only their first unread line
      }
    } catch (e) {
      console.log("[sell] %s", e && e.name ? e.name : "Error");
    }
  })());
  return { id: row.id, line: lineOf(line, side) };
}

export async function seen(ctx, me, d) {
  const row = await mine(ctx, me, d && d.id);
  const side = sideOf(row, me);
  const line = d && Number.isInteger(d.line) ? d.line : 0;
  const sql = await tables(ctx);
  await sql.query(
    `UPDATE chats SET seen_${side} = GREATEST(seen_${side},
       LEAST($2::bigint, COALESCE((SELECT max(id) FROM chat_lines WHERE chat = $1), 0)))
     WHERE id = $1`, [row.id, line]);
  return {};
}

export async function remove(ctx, me, d) {
  const row = await mine(ctx, me, d && d.id);
  const sql = await tables(ctx);
  await sql`DELETE FROM chats WHERE id = ${row.id}`; // gone for both
  const peer = await peerOf(ctx, row.buyer);
  ctx.waitUntil((async () => {
    const s = stub(ctx, row.seller);
    if (s) { try { await s.gone({ chat: row.id, peer }); } catch { /* gone anyway */ } }
  })());
  return {};
}

// Deleting an account also deletes the chats where that seller was the buyer, and its push
// rows. The chats where they were the seller go by cascade. Called before the account goes.
export async function forgetSeller(ctx, sellerId) {
  const sql = await tables(ctx);
  await sql.transaction([
    sql`DELETE FROM chats WHERE buyer = ${"s:" + sellerId}`,
    sql`DELETE FROM push_to WHERE person = ${"s:" + sellerId}`,
  ]);
  ctx.waitUntil((async () => {
    const s = stub(ctx, sellerId);
    if (s) { try { await s.bye(); } catch { /* gone anyway */ } }
  })());
}

// ---- which Live object a socket belongs to, and as which side
export async function liveTarget(ctx, me, u) {
  const sql = await tables(ctx);
  if (u.get("chat")) {
    const row = await mine(ctx, me, u.get("chat"));
    const side = sideOf(row, me);
    return { seller: row.seller, side, peer: side === "b" ? await peerOf(ctx, me.person) : null };
  }
  if (u.get("part")) {
    const part = await partRow(ctx, u.get("part"));
    if (!part || part.state !== "live") throw new No(404, "That part is gone");
    if (me && me.seller && part.seller === me.seller.id) return { seller: part.seller, side: "s", peer: null };
    if (me) return { seller: part.seller, side: "b", peer: await peerOf(ctx, me.person) };
    return { seller: part.seller, side: "w", peer: null };
  }
  if (me && me.seller) {
    const own = (await sql`SELECT 1 AS x FROM parts WHERE seller = ${me.seller.id} LIMIT 1`)[0];
    if (own) return { seller: me.seller.id, side: "s", peer: null };
  }
  if (me) {
    const latest = (await sql`SELECT seller FROM chats WHERE buyer = ${me.person}
      ORDER BY last DESC, made DESC LIMIT 1`)[0];
    if (latest) return { seller: latest.seller, side: "b", peer: await peerOf(ctx, me.person) };
  }
  throw new No(404, "Not Found");
}
export const liveStub = stub;

// ---- a notification when they are away: Web Push without content, so no encryption is
// needed and nobody else sees a word. The service worker shows "You have a new message".
async function pushPair(ctx) {
  const sql = await tables(ctx);
  const have = (await sql`SELECT pub, priv FROM push_key WHERE one = 1`)[0];
  if (have) return have;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pub = b64(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const priv = b64(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
  await sql`INSERT INTO push_key (one, pub, priv) VALUES (1, ${pub}, ${priv}) ON CONFLICT DO NOTHING`;
  return (await sql`SELECT pub, priv FROM push_key WHERE one = 1`)[0];
}
export async function pushKey(ctx) {
  return { key: (await pushPair(ctx)).pub };
}
const PUSH_HOSTS = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"];
export async function pushAdd(ctx, me, d) {
  const sql = await tables(ctx);
  const any = me && (me.seller
    || (await sql`SELECT 1 AS x FROM chats WHERE buyer = ${me.person} LIMIT 1`).length);
  if (!any) throw new No(404, "Not Found");
  const endpoint = d && typeof d.endpoint === "string" ? d.endpoint : "";
  let url = null;
  try { url = new URL(endpoint); } catch { /* refused below */ }
  const host = url ? url.hostname.toLowerCase() : "";
  const allowed = PUSH_HOSTS.includes(host)
    || (host.endsWith(".push.apple.com") && host !== "push.apple.com")
    || (host.endsWith(".notify.windows.com") && host !== "notify.windows.com");
  if (!url || url.protocol !== "https:" || endpoint.length > 987 || !allowed
      || url.username || url.password || url.port) {
    throw new No(400, "That could not be read");
  }
  await sql.transaction([
    sql`INSERT INTO push_to (endpoint, person) VALUES (${endpoint}, ${me.person})
        ON CONFLICT (endpoint) DO UPDATE SET person = ${me.person}, made = now()`,
    sql`DELETE FROM push_to WHERE person = ${me.person} AND endpoint NOT IN
          (SELECT endpoint FROM push_to WHERE person = ${me.person} ORDER BY made DESC, endpoint DESC LIMIT 8)`,
  ]);
  return {};
}
async function vapid(ctx, pair, origin) {
  const head = b64(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64(enc.encode(JSON.stringify({
    aud: origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: ctx.origin,
  })));
  const key = await crypto.subtle.importKey("pkcs8",
    Uint8Array.from(atob(pair.priv.replace(/-/g, "+").replace(/_/g, "/")
      + "=".repeat((4 - pair.priv.length % 4) % 4)), (c) => c.charCodeAt(0)),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, key, enc.encode(head + "." + body)));
  return `vapid t=${head}.${body}.${b64(sig)}, k=${pair.pub}`;
}
async function pushAway(ctx, person) {
  const sql = await tables(ctx);
  const rows = await sql`SELECT endpoint FROM push_to WHERE person = ${person}`;
  if (!rows.length) return;
  const pair = await pushPair(ctx);
  for (const { endpoint } of rows) {
    try {
      const r = await fetch(endpoint, {
        method: "POST",
        headers: {
          TTL: "86400", Urgency: "high",
          Authorization: await vapid(ctx, pair, new URL(endpoint).origin),
        },
        signal: AbortSignal.timeout(8000),
      });
      if (r.status === 404 || r.status === 410) {
        await sql`DELETE FROM push_to WHERE endpoint = ${endpoint}`;
      }
    } catch (e) {
      console.log("[sell] %s", e && e.name ? e.name : "Error");
    }
  }
}
