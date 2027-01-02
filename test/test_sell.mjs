// Sell: a phone made of code opens the door, a seller's parts stay theirs, and every rule is checked again
// on the server. Ported from test_sell.py, plus the Worker-only checks: a question answered twice at the
// same moment, a question made by one copy answered by another, malformed DER, another seller's photo, and
// the bucket failing or being emptied.
//
// The Worker runs in Cloudflare's own local runtime (wrangler dev, two copies) against a real Postgres
// (PGlite) reached through a stand-in for Neon's HTTP endpoint (test/neon-proxy.mjs). The bucket-failure
// checks call the Worker in this process with a bucket that fails, because a local bucket will not.
import assert from "node:assert";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { startProxy } from "./neon-proxy.mjs";
import * as A from "../src/accounts.js";
import * as P from "../src/parts.js";
import * as mail from "../src/mail.js";
import worker from "../src/index.js";
import { Live } from "../src/live.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
let checks = 0;
const ok = (cond, what) => { checks++; assert.ok(cond, what); };
const eq = (a, b, what) => { checks++; assert.deepStrictEqual(a, b, what); };

const db = new PGlite();
const proxy = await startProxy(db);
const sql = async (q, params) => (await db.query(q, params)).rows;

// ---- two copies of the Worker, one database, separate local buckets
const copies = [];
process.on('exit', () => { for (const c of copies) try { c.child.kill('SIGKILL'); } catch {} });
async function copy(vars) {
  const port = 19000 + Math.floor(Math.random() * 2000);
  const persist = mkdtempSync(join(tmpdir(), "locapa-test-"));
  const args = ["dev", "--local", "--port", String(port), "--persist-to", persist];
  for (const [k, v] of Object.entries(vars)) args.push("--var", `${k}:${v}`);
  const child = spawn(join(ROOT, "node_modules/.bin/wrangler"), args, {
    cwd: ROOT,
    env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(base + "/health")).ok) break; } catch { /* not up yet */ }
    if (child.exitCode !== null) throw new Error("wrangler stopped:\n" + log);
    await new Promise((r) => setTimeout(r, 500));
    if (i === 119) throw new Error("wrangler never came up:\n" + log);
  }
  const made = { base, child, persist, log: () => log };
  copies.push(made);
  return made;
}
const full = { DATABASE_URL: proxy.url, LOCAPA_SECRET: "test-secret", EMAIL_KEY: "test", EMAIL_ACCOUNT: "test" };
const one = await copy(full);
const two = await copy(full); // a second running copy, as Cloudflare may run

let ipN = 0;
async function req(base, path, { method, body, form, cookie, origin, ip, headers = {} } = {}) {
  const h = { "CF-Connecting-IP": ip || `10.0.${Math.floor(++ipN / 250)}.${ipN % 250}`, ...headers };
  method = method || (body !== undefined || form ? "POST" : "GET");
  if (method === "POST") h.Origin = origin === undefined ? base : origin;
  if (origin === null) delete h.Origin;
  if (cookie) h.Cookie = cookie;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) { h["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const r = await fetch(base + path, { method, headers: h, body: payload });
  const textBody = await r.text();
  let json = null;
  try { json = JSON.parse(textBody); } catch { /* a page or a photo */ }
  return { status: r.status, json, text: textBody, headers: r.headers };
}
const cookieOf = (r) => (r.headers.get("set-cookie") || "").split(";")[0];

// ---- a phone made of code
const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
class Phone {
  static async ec() {
    const p = new Phone();
    p.pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    p.alg = { name: "ECDSA", hash: "SHA-256" };
    return p.finish();
  }
  static async rsa() {
    const p = new Phone();
    p.pair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true, ["sign", "verify"]);
    p.alg = { name: "RSASSA-PKCS1-v1_5" };
    return p.finish();
  }
  async finish() {
    this.id = randomBytes(32);
    this.user = Buffer.alloc(0);
    this.pub = Buffer.from(await crypto.subtle.exportKey("spki", this.pair.publicKey));
    return this;
  }
  say(kind, q, origin) {
    return Buffer.from(JSON.stringify({ type: kind, challenge: q, origin, crossOrigin: false }));
  }
  state(flags = 5) {
    const rp = createHash("sha256").update("localhost").digest();
    const tail = Buffer.alloc(5); tail[0] = flags;
    return Buffer.concat([rp, tail]);
  }
  make(o, origin) {
    this.user = Buffer.from(o.user.id, "base64url");
    const size = Buffer.alloc(2); size.writeUInt16BE(32);
    return {
      client: b64(this.say("webauthn.create", o.challenge, origin)),
      auth: b64(Buffer.concat([this.state(0x45), Buffer.alloc(16), size, this.id, Buffer.from([0xa0])])),
      pub: b64(this.pub),
    };
  }
  async open(o, origin, sigOverride) {
    const c = this.say("webauthn.get", o.challenge, origin), a = this.state();
    const signed = Buffer.concat([a, createHash("sha256").update(c).digest()]);
    let sig = Buffer.from(await crypto.subtle.sign(this.alg, this.pair.privateKey, signed));
    if (this.alg.name === "ECDSA") { // Web Crypto gives raw numbers; a phone sends DER
      const int = (b) => {
        let v = b.subarray(b.findIndex((x) => x !== 0) === -1 ? 31 : b.findIndex((x) => x !== 0));
        if (v[0] & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
        return Buffer.concat([Buffer.from([2, v.length]), v]);
      };
      const body = Buffer.concat([int(sig.subarray(0, 32)), int(sig.subarray(32))]);
      sig = Buffer.concat([Buffer.from([0x30, body.length]), body]);
    }
    if (sigOverride) sig = sigOverride(sig);
    return { id: b64(this.id), client: b64(c), auth: b64(a), sig: b64(sig), user: b64(this.user) };
  }
}
async function joinSeller(base, email, name, phone, phoneObj) {
  const start = await req(base, "/api/sell/join/start", { body: { name, email, phone } });
  eq(start.status, 200, "join/start " + JSON.stringify(start.json));
  const p = phoneObj || await Phone.ec();
  const joined = await req(base, "/api/sell/join", { body: p.make(start.json, base) });
  eq(joined.status, 200, "join " + JSON.stringify(joined.json));
  return { phone: p, cookie: cookieOf(joined), shown: joined.json, start: start.json };
}
async function enter(base, phoneObj) {
  const start = await req(base, "/api/sell/open/start", { body: {} });
  eq(start.status, 200, "open/start");
  return req(base, "/api/sell/open", { body: await phoneObj.open(start.json, base) });
}
const pic = (n = 100) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(n - 3, n % 251)]);
async function upload(base, cookie, big = pic(1000), small = pic(200)) {
  const form = new FormData();
  form.append("big", new Blob([big], { type: "image/jpeg" }), "big.jpg");
  form.append("small", new Blob([small], { type: "image/jpeg" }), "small.jpg");
  return req(base, "/api/sell/photo", { form, cookie });
}
async function uploadId(base, cookie, big, small) {
  const r = await upload(base, cookie, big, small);
  eq(r.status, 200, "photo upload " + JSON.stringify(r.json));
  return r.json.id;
}
const partBody = (photos, x = {}) => ({
  id: "", title: "Alternator", category: "Electrical", make: "Ford", model: "F-150",
  from: 2015, to: 2020, price: 89, county: "Harris", note: "Pulled from a running truck.", photos, ...x,
});

// ---- what may be typed
for (const [d, say] of [
  [{ name: "", email: "a@b.co", phone: "7135550100" }, "Your name or shop, please"],
  [{ name: "x".repeat(56), email: "a@b.co", phone: "7135550100" }, "Your name or shop, please"],
  [{ name: "A", email: "a@b", phone: "7135550100" }, "That email does not look right"],
  [{ name: "A", email: "a@b.co", phone: "555-0100" }, "That phone number does not look right"],
  [{ name: "A", email: "a@b.co", phone: "0135550100" }, "That phone number does not look right"],
  [{ name: "A", email: "a@b.co", phone: "+44 20 7946 0958" }, "That phone number does not look right"],
]) {
  const r = await req(one.base, "/api/sell/join/start", { body: d });
  eq([r.status, r.json.detail], [400, say], "typed rules");
}
{
  const start = await req(one.base, "/api/sell/join/start",
    { body: { name: " One   Shop ", email: " One@Shop.example ", phone: "+1 713.555.0100" } });
  eq(start.json.rp, { id: "localhost", name: "LOCAPA" }, "rp from the request");
  eq(start.json.user.displayName, "One Shop");
  var phone1 = await Phone.ec();
  // a question made by one running copy is accepted by another
  const joined = await req(two.base, "/api/sell/join", { body: phone1.make(start.json, two.base) });
  eq(joined.status, 200, "join on the other copy " + JSON.stringify(joined.json));
  eq(joined.json.phone, "(713) 555-0100");
  ok((joined.headers.get("set-cookie") || "").includes("HttpOnly"), "cookie no script can read");
  ok(!(joined.headers.get("set-cookie") || "").includes("Secure"), "localhost cookie without Secure");
  var seller1 = { phone: phone1, cookie: cookieOf(joined) };
  const back = await enter(one.base, phone1);
  eq(back.status, 200, "enter");
  eq(back.json, joined.json, "same seller shown");
}
{
  const r = await req(one.base, "/api/sell/join/start",
    { body: { name: "Again", email: "one@shop.example", phone: "7135550101" } });
  eq(r.status, 409, "email already has an account");
  const stranger = await Phone.ec();
  eq((await enter(one.base, stranger)).status, 404, "a phone nobody knows");
  // the same phone cannot join twice, and the half-made account is taken back
  const start = await req(one.base, "/api/sell/join/start",
    { body: { name: "Copy", email: "copy@shop.example", phone: "7135550109" } });
  const savedUser = phone1.user;
  const again = await req(one.base, "/api/sell/join", { body: phone1.make(start.json, one.base) });
  phone1.user = savedUser;
  eq([again.status, again.json.detail], [409, "This phone already has an account. Log in"]);
  eq((await sql("SELECT 1 AS x FROM sellers WHERE email = 'copy@shop.example'")).length, 0, "no half account left");
}
// signed notes, checked directly
{
  const m = { id: "a".repeat(32), round: 1 };
  const note = await A.note("test-secret", m);
  eq(await A.read("test-secret", note), [m.id, 1]);
  eq(await A.read("other", note), null);
  eq(await A.read("test-secret", "x"), null);
  eq(A.shownPhone("7135550100"), "(713) 555-0100");
}
const seller2 = await joinSeller(one.base, "two@shop.example", "Two Shop", "8325550102");
// an RSA phone too, and malformed signatures refused
{
  const rsa = await Phone.rsa();
  const s3 = await joinSeller(one.base, "rsa@shop.example", "RSA Shop", "8325550103", rsa);
  eq((await enter(one.base, rsa)).status, 200, "RS256 opens");
  const start = await req(one.base, "/api/sell/open/start", { body: {} });
  const bad = await req(one.base, "/api/sell/open", { body: await rsa.open(start.json, one.base, (s) => s.subarray(0, 100)) });
  eq(bad.status, 403, "short RSA signature refused");
  for (const spoil of [(s) => Buffer.from([0x30, 3, 2, 1, 0]), (s) => s.subarray(0, s.length - 3),
                       (s) => Buffer.concat([s, Buffer.from([0])]), () => Buffer.alloc(64, 7)]) {
    const st = await req(one.base, "/api/sell/open/start", { body: {} });
    const r = await req(one.base, "/api/sell/open", { body: await phone1.open(st.json, one.base, spoil) });
    eq([r.status, r.json.detail], [403, "That did not open. Try again"], "malformed DER refused");
  }
  // two requests with the same question at the same moment: only one gets in
  const st = await req(one.base, "/api/sell/open/start", { body: {} });
  const both = await Promise.all([
    req(one.base, "/api/sell/open", { body: await phone1.open(st.json, one.base) }),
    req(two.base, "/api/sell/open", { body: await phone1.open(st.json, two.base) }),
  ]);
  eq(both.map((r) => r.status).sort(), [200, 400], "same question twice, one in");
  // a question of the wrong kind, and one whose time is up
  const wrong = await req(one.base, "/api/sell/join", { body: phone1.make({ challenge: st.json.challenge, user: { id: b64(randomBytes(16)) } }, one.base) });
  eq(wrong.status, 400, "question already spent");
  const st2 = await req(one.base, "/api/sell/open/start", { body: {} });
  await sql("UPDATE seller_asked SET till = 0 WHERE id = $1", [st2.json.challenge]);
  const late = await req(one.base, "/api/sell/open", { body: await phone1.open(st2.json, one.base) });
  eq([late.status, late.json.detail], [400, "That took too long. Try again"], "question too old");
  // old questions and old counts are swept when a new question is made; addresses are kept only as an HMAC
  await sql("INSERT INTO seller_asked (id, kind, data, till) VALUES ('old', 'open', '{}', 0)");
  await sql("INSERT INTO seller_hits (what, addr, hour, n) VALUES ('start', 'old', 1, 1)");
  await req(one.base, "/api/sell/open/start", { body: {}, ip: "203.0.113.9" });
  eq((await sql("SELECT 1 AS x FROM seller_asked WHERE id = 'old'")).length, 0, "old questions swept");
  eq((await sql("SELECT 1 AS x FROM seller_hits WHERE addr = 'old'")).length, 0, "old counts swept");
  const hits = await sql("SELECT addr FROM seller_hits");
  ok(hits.length && hits.every((h) => /^[0-9a-f]{64}$/.test(h.addr)), "addresses only as HMAC");
  void s3;
}

