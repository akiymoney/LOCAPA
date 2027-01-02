// Seller accounts on /sell. The seller's phone is the key: a passkey (WebAuthn), opened with the lock the phone already has.
//
// No password exists, so none can be guessed, lost or stolen. The phone makes a key pair; the secret half never leaves it, and neither face,
// fingerprint nor passcode is ever sent. We keep the name, the email, the phone number buyers call, and the public half of the key.
// On a computer the browser itself shows a QR code and the phone answers it; for this Worker that is the same thing.
//
// The keys belong to the address the request came to, with and without www, and work nowhere else. Nothing may
// live in memory between requests: questions to a phone and counts of tries are rows, taken and added in one
// statement each, so two copies of this Worker answer the same. Kept in LOCAPA's own database, in tables of
// their own that are made on first use. Nothing here is ever printed to the log.
import { neon, neonConfig } from "@neondatabase/serverless";
import * as mail from "./mail.js";

export class No extends Error {
  constructor(status, text) {
    super(text);
    this.status = status;
    this.text = text;
  }
}

export const WAIT = 377; // seconds a question to a phone stays good
export const MOST_WAITING = 2584; // questions kept at once; the oldest goes first
export const DAYS = 34; // logged in on one device
export const HOUR = { start: 55, join: 8, link: 8, mail: 3, photo: 89, studio: 55, capa: 89, capaVisitor: 21, chatLine: 144, chatNew: 8 }; // per internet address and hour; links per email, photos, studio and Capa per seller, Capa for visitors per address
export const COOKIE = "locapa_seller";
export const LINK = 13; // minutes a link from an email is good, once
const AGAIN = "That took too long. Try again";
const UNKNOWN = "This phone has no account here yet";

export const TABLES = [
  `CREATE TABLE IF NOT EXISTS sellers (id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE,
   phone text NOT NULL, round integer NOT NULL DEFAULT 1, made timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS seller_keys (id text PRIMARY KEY, seller text NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
   pub text NOT NULL, uses bigint NOT NULL DEFAULT 0, made timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS seller_links (id text PRIMARY KEY, seller text NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
   kind text NOT NULL, till bigint NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS seller_asked (id text PRIMARY KEY, kind text NOT NULL, data text NOT NULL, till bigint NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS seller_hits (what text NOT NULL, addr text NOT NULL, hour bigint NOT NULL,
   n integer NOT NULL DEFAULT 0, PRIMARY KEY (what, addr, hour))`,
  // The owner is switched on by hand in the database, never by any call here: emails are not checked
  // when an account is made, so no email may ever decide it either.
  "ALTER TABLE sellers ADD COLUMN IF NOT EXISTS owner boolean NOT NULL DEFAULT false",
  // Capa's memory of a seller, in their account. Deleting the account removes its notes.
  `CREATE TABLE IF NOT EXISTS seller_notes (id bigserial PRIMARY KEY,
   seller text NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
   note text NOT NULL, made timestamptz NOT NULL DEFAULT now())`,
  "CREATE INDEX IF NOT EXISTS seller_notes_seller ON seller_notes (seller, id)",
];

const ready = new Map(); // hashed database address -> true once the tables are made; never a promise, only the fact
export async function dbKey(ctx) {
  if (!ctx.dbKey) ctx.dbKey = hex(await sha256(enc.encode(ctx.env.DATABASE_URL || "")));
  return ctx.dbKey;
}

export async function open(ctx) {
  const url = ctx.env.DATABASE_URL || "";
  if (!url) throw new No(503, "Selling is not set up yet");
  if (!ctx.sql) {
    let host = "";
    try { host = new URL(url).hostname; } catch { /* the driver will say so */ }
    if (host === "localhost" || host === "127.0.0.1") {
      // A database on this same machine is a test one: talk to it over plain http, as localhost allows.
      neonConfig.fetchEndpoint = (h, port) => `http://${h}:${port}/sql`;
    }
    ctx.sql = neon(url);
  }
  const key = await dbKey(ctx);
  if (!ready.get(key)) {
    // Each request makes the tables itself until one has succeeded: a promise kept for others could
    // hang for ever if its visitor leaves. The lock keeps two first requests from making them at once.
    await ctx.sql.transaction([
      ctx.sql.query("SELECT pg_advisory_xact_lock(20270101)"),
      ...TABLES.map((q) => ctx.sql.query(q)),
    ]);
    ready.set(key, true);
  }
  return ctx.sql;
}