// ---- parts: the happy road
const id1a = await uploadId(one.base, seller1.cookie, pic(1000), pic(200));
const id1b = await uploadId(one.base, seller1.cookie, pic(900), pic(190));
let mine = (await req(one.base, "/api/sell/part", { body: partBody([id1a, id1b]), cookie: seller1.cookie })).json;
eq(mine.name, "One Shop"); eq(mine.phone, "(713) 555-0100"); eq(mine.parts.length, 1);
let p1 = mine.parts[0];
eq(p1.state, "waiting"); eq(p1.from, 2015); eq(p1.photos.length, 2);
eq(p1.photos[0].small, `/photo/${p1.photos[0].id}/small`);
{
  const r = await req(one.base, p1.photos[0].small, { cookie: seller1.cookie });
  eq(r.status, 200, "own photo opens");
  eq(r.headers.get("content-type"), "image/jpeg");
  eq(r.headers.get("x-content-type-options"), "nosniff");
  eq(r.headers.get("cache-control"), "private, no-store");
  eq((await req(one.base, p1.photos[0].small)).status, 404, "not live: nobody else");
  eq((await req(one.base, p1.photos[0].small, { cookie: seller2.cookie })).status, 404, "not live: not the other seller");
  eq((await req(one.base, `/photo/${p1.photos[0].id}/huge`, { cookie: seller1.cookie })).status, 404, "no such size");
  // a photo not yet on a part is its seller's only
  const loose = await uploadId(one.base, seller1.cookie);
  eq((await req(one.base, `/photo/${loose}/small`, { cookie: seller1.cookie })).status, 200, "loose photo is owner's");
  eq((await req(one.base, `/photo/${loose}/small`, { cookie: seller2.cookie })).status, 404, "loose photo not other's");
  eq((await req(one.base, `/photo/${loose}/small`)).status, 404, "loose photo not public");
  // photos never used, older than a day, go on the next upload
  await sql("UPDATE part_photos SET made = now() - interval '2 days' WHERE id = $1", [loose]);
  await uploadId(one.base, seller1.cookie);
  eq((await sql("SELECT 1 AS x FROM part_photos WHERE id = $1", [loose])).length, 0, "stale loose photo swept");
  eq((await req(one.base, `/photo/${loose}/small`, { cookie: seller1.cookie })).status, 404, "swept photo gone");
}
await new Promise((r) => setTimeout(r, 20));
{
  const a = await uploadId(one.base, seller1.cookie), b = await uploadId(one.base, seller1.cookie);
  mine = (await req(one.base, "/api/sell/part",
    { body: partBody([a, b], { title: "Headlight", category: "Lights" }), cookie: seller1.cookie })).json;
  eq(mine.parts.map((p) => p.title), ["Headlight", "Alternator"], "newest first");
  const p2 = mine.parts[0];
  const after = (await req(one.base, "/api/sell/part/delete", { body: { id: p2.id }, cookie: seller1.cookie })).json;
  eq(after.parts.map((p) => p.title), ["Alternator"]);
  eq((await req(one.base, p2.photos[0].big, { cookie: seller1.cookie })).status, 404, "its photos went with it");
}

// every rule, checked again on the server
{
  const year = new Date().getFullYear();
  const some = await uploadId(one.base, seller1.cookie);
  const bads = [
    partBody([some], { title: "" }), partBody([some], { title: "x".repeat(56) }),
    partBody([some], { category: "Engines " }), partBody([some], { category: "Wings" }),
    partBody([some], { make: "" }), partBody([some], { make: "x".repeat(35) }),
    partBody([some], { model: "" }), partBody([some], { model: "x".repeat(35) }),
    partBody([some], { from: 1899 }), partBody([some], { from: year + 3 }), partBody([some], { to: year + 3 }),
    partBody([some], { from: 2021, to: 2020 }), partBody([some], { from: "2015" }),
    partBody([some], { price: 0 }), partBody([some], { price: 100000 }), partBody([some], { price: 89.5 }),
    partBody([some], { price: true }), partBody([some], { county: "Travis" }),
    partBody([some], { note: "x".repeat(234) }),
    partBody([]), partBody([some, some, some, some, some, some]), partBody(["nope"]),
    partBody([some, some]), partBody([42]), partBody("x"),
  ];
  for (const bad of bads) {
    const r = await req(one.base, "/api/sell/part", { body: bad, cookie: seller1.cookie });
    eq(r.status, 400, "bad part refused: " + JSON.stringify(bad).slice(0, 80));
  }
  const gone = await req(one.base, "/api/sell/part", { body: partBody(["nope"]), cookie: seller1.cookie });
  eq(gone.json.detail, "That photo is gone. Add it again");
  // photo uploads: sizes and kind
  eq((await upload(one.base, seller1.cookie, pic(P.BIG + 1), pic())).status, 400, "big too big");
  eq((await upload(one.base, seller1.cookie, pic(), pic(P.SMALL + 1))).status, 400, "small too big");
  eq((await upload(one.base, seller1.cookie, Buffer.from("not a jpeg at all"), pic())).status, 400, "not a jpeg");
  const form = new FormData();
  form.append("big", new Blob([pic()]), "big.jpg");
  eq((await req(one.base, "/api/sell/photo", { form, cookie: seller1.cookie })).status, 400, "small missing");
  // login first, before the form is read
  const junk = new FormData(); junk.append("big", "words");
  eq((await req(one.base, "/api/sell/photo", { form: junk })).status, 401, "no login, form unread");
  eq((await req(one.base, "/api/sell/photo", { form: junk, cookie: seller1.cookie })).status, 400, "logged in, form read");
  // the whole request at most 500 KB
  const huge = new FormData();
  huge.append("big", new Blob([pic(490000)]), "big.jpg");
  huge.append("small", new Blob([pic(20000)]), "small.jpg");
  eq((await req(one.base, "/api/sell/photo", { form: huge, cookie: seller1.cookie })).status, 413, "form too big");
  // boundaries, checked directly
  const [edge] = P.checked(partBody(["x"], { title: "x".repeat(55), make: "x".repeat(34), note: "x".repeat(233), price: 99999, from: 1900, to: year + 2 }));
  eq(edge.price, 99999);
  eq([true, false, undefined, "yes"].map((uber) => P.checked(partBody(["x"], { uber }))[0].uber),
     [true, false, false, false], "uber is true only when it is exactly true");
  for (const cat of P.CATS) P.checked(partBody(["x"], { category: cat }));
  for (const county of P.COUNTIES) P.checked(partBody(["x"], { county }));
  eq([P.CATS.length, P.COUNTIES.length], [9, 8]);
  // 89 uploads an hour per seller
  const sellerRow = (await sql("SELECT id FROM sellers WHERE email = 'one@shop.example'"))[0];
  const addr = createHmac("sha256", "test-secret").update("hit|seller|" + sellerRow.id).digest("hex");
  await sql(`INSERT INTO seller_hits (what, addr, hour, n) VALUES ('photo', $1, $2, 89)
             ON CONFLICT (what, addr, hour) DO UPDATE SET n = 89`, [addr, Math.floor(Date.now() / 3600000)]);
  eq((await upload(one.base, seller1.cookie)).status, 429, "photo limit");
  await sql("DELETE FROM seller_hits WHERE what = 'photo'");
}

// one seller cannot see or change another's part, or use another's photo
let theirs;
{
  const a = await uploadId(one.base, seller2.cookie);
  theirs = (await req(one.base, "/api/sell/part",
    { body: partBody([a], { title: "Transmission", category: "Transmissions" }), cookie: seller2.cookie })).json.parts[0];
  const loose2 = await uploadId(one.base, seller2.cookie);
  for (const [path, body] of [["/api/sell/part", partBody([id1a], { id: theirs.id })],
                              ["/api/sell/part/sold", { id: theirs.id }],
                              ["/api/sell/part/delete", { id: theirs.id }]]) {
    eq((await req(one.base, path, { body, cookie: seller1.cookie })).status, 404, "other's part is not there");
  }
  const steal = await req(one.base, "/api/sell/part", { body: partBody([loose2], { id: p1.id }), cookie: seller1.cookie });
  eq([steal.status, steal.json.detail], [400, "That photo is gone. Add it again"], "other's photo cannot be used");
  const steal2 = await req(one.base, "/api/sell/part", { body: partBody([theirs.photos[0].id]), cookie: seller1.cookie });
  eq(steal2.status, 400, "other's part photo cannot be used");
  const meNow = (await req(one.base, "/api/sell/me", { cookie: seller1.cookie })).json;
  eq(meNow.parts[0].title, "Alternator", "nothing changed");
}

// edit keeps, drops and reorders photos, and waits again
{
  await sql("UPDATE parts SET state = 'live', said = 'old reason' WHERE id = $1", [p1.id]);
  const pub = await req(one.base, p1.photos[0].big);
  eq(pub.status, 200, "live photos are public");
  eq(pub.headers.get("cache-control"), "public, max-age=86400");
  const keep = p1.photos[1].id, dropped = p1.photos[0].id;
  const fresh = await uploadId(one.base, seller1.cookie, pic(800), pic(180));
  mine = (await req(one.base, "/api/sell/part",
    { body: partBody([keep, fresh], { id: p1.id, title: "Alternator, tested" }), cookie: seller1.cookie })).json;
  p1 = mine.parts[0];
  eq([p1.state, p1.said, p1.photos[0].id, p1.photos.length], ["waiting", "", keep, 2], "edit waits again");
  eq((await req(one.base, `/photo/${dropped}/big`, { cookie: seller1.cookie })).status, 404, "dropped photo gone");
  eq((await req(one.base, "/api/sell/part",
    { body: partBody([keep, keep], { id: p1.id }), cookie: seller1.cookie })).status, 400, "no photo twice");
  eq((await req(one.base, "/api/sell/part/sold", { body: { id: p1.id }, cookie: seller1.cookie })).status, 409,
    "only a live part can be sold");
  await sql("UPDATE parts SET state = 'live' WHERE id = $1", [p1.id]);
  eq((await req(one.base, "/api/sell/part/sold", { body: { id: p1.id }, cookie: seller1.cookie })).json.parts[0].state, "sold");
  eq((await req(one.base, "/api/sell/part",
    { body: partBody([keep], { id: p1.id }), cookie: seller1.cookie })).status, 409, "a sold part cannot be edited");
  eq((await req(one.base, "/api/sell/part/sold", { body: { id: p1.id }, cookie: seller1.cookie })).status, 409);
}

// the email link: once, and a lost phone is locked out
{
  const before = (await sql("SELECT count(*) AS n FROM seller_links WHERE kind = 'in'"))[0].n;
  const nobody = await req(one.base, "/api/sell/link", { body: { email: "nobody@shop.example" } });
  eq([nobody.status, nobody.json], [200, {}], "same answer either way");
  eq(Number((await sql("SELECT count(*) AS n FROM seller_links WHERE kind = 'in'"))[0].n), Number(before), "no link for nobody");
  const asked = await req(one.base, "/api/sell/link", { body: { email: "one@shop.example" } });
  eq([asked.status, asked.json], [200, {}]);
  // the lookup and the link happen after the answer, in waitUntil, so they land a moment later
  let links = Number(before);
  for (let i = 0; i < 50 && links !== Number(before) + 1; i++) {
    await new Promise((r) => setTimeout(r, 100));
    links = Number((await sql("SELECT count(*) AS n FROM seller_links WHERE kind = 'in'"))[0].n);
  }
  eq(links, Number(before) + 1, "link made, and none for nobody");
  // the letter itself, with the sending caught
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { sent.push([url, JSON.parse(opts.body)]); return new Response("{}", { status: 200 }); };
  try {
    const waits = [];
    mail.link({ env: { EMAIL_KEY: "k", EMAIL_ACCOUNT: "acct" }, rp: "locapa.com",
                origin: "https://www.locapa.com", waitUntil: (p) => waits.push(p) },
              "one@shop.example", "tok", 13);
    await Promise.all(waits);
  } finally { globalThis.fetch = realFetch; }
  eq(sent[0][1].from, { address: "hello@locapa.com", name: "LOCAPA" });
  ok(sent[0][1].text.includes("Open my page: https://www.locapa.com/sell#in=tok"), "link in the letter");
  ok(sent[0][1].html.includes("https://www.locapa.com/sell#in=tok"), "link in the dressed letter");
  // a known link, planted as the emailed one would be stored: hashed, once, 13 minutes
  const sellerRow = (await sql("SELECT id FROM sellers WHERE email = 'one@shop.example'"))[0];
  const token = b64(randomBytes(32));
  await sql("INSERT INTO seller_links (id, seller, kind, till) VALUES ($1, $2, 'in', $3)",
    [createHash("sha256").update(token).digest("hex"), sellerRow.id, Math.floor(Date.now() / 1000) + 780]);
  const back = await req(one.base, "/api/sell/link/open", { body: { link: token } });
  eq(back.status, 200, "link opens");
  ok(back.json.fresh, "fresh token given");
  eq((await req(one.base, "/api/sell/link/open", { body: { link: token } })).status, 403, "never twice");
  const oldCookie = seller1.cookie;
  const lost = await req(one.base, "/api/sell/lost", { body: { fresh: back.json.fresh } });
  eq(lost.status, 200, "lost phone locked out");
  seller1.cookie = cookieOf(lost);
  eq((await req(one.base, "/api/sell/me", { cookie: oldCookie })).status, 401, "every old login ends");
  eq((await enter(one.base, phone1)).status, 404, "and the lost key with it");
  const newPhone = await Phone.ec();
  const addStart = await req(one.base, "/api/sell/add/start", { body: { fresh: back.json.fresh } });
  eq(addStart.status, 200, "add/start");
  const added = await req(one.base, "/api/sell/add",
    { body: { ...newPhone.make(addStart.json, one.base), fresh: back.json.fresh } });
  eq(added.status, 200, "new phone added " + JSON.stringify(added.json));
  seller1 = { phone: newPhone, cookie: cookieOf(added) };
  eq((await enter(one.base, newPhone)).status, 200, "new phone opens");
}

// tries are counted per address, and X-Forwarded-For cannot wash them away
{
  let last;
  for (let i = 0; i < 9; i++) {
    last = await req(one.base, "/api/sell/link", {
      body: { email: `nobody${i}@shop.example` }, ip: "198.51.100.7",
      headers: { "X-Forwarded-For": `203.0.113.${i}` },
    });
  }
  eq(last.status, 429, "link limit holds despite X-Forwarded-For");
}

// the doors
{
  const home = await req(one.base, "/");
  eq(home.status, 200, "homepage");
  ok(home.text.includes("Take a photo, name your price. Buyers near you call or text."), "homepage sell words");
  ok(home.text.includes('<a class="btn" href="/sell">'), "homepage sell link");
  ok(!home.text.includes("Seller registration is coming soon."), "no coming soon");
  const sellPage = await req(one.base, "/sell");
  eq(sellPage.status, 200, "sell page");
  eq(sellPage.headers.get("x-frame-options"), "DENY");
  eq(sellPage.headers.get("cache-control"), "private, no-store");
  ok(sellPage.text.includes("/api/sell/"), "sell page asks the Worker");
  eq((await req(one.base, "/health")).json, { ok: true });
  eq((await req(one.base, "/nope")).status, 404);
  eq((await req(one.base, "/docs")).status, 404);
  eq((await req(one.base, "/api/sell/open/start", { body: {}, origin: "https://evil.example" })).status, 403, "other page refused");
  eq((await req(one.base, "/api/sell/open/start", { body: {}, origin: null })).status, 403, "no origin, no answer");
  eq((await req(one.base, "/api/sell/me")).status, 401, "log in first");
  const me = await req(one.base, "/api/sell/me", { cookie: seller1.cookie });
  eq(me.status, 200); eq(me.headers.get("cache-control"), "no-store");
  eq(me.json.parts[0].state, "sold");
  const bigBody = await fetch(one.base + "/api/sell/part", {
    method: "POST",
    headers: { Origin: one.base, "Content-Type": "application/json", Cookie: seller1.cookie, "CF-Connecting-IP": "10.9.9.9" },
    body: "x".repeat(13001),
  });
  eq(bigBody.status, 413, "body too big");
  const wheelPhoto = await uploadId(one.base, seller1.cookie);
  const made = await req(one.base, "/api/sell/part",
    { body: partBody([wheelPhoto], { title: "Wheel", category: "Wheels & tires" }), cookie: seller1.cookie });
  eq(made.json.parts[0].title, "Wheel");
  const shot = made.json.parts[0].photos[0].small;
  eq((await req(one.base, shot, { cookie: seller1.cookie })).status, 200, "photo opens for owner");
  eq((await req(one.base, shot)).status, 404, "photo shut for others");
  const out = await req(one.base, "/api/sell/out", { body: {}, cookie: seller1.cookie });
  eq(out.status, 200);
  ok((out.headers.get("set-cookie") || "").startsWith("locapa_seller=;"), "cookie cleared");
  // deleting the account takes keys, parts and photo rows with it
  const gone = await req(one.base, "/api/sell/delete", { body: {}, cookie: seller2.cookie });
  eq(gone.status, 200, "account deleted");
  eq((await sql("SELECT 1 AS x FROM sellers WHERE email = 'two@shop.example'")).length, 0);
  eq((await sql("SELECT 1 AS x FROM parts WHERE id = $1", [theirs.id])).length, 0);
  eq((await sql("SELECT 1 AS x FROM part_photos WHERE part = $1", [theirs.id])).length, 0);
  eq((await req(one.base, theirs.photos[0].small)).status, 404, "deleted account photo gone");
}


// ---- finding a part: live only, open to everybody
{
  const altPhoto = await uploadId(one.base, seller1.cookie);
  const alt = (await req(one.base, "/api/sell/part", { body: partBody([altPhoto]), cookie: seller1.cookie })).json.parts[0];
  const headPhoto = await uploadId(one.base, seller1.cookie);
  const head = (await req(one.base, "/api/sell/part", {
    body: partBody([headPhoto], { title: "Headlight", category: "Lights", make: "Porsche", model: "Boxster", from: 2010, to: 2015, county: "Galveston", uber: true }),
    cookie: seller1.cookie })).json.parts[0];
  const mirrorPhoto = await uploadId(one.base, seller1.cookie);
  const mirror = (await req(one.base, "/api/sell/part", {
    body: partBody([mirrorPhoto], { title: "Mirror", category: "Body panels" }), cookie: seller1.cookie })).json.parts[0];
  await sql("UPDATE parts SET state = 'live' WHERE id IN ($1, $2)", [alt.id, head.id]);
  await sql("UPDATE parts SET state = 'no' WHERE id = $1", [mirror.id]);
  const find = async (q) => req(one.base, "/api/parts?" + new URLSearchParams(q));
  const ids = (r) => r.json.parts.map((p) => p.id);
  let r = await find({ q: "2016 F-150 alternator, Harris County" });
  eq([r.status, ids(r), r.json.more], [200, [alt.id], false], "search reads year, dash and county");
  eq(r.headers.get("cache-control"), "public, max-age=55", "search may be kept briefly");
  ok(!r.text.includes("one@shop.example"), "no email in search");
  eq(r.json.parts[0].photo, `/photo/${altPhoto}/small`, "cover is the small photo");
  eq(ids(await find({ q: "f150 alternator" })), [alt.id]);
  eq(ids(await find({ q: "2021 f150 alternator" })), [], "a year it does not fit finds nothing");
  eq(ids(await find({ q: "headlights boxster" })), [head.id], "headlights finds Headlight");
  for (const q of ["%", "_", "'", "\\", "%_'\\ alternator"]) {
    eq((await find({ q })).status, 200, "odd characters do no harm: " + q);
  }
  eq(ids(await find({ q: "%_'\\ alternator" })), [alt.id]);
  eq(ids(await find({ make: "ford", model: "F-150", year: "2016", category: "Electrical", county: "Harris" })), [alt.id], "filters");
  eq(ids(await find({ make: "Ford", year: "2021" })), [], "year filter");
  eq([alt.uber, head.uber], [false, true], "uber in the seller's own parts");
  eq(ids(await find({ uber: "1" })), [head.id], "uber=1 shows only parts that can go by Uber");
  eq((await find({ uber: "1" })).json.parts[0].uber, true, "uber in search");
  eq(ids(await find({ uber: "1", make: "Porsche", county: "Galveston" })), [head.id],
     "uber filter with make and county");
  eq(ids(await find({ uber: "1", make: "Ford", county: "Harris" })), [], "uber filter can empty the list");
  eq(ids(await find({ uber: "yes" })).sort(), [alt.id, head.id].sort(), "any other uber value is ignored");
  eq(ids(await find({ year: "soon", page: "0" })).sort(), [alt.id, head.id].sort(), "unreadable year and page are not given");
  // waiting, turned down and sold are in neither call, and their photos stay closed
  const meNow = (await req(one.base, "/api/sell/me", { cookie: seller1.cookie })).json;
  const wheel = meNow.parts.find((p) => p.title === "Wheel");
  const soldPart = meNow.parts.find((p) => p.state === "sold");
  eq([wheel.state, soldPart.state], ["waiting", "sold"]);
  for (const p of [wheel, mirror, soldPart]) {
    eq((await req(one.base, "/api/part?id=" + p.id)).status, 404, "not live: no part page");
    eq((await req(one.base, p.photos[0].small)).status, 404, "not live: photo closed");
  }
  eq(ids(await find({ q: "wheel" })), []);
  eq(ids(await find({ q: "mirror" })), []);
  // one live part in full
  r = await req(one.base, "/api/part?id=" + alt.id);
  eq(r.status, 200, "part page call");
  eq(r.headers.get("cache-control"), "public, max-age=55");
  eq(Object.keys(r.json).sort(),
     ["category", "county", "from", "id", "make", "model", "note", "phone", "photos", "price", "seller", "title", "to", "uber"],
     "part page fields, no email and no seller id");
  eq([r.json.seller, r.json.phone, r.json.photos], ["One Shop", "(713) 555-0100", [`/photo/${altPhoto}/big`]]);
  eq([r.json.uber, (await req(one.base, "/api/part?id=" + head.id)).json.uber], [false, true],
     "uber on the part page");
  ok(!r.text.includes("one@shop.example"), "no email on the part page");
  eq((await req(one.base, "/api/part")).status, 404, "no id, no part");
  eq((await req(one.base, "/api/part?id=nope")).status, 404);
  // the pages themselves
  for (const path of ["/find", "/part", "/cars.js", "/look.css", "/lcp.svg"]) {
    eq((await req(one.base, path)).status, 200, path + " is served");
  }
  // 22 live parts: 21 and more, then 1 and no more
  const sellerRow = (await sql("SELECT id FROM sellers WHERE email = 'one@shop.example'"))[0];
  for (let i = 1; i <= 20; i++) {
    await sql(`INSERT INTO parts (id, seller, title, category, make, model, from_year, to_year, price, county, state)
               VALUES ($1, $2, 'Bulk part', 'Engines', 'Ford', 'F-150', 2015, 2020, 10, 'Harris', 'live')`,
              ["bulk" + String(i).padStart(2, "0"), sellerRow.id]);
  }
  r = await find({});
  eq([r.json.parts.length, r.json.more], [21, true], "first page of 22");
  r = await find({ page: "2" });
  eq([r.json.parts.length, r.json.more], [1, false], "second page of 22");
  await sql("DELETE FROM parts WHERE id LIKE 'bulk%'");
}

// ---- can go by Uber: a change turns it on and off, and waits again like any change
{
  const ph = await uploadId(one.base, seller1.cookie);
  let part = (await req(one.base, "/api/sell/part",
    { body: partBody([ph], { title: "Uberwidget", uber: true }), cookie: seller1.cookie })).json.parts[0];
  eq([part.uber, part.state], [true, "waiting"], "saved with uber true");
  await sql("UPDATE parts SET state = 'live' WHERE id = $1", [part.id]);
  part = (await req(one.base, "/api/sell/part",
    { body: partBody([ph], { id: part.id, title: "Uberwidget", uber: false }), cookie: seller1.cookie })).json.parts[0];
  eq([part.uber, part.state], [false, "waiting"], "a change turns uber off and waits again");
  await sql("UPDATE parts SET state = 'live' WHERE id = $1", [part.id]);
  part = (await req(one.base, "/api/sell/part",
    { body: partBody([ph], { id: part.id, title: "Uberwidget", uber: true }), cookie: seller1.cookie })).json.parts[0];
  eq([part.uber, part.state], [true, "waiting"], "a change turns uber on and waits again");
  part = (await req(one.base, "/api/sell/part",
    { body: partBody([ph], { id: part.id, title: "Uberwidget", uber: "yes" }), cookie: seller1.cookie })).json.parts[0];
  eq(part.uber, false, "uber \"yes\" is not true on a change");
  eq((await req(one.base, "/api/sell/part/delete", { body: { id: part.id }, cookie: seller1.cookie })).status, 200);
}