// ---- small pieces
const enc = new TextEncoder();
export const b64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
export function raw(v, most = 2048) {
  if (typeof v !== "string" || !(0 < v.length && v.length <= most * 2) || !/^[A-Za-z0-9_-]+$/.test(v) || v.length % 4 === 1) {
    throw new No(400, "That could not be read");
  }
  try {
    const s = atob(v.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - v.length % 4) % 4));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  } catch {
    throw new No(400, "That could not be read");
  }
}
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (s) => Uint8Array.from(s.match(/../g) || [], (h) => parseInt(h, 16));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const sha256 = async (data) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const hmacKey = (secret) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const now = () => Math.floor(Date.now() / 1000);
const said = (v) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "");

async function calm(ctx, what, key) {
  // So nobody can fill the list of accounts or ask without end. One statement adds and counts.
  const sql = await open(ctx);
  const addr = hex(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(ctx.env.LOCAPA_SECRET), enc.encode("hit|" + key))));
  const rows = await sql`INSERT INTO seller_hits (what, addr, hour, n) VALUES (${what}, ${addr}, ${Math.floor(now() / 3600)}, 1)
    ON CONFLICT (what, addr, hour) DO UPDATE SET n = seller_hits.n + 1 RETURNING n`;
  if (Number(rows[0].n) > HOUR[what]) throw new No(429, "That was a lot of tries. Wait an hour");
}
export const calmPhoto = (ctx, sellerId) => calm(ctx, "photo", "seller|" + sellerId);
export const calmStudio = (ctx, sellerId) => calm(ctx, "studio", "seller|" + sellerId);
export const calmCapa = (ctx, who) => who ? calm(ctx, "capa", "seller|" + who.id) : calm(ctx, "capaVisitor", ctx.address);
export const calmChatLine = (ctx, person) => calm(ctx, "chatLine", "person|" + person);
export const calmChatNew = (ctx, address) => calm(ctx, "chatNew", address);
export const isOwner = (v) => v === true || v === "t";

async function ask(ctx, kind, data) {
  const sql = await open(ctx);
  const q = b64(rand(32));
  await sql.transaction([
    sql`DELETE FROM seller_asked WHERE till < ${now()}`,
    sql`DELETE FROM seller_hits WHERE hour < ${Math.floor(now() / 3600)}`,
    sql`INSERT INTO seller_asked (id, kind, data, till) VALUES (${q}, ${kind}, ${JSON.stringify(data)}, ${now() + WAIT})`,
    sql`DELETE FROM seller_asked WHERE id IN (SELECT id FROM seller_asked ORDER BY till DESC, id DESC OFFSET ${MOST_WAITING})`,
  ]);
  return q;
}