// ---- the studio doors, and the owner's desk
{
  const rawStudio = (headers, body) => fetch(one.base + "/api/sell/studio", {
    method: "POST", headers: { "Content-Type": "image/jpeg", "CF-Connecting-IP": "10.7.7.7", ...headers }, body,
  });
  eq((await rawStudio({ Origin: one.base }, pic(1000))).status, 401, "studio: no login, body unread");
  eq((await rawStudio({ Origin: "https://evil.example", Cookie: seller1.cookie }, pic(1000))).status, 403,
    "studio: another page refused");
  eq((await rawStudio({ Origin: one.base, Cookie: seller1.cookie }, pic(987 * 1024 + 1))).status, 413,
    "studio: too big");

  // joining with owner:true in it does not make an owner
  const start = await req(one.base, "/api/sell/join/start",
    { body: { name: "Desk Shop", email: "desk@shop.example", phone: "7135550112", owner: true } });
  const deskPhone = await Phone.ec();
  const joined = await req(one.base, "/api/sell/join",
    { body: { ...deskPhone.make(start.json, one.base), owner: true } });
  eq([joined.status, joined.json.owner], [200, false], "owner:true at joining makes no owner");
  const deskSeller = { cookie: cookieOf(joined) };
  eq((await req(one.base, "/api/sell/me", { cookie: deskSeller.cookie })).json.owner, false);
  // not logged in: 401 on all three; a normal seller: 404 on all three, as if the desk did not exist
  for (const [path, body] of [["/api/desk", undefined], ["/api/desk/live", { id: "x", turn: 1 }],
                              ["/api/desk/no", { id: "x", turn: 1, said: "No" }]]) {
    eq((await req(one.base, path, { body })).status, 401, "desk without a login: " + path);
    eq((await req(one.base, path, { body, cookie: deskSeller.cookie })).status, 404, "desk for a seller: " + path);
  }
  const mkPart = async (title, extra = {}) => {
    const ph = await uploadId(one.base, deskSeller.cookie);
    const r = await req(one.base, "/api/sell/part", { body: partBody([ph], { title, ...extra }), cookie: deskSeller.cookie });
    eq(r.status, 200, "desk part made");
    return r.json.parts.find((p) => p.title === title);
  };
  const a = await mkPart("Deskalpha", { uber: true }), b = await mkPart("Deskbravo");
  await sql("UPDATE parts SET sent = now() - interval '2 hours', said = 'old reason' WHERE id = $1", [a.id]);
  await sql("UPDATE parts SET sent = now() - interval '1 hour' WHERE id = $1", [b.id]);
  await sql("UPDATE parts SET sent = now() - interval '5 hours' WHERE state = 'live' AND title = 'Alternator'");
  await sql("UPDATE parts SET sent = now() - interval '4 hours' WHERE state = 'live' AND title = 'Headlight'");
  eq((await req(one.base, "/api/desk/live", { body: { id: a.id, turn: 1 }, cookie: deskSeller.cookie })).status, 404,
    "a seller cannot approve their own part");
  eq((await req(one.base, "/api/sell/me", { cookie: seller1.cookie })).json.owner, false, "not owner yet");
  eq((await req(one.base, "/api/desk", { cookie: seller1.cookie })).status, 404, "desk shut before the switch");
  // the only way to become owner: switched on by hand in the database
  await sql("UPDATE sellers SET owner = true WHERE email = 'one@shop.example'");
  eq((await req(one.base, "/api/sell/me", { cookie: seller1.cookie })).json.owner, true, "owner after the switch");
  const desk = await req(one.base, "/api/desk", { cookie: seller1.cookie });
  eq(desk.status, 200, "the owner opens the desk");
  eq(desk.headers.get("cache-control"), "no-store", "desk answers are never kept");
  eq(desk.json.waiting.slice(0, 2).map((p) => p.id), [a.id, b.id], "waiting, oldest first");
  eq(desk.json.live.map((p) => p.title), ["Headlight", "Alternator"], "live, newest first");
  const da = desk.json.waiting[0];
  eq([da.turn, da.seller, da.phone, da.email], [1, "Desk Shop", "(713) 555-0112", "desk@shop.example"]);
  eq([da.uber, desk.json.waiting[1].uber], [true, false], "uber on the desk");
  eq(da.photos, [{ id: a.photos[0].id, big: a.photos[0].big }], "desk photos are the big ones");
  ok(!Number.isNaN(Date.parse(da.sent)), "desk sent is a time: "+JSON.stringify(da.sent));
  // the owner may open every photo on a part, and no loose photo of somebody else's
  const ownPhoto = await req(one.base, a.photos[0].big, { cookie: seller1.cookie });
  eq([ownPhoto.status, ownPhoto.headers.get("cache-control")], [200, "private, no-store"], "owner opens a waiting photo");
  eq((await req(one.base, a.photos[0].big)).status, 404, "waiting photo still shut to everybody else");
  const loose = await uploadId(one.base, deskSeller.cookie);
  eq((await req(one.base, `/photo/${loose}/big`, { cookie: seller1.cookie })).status, 404,
    "a loose photo is its seller's only, owner included");
  // the turn, a gone part, the reason, and the origin are all checked
  const wrong = await req(one.base, "/api/desk/live", { body: { id: a.id, turn: 99 }, cookie: seller1.cookie });
  eq([wrong.status, wrong.json.detail], [409, "The seller changed it. Look again"], "wrong turn refused");
  const gone = await req(one.base, "/api/desk/live", { body: { id: "nope", turn: 1 }, cookie: seller1.cookie });
  eq([gone.status, gone.json.detail], [404, "That part is gone"]);
  for (const said of ["", "x".repeat(145), 42]) {
    eq((await req(one.base, "/api/desk/no", { body: { id: b.id, turn: 1, said }, cookie: seller1.cookie })).status,
      400, "a reason of 1 to 144 characters");
  }
  eq((await req(one.base, "/api/desk/live",
    { body: { id: a.id, turn: 1 }, cookie: seller1.cookie, origin: "https://evil.example" })).status, 403,
    "desk from another page refused");
  // approve: it appears in search, and the old reason is emptied
  const approved = await req(one.base, "/api/desk/live", { body: { id: a.id, turn: 1 }, cookie: seller1.cookie });
  eq(approved.status, 200, "approve");
  ok(approved.json.live.some((p) => p.id === a.id) && !approved.json.waiting.some((p) => p.id === a.id),
    "approved part moves to live on the desk");
  eq((await req(one.base, "/api/parts?q=deskalpha")).json.parts.map((p) => p.id), [a.id], "approved part is in search");
  let mineNow = (await req(one.base, "/api/sell/me", { cookie: deskSeller.cookie })).json;
  eq([mineNow.parts.find((p) => p.id === a.id).state, mineNow.parts.find((p) => p.id === a.id).said],
    ["live", ""], "approve empties the reason");
  // turn down: the seller sees the reason, and it is not in search
  const why = "The photo does not show the part well. Add a clearer one";
  eq((await req(one.base, "/api/desk/no", { body: { id: b.id, turn: 1, said: why }, cookie: seller1.cookie })).status, 200);
  mineNow = (await req(one.base, "/api/sell/me", { cookie: deskSeller.cookie })).json;
  eq([mineNow.parts.find((p) => p.id === b.id).state, mineNow.parts.find((p) => p.id === b.id).said],
    ["no", why], "the seller sees why");
  eq((await req(one.base, "/api/parts?q=deskbravo")).json.parts, [], "turned down is not in search");
  // take a live part down the same way
  eq((await req(one.base, "/api/desk/no",
    { body: { id: a.id, turn: 1, said: "Taken down for a look" }, cookie: seller1.cookie })).status, 200, "take down");
  eq((await req(one.base, "/api/parts?q=deskalpha")).json.parts, [], "taken down leaves search");
  // the seller saves it again: the turn goes up, sent moves to now, owner:true in the call does nothing
  await sql("UPDATE parts SET sent = now() - interval '3 days' WHERE id = $1", [a.id]);
  const edited = await req(one.base, "/api/sell/part",
    { body: partBody([a.photos[0].id], { id: a.id, title: "Deskalpha", owner: true }), cookie: deskSeller.cookie });
  eq([edited.status, edited.json.owner], [200, false], "owner:true in a save makes no owner");
  let deskNow = (await req(one.base, "/api/desk", { cookie: seller1.cookie })).json;
  let daNow = deskNow.waiting.find((p) => p.id === a.id);
  eq(daNow.turn, 2, "saving puts the turn up");
  ok(Date.parse(daNow.sent) > Date.now() - 60000, "saving moves sent to now");
  eq((await req(one.base, "/api/desk/live", { body: { id: a.id, turn: 1 }, cookie: seller1.cookie })).status, 409,
    "the old turn no longer approves");
  // the seller changes it after the owner loaded the desk: the tap with the old turn is refused
  await req(one.base, "/api/sell/part",
    { body: partBody([a.photos[0].id], { id: a.id, title: "Deskalpha", price: 55 }), cookie: deskSeller.cookie });
  const stale = await req(one.base, "/api/desk/live", { body: { id: a.id, turn: 2 }, cookie: seller1.cookie });
  eq([stale.status, stale.json.detail], [409, "The seller changed it. Look again"], "changed since the look");
  eq((await req(one.base, "/api/parts?q=deskalpha")).json.parts, [], "still waiting after the refused tap");
  eq((await req(one.base, "/api/desk/live", { body: { id: a.id, turn: 3 }, cookie: seller1.cookie })).status, 200,
    "the new turn approves");
  // editing a live part: it waits again and leaves search
  await req(one.base, "/api/sell/part",
    { body: partBody([a.photos[0].id], { id: a.id, title: "Deskalpha", price: 56 }), cookie: deskSeller.cookie });
  eq((await req(one.base, "/api/parts?q=deskalpha")).json.parts, [], "an edited live part leaves search");
  deskNow = (await req(one.base, "/api/desk", { cookie: seller1.cookie })).json;
  daNow = deskNow.waiting.find((p) => p.id === a.id);
  eq(daNow.turn, 4, "editing live waits again, turn up");
  eq((await req(one.base, "/api/desk/live", { body: { id: a.id, turn: 4 }, cookie: seller1.cookie })).status, 200);
  eq((await req(one.base, "/api/desk/live", { body: { id: a.id, turn: 4 }, cookie: seller1.cookie })).status, 409,
    "already live: look again");
  const soldRow = (await sql("SELECT id, turn FROM parts WHERE state = 'sold' LIMIT 1"))[0];
  eq((await req(one.base, "/api/desk/no",
    { body: { id: soldRow.id, turn: Number(soldRow.turn), said: "No" }, cookie: seller1.cookie })).status, 409,
    "a sold part is in another state");
  eq((await req(one.base, "/api/desk/no",
    { body: { id: a.id, turn: 4, said: "Desk test done" }, cookie: seller1.cookie })).status, 200, "tidy up");
}

// without the secret, or without email, said plainly; the pages still work
{
  const bare = await copy({ DATABASE_URL: proxy.url });
  eq((await req(bare.base, "/")).status, 200, "homepage without settings");
  eq((await req(bare.base, "/health")).json, { ok: true });
  eq((await req(bare.base, "/api/parts")).status, 200, "finding parts needs no secret");
  eq((await req(bare.base, "/api/part?id=nope")).status, 404, "and neither does one part");
  const me = await req(bare.base, "/api/sell/me");
  eq([me.status, me.json.detail], [503, "Selling is not set up yet"], "no secret: selling is off");
  const noMail = await copy({ DATABASE_URL: proxy.url, LOCAPA_SECRET: "test-secret" });
  const link = await req(noMail.base, "/api/sell/link", { body: { email: "one@shop.example" } });
  eq([link.status, link.json.detail], [503, "Email is not set up yet"], "no email settings");
}

// the bucket: failing uploads leave no row; deleting leaves no files. Called in this process with a
// bucket that can be made to fail, against the same real Postgres.
{
  const store = new Map();
  let failPut = false;
  const bucket = {
    async put(key, bytes) { if (failPut) throw new Error("bucket down"); store.set(key, bytes); },
    async get(key) { return store.has(key) ? { body: store.get(key) } : null; },
    async delete(keys) { for (const k of [].concat(keys)) store.delete(k); },
  };
  const env = { DATABASE_URL: proxy.url, LOCAPA_SECRET: "test-secret", PHOTOS: bucket };
  const call = async (path, { body, form, cookie } = {}) => {
    const headers = { Origin: "http://localhost", "CF-Connecting-IP": "10.8.8.8" };
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const waits = [];
    const r = await worker.fetch(new Request("http://localhost" + path, {
      method: body !== undefined || form ? "POST" : "GET", headers, body: form || (body !== undefined ? JSON.stringify(body) : undefined),
    }), env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    const textBody = await r.text();
    let json = null; try { json = JSON.parse(textBody); } catch { /* photo */ }
    return { status: r.status, json, headers: r.headers };
  };
  const start = await call("/api/sell/join/start", { body: { name: "Bucket Shop", email: "bucket@shop.example", phone: "7135550111" } });
  const phone = await Phone.ec();
  const joined = await call("/api/sell/join", { body: phone.make(start.json, "http://localhost") });
  eq(joined.status, 200, "in-process join");
  const cookie = cookieOf(joined);
  const formOf = () => {
    const f = new FormData();
    f.append("big", new Blob([pic(1000)]), "big.jpg");
    f.append("small", new Blob([pic(200)]), "small.jpg");
    return f;
  };
  failPut = true;
  const failed = await call("/api/sell/photo", { form: formOf(), cookie });
  eq(failed.status, 503, "bucket down: 503");
  eq((await sql(`SELECT count(*) AS n FROM part_photos ph JOIN sellers s ON s.id = ph.seller
                  WHERE s.email = 'bucket@shop.example'`))[0].n, 0, "no row left behind");
  eq(store.size, 0, "no file left behind");
  failPut = false;
  const up = await call("/api/sell/photo", { form: formOf(), cookie });
  eq(up.status, 200, "upload works again");
  eq([...store.keys()].sort(), [`${up.json.id}/big`, `${up.json.id}/small`], "both sizes in the bucket");
  const madePart = await call("/api/sell/part", { body: partBody([up.json.id]), cookie });
  eq(madePart.status, 200, "part made");
  const partId = madePart.json.parts[0].id;
  eq((await call("/api/sell/part/delete", { body: { id: partId }, cookie })).status, 200);
  eq(store.size, 0, "delete a part: nothing left in the bucket");
  const up2 = await call("/api/sell/photo", { form: formOf(), cookie });
  await call("/api/sell/part", { body: partBody([up2.json.id]), cookie });
  eq(store.size, 2);
  eq((await call("/api/sell/delete", { body: {}, cookie })).status, 200);
  eq(store.size, 0, "delete an account: nothing left in the bucket");
}


// the studio cut-out, with a stand-in for Cloudflare Images: the local simulator does not know
// segment. Called in this process against the same real Postgres.
{
  const seen = [];
  let failImages = false;
  const images = {
    input(stream) {
      const rec = { bytes: 0, head: [], transform: null, output: null };
      seen.push(rec);
      return {
        transform(opts) {
          rec.transform = opts;
          return {
            async output(opts2) {
              rec.output = opts2;
              const buf = Buffer.from(await new Response(stream).arrayBuffer());
              rec.bytes = buf.length;
              rec.head = [...buf.subarray(0, 3)];
              if (failImages) throw Object.assign(new Error("monthly limit"), { code: 9422 });
              return { response: () => new Response(Buffer.from([0x52, 0x49, 0x46, 0x46]),
                { headers: { "Content-Type": "image/webp" } }) };
            },
          };
        },
      };
    },
  };
  const envStudio = { DATABASE_URL: proxy.url, LOCAPA_SECRET: "test-secret", PHOTOS: {}, IMAGES: images };
  const callStudio = async ({ cookie, body, origin = "http://localhost", env = envStudio, headers = {}, duplex } = {}) => {
    const h = { Origin: origin, "Content-Type": "image/jpeg", "CF-Connecting-IP": "10.8.8.9", ...headers };
    if (cookie) h.Cookie = cookie;
    const init = { method: "POST", headers: h, body };
    if (duplex) init.duplex = duplex;
    const r = await worker.fetch(new Request("http://localhost/api/sell/studio", init), env, { waitUntil() {} });
    return { status: r.status, headers: r.headers, text: await r.text() };
  };
  const before = seen.length;
  eq((await callStudio({ body: pic(1000) })).status, 401, "studio in-process: no login first");
  eq((await callStudio({ cookie: seller1.cookie, body: pic(1000), origin: "https://evil.example" })).status, 403,
    "studio in-process: another page refused");
  eq(seen.length, before, "Images is not asked before the login and the origin");
  const cut = await callStudio({ cookie: seller1.cookie, body: pic(1000) });
  eq(cut.status, 200, "studio gives the cut-out");
  eq(cut.headers.get("content-type"), "image/webp");
  eq(cut.headers.get("cache-control"), "no-store", "the cut-out is never kept");
  eq(seen.at(-1).transform, { segment: "foreground" }, "the background is taken away");
  eq(seen.at(-1).output, { format: "image/webp" });
  eq([seen.at(-1).bytes, seen.at(-1).head], [1000, [0xff, 0xd8, 0xff]], "the photo streams through as sent");
  failImages = true;
  eq((await callStudio({ cookie: seller1.cookie, body: pic(1000) })).status, 503,
    "Images failing, monthly limit included: 503, the page uses the original");
  failImages = false;
  eq((await callStudio({ cookie: seller1.cookie, body: pic(1000),
    env: { DATABASE_URL: proxy.url, LOCAPA_SECRET: "test-secret", PHOTOS: {} } })).status, 503,
    "no Images binding: 503");
  eq((await callStudio({ cookie: seller1.cookie, body: pic(10),
    headers: { "Content-Length": String(987 * 1024 + 1) } })).status, 413, "too big by its length");
  const streamed = new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(987 * 1024 + 1)); c.close(); },
  });
  eq((await callStudio({ cookie: seller1.cookie, body: streamed, duplex: "half" })).status, 413,
    "too big with no length given: counted as it streams");
  // 55 an hour per seller, counted like the photo uploads
  const sellerRow = (await sql("SELECT id FROM sellers WHERE email = 'one@shop.example'"))[0];
  const addr = createHmac("sha256", "test-secret").update("hit|seller|" + sellerRow.id).digest("hex");
  await sql(`INSERT INTO seller_hits (what, addr, hour, n) VALUES ('studio', $1, $2, 55)
             ON CONFLICT (what, addr, hour) DO UPDATE SET n = 55`, [addr, Math.floor(Date.now() / 3600000)]);
  eq((await callStudio({ cookie: seller1.cookie, body: pic(1000) })).status, 429, "studio limit");
  await sql("DELETE FROM seller_hits WHERE what = 'studio'");
}

// two first requests at the same moment on an empty database, and no database at all.
// Called in this process against a second, empty Postgres; the proxy answers one at a time,
// so this proves both work and the lock is taken, not that Postgres itself was raced.
{
  const db2 = new PGlite();
  const proxy2 = await startProxy(db2);
  // a database from before the desk: one real seller and one real part, with only the old columns
  await db2.query(`CREATE TABLE sellers (id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE,
    phone text NOT NULL, round integer NOT NULL DEFAULT 1, made timestamptz NOT NULL DEFAULT now())`);
  await db2.query(`CREATE TABLE parts (id text PRIMARY KEY, seller text NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
    title text NOT NULL, category text NOT NULL, make text NOT NULL, model text NOT NULL, from_year integer NOT NULL,
    to_year integer NOT NULL, price integer NOT NULL, county text NOT NULL, note text NOT NULL DEFAULT '',
    state text NOT NULL DEFAULT 'waiting', said text NOT NULL DEFAULT '', made timestamptz NOT NULL DEFAULT now())`);
  await db2.query("INSERT INTO sellers (id, name, email, phone) VALUES ($1, 'Old Shop', 'old@shop.example', '7135550113')",
    ["a".repeat(32)]);
  await db2.query(`INSERT INTO parts (id, seller, title, category, make, model, from_year, to_year, price, county)
    VALUES ('oldpart', $1, 'Old part', 'Electrical', 'Ford', 'F-150', 2015, 2020, 89, 'Harris')`, ["a".repeat(32)]);
  try {
    const env2 = { DATABASE_URL: proxy2.url, PHOTOS: { async get() { return null; }, async delete() {} } };
    const call2 = (path) => worker.fetch(new Request("http://localhost" + path), env2, { waitUntil() {} });
    const [a, b] = await Promise.all([call2("/api/parts"), call2("/api/parts?q=alternator")]);
    eq([a.status, b.status], [200, 200], "two first requests on an empty database");
    eq((await a.json()).parts, [], "nothing live yet");
    // the new columns landed on the old database, and the seller and the part are still there
    const oldSeller = (await db2.query("SELECT name, owner FROM sellers WHERE email = 'old@shop.example'")).rows[0];
    eq([oldSeller.name, oldSeller.owner], ["Old Shop", false], "old seller kept, not owner");
    const oldPart = (await db2.query("SELECT title, turn, sent, uber FROM parts WHERE id = 'oldpart'")).rows[0];
    eq([oldPart.title, oldPart.turn, oldPart.sent !== null, oldPart.uber], ["Old part", 1, true, false],
       "old part kept, turn, sent and uber added");
    const oldMe = await worker.fetch(new Request("http://localhost/api/sell/me", {
      headers: { Cookie: `${A.COOKIE}=${await A.note("test-secret", { id: "a".repeat(32), round: 1 })}` },
    }), { ...env2, LOCAPA_SECRET: "test-secret" }, { waitUntil() {} });
    eq(oldMe.status, 200, "old seller still logs in");
    const oldMeJson = await oldMe.json();
    eq([oldMeJson.owner, oldMeJson.parts.map((x) => x.title)], [false, ["Old part"]], "old seller's page, owner false");
    const none = (path) => worker.fetch(new Request("http://localhost" + path), {}, { waitUntil() {} });
    eq((await none("/api/parts")).status, 503, "no database: search answers 503");
    eq((await none("/api/part?id=x")).status, 503, "no database: part answers 503");
  } finally {
    await proxy2.close();
    await db2.close();
  }
  // the bucket deletes at most 1000 keys in one call
  const calls = [];
  await A.forgetPhotos({ photos: { async delete(keys) { calls.push(keys.length); } } },
                       Array.from({ length: 501 }, (_, i) => "p" + i));
  eq(calls, [1000, 2], "photo keys go in groups of 1000");
}