function nameOf(d) {
  const name = said(d.name).split(/\s+/).filter(Boolean).join(" ");
  if (!(1 <= name.length && name.length <= 55)) throw new No(400, "Your name or shop, please");
  return name;
}
function emailOf(d) {
  const m = said(d.email).trim().toLowerCase();
  if (m.length > 144 || !/^[^\s@<>"',;:\\()[\]]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(m) || m.includes("..")) {
    throw new No(400, "That email does not look right");
  }
  return m;
}
function phoneOf(d) {
  // A US number, kept as its 10 digits. Buyers see it on the part, to call or text.
  const got = /^(\+?1)?([2-9]\d{9})$/.exec(said(d.phone).replace(/[\s().-]/g, ""));
  if (!got) throw new No(400, "That phone number does not look right");
  return got[2];
}
export const shownPhone = (digits) => `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;

export async function joinStart(ctx, d) {
  await calm(ctx, "start", ctx.address);
  const name = nameOf(d), email = emailOf(d), phone = phoneOf(d);
  const sql = await open(ctx);
  if ((await sql`SELECT 1 AS x FROM sellers WHERE email = ${email}`).length) {
    throw new No(409, "This email already has an account. Log in");
  }
  const who = hex(rand(16));
  return create(await ask(ctx, "join", { id: who, name, email, phone }), who, name, email, ctx.rp);
}
function create(q, who, name, email, rp) {
  return {
    challenge: q, rp: { id: rp, name: "LOCAPA" },
    user: { id: b64(unhex(who)), name: email, displayName: name },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    timeout: WAIT * 1000,
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    attestation: "none",
  };
}
export async function openStart(ctx) {
  await calm(ctx, "start", ctx.address);
  return { challenge: await ask(ctx, "open", {}), rpId: ctx.rp, userVerification: "required", timeout: WAIT * 1000 };
}

async function client(ctx, d, kind) {
  // What the phone says it answered: our question, asked by our page, and only once.
  const bytes = raw(d.client);
  let q, fine;
  try {
    const saidJson = JSON.parse(new TextDecoder().decode(bytes));
    q = saidJson.challenge;
    fine = saidJson.type === { join: "webauthn.create", add: "webauthn.create", open: "webauthn.get" }[kind]
      && ctx.originOk(saidJson.origin) && !saidJson.crossOrigin;
  } catch {
    throw new No(400, "That could not be read");
  }
  const sql = await open(ctx);
  // Taken out in one statement, so the same question answered twice lets only one in.
  const rows = typeof q === "string"
    ? await sql`DELETE FROM seller_asked WHERE id = ${q} RETURNING kind, data, till`
    : [];
  const was = rows[0];
  if (!was || Number(was.till) < now() || was.kind !== kind) throw new No(400, AGAIN);
  if (!fine) throw new No(400, "That came from another page");
  return [bytes, JSON.parse(was.data)];
}

async function auth(ctx, v) {
  // The phone's own statement: which site, and that its owner unlocked it just now.
  const a = raw(v);
  const mine = await sha256(enc.encode(ctx.rp));
  if (a.length < 37 || !a.subarray(0, 32).every((b, i) => b === mine[i])) {
    throw new No(400, "That key belongs to another site");
  }
  if ((a[32] & 5) !== 5) throw new No(400, "The phone was not unlocked"); // 1 = someone touched it, 4 = and unlocked it
  return [a, new DataView(a.buffer, a.byteOffset).getUint32(33)];
}

// ---- the public half of a phone's key, read strictly: ES256 on P-256, or RS256 with 2048 to 4096 bits
function tlv(buf, off) {
  if (off + 2 > buf.length) throw 0;
  const tag = buf[off];
  if ((tag & 0x1f) === 0x1f) throw 0; // no long tag numbers here
  let len = buf[off + 1], at = off + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (!n || n > 2 || at + n > buf.length || buf[at] === 0) throw 0; // no endless or padded lengths
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[at++];
    if (len < 128) throw 0; // a long length for a short thing is not DER
  }
  if (at + len > buf.length) throw 0;
  return { tag, start: at, end: at + len };
}
function oid(buf, t) {
  if (!t || t.tag !== 0x06 || t.end === t.start) throw 0;
  const first = buf[t.start];
  const parts = [Math.min(2, Math.floor(first / 40)), first < 80 ? first % 40 : first - 80];
  let v = 0, openEnded = false;
  for (let i = t.start + 1; i < t.end; i++) {
    if (v === 0 && buf[i] === 0x80) throw 0; // padded number
    v = v * 128 + (buf[i] & 0x7f);
    openEnded = Boolean(buf[i] & 0x80);
    if (!openEnded) { parts.push(v); v = 0; }
  }
  if (openEnded) throw 0;
  return parts.join(".");
}
async function keyOf(der) {
  try {
    const outer = tlv(der, 0);
    if (outer.tag !== 0x30 || outer.end !== der.length) throw 0;
    const alg = tlv(der, outer.start);
    if (alg.tag !== 0x30) throw 0;
    const bits = tlv(der, alg.end);
    if (bits.tag !== 0x03 || bits.end !== outer.end || der[bits.start] !== 0) throw 0; // whole bytes only
    const kind = oid(der, tlv(der, alg.start));
    const paramsAt = tlv(der, alg.start).end;
    if (kind === "1.2.840.10045.2.1") { // an EC key: it must be P-256, and the point uncompressed
      if (oid(der, tlv(der, paramsAt)) !== "1.2.840.10045.3.1.7" || tlv(der, paramsAt).end !== alg.end) throw 0;
      const point = der.subarray(bits.start + 1, bits.end);
      if (point.length !== 65 || point[0] !== 4) throw 0;
      const key = await crypto.subtle.importKey("spki", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      return { kind: "ec", key };
    }
    if (kind === "1.2.840.113549.1.1.1") { // an RSA key
      if (paramsAt !== alg.end) {
        const p = tlv(der, paramsAt);
        if (p.tag !== 0x05 || p.end !== p.start || p.end !== alg.end) throw 0;
      }
      const inner = tlv(der, bits.start + 1);
      if (inner.tag !== 0x30 || inner.end !== bits.end) throw 0;
      const mod = tlv(der, inner.start), exp = tlv(der, mod.end);
      if (mod.tag !== 0x02 || exp.tag !== 0x02 || exp.end !== inner.end) throw 0;
      const whole = (t) => {
        let b = der.subarray(t.start, t.end);
        if (!b.length || (b[0] & 0x80)) throw 0; // not negative
        if (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) throw 0; // no spare leading zero
        if (b[0] === 0) b = b.subarray(1);
        if (!b.length || b.every((x) => x === 0)) throw 0;
        return b;
      };
      const n = whole(mod), e = whole(exp);
      const bitsOfN = (n.length - 1) * 8 + (32 - Math.clz32(n[0]));
      if (!(2048 <= bitsOfN && bitsOfN <= 4096) || !(e[e.length - 1] & 1) || (e.length === 1 && e[0] < 3)) throw 0;
      const key = await crypto.subtle.importKey("spki", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
      return { kind: "rsa", key, size: n.length };
    }
    throw 0;
  } catch (e) {
    if (e instanceof No) throw e;
    throw new No(400, "This phone's key could not be read");
  }
}
function derSig(sig) {
  // Phones send ES256 signatures in DER; Web Crypto wants the two 32-byte numbers one after the other.
  try {
    const seq = tlv(sig, 0);
    if (seq.tag !== 0x30 || seq.end !== sig.length) throw 0;
    const r = tlv(sig, seq.start), s = tlv(sig, r.end);
    if (r.tag !== 0x02 || s.tag !== 0x02 || s.end !== seq.end) throw 0;
    const out = new Uint8Array(64);
    [r, s].forEach((t, i) => {
      let b = sig.subarray(t.start, t.end);
      if (!b.length || (b[0] & 0x80)) throw 0;
      if (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) throw 0;
      if (b[0] === 0) b = b.subarray(1);
      if (!b.length || b.length > 32 || b.every((x) => x === 0)) throw 0;
      out.set(b, i * 32 + (32 - b.length));
    });
    return out;
  } catch {
    return null; // malformed: refused, as a wrong signature is
  }
}

async function made(ctx, d, kind) {
  // The new key a phone just made -> what it was asked for, the key's name, its public half, its count.
  const [, was] = await client(ctx, d, kind);
  const [a, uses] = await auth(ctx, d.auth);
  if (!(a[32] & 64) || a.length < 55) throw new No(400, "That could not be read");
  const size = new DataView(a.buffer, a.byteOffset).getUint16(53);
  const key = a.subarray(55, 55 + size);
  if (!(16 <= size && size <= 1023) || key.length !== size) throw new No(400, "That could not be read");
  const pub = raw(d.pub);
  await keyOf(pub);
  return [was, b64(key), b64(pub), uses];
}

export async function join(ctx, d) {
  const [was, key, pub, uses] = await made(ctx, d, "join");
  await calm(ctx, "join", ctx.address);
  const sql = await open(ctx);
  try {
    // Seller and key both exist afterwards, or neither: the last line undoes the whole thing if not.
    await sql.transaction([
      sql`INSERT INTO sellers (id, name, email, phone) VALUES (${was.id}, ${was.name}, ${was.email}, ${was.phone}) ON CONFLICT DO NOTHING`,
      sql`INSERT INTO seller_keys (id, seller, pub, uses) VALUES (${key}, ${was.id}, ${pub}, ${uses}) ON CONFLICT DO NOTHING`,
      sql`SELECT 1/(CASE WHEN EXISTS (SELECT 1 FROM sellers WHERE id = ${was.id} AND email = ${was.email})
        AND EXISTS (SELECT 1 FROM seller_keys WHERE id = ${key} AND seller = ${was.id}) THEN 1 ELSE 0 END) AS ok`,
    ]);
  } catch (e) {
    if ((await sql`SELECT 1 AS x FROM sellers WHERE email = ${was.email} AND id <> ${was.id}`).length) {
      throw new No(409, "This email already has an account. Log in");
    }
    if ((await sql`SELECT 1 AS x FROM seller_keys WHERE id = ${key}`).length) {
      throw new No(409, "This phone already has an account. Log in");
    }
    throw e;
  }
  return { id: was.id, round: 1, name: was.name, email: was.email, phone: was.phone, owner: false };
}

export async function enter(ctx, d) {
  const [bytes] = await client(ctx, d, "open");
  const [a, uses] = await auth(ctx, d.auth);
  const key = b64(raw(d.id)), sig = raw(d.sig);
  const sql = await open(ctx);
  const m = (await sql`SELECT m.id, m.name, m.email, m.phone, m.round, m.owner, k.pub, k.uses
    FROM seller_keys k JOIN sellers m ON m.id = k.seller WHERE k.id = ${key}`)[0];
  if (!m || (d.user && hex(raw(d.user)) !== m.id)) throw new No(404, UNKNOWN);
  const k = await keyOf(raw(m.pub));
  const saidBytes = new Uint8Array(a.length + 32);
  saidBytes.set(a); saidBytes.set(await sha256(bytes), a.length);
  const plain = k.kind === "ec" ? derSig(sig) : (sig.length === k.size ? sig : null);
  const opened = plain && await crypto.subtle.verify(
    k.kind === "ec" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" }, k.key, plain, saidBytes);
  if (!opened) throw new No(403, "That did not open. Try again");
  if ((uses || Number(m.uses)) && uses <= Number(m.uses)) { // a key that counts must count up; most phones never count
    throw new No(403, "That did not open. Try again");
  }
  if (uses) {
    const up = await sql`UPDATE seller_keys SET uses = ${uses} WHERE id = ${key} AND uses < ${uses} RETURNING id`;
    if (!up.length) throw new No(403, "That did not open. Try again");
  }
  return { id: m.id, round: Number(m.round), name: m.name, email: m.email, phone: m.phone, owner: isOwner(m.owner) };
}

// ---- staying logged in: a signed note in a cookie that no script can read
async function seal(secret, body) {
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode("seller|" + body))));
}
export async function note(secret, m) {
  const body = `${m.id}.${m.round}.${now() + DAYS * 86400}`;
  return body + "." + await seal(secret, body);
}
export async function read(secret, cookie) {
  // Whose note this is: [id, round]. Null for anything else.
  const p = String(cookie || "").split(".");
  if (!secret || p.length !== 4 || !/^[0-9a-f]{32}$/.test(p[0]) || !/^[0-9]{1,9}$/.test(p[1])
      || !/^[0-9]{1,12}$/.test(p[2]) || !/^[0-9a-f]{64}$/.test(p[3])) return null;
  const good = await crypto.subtle.verify("HMAC", await hmacKey(secret), unhex(p[3]), enc.encode("seller|" + p.slice(0, 3).join(".")));
  if (!good || Number(p[2]) < now()) return null;
  return [p[0], Number(p[1])];
}
export async function me(ctx, who) {
  if (!who) throw new No(401, "Log in first");
  const sql = await open(ctx);
  const m = (await sql`SELECT id, name, email, phone, round, owner FROM sellers WHERE id = ${who[0]}`)[0];
  if (!m || Number(m.round) !== who[1]) throw new No(401, "Log in first"); // a new round ends every login of the old one
  return { ...m, round: Number(m.round), owner: isOwner(m.owner) };
}
export async function forgetPhotos(ctx, ids) {
  // Rows are already gone; now the files. The bucket deletes at most 1000 keys in one call, so they
  // go in groups of 1000. A failure is logged, never shown.
  if (!ids.length || !ctx.photos) return;
  const keys = ids.flatMap((id) => [`${id}/big`, `${id}/small`]);
  for (let at = 0; at < keys.length; at += 1000) {
    try {
      await ctx.photos.delete(keys.slice(at, at + 1000));
    } catch (e) {
      console.log("[sell] %s", e && e.name ? e.name : "Error");
    }
  }
}
export async function remove(ctx, who) {
  const m = await me(ctx, who);
  const sql = await open(ctx);
  const rows = await sql`WITH gone AS (DELETE FROM sellers WHERE id = ${m.id} RETURNING id),
      pics AS (SELECT id FROM part_photos WHERE seller = ${m.id})
    SELECT (SELECT string_agg(id, ',') FROM pics) AS ids`;
  await forgetPhotos(ctx, rows[0] && rows[0].ids ? rows[0].ids.split(",") : []);
  return {};
}
export function shown(m) {
  const out = {};
  for (const k of ["name", "email", "fresh"]) if (k in m) out[k] = m[k];
  if (m.phone) out.phone = shownPhone(m.phone);
  out.owner = isOwner(m.owner);
  return out;
}

// ---- trouble signing in: a link to the email on file. It works once. Whoever comes in that way may lock a lost phone out
const hide = async (t) => hex(await sha256(enc.encode(String(t ?? "")))); // the table never holds what opens the door
async function give(sql, seller, kind) {
  const t = b64(rand(32));
  await sql`INSERT INTO seller_links (id, seller, kind, till) VALUES (${await hide(t)}, ${seller}, ${kind}, ${now() + LINK * 60})`;
  return t;
}
export async function linkAsk(ctx, d) {
  // The same answer, in the same time, whether the email is known or not: the lookup, the new link
  // and the email all happen after the answer, in waitUntil.
  if (!mail.on(ctx.env, ctx.rp)) throw new No(503, "Email is not set up yet");
  await calm(ctx, "link", ctx.address);
  const to = emailOf(d);
  await calm(ctx, "mail", to);
  ctx.waitUntil((async () => {
    try {
      const sql = await open(ctx);
      const m = (await sql`SELECT id FROM sellers WHERE email = ${to}`)[0];
      await sql`DELETE FROM seller_links WHERE till < ${now()}`;
      if (m) mail.link(ctx, to, await give(sql, m.id, "in"), LINK);
    } catch (e) {
      console.log("[sell] %s", e && e.name ? e.name : "Error");
    }
  })());
  return {};
}
export async function linkOpen(ctx, d) {
  await calm(ctx, "start", ctx.address);
  const sql = await open(ctx);
  const fresh = b64(rand(32));
  const rows = await sql`WITH k AS (DELETE FROM seller_links WHERE id = ${await hide(d.link)} AND kind = 'in' AND till >= ${now()} RETURNING seller),
      gone AS (DELETE FROM seller_links WHERE seller IN (SELECT seller FROM k) AND id <> ${await hide(d.link)} RETURNING id),
      f AS (INSERT INTO seller_links (id, seller, kind, till)
            SELECT ${await hide(fresh)}, seller, 'fresh', ${now() + LINK * 60} FROM k RETURNING id)
    SELECT m.id, m.name, m.email, m.phone, m.round, m.owner FROM sellers m WHERE m.id IN (SELECT seller FROM k)`;
  if (!rows.length) throw new No(403, "This link was used already, or its time is up. Ask for a new one");
  return { ...rows[0], round: Number(rows[0].round), owner: isOwner(rows[0].owner), fresh }; // for the next minutes this page may change the keys
}
async function freshSeller(ctx, d) {
  const sql = await open(ctx);
  const k = (await sql`SELECT seller FROM seller_links WHERE id = ${await hide(d.fresh)} AND kind = 'fresh' AND till >= ${now()}`)[0];
  if (!k) throw new No(403, "That took too long. Ask for a new link");
  return k.seller;
}
export async function lost(ctx, d) {
  // The lost phone: its key is gone, and so is every login anywhere.
  const sql = await open(ctx);
  const who = await freshSeller(ctx, d);
  const [, rows] = await sql.transaction([
    sql`DELETE FROM seller_keys WHERE seller = ${who}`,
    sql`UPDATE sellers SET round = round + 1 WHERE id = ${who} RETURNING id, name, email, phone, round, owner`,
  ]);
  return { ...rows[0], round: Number(rows[0].round), owner: isOwner(rows[0].owner) };
}
export async function addStart(ctx, d) {
  await calm(ctx, "start", ctx.address);
  const sql = await open(ctx);
  const m = (await sql`SELECT id, name, email FROM sellers WHERE id = ${await freshSeller(ctx, d)}`)[0];
  return create(await ask(ctx, "add", { id: m.id }), m.id, m.name, m.email, ctx.rp);
}
export async function add(ctx, d) {
  const [was, key, pub, uses] = await made(ctx, d, "add");
  const sql = await open(ctx);
  if (await freshSeller(ctx, d) !== was.id) throw new No(403, "That took too long. Ask for a new link");
  try {
    await sql.transaction([
      sql`INSERT INTO seller_keys (id, seller, pub, uses) VALUES (${key}, ${was.id}, ${pub}, ${uses}) ON CONFLICT DO NOTHING`,
      sql`SELECT 1/(CASE WHEN EXISTS (SELECT 1 FROM seller_keys WHERE id = ${key} AND seller = ${was.id}) THEN 1 ELSE 0 END) AS ok`,
      sql`DELETE FROM seller_links WHERE seller = ${was.id}`,
    ]);
  } catch (e) {
    if ((await sql`SELECT 1 AS x FROM seller_keys WHERE id = ${key}`).length) {
      throw new No(409, "This phone already has an account. Log in");
    }
    throw e;
  }
  const m = (await sql`SELECT id, name, email, phone, round, owner FROM sellers WHERE id = ${was.id}`)[0];
  return { ...m, round: Number(m.round), owner: isOwner(m.owner) };
}