// Capa: reading runs on the server with the person's own rights; writing never does. A writing tool
// only becomes a card in acts, and the database is unchanged after /api/capa. Called in this process
// with a stand-in AI that gives scripted answers, against the same real Postgres.
{
  const capaId = "c".repeat(32), otherId = "d".repeat(32), goneId = "f".repeat(32);
  await sql(`INSERT INTO sellers (id, name, email, phone) VALUES
    ($1, 'Capa Shop', 'capa@shop.example', '7135550120'),
    ($2, 'Other Shop', 'other@shop.example', '7135550121')`, [capaId, otherId]);
  const mk = async (id, seller, title, state, turn = 1, price = 89) => {
    await sql(`INSERT INTO parts (id, seller, title, category, make, model, from_year, to_year, price, county, note, state, turn)
               VALUES ($1, $2, $3, 'Electrical', 'Ford', 'F-150', 2015, 2020, $4, 'Harris', 'A note.', $5, $6)`,
              [id, seller, title, price, state, turn]);
    await sql("INSERT INTO part_photos (id, seller, part, pos) VALUES ($1, $2, $3, 0)",
              [id + "photo", seller, id]);
  };
  await mk("capalive", capaId, "Capawidget", "live");
  await mk("capawait", capaId, "Capawaiting", "waiting", 3);
  await mk("capasoldsoon", capaId, "Capasoldsoon", "live");
  await mk("caparemove", capaId, "Caparemoving", "waiting");
  await mk("capasold", capaId, "Capasold", "sold");
  await mk("otherlive", otherId, "Otherwidget", "live", 2);
  await mk("otherwait", otherId, "Otherwaiting", "waiting", 2);
  await mk("ownerwait", otherId, "Ownerwaiting", "waiting", 4);
  await mk("turndownme", otherId, "Turndownme", "waiting", 5);
  await sql("UPDATE parts SET uber = true WHERE id IN ('capalive', 'capawait', 'ownerwait')");
  const cookieFor = async (id) => `${A.COOKIE}=${await A.note("test-secret", { id, round: 1 })}`;
  const capaCookie = await cookieFor(capaId), otherCookie = await cookieFor(otherId);

  let tcN = 0;
  const reply = (content = "", toolCalls) => ({ choices: [{ message: {
    role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}),
  } }] });
  const tc = (name, args, asString = false) => ({
    id: "call" + (++tcN), type: "function",
    function: { name, arguments: asString ? JSON.stringify(args) : args },
  });
  let aiMain = [], aiMemory = [], aiCalls = [], aiFail = false;
  const ai = { async run(model, opts) {
    aiCalls.push({ model, opts });
    if (aiFail) throw Object.assign(new Error("free day used up"), { name: "AiError" });
    const isMemory = opts.temperature === 0;
    const next = isMemory ? aiMemory.shift() : aiMain.shift();
    if (next === undefined) return reply(isMemory ? '{"add":[],"drop":[]}' : "");
    return typeof next === "function" ? next(opts) : next;
  } };
  const envCapa = { DATABASE_URL: proxy.url, LOCAPA_SECRET: "test-secret",
                    PHOTOS: { async put() {}, async get() { return null; }, async delete() {} }, AI: ai };
  let capaIp = 0;
  const callCapa = async (path, { body, cookie, origin = "http://localhost", env = envCapa, ip } = {}) => {
    const headers = { Origin: origin, "CF-Connecting-IP": ip || `10.9.${Math.floor(++capaIp / 250)}.${capaIp % 250}` };
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const r = await worker.fetch(new Request("http://localhost" + path, {
      method: body !== undefined ? "POST" : "GET", headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }), env, { waitUntil() {} });
    const textBody = await r.text();
    let json = null; try { json = JSON.parse(textBody); } catch { /* not json */ }
    return { status: r.status, json, headers: r.headers };
  };
  const script = (main, memory = []) => { aiMain = [...main]; aiMemory = [...memory]; aiCalls = []; };
  const mainCalls = () => aiCalls.filter((c) => c.opts.temperature !== 0);
  const toolNames = () => (mainCalls()[0].opts.tools || []).map((t) => t.function.name);
  const toolResults = () => mainCalls().at(-1).opts.messages
    .filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
  const ask = (say, x = {}) => ({ say, talk: [], screen: [], photos: 0, see: [], memory: [], ...x });
  await callCapa("/api/chats/new"); // the chat tables, before the snapshot reads them
  const snapshot = async () => JSON.stringify([
    await sql("SELECT id, seller, title, price, state, turn, said FROM parts ORDER BY id"),
    await sql("SELECT id, email, owner FROM sellers ORDER BY id"),
    await sql("SELECT seller, note FROM seller_notes ORDER BY id"),
    await sql("SELECT id, part, seller, buyer, name FROM chats ORDER BY id"),
    await sql("SELECT chat, side, text, key FROM chat_lines ORDER BY id"),
  ]);
  const unchanged = async (what, run) => {
    const before = await snapshot();
    const r = await run();
    eq(await snapshot(), before, "database unchanged after /api/capa: " + what);
    return r;
  };
  await sql("DELETE FROM seller_hits WHERE what LIKE 'capa%'");

  // who is asking
  eq((await callCapa("/api/capa")).json, { name: null, owner: false, memory: [] }, "visitor hello");
  eq((await callCapa("/api/capa", { cookie: "locapa_seller=old" })).json,
     { name: null, owner: false, memory: [] }, "an old cookie means visitor, not 401");
  const helloSeller = await callCapa("/api/capa", { cookie: capaCookie });
  eq([helloSeller.json.name, helloSeller.json.owner, helloSeller.headers.get("cache-control")],
     ["Capa Shop", false, "no-store"], "seller hello, never kept");
  eq((await callCapa("/api/capa", { cookie: seller1.cookie })).json.owner, true, "owner hello");

  // a visitor searches; impossible fields are ignored; the talk, screen and photos are cleaned
  script([
    reply("", [tc("find_parts", { q: "capawidget", category: "Bogus", county: "Nowhere", year: "soon" })]),
    reply("**Found** #one"),
  ], [reply('{"add":["Likes short answers"],"drop":[]}')]);
  let r = await callCapa("/api/capa", { body: ask("alternator?", {
    talk: [{ who: "me", text: "hi" }, { who: "did", text: "Sent in" },
           { who: "capa", text: "ok" }, { who: "me", text: "again" }, { who: "bogus", text: "x" }],
    screen: [{ id: "a".repeat(32), title: "Shown" }, { id: "nope", title: "Dropped" }],
    photos: 1,
    see: ["data:image/jpeg;base64,AAAA", "https://evil.example/x.jpg", "data:image/png;base64,AAAA"],
    memory: ["Drives a Camry"],
  }) });
  eq(r.status, 200, "visitor search " + JSON.stringify(r.json));
  eq(r.json.parts.map((p) => p.id), ["capalive"], "visitor search gives parts");
  eq([r.json.parts[0].category, r.json.parts[0].photo], ["Electrical", "/photo/capalivephoto/small"]);
  eq(r.json.parts[0].uber, true, "uber on a Capa search card");
  eq([r.json.name, r.json.say, r.json.acts], [null, "Found one", []], "markdown taken out");
  eq(r.json.memory, ["Drives a Camry", "Likes short answers"], "a visitor's memory stays theirs");
  eq(toolNames(), ["find_parts", "open_part", "my_chats", "open_chat", "write_seller", "reply"], "no seller or owner tools for a visitor");
  {
    const msgs = mainCalls()[0].opts.messages;
    ok(msgs[0].content.includes("Drives a Camry") && msgs[0].content.includes("Shown")
       && !msgs[0].content.includes("Dropped"), "memory and screen in the words, bad screen dropped");
    eq(msgs.slice(1, 4).map((m) => [m.role, m.content]), [
      ["user", "hi\n(I tapped the button. Done: Sent in)"], ["assistant", "ok"], ["user", "again"],
    ], "talk roles, did in words, neighbours joined");
    eq(msgs.find((m) => Array.isArray(m.content)).content.map((x) => x.type), ["text", "image_url"], "only a jpeg data photo is seen");
    eq(toolResults()[0].parts[0].category, "Electrical", "the model gets the category");
    eq(toolResults()[0].parts[0].uber, true, "the model gets uber from find_parts");
    ok(!("photo" in toolResults()[0].parts[0]), "the model gets no photo address from search");
  }
  // calling a tool this person was not given gives no act
  script([
    reply("", [tc("sell_part", { title: "X", category: "Electrical", make: "Ford", model: "F-150",
                                 from: 2015, to: 2020, price: 10, county: "Harris" }),
               tc("my_parts", {}), tc("desk", {}), tc("go_live", { id: "capawait" })]),
    reply("Log in first"),
  ]);
  r = await unchanged("visitor writing tools", () =>
    callCapa("/api/capa", { body: ask("sell this", { photos: 1 }) }));
  eq([r.json.acts, toolResults().map((x) => x.error)],
     [[], ["You cannot do that", "You cannot do that", "You cannot do that", "You cannot do that"]],
     "a visitor calling seller and owner tools gets no act");

  script([reply("", [tc("find_parts", { q: "capawidget", uber: true })]), reply("Only Uber ones")]);
  r = await callCapa("/api/capa", { body: ask("only ones that can go by Uber") });
  eq(r.json.parts.map((p) => p.id), ["capalive"], "find_parts with uber filters");
  script([reply("", [tc("find_parts", { q: "otherwidget", uber: "true" })]), reply("None")]);
  r = await callCapa("/api/capa", { body: ask("otherwidget by Uber?") });
  eq(r.json.parts, [], "find_parts uber as a string still filters");
  script([reply("", [tc("find_parts", { q: "capawidget", uber: "false" })]), reply("Found")]);
  r = await callCapa("/api/capa", { body: ask("capawidget, no Uber needed") });
  eq(r.json.parts.map((p) => p.id), ["capalive"], "find_parts uber false does not filter");

  // open one part, and text its seller: a card, nothing sent
  script([reply("", [tc("open_part", { id: "capalive" })]), reply("Here it is")]);
  r = await callCapa("/api/capa", { body: ask("open it") });
  eq(r.json.parts.map((p) => [p.id, p.photo]), [["capalive", "/photo/capalivephoto/small"]],
     "open_part is also parts, as a card");
  eq([toolResults()[0].photos, toolResults()[0].seller, toolResults()[0].uber], [1, "Capa Shop", true],
     "open_part gives the number of photos, not their addresses");
  ok(!JSON.stringify(toolResults()[0]).includes("/photo/"), "no photo addresses to the model");
  script([reply("", [tc("write_seller", { id: "capalive", message: "Is this still there?" })]), reply("")]);
  r = await unchanged("write_seller", () => callCapa("/api/capa", { body: ask("write to them") }));
  eq(r.json.acts, [{ do: "write",
    part: { title: "Capawidget", category: "Electrical", make: "Ford", model: "F-150",
            from: 2015, to: 2020, price: 89, county: "Harris", note: "A note.", uber: true, id: "capalive" },
    to: "Capa Shop", message: "Is this still there?", need: true }], "write_seller act, visitor needs a name");
  eq(r.json.say, "It is ready below.", "empty words with an act");

  // a seller's own parts, and every writing tool as a card only
  script([reply("", [tc("my_parts", {})]), reply("Here they are")]);
  r = await callCapa("/api/capa", { body: ask("my parts"), cookie: capaCookie });
  ok(toolNames().includes("my_parts") && toolNames().includes("sell_part")
     && !toolNames().includes("desk") && !toolNames().includes("go_live"), "seller tools, no owner tools");
  {
    const mine = toolResults()[0].parts;
    ok(mine.some((p) => p.id === "capawait" && p.state === "waiting" && p.photos === 1 && p.uber === true),
       "my_parts carries uber");
    ok(mine.some((p) => p.id === "capawait" && p.state === "waiting" && p.photos === 1),
       "my_parts with states and photo counts");
    ok(!mine.some((p) => p.id === "otherlive"), "my_parts is only their own");
  }
  const sellerAct = async (what, calls, body, cookie = capaCookie) => {
    script([reply("", calls), reply("")]);
    return unchanged(what, () => callCapa("/api/capa", { body, cookie }));
  };
  r = await sellerAct("sell_part", [tc("sell_part",
    { title: "Mirror", category: "Body panels", make: "Honda", model: "Civic",
      from: "2008", to: "2011", price: "60", county: "Harris", uber: "true" })], ask("sell", { photos: 2 }));
  eq([r.json.acts[0].do, r.json.acts[0].part.price, r.json.acts[0].part.from, r.json.acts[0].part.note,
      r.json.acts[0].part.uber],
     ["sell_part", 60, 2008, "", true], "sell_part act, numbers and uber as strings turned into values");
  r = await sellerAct("sell_part no photo", [tc("sell_part",
    { title: "Mirror", category: "Body panels", make: "Honda", model: "Civic",
      from: 2008, to: 2011, price: 60, county: "Harris" })], ask("sell"));
  eq([r.json.acts, toolResults()[0].error], [[], "Ask them to attach a photo first"],
     "sell_part needs a photo attached");
  r = await sellerAct("change_part", [tc("change_part", { id: "capawait", price: 55, photos: "add" }, true)],
                      ask("cheaper, new photo", { photos: 1 }));
  eq([r.json.acts[0].do, r.json.acts[0].part.price, r.json.acts[0].was.price, r.json.acts[0].photos,
      r.json.acts[0].have], ["change_part", 55, 89, "add", [{ id: "capawaitphoto", small: "/photo/capawaitphoto/small" }]],
     "change_part act, arguments as a string, was and have");
  eq([r.json.acts[0].part.uber, r.json.acts[0].was.uber], [true, true],
     "changing only the price keeps uber");
  r = await sellerAct("change_part uber only", [tc("change_part", { id: "capawait", uber: "false" })],
                      ask("no Uber after all"));
  eq([r.json.acts[0].do, r.json.acts[0].part.uber, r.json.acts[0].was.uber],
     ["change_part", false, true], "a change of only uber counts as a change");
  for (const [what, args, say] of [
    ["no change", { id: "capawait", price: 89 }, "Nothing would change"],
    ["no uber change", { id: "capawait", uber: true }, "Nothing would change"],
    ["sold", { id: "capasold", price: 5 }, "A sold part cannot be changed"],
    ["another seller's", { id: "otherlive", price: 5 }, "That part is gone"],
    ["bad field", { id: "capawait", price: 0 }, "A price in whole dollars, please"],
  ]) {
    r = await sellerAct("change_part " + what, [tc("change_part", args)], ask("change"));
    eq([r.json.acts, toolResults()[0].error], [[], say], "change_part refused: " + what);
  }
  r = await sellerAct("mark_sold", [tc("mark_sold", { id: "capasoldsoon" })], ask("sold it"));
  eq([r.json.acts[0].do, r.json.acts[0].id], ["mark_sold", "capasoldsoon"], "mark_sold act");
  r = await sellerAct("mark_sold waiting", [tc("mark_sold", { id: "capawait" })], ask("sold it"));
  eq([r.json.acts, toolResults()[0].error], [[], "Only a live part can be marked sold"]);
  r = await sellerAct("remove another's", [tc("remove_part", { id: "otherlive" })], ask("remove"));
  eq([r.json.acts, toolResults()[0].error], [[], "That part is gone"],
     "a seller cannot get an act on another seller's part");
  r = await sellerAct("remove_part", [tc("remove_part", { id: "caparemove" })], ask("remove"));
  eq([r.json.acts[0].do, r.json.acts[0].id], ["remove_part", "caparemove"], "remove_part act");
  r = await sellerAct("log_out", [tc("log_out", {})], ask("log out"));
  eq(r.json.acts, [{ do: "log_out" }], "log_out act");
  r = await sellerAct("delete_account", [tc("delete_account", {})], ask("delete me"));
  eq(r.json.acts, [{ do: "delete_account" }], "delete_account act, account still there");
  r = await sellerAct("owner tools for a seller",
    [tc("go_live", { id: "capawait" }), tc("turn_down", { id: "capawait", said: "No" })], ask("approve"));
  eq([r.json.acts, toolResults().map((x) => x.error)],
     [[], ["You cannot do that", "You cannot do that"]],
     "a seller who is not the owner cannot approve or turn down");
  r = await sellerAct("six acts", Array.from({ length: 6 }, () => tc("log_out", {})), ask("out out out"));
  eq([r.json.acts.length, toolResults().at(-1).error], [5, "That is enough for one message"],
     "at most five acts a turn");

  // the owner: the desk without emails, approve with its turn, turn down with a reason
  script([reply("", [tc("desk", {})]), reply("Waiting below")]);
  r = await callCapa("/api/capa", { body: ask("what is waiting?"), cookie: seller1.cookie });
  ok(toolNames().includes("desk") && toolNames().includes("go_live"), "owner tools");
  {
    const d = toolResults()[0];
    ok(d.waiting.length <= 21 && d.live.length <= 21, "desk at most 21 of each");
    ok(d.waiting.some((p) => p.id === "ownerwait" && p.turn === 4 && p.photos === 1 && p.uber === true),
       "desk carries uber");
    ok(d.waiting.some((p) => p.id === "ownerwait" && p.turn === 4 && p.photos === 1),
       "desk waiting with turn and photo count");
    ok(!JSON.stringify(d).includes("@shop.example"), "desk without emails");
  }
  r = await sellerAct("go_live", [tc("go_live", { id: "ownerwait" })], ask("approve it"), seller1.cookie);
  eq([r.json.acts[0].do, r.json.acts[0].id, r.json.acts[0].turn], ["go_live", "ownerwait", 4],
     "go_live carries the part's turn");
  const goLive = r.json.acts[0];
  // the seller edits it after the card was made: the tap with the old turn is refused, as before
  const edited = await callCapa("/api/sell/part", {
    body: partBody(["ownerwaitphoto"], { id: "ownerwait", title: "Ownerwaiting", price: 77 }),
    cookie: otherCookie,
  });
  eq(edited.status, 200, "seller edits the waiting part");
  eq((await callCapa("/api/desk/live", { body: { id: goLive.id, turn: goLive.turn }, cookie: seller1.cookie })).status,
     409, "after an edit, tapping go_live gives the 409 that is already there");
  r = await sellerAct("turn_down", [tc("turn_down", { id: "turndownme", said: "Photo is too dark" })],
                      ask("turn it down"), seller1.cookie);
  eq([r.json.acts[0].do, r.json.acts[0].turn, r.json.acts[0].said],
     ["turn_down", 5, "Photo is too dark"], "turn_down act");
  r = await sellerAct("take down live", [tc("turn_down", { id: "otherlive", said: "Taken down" })],
                      ask("take it down"), seller1.cookie);
  eq(r.json.acts[0].do, "turn_down", "a live part can be taken down");
  r = await sellerAct("turn_down no reason", [tc("turn_down", { id: "turndownme", said: "x".repeat(145) })],
                      ask("turn it down"), seller1.cookie);
  eq([r.json.acts, toolResults()[0].error], [[], "Say why, in 144 characters or less"]);

  // the loop stops at five model calls, and the fifth is sent no tools
  script(Array.from({ length: 5 }, () => reply("", [tc("find_parts", { q: "capawidget" })])));
  r = await callCapa("/api/capa", { body: ask("keep looking") });
  eq([mainCalls().length, "tools" in mainCalls().at(-1).opts, "tools" in mainCalls()[0].opts],
     [5, false, true], "at most five model calls, no tools on the fifth");
  eq([r.json.say, r.json.parts.map((p) => p.id)],
     ["Could you say that another way?", ["capalive"]], "empty words, no act, last search stands");

  // memory: add, drop, no doubles in any case, a code fence, unreadable, the 35th note
  await sql("DELETE FROM seller_notes WHERE seller = $1", [capaId]);
  await sql("INSERT INTO seller_notes (seller, note) VALUES ($1, 'Drives a Camry'), ($1, 'Is in Katy')", [capaId]);
  script([reply("Noted")],
         [reply("```json\n{\"add\":[\"is in katy\",\"Wants only OEM parts\"],\"drop\":[1]}\n```")]);
  r = await callCapa("/api/capa", { body: ask("I sold the Camry, only OEM please"), cookie: capaCookie });
  eq(r.json.memory, ["Is in Katy", "Wants only OEM parts"],
     "memory drop then add, no doubles in any case, code fence read");
  eq((await callCapa("/api/capa", { cookie: capaCookie })).json.memory, r.json.memory,
     "memory kept in the account");
  script([reply("Still here")], [reply("sorry, no json here")]);
  r = await callCapa("/api/capa", { body: ask("hello"), cookie: capaCookie });
  eq(r.json.memory, ["Is in Katy", "Wants only OEM parts"], "unreadable memory answer keeps the memory");
  script([reply("Hello")], [reply('{"add":[],"drop":[]}')]);
  r = await callCapa("/api/capa", {
    body: ask("hello again", { memory: ["Visitor note", "IS IN KATY"] }), cookie: capaCookie,
  });
  eq(r.json.memory, ["Is in Katy", "Wants only OEM parts", "Visitor note"],
     "a visitor's notes join the account, no doubles");
  await sql("DELETE FROM seller_notes WHERE seller = $1", [otherId]);
  for (let i = 1; i <= 34; i++) {
    await sql("INSERT INTO seller_notes (seller, note) VALUES ($1, $2)", [otherId, "Note " + i]);
  }
  script([reply("Noted")], [reply('{"add":["Newest note"],"drop":[]}')]);
  r = await callCapa("/api/capa", { body: ask("remember this"), cookie: otherCookie });
  eq([r.json.memory.length, r.json.memory[0], r.json.memory.at(-1)], [34, "Note 2", "Newest note"],
     "the 35th note: the oldest goes first");
  // forget one, forget all, and a visitor may not
  r = await callCapa("/api/capa/forget", { body: { note: "Visitor note" }, cookie: capaCookie });
  eq(r.json.memory, ["Is in Katy", "Wants only OEM parts"], "forget one exact note");
  eq((await callCapa("/api/capa/forget", { body: { all: true } })).status, 401,
     "forget needs a login");
  r = await callCapa("/api/capa/forget", { body: { all: true }, cookie: capaCookie });
  eq(r.json.memory, [], "forget all");
  // gone with the account
  await sql("INSERT INTO sellers (id, name, email, phone) VALUES ($1, 'Gone Shop', 'gone@shop.example', '7135550122')",
            [goneId]);
  await sql("INSERT INTO seller_notes (seller, note) VALUES ($1, 'Drives a Civic')", [goneId]);
  eq((await callCapa("/api/sell/delete", { body: {}, cookie: await cookieFor(goneId) })).status, 200,
     "delete the account");
  eq((await sql("SELECT 1 AS x FROM seller_notes WHERE seller = $1", [goneId])).length, 0,
     "notes gone with the account");

  // limits and plain refusals
  script([reply("hi")]);
  eq((await callCapa("/api/capa", { body: ask("   ") })).status, 400, "say something first");
  eq((await callCapa("/api/capa", { body: ask("x".repeat(611)) })).json.detail,
     "Say something first", "say at most 610 characters");
  eq((await callCapa("/api/capa", { body: ask("x".repeat(400000)) })).status, 413, "body at most 377 KB");
  eq((await callCapa("/api/capa", { body: ask("hi"), origin: "https://evil.example" })).status, 403,
     "another page refused");
  aiFail = true;
  script([reply("hi")]);
  r = await callCapa("/api/capa", { body: ask("hi") });
  eq([r.status, r.json.detail], [503, "Capa is resting. Search still works"], "model down: resting");
  aiFail = false;
  script([reply("hi")]);
  r = await callCapa("/api/capa", {
    body: ask("hi"),
    env: { DATABASE_URL: proxy.url, LOCAPA_SECRET: "test-secret", PHOTOS: {} },
  });
  eq([r.status, r.json.detail], [503, "Capa is resting. Search still works"], "no AI binding: resting");
  {
    const hour = Math.floor(Date.now() / 3600000);
    const visitorAddr = createHmac("sha256", "test-secret").update("hit|10.9.99.1").digest("hex");
    await sql(`INSERT INTO seller_hits (what, addr, hour, n) VALUES ('capaVisitor', $1, $2, 21)
               ON CONFLICT (what, addr, hour) DO UPDATE SET n = 21`, [visitorAddr, hour]);
    script([reply("hi")]);
    eq((await callCapa("/api/capa", { body: ask("hi"), ip: "10.9.99.1" })).status, 429,
       "21 an hour per address for visitors");
    const sellerAddr = createHmac("sha256", "test-secret").update("hit|seller|" + capaId).digest("hex");
    await sql(`INSERT INTO seller_hits (what, addr, hour, n) VALUES ('capa', $1, $2, 89)
               ON CONFLICT (what, addr, hour) DO UPDATE SET n = 89`, [sellerAddr, hour]);
    script([reply("hi")]);
    eq((await callCapa("/api/capa", { body: ask("hi"), cookie: capaCookie })).status, 429,
       "89 an hour per seller");
    await sql("DELETE FROM seller_hits WHERE what LIKE 'capa%'");
  }
}


// Chat: a visitor with a first name, the seller, a third person who gets 404 everywhere,
// presence through a stand-in LIVE, push only when away and only the first unread, and
// Capa's chat tools. Called in this process against the same real Postgres.
{
  const sId = "1".repeat(32), bId = "2".repeat(32), tId = "3".repeat(32), gId = "4".repeat(32);
  await sql(`INSERT INTO sellers (id, name, email, phone) VALUES
    ($1, 'Chat Shop', 'chat@shop.example', '7135550130'),
    ($2, 'Buyer Shop', 'buyer@shop.example', '7135550131'),
    ($3, 'Third Shop', 'third@shop.example', '7135550132'),
    ($4, 'Going Shop', 'going@shop.example', '7135550133')`, [sId, bId, tId, gId]);
  const mkPart = async (id, seller, title, state = "live") => {
    await sql(`INSERT INTO parts (id, seller, title, category, make, model, from_year, to_year, price, county, state)
               VALUES ($1, $2, $3, 'Electrical', 'Ford', 'F-150', 2015, 2020, 55, 'Harris', $4)`,
              [id, seller, title, state]);
    await sql("INSERT INTO part_photos (id, seller, part, pos) VALUES ($1, $2, $3, 0)", [id + "photo", seller, id]);
  };
  await mkPart("chatlive", sId, "Chatwidget");
  await mkPart("chatlive2", sId, "Chatwidget two");
  await mkPart("chatsold", sId, "Chatsoldwidget");
  await mkPart("chatgone", sId, "Chatgonewidget");
  await mkPart("buyerown", bId, "Buyerownwidget");
  await mkPart("goingpart", gId, "Goingwidget");
  const cookieFor = async (id) => `${A.COOKIE}=${await A.note("test-secret", { id, round: 1 })}`;
  const sellerCookie = await cookieFor(sId), buyerCookie = await cookieFor(bId),
        thirdCookie = await cookieFor(tId), goingCookie = await cookieFor(gId);

  const fakes = new Map();
  const fakeFor = (id) => {
    if (!fakes.has(id)) fakes.set(id, {
      seller: false, peers: new Set(), lines: [], gones: [], byes: 0,
      async who() { return { seller: this.seller, peers: [...this.peers] }; },
      async line(m) { this.lines.push(m); },
      async gone(m) { this.gones.push(m); },
      async bye() { this.byes++; },
    });
    return fakes.get(id);
  };
  let aiMain = [], aiMemory = [];
  const ai = { async run(model, opts) {
    const isMemory = opts.temperature === 0;
    const next = isMemory ? aiMemory.shift() : aiMain.shift();
    if (next !== undefined) return next;
    return { choices: [{ message: { role: "assistant",
      content: isMemory ? '{"add":[],"drop":[]}' : "" } }] };
  } };
  const envChat = { DATABASE_URL: proxy.url, LOCAPA_SECRET: "test-secret",
    PHOTOS: { async put() {}, async get() { return null; }, async delete() {} },
    AI: ai, LIVE: { idFromName: (id) => id, get: (id) => fakeFor(id) } };
  let waits = [], chatIp = 0;
  const callChat = async (path, { body, cookie, origin = "http://localhost", ip, headers = {} } = {}) => {
    const h = { Origin: origin, "CF-Connecting-IP": ip || `10.8.${Math.floor(++chatIp / 250)}.${chatIp % 250}`, ...headers };
    if (cookie) h.Cookie = cookie;
    if (body !== undefined) h["Content-Type"] = "application/json";
    const r = await worker.fetch(new Request("http://localhost" + path, {
      method: body !== undefined ? "POST" : "GET", headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }), envChat, { waitUntil(p) { waits.push(Promise.resolve(p).catch(() => {})); } });
    const textBody = await r.text();
    let json = null; try { json = JSON.parse(textBody); } catch { /* not json */ }
    return { status: r.status, json, headers: r.headers };
  };
  const flush = async () => { const w = waits; waits = []; await Promise.all(w); };
  const buyerCookieOf = (r) => (r.headers.get("set-cookie") || "").split(";")[0];

  // nobody, then a visitor's first line needs a name and makes the cookie and the chat
  eq((await callChat("/api/chats/new")).json, { any: false, n: 0 }, "nobody has no chats");
  eq((await callChat("/api/chats")).json, { chats: [] }, "nobody's list is empty");
  let r = await callChat("/api/chat?part=chatlive");
  eq([r.json.me, r.json.chat.id, r.json.chat.name, r.json.chat.live, r.json.lines],
     [null, null, "Chat Shop", false, []], "part preview for a visitor we do not know");
  fakeFor(sId).seller = true;
  eq((await callChat("/api/chat?part=chatlive")).json.chat.live, true, "preview lamp follows the seller");
  fakeFor(sId).seller = false;
  r = await callChat("/api/chat/say", { body: { part: "chatlive", text: "Hi", key: "key-0001" } });
  eq([r.status, r.json.detail], [400, "Your first name, please"], "first line needs a name");
  r = await callChat("/api/chat/say", { body: { part: "chatlive", text: "Is it there?", key: "key-0001", name: " Marcus " } });
  eq(r.status, 200, "first line " + JSON.stringify(r.json));
  const marcus = buyerCookieOf(r), chatId = r.json.id, line1 = r.json.line.id;
  ok(/^locapa_buyer=[0-9a-f]{32}\.[0-9a-f]{64}$/.test(marcus), "buyer cookie is id and HMAC");
  ok((r.headers.get("set-cookie") || "").includes("HttpOnly")
     && (r.headers.get("set-cookie") || "").includes(`Max-Age=${377 * 86400}`), "buyer cookie kept 377 days, no script");
  eq([r.json.line.mine, r.json.line.text], [true, "Is it there?"], "first line is mine");
  await flush();
  eq(fakeFor(sId).lines.map((l) => [l.chat, l.side, l.text]), [[chatId, "b", "Is it there?"]],
     "Live is told the line");
  // the same key again is one line; the second line needs neither name nor new cookie
  r = await callChat("/api/chat/say", { body: { id: chatId, text: "Is it there?", key: "key-0001" }, cookie: marcus });
  eq(r.json.line.id, line1, "same key gives the first answer again");
  r = await callChat("/api/chat/say", { body: { part: "chatlive", text: "I can come at 5", key: "key-0002" }, cookie: marcus });
  eq([r.status, r.json.id], [200, chatId], "second line on the same chat, no name needed");
  ok(!(r.headers.get("set-cookie") || "").includes("locapa_buyer"), "no other call sets the buyer cookie");
  await flush();
  eq((await sql("SELECT count(*) AS n FROM chat_lines WHERE chat = $1", [chatId]))[0].n, 2, "two lines kept");
  // a changed cookie is nobody
  const spoiled = marcus.slice(0, -1) + (marcus.endsWith("0") ? "1" : "0");
  eq((await callChat("/api/chats/new", { cookie: spoiled })).json, { any: false, n: 0 },
     "a changed buyer cookie is nobody");

  // the seller sees who, a peer mark and the new count; seen only goes up
  r = await callChat("/api/chats", { cookie: sellerCookie });
  eq(r.json.chats.length, 1, "seller has one chat");
  const seenChat = r.json.chats[0];
  eq([seenChat.name, seenChat.new, seenChat.last.text, seenChat.last.mine, seenChat.part, seenChat.photo],
     ["Marcus", 2, "I can come at 5", false, "chatlive", "/photo/chatlivephoto/small"], "seller's chat row");
  ok(/^[0-9a-f]{21}$/.test(seenChat.peer), "peer is 21 hex, never an id");
  ok(!JSON.stringify(r.json).includes(marcus.split("=")[1].split(".")[0]), "buyer id never sent");
  eq((await callChat("/api/chats/new", { cookie: sellerCookie })).json, { any: true, n: 2 }, "new count for the menu");
  eq((await callChat("/api/chats/new", { cookie: marcus })).json, { any: true, n: 0 }, "buyer has nothing new");
  await callChat("/api/chat/seen", { body: { id: chatId, line: 999999 }, cookie: sellerCookie });
  eq((await callChat("/api/chats/new", { cookie: sellerCookie })).json.n, 0, "seen never past the last line");
  r = await callChat("/api/chat/say", { body: { id: chatId, text: "5 works", key: "key-0003" }, cookie: sellerCookie });
  await flush();
  eq((await callChat("/api/chats/new", { cookie: marcus })).json.n, 1, "buyer has one new");
  r = await callChat(`/api/chat?id=${chatId}&after=${line1}`, { cookie: marcus });
  eq(r.json.lines.map((l) => [l.text, l.mine]), [["I can come at 5", true], ["5 works", false]],
     "lines after an id, mine worked out");
  eq([r.json.me.name, r.json.chat.name, r.json.chat.peer], ["Marcus", "Chat Shop", null],
     "buyer side gets no peer");
  await callChat("/api/chat/seen", { body: { id: chatId, line: 0 }, cookie: marcus });
  eq((await callChat("/api/chats/new", { cookie: marcus })).json.n, 1, "seen only goes up");

  // a third person gets 404 everywhere
  for (const [path, body] of [[`/api/chat?id=${chatId}`, undefined],
      ["/api/chat/say", { id: chatId, text: "me too", key: "key-9999" }],
      ["/api/chat/seen", { id: chatId, line: 1 }],
      ["/api/chat/delete", { id: chatId }]]) {
    eq((await callChat(path, { body, cookie: thirdCookie })).status, 404, "third person: " + path);
  }
  eq((await callChat(`/api/live?chat=${chatId}`, { cookie: thirdCookie,
    headers: { Upgrade: "websocket" } })).status, 404, "third person cannot join the live line");
  eq((await callChat(`/api/live?chat=${chatId}`, { cookie: sellerCookie,
    origin: "https://evil.example", headers: { Upgrade: "websocket" } })).status, 403,
     "wrong origin on the upgrade");
  eq((await callChat(`/api/live?chat=${chatId}`, { cookie: sellerCookie })).status, 426, "no upgrade, 426");
  eq((await callChat("/api/chat/say", { body: { id: chatId, text: "hi", key: "key-0004" },
    cookie: marcus, origin: "https://evil.example" })).status, 403, "wrong origin on say");

  // own part, sold part, deleted part
  eq((await callChat("/api/chat?part=chatlive", { cookie: sellerCookie })).status, 409, "own part preview 409");
  eq((await callChat("/api/chat/say", { body: { part: "chatlive", text: "hi", key: "key-own1" },
    cookie: sellerCookie })).status, 409, "own part say 409");
  r = await callChat("/api/chat/say", { body: { part: "chatsold", text: "still?", key: "key-sold", name: "Ana" } });
  const ana = buyerCookieOf(r), soldChat = r.json.id;
  await flush();
  await sql("UPDATE parts SET state = 'sold' WHERE id = 'chatsold'");
  eq((await callChat("/api/chat?part=chatsold")).status, 404, "sold part: no new chat");
  eq((await callChat("/api/chat/say", { body: { part: "chatsold", text: "hi", key: "key-new1", name: "Bo" } })).status,
     404, "sold part: say refused for a new buyer");
  r = await callChat(`/api/chat?id=${soldChat}`, { cookie: ana });
  eq([r.json.chat.part, r.json.chat.photo, r.json.chat.title], [null, null, "Chatsoldwidget"],
     "the old chat still works, part and photo null");
  r = await callChat("/api/chat/say", { body: { id: soldChat, text: "ok, thanks", key: "key-sold2" }, cookie: ana });
  eq(r.status, 200, "saying in the old chat still works");
  await flush();
  r = await callChat("/api/chat/say", { body: { part: "chatgone", text: "hi", key: "key-gone", name: "Cy" } });
  const cy = buyerCookieOf(r), goneChat = r.json.id;
  await flush();
  await sql("DELETE FROM parts WHERE id = 'chatgone'");
  r = await callChat(`/api/chat?id=${goneChat}`, { cookie: cy });
  eq([r.json.chat.title, r.json.chat.part], ["Chatgonewidget", null], "a deleted part: the chat stays");

  // delete is gone for both, and Live tells both
  r = await callChat("/api/chat/delete", { body: { id: goneChat }, cookie: cy });
  eq(r.status, 200, "delete the chat");
  await flush();
  eq(fakeFor(sId).gones.map((g) => g.chat), [goneChat], "Live is told it is gone");
  eq((await callChat(`/api/chat?id=${goneChat}`, { cookie: cy })).status, 404, "gone for the buyer");
  eq((await callChat(`/api/chat?id=${goneChat}`, { cookie: sellerCookie })).status, 404, "gone for the seller");

  // a visitor who logs in keeps their chats; doubles and own-part chats drop
  r = await callChat("/api/chat/say", { body: { part: "chatlive2", text: "mine?", key: "key-move", name: "Dee" } });
  const dee = buyerCookieOf(r), deeChat = r.json.id;
  await flush();
  r = await callChat("/api/chats", { cookie: buyerCookie + "; " + dee });
  ok(r.json.chats.some((c) => c.id === deeChat), "visitor's chat moved to the account");
  ok((r.headers.get("set-cookie") || "").includes("locapa_buyer=; Max-Age=0"), "buyer cookie cleared on the move");
  eq((await sql("SELECT buyer, name FROM chats WHERE id = $1", [deeChat]))[0],
     { buyer: "s:" + bId, name: "Buyer Shop" }, "moved chat is the account's");
  eq((await sql("SELECT count(*) AS n FROM buyers WHERE id = $1", [dee.split("=")[1].split(".")[0]]))[0].n, 0,
     "visitor row gone after the move");
  r = await callChat("/api/chat/say", { body: { part: "chatlive2", text: "double", key: "key-dbl1", name: "Eli" } });
  const eli = buyerCookieOf(r);
  await flush();
  r = await callChat("/api/chat/say", { body: { part: "buyerown", text: "own", key: "key-dbl2" }, cookie: eli });
  await flush();
  r = await callChat("/api/chats", { cookie: buyerCookie + "; " + eli });
  eq(r.json.chats.filter((c) => c.title.startsWith("Chatwidget two")).length, 1, "a double chat drops on the move");
  eq((await sql("SELECT count(*) AS n FROM chats WHERE buyer = $1 AND seller = $2", ["s:" + bId, bId]))[0].n, 0,
     "a chat on their own part drops on the move");

  // limits
  {
    const hour = Math.floor(Date.now() / 3600000);
    const marcusId = marcus.split("=")[1].split(".")[0];
    const lineAddr = createHmac("sha256", "test-secret").update("hit|person|b:" + marcusId).digest("hex");
    await sql(`INSERT INTO seller_hits (what, addr, hour, n) VALUES ('chatLine', $1, $2, 144)
               ON CONFLICT (what, addr, hour) DO UPDATE SET n = 144`, [lineAddr, hour]);
    eq((await callChat("/api/chat/say", { body: { id: chatId, text: "more", key: "key-lim1" },
      cookie: marcus })).status, 429, "144 lines a person an hour");
    await sql("DELETE FROM seller_hits WHERE what = 'chatLine'");
    const newAddr = createHmac("sha256", "test-secret").update("hit|10.8.99.1").digest("hex");
    await sql(`INSERT INTO seller_hits (what, addr, hour, n) VALUES ('chatNew', $1, $2, 8)
               ON CONFLICT (what, addr, hour) DO UPDATE SET n = 8`, [newAddr, hour]);
    eq((await callChat("/api/chat/say", { body: { part: "chatlive", text: "hi", key: "key-lim2", name: "Fay" },
      ip: "10.8.99.1" })).status, 429, "8 new chats an address an hour");
    await sql("DELETE FROM seller_hits WHERE what = 'chatNew'");
  }

  // push: the key, the hosts, only when away, only the first unread, 410 forgets
  const pushes = [];
  let pushStatus = 201;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("push.example") || String(url).includes("fcm.googleapis.com")) {
      pushes.push({ url: String(url), opts });
      return new Response(null, { status: pushStatus });
    }
    return realFetch(url, opts);
  };
  try {
    r = await callChat("/api/push", { cookie: marcus });
    eq(Buffer.from(r.json.key, "base64url").length, 65, "public key is 65 bytes");
    const pub = r.json.key;
    eq((await callChat("/api/push", { body: { endpoint: "https://fcm.googleapis.com/fcm/send/x" } })).status,
       404, "nobody cannot ask for push");
    eq((await callChat("/api/push", { body: { endpoint: "https://evil.example/push" }, cookie: sellerCookie })).status,
       400, "never to another host");
    eq((await callChat("/api/push", { body: { endpoint: "http://fcm.googleapis.com/x" }, cookie: sellerCookie })).status,
       400, "https only");
    eq((await callChat("/api/push", { body: { endpoint: "https://fcm.googleapis.com/fcm/send/seller" },
      cookie: sellerCookie })).status, 200, "seller asks for push");
    // seller away, first unread: one push, empty, with a VAPID signature that checks out
    await callChat("/api/chat/seen", { body: { id: chatId, line: 999999 }, cookie: sellerCookie });
    await callChat("/api/chat/say", { body: { id: chatId, text: "are you there?", key: "key-push1" }, cookie: marcus });
    await flush();
    eq(pushes.length, 1, "push when away, first unread");
    eq([pushes[0].opts.headers.TTL, pushes[0].opts.headers.Urgency, pushes[0].opts.body],
       ["86400", "high", undefined], "empty push, a day to live, urgent");
    {
      const m = /^vapid t=([^,]+), k=(.+)$/.exec(pushes[0].opts.headers.Authorization);
      eq(m[2], pub, "vapid k is the public key");
      const [h, b, sig] = m[1].split(".");
      const claims = JSON.parse(Buffer.from(b, "base64url").toString());
      eq([JSON.parse(Buffer.from(h, "base64url").toString()).alg, claims.aud, claims.sub],
         ["ES256", "https://fcm.googleapis.com", "http://localhost"], "vapid claims");
      ok(claims.exp > Date.now() / 1000 + 11 * 3600, "vapid exp about 12 hours");
      const key = await crypto.subtle.importKey("raw", Buffer.from(pub, "base64url"),
        { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key,
        Buffer.from(sig, "base64url"), new TextEncoder().encode(h + "." + b)), "vapid signature checks out");
    }
    await callChat("/api/chat/say", { body: { id: chatId, text: "still there?", key: "key-push2" }, cookie: marcus });
    await flush();
    eq(pushes.length, 1, "no push for the second unread");
    await callChat("/api/chat/seen", { body: { id: chatId, line: 999999 }, cookie: sellerCookie });
    fakeFor(sId).seller = true;
    await callChat("/api/chat/say", { body: { id: chatId, text: "now?", key: "key-push3" }, cookie: marcus });
    await flush();
    eq(pushes.length, 1, "no push while they are live");
    fakeFor(sId).seller = false;
    await callChat("/api/chat/seen", { body: { id: chatId, line: 999999 }, cookie: sellerCookie });
    pushStatus = 410;
    await callChat("/api/chat/say", { body: { id: chatId, text: "gone?", key: "key-push4" }, cookie: marcus });
    await flush();
    eq(pushes.length, 2, "push tried again after seen");
    eq((await sql("SELECT count(*) AS n FROM push_to WHERE person = $1", ["s:" + sId]))[0].n, 0,
       "410 forgets the endpoint");
    pushStatus = 201;
    for (let i = 0; i < 9; i++) {
      await callChat("/api/push", { body: { endpoint: `https://fcm.googleapis.com/fcm/send/s${i}` }, cookie: sellerCookie });
    }
    eq((await sql("SELECT count(*) AS n FROM push_to WHERE person = $1", ["s:" + sId]))[0].n, 8,
       "at most 8 endpoints a person");
    await callChat("/api/push", { body: { endpoint: "https://fcm.googleapis.com/fcm/send/s8" }, cookie: marcus });
    eq((await sql("SELECT person FROM push_to WHERE endpoint = 'https://fcm.googleapis.com/fcm/send/s8'"))[0].person,
       "b:" + marcus.split("=")[1].split(".")[0], "the same endpoint moves to the new person");
  } finally {
    globalThis.fetch = realFetch;
  }

  // Capa's chat tools: reading runs, writing is a card, the database is unchanged
  {
    const tc = (name, args) => ({ id: "c" + Math.random(), type: "function",
      function: { name, arguments: args } });
    const reply = (content = "", toolCalls) => ({ choices: [{ message: {
      role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) } }] });
    const ask = (say) => ({ say, talk: [], screen: [], photos: 0, see: [], memory: [] });
    const linesBefore = (await sql("SELECT count(*) AS n FROM chat_lines"))[0].n;
    aiMain = [reply("", [tc("my_chats", {})]), reply("Here")];
    r = await callChat("/api/capa", { body: ask("my chats"), cookie: marcus });
    eq(r.status, 200, "capa my_chats " + JSON.stringify(r.json));
    aiMain = [reply("", [tc("open_chat", { chat: chatId })]), reply("Read")];
    r = await callChat("/api/capa", { body: ask("read it"), cookie: sellerCookie });
    eq(r.status, 200, "capa open_chat");
    aiMain = [reply("", [tc("reply", { chat: chatId, message: "5:30 works" })]), reply("")];
    r = await callChat("/api/capa", { body: ask("tell Marcus 5:30 works"), cookie: sellerCookie });
    eq(r.json.acts, [{ do: "write", chat: chatId, part: { title: "Chatwidget", price: 55 },
                       to: "Marcus", message: "5:30 works", need: false }], "reply act");
    aiMain = [reply("", [tc("reply", { chat: chatId, message: "hi" })]), reply("No")];
    r = await callChat("/api/capa", { body: ask("reply for me"), cookie: thirdCookie });
    eq(r.json.acts, [], "reply in somebody else's chat gives no act");
    aiMain = [reply("", [tc("write_seller", { id: "chatlive", message: "hi" })]), reply("No")];
    r = await callChat("/api/capa", { body: ask("write to myself"), cookie: sellerCookie });
    eq(r.json.acts, [], "write_seller on their own part gives no act");
    eq((await sql("SELECT count(*) AS n FROM chat_lines"))[0].n, linesBefore,
       "database unchanged after Capa chat tools");
  }

  // deleting an account takes its chats, as seller and as buyer, and its push rows
  r = await callChat("/api/chat/say", { body: { part: "goingpart", text: "hi", key: "key-go01", name: "Gil" } });
  await flush();
  r = await callChat("/api/chat/say", { body: { part: "chatlive", text: "hi", key: "key-go02" }, cookie: goingCookie });
  await flush();
  await callChat("/api/push", { body: { endpoint: "https://fcm.googleapis.com/fcm/send/going" }, cookie: goingCookie });
  eq((await callChat("/api/sell/delete", { body: {}, cookie: goingCookie })).status, 200, "delete the account");
  await flush();
  eq((await sql("SELECT count(*) AS n FROM chats WHERE seller = $1 OR buyer = $2", [gId, "s:" + gId]))[0].n, 0,
     "chats gone with the account, both ways");
  eq((await sql("SELECT count(*) AS n FROM push_to WHERE person = $1", ["s:" + gId]))[0].n, 0,
     "push rows gone with the account");
  eq(fakeFor(gId).byes, 1, "Live is told bye");
}

// The Live class itself, with stand-in sockets: who lights whom, two pages count once,
// a watcher never gets a line, buyer A never gets buyer B's, and silence goes dark.
{
  const sockets = [];
  const ctx = {
    acceptWebSocket(ws) { sockets.push(ws); },
    getWebSockets() { return sockets.filter((w) => !w.closed); },
    storage: { async setAlarm() {} },
    getWebSocketAutoResponseTimestamp(ws) { return ws.pingAt || null; },
  };
  const live = new Live(ctx, {});
  const mk = () => ({ att: null, sent: [], closed: false, pingAt: null,
    serializeAttachment(a) { this.att = a; }, deserializeAttachment() { return this.att; },
    send(t) { this.sent.push(JSON.parse(t)); }, close() { this.closed = true; } });
  const watcher = mk(), a1 = mk(), a2 = mk(), b = mk(), seller = mk();
  await live.join(watcher, "w", null);
  eq(watcher.sent, [{ t: "live", on: false }], "watcher starts dark");
  await live.join(a1, "b", "peerA");
  eq(a1.sent, [{ t: "live", on: false }], "buyer starts dark");
  await live.join(seller, "s", null);
  eq(seller.sent, [{ t: "live", peer: "peerA", on: true }], "seller is told who is here");
  eq([a1.sent.at(-1), watcher.sent.at(-1)], [{ t: "live", on: true }, { t: "live", on: true }],
     "seller coming lights buyers and watchers");
  await live.join(b, "b", "peerB");
  eq(seller.sent.at(-1), { t: "live", peer: "peerB", on: true }, "buyer B lights for the seller");
  eq(a1.sent.length, 2, "buyer A hears nothing of buyer B");
  await live.join(a2, "b", "peerA");
  eq(seller.sent.filter((m) => m.peer === "peerA").length, 1, "two pages of one person come once");
  eq(live.who(), { seller: true, peers: ["peerA", "peerB"] }, "who is here");
  live.line({ chat: "c1", id: 1, text: "hi", at: "2027-01-01T00:00:00.000Z", key: "k1", side: "b", peer: "peerB" });
  eq(b.sent.at(-1), { t: "line", chat: "c1", id: 1, text: "hi", at: "2027-01-01T00:00:00.000Z", key: "k1", mine: true },
     "buyer B gets their line, mine");
  eq(seller.sent.at(-1).mine, false, "seller gets it, not mine");
  ok(!watcher.sent.some((m) => m.t === "line"), "a watcher never gets a line");
  ok(!a1.sent.some((m) => m.t === "line"), "buyer A never gets buyer B's line");
  a1.closed = true; live.webSocketClose(a1);
  eq(seller.sent.filter((m) => m.peer === "peerA" && !m.on).length, 0, "one page leaving is not going");
  a2.closed = true; live.webSocketClose(a2);
  eq(seller.sent.at(-1), { t: "live", peer: "peerA", on: false }, "last page leaving goes dark");
  // no ping for over 89 seconds goes dark, by alarm
  b.att.at = Date.now() - 100000; b.pingAt = new Date(Date.now() - 100000);
  await live.alarm();
  eq([b.closed, seller.sent.at(-1)], [true, { t: "live", peer: "peerB", on: false }],
     "silence over 89 seconds goes dark");
  seller.closed = true; live.webSocketClose(seller);
  eq(watcher.sent.at(-1), { t: "live", on: false }, "seller going darkens watchers");
  live.bye();
  ok(watcher.closed, "bye closes every socket");
}

// chat on Cloudflare's own runtime with the real LIVE binding: a stand-in cannot tell whether the
// Worker can really call who(), line(), gone() and bye() on the object
{
  const sId = "9".repeat(32), ready = async (what) => {
    for (let i = 0; i < 50; i++) { if (what()) return true; await new Promise((r) => setTimeout(r, 100)); }
    return false;
  };
  await sql("INSERT INTO sellers (id, name, email, phone) VALUES ($1, 'Real Shop', 'real@shop.example', '7135550139')", [sId]);
  await sql(`INSERT INTO parts (id, seller, title, category, make, model, from_year, to_year, price, county, state)
             VALUES ('chatreal', $1, 'Realwidget', 'Electrical', 'Ford', 'F-150', 2015, 2020, 55, 'Harris', 'live')`, [sId]);
  const seller = `${A.COOKIE}=${await A.note("test-secret", { id: sId, round: 1 })}`;
  const heard = [];
  const ws = new WebSocket(one.base.replace("http", "ws") + "/api/live", { headers: { Origin: one.base, Cookie: seller } });
  ws.addEventListener("message", (e) => { if (e.data !== "pong") heard.push(JSON.parse(e.data)); });
  ok(await ready(() => ws.readyState === 1), "the seller's line opens");
  const said = await req(one.base, "/api/chat/say", { body: { part: "chatreal", name: "Marcus", text: "One or the pair?", key: "realkey2" } });
  eq(said.status, 200, "the buyer writes");
  const chat = (await sql("SELECT id FROM chats WHERE part = 'chatreal'"))[0].id;
  ok(await ready(() => heard.some((m) => m.t === "line" && m.chat === chat)), "the line reaches the seller live");
  const buyer = said.headers.get("set-cookie").split(";")[0];
  const seen = (await req(one.base, `/api/chat?id=${chat}`, { cookie: buyer })).json;
  eq(seen.chat.live, true, "the buyer sees that the seller is here");
  await req(one.base, "/api/chat/delete", { body: { id: chat }, cookie: buyer });
  ok(await ready(() => heard.some((m) => m.t === "gone" && m.chat === chat)), "a deleted chat leaves the seller's screen");
  ws.close();
}

// the files it ships as
{
  const wrangler = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
  ok(wrangler.includes('"bucket_name": "locapa-photos"') && wrangler.includes('"directory": "./public"'), "wrangler setup");
  ok(wrangler.includes('"images"') && wrangler.includes('"binding": "IMAGES"'), "Images binding for the studio");
  ok(wrangler.includes('"ai"') && wrangler.includes('"binding": "AI"'), "AI binding for Capa");
  ok(wrangler.includes('"durable_objects"') && wrangler.includes('"name": "LIVE"')
     && wrangler.includes('"class_name": "Live"'), "Live object for chat");
  ok(readFileSync(join(ROOT, "public/_headers"), "utf8").includes("/chat"), "chat page headers like sell");
  ok(readFileSync(join(ROOT, "public/capa.html"), "utf8").includes("call('capa'"), "capa page asks the Worker");
  ok(readFileSync(join(ROOT, "public/_headers"), "utf8").includes("/capa"), "capa page headers like sell");
  ok(readFileSync(join(ROOT, "public/desk.html"), "utf8").includes("/api/desk"), "desk page asks the Worker");
  ok(readFileSync(join(ROOT, "public/photos.js"), "utf8").includes("/api/sell/studio"), "photo work asks for the studio");
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  eq(Object.keys(pkg.dependencies), ["@neondatabase/serverless"], "one dependency");
  for (const f of ["src/index.js", "src/accounts.js", "src/parts.js", "src/capa.js", "src/chat.js", "src/live.js"]) {
    ok(!readFileSync(join(ROOT, f), "utf8").includes("console.log(\"[sell] %s\", e)"), f + " logs no error text");
  }
}

for (const c of copies) {
  c.child.kill("SIGTERM");
  rmSync(c.persist, { recursive: true, force: true });
}
await proxy.close();
await db.close();
console.log(`sell: ok (${checks} checks)`);
