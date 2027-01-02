// A seller's parts and their photos. Nothing here is public yet: a new part waits, and so does an edited one.
//
// The page makes the photos small before sending, which also removes where they were taken. The Worker checks
// everything again anyway. Photos go up one at a time and live in a private bucket, never in the database:
// the row says whose a photo is and which part it is on (none, until the part is sent), the bucket holds
// <id>/big and <id>/small, and only this file opens them.
import { No, b64, calmPhoto, dbKey, forgetPhotos, isOwner, open, shownPhone } from "./accounts.js";

export const CATS = ["Engines", "Transmissions", "Body panels", "Lights", "Electrical", "Interior", "Wheels & tires", "Suspension & brakes", "Cooling & A/C"];
export const COUNTIES = ["Harris", "Brazoria", "Chambers", "Fort Bend", "Galveston", "Liberty", "Montgomery", "Waller"];
export const MOST = 5, BIG = 377 * 1024, SMALL = 55 * 1024; // photos per part; bytes each, big and small
export const TABLES = [
  `CREATE TABLE IF NOT EXISTS parts (id text PRIMARY KEY, seller text NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
   title text NOT NULL, category text NOT NULL, make text NOT NULL, model text NOT NULL, from_year integer NOT NULL,
   to_year integer NOT NULL, price integer NOT NULL, county text NOT NULL, note text NOT NULL DEFAULT '',
   state text NOT NULL DEFAULT 'waiting', said text NOT NULL DEFAULT '', made timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS part_photos (id text PRIMARY KEY, seller text NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
   part text REFERENCES parts(id) ON DELETE CASCADE, pos integer, made timestamptz NOT NULL DEFAULT now())`,
  "CREATE INDEX IF NOT EXISTS parts_seller ON parts (seller, made DESC)",
  "CREATE INDEX IF NOT EXISTS part_photos_part ON part_photos (part, pos)",
  "CREATE INDEX IF NOT EXISTS part_photos_seller ON part_photos (seller, made)",
  // turn goes up and sent moves to now each time the seller saves the part, so the owner can never
  // approve a version they did not look at.
  "ALTER TABLE parts ADD COLUMN IF NOT EXISTS turn integer NOT NULL DEFAULT 1",
  "ALTER TABLE parts ADD COLUMN IF NOT EXISTS sent timestamptz NOT NULL DEFAULT now()",
  "ALTER TABLE parts ADD COLUMN IF NOT EXISTS uber boolean NOT NULL DEFAULT false",
];

const ready = new Map(); // hashed database address -> true once the tables are made; never a promise
export async function tables(ctx) {
  const sql = await open(ctx);
  const key = await dbKey(ctx);
  if (!ready.get(key)) {
    // As in accounts.js: each request makes the tables itself until one has succeeded, under a lock
    // so two first requests cannot make them at the same moment.
    await sql.transaction([
      sql.query("SELECT pg_advisory_xact_lock(20270102)"),
      ...TABLES.map((q) => sql.query(q)),
    ]);
    ready.set(key, true);
  }
  return sql;
}

function text(d, key, most, say, least = 1) {
  let v = d[key];
  if (typeof v !== "string") throw new No(400, say);
  v = key !== "note" ? v.split(/\s+/).filter(Boolean).join(" ") : v.trim();
  if (!(least <= v.length && v.length <= most)) throw new No(400, say);
  return v;
}
function whole(d, key, low, high, say) {
  const v = d[key];
  if (!Number.isInteger(v) || !(low <= v && v <= high)) throw new No(400, say);
  return v;
}
export function checked(d) {
  // Everything the page sent, checked again here. What comes back is ready to keep, photo ids in order.
  if (!d || typeof d !== "object" || Array.isArray(d)) throw new No(400, "That could not be read");
  const year = new Date().getFullYear() + 2; // next year plus one, as the page allows
  const part = {
    title: text(d, "title", 55, "What part is it?"),
    category: d.category,
    make: text(d, "make", 34, "Which make does it fit?"),
    model: text(d, "model", 34, "Which model does it fit?"),
    from: whole(d, "from", 1900, year, "The first year it fits, like 2015"),
    to: whole(d, "to", 1900, year, "The last year it fits, like 2020"),
    price: whole(d, "price", 1, 99999, "A price in whole dollars, please"),
    county: d.county,
    note: d.note != null ? text(d, "note", 233, "That note is too long", 0) : "",
    uber: d.uber === true,
  };
  if (!CATS.includes(part.category)) throw new No(400, "Pick a category");
  if (!COUNTIES.includes(part.county)) throw new No(400, "Pick your county");
  if (part.from > part.to) throw new No(400, "The last year it fits, like 2020");
  const pics = d.photos;
  if (!Array.isArray(pics) || !(1 <= pics.length && pics.length <= MOST)) {
    throw new No(400, !pics || (Array.isArray(pics) && !pics.length) ? "Add a photo first" : "Five photos is the most");
  }
  if (pics.some((p) => typeof p !== "string" || !p) || new Set(pics).size !== pics.length) {
    throw new No(400, "That photo is gone. Add it again");
  }
  return [part, pics];
}

async function shown(ctx, seller) {
  // The seller's own page: who they are, and their parts, newest first. Photo addresses, never the photos.
  const sql = await tables(ctx);
  const rows = await sql`SELECT id, title, category, make, model, from_year, to_year, price, county, note, uber, state, said
    FROM parts WHERE seller = ${seller.id} ORDER BY made DESC, id DESC`;
  const pics = {};
  if (rows.length) {
    for (const p of await sql`SELECT ph.id, ph.part FROM part_photos ph JOIN parts pa ON pa.id = ph.part
        WHERE pa.seller = ${seller.id} ORDER BY ph.pos`) {
      (pics[p.part] ||= []).push({ id: p.id, small: `/photo/${p.id}/small`, big: `/photo/${p.id}/big` });
    }
  }
  return {
    name: seller.name, email: seller.email, phone: shownPhone(seller.phone), owner: isOwner(seller.owner),
    parts: rows.map((r) => ({
      id: r.id, title: r.title, category: r.category, make: r.make, model: r.model,
      from: Number(r.from_year), to: Number(r.to_year), price: Number(r.price), county: r.county,
      note: r.note, uber: r.uber === true, state: r.state, said: r.said, photos: pics[r.id] || [],
    })),
  };
}
export const page = (ctx, seller) => shown(ctx, seller);

async function own(ctx, seller, d) {
  // One of this seller's parts, or nothing. Somebody else's part is not there at all.
  const sql = await tables(ctx);
  const pid = d && typeof d === "object" ? d.id : null;
  const row = typeof pid === "string" && pid
    ? (await sql`SELECT id, state FROM parts WHERE id = ${pid} AND seller = ${seller.id}`)[0]
    : null;
  if (!row) throw new No(404, "That part is gone");
  return row;
}

export async function save(ctx, seller, d) {
  const [part, photos] = checked(d);
  if (d.id != null && typeof d.id !== "string") throw new No(404, "That part is gone");
  const sql = await tables(ctx);
  const isNew = !d.id;
  const pid = isNew ? [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("") : d.id;
  const ids = JSON.stringify(photos);
  let removed = [];
  try {
    // One transaction: the part, the photos taken off it and the photos put on it all land, or none do.
    // Every condition is in the SQL itself; a guard line undoes the whole thing when one does not hold.
    const results = await sql.transaction([
      isNew
        ? sql`INSERT INTO parts (id, seller, title, category, make, model, from_year, to_year, price, county, note, uber)
            VALUES (${pid}, ${seller.id}, ${part.title}, ${part.category}, ${part.make}, ${part.model},
                    ${part.from}, ${part.to}, ${part.price}, ${part.county}, ${part.note}, ${part.uber}) ON CONFLICT DO NOTHING`
        : sql`UPDATE parts SET title = ${part.title}, category = ${part.category}, make = ${part.make}, model = ${part.model},
              from_year = ${part.from}, to_year = ${part.to}, price = ${part.price}, county = ${part.county}, note = ${part.note}, uber = ${part.uber},
              state = 'waiting', said = '', turn = turn + 1, sent = now()
              WHERE id = ${pid} AND seller = ${seller.id} AND state <> 'sold'`,
      sql`SELECT 1/(CASE WHEN EXISTS (SELECT 1 FROM parts WHERE id = ${pid} AND seller = ${seller.id} AND state = 'waiting'
            AND title = ${part.title} AND price = ${part.price}) THEN 1 ELSE 0 END) AS ok`,
      sql`DELETE FROM part_photos WHERE part = ${pid}
            AND id NOT IN (SELECT value FROM jsonb_array_elements_text(${ids}::jsonb)) RETURNING id`,
      sql`UPDATE part_photos SET part = ${pid}, pos = u.ordinality - 1
            FROM jsonb_array_elements_text(${ids}::jsonb) WITH ORDINALITY AS u(value, ordinality)
            WHERE part_photos.id = u.value AND part_photos.seller = ${seller.id}
              AND (part_photos.part IS NULL OR part_photos.part = ${pid})`,
      sql`SELECT 1/(CASE WHEN (SELECT count(*) FROM part_photos WHERE part = ${pid} AND seller = ${seller.id}
            AND id IN (SELECT value FROM jsonb_array_elements_text(${ids}::jsonb))) = ${photos.length}
            THEN 1 ELSE 0 END) AS ok`,
    ]);
    removed = results[2].map((r) => r.id);
  } catch (e) {
    // Say which rule it was, in the order the old server did: gone, sold, then the photo.
    if (!isNew) {
      const was = await own(ctx, seller, d); // throws 404 for somebody else's or a missing part
      if (was.state === "sold") throw new No(409, "A sold part cannot be changed");
    }
    const mine = await sql`SELECT count(*) AS n FROM part_photos WHERE seller = ${seller.id}
      AND (part IS NULL OR part = ${pid}) AND id IN (SELECT value FROM jsonb_array_elements_text(${ids}::jsonb))`;
    if (Number(mine[0].n) !== photos.length) throw new No(400, "That photo is gone. Add it again");
    throw e;
  }
  await forgetPhotos(ctx, removed);
  return shown(ctx, seller);
}

export async function sold(ctx, seller, d) {
  const sql = await tables(ctx);
  const pid = d && typeof d.id === "string" ? d.id : "";
  const rows = await sql`UPDATE parts SET state = 'sold' WHERE id = ${pid} AND seller = ${seller.id} AND state = 'live' RETURNING id`;
  if (!rows.length) {
    await own(ctx, seller, d); // 404 when it is not theirs at all
    throw new No(409, "Only a live part can be marked sold");
  }
  return shown(ctx, seller);
}

export async function removePart(ctx, seller, d) {
  const sql = await tables(ctx);
  const pid = d && typeof d.id === "string" ? d.id : "";
  const rows = await sql`WITH gone AS (DELETE FROM parts WHERE id = ${pid} AND seller = ${seller.id} RETURNING id),
      pics AS (SELECT id FROM part_photos WHERE part = ${pid})
    SELECT (SELECT count(*) FROM gone) AS n, (SELECT string_agg(id, ',') FROM pics) AS ids`;
  if (!Number(rows[0].n)) throw new No(404, "That part is gone");
  await forgetPhotos(ctx, rows[0].ids ? rows[0].ids.split(",") : []); // rows first, then the files
  return shown(ctx, seller);
}

// ---- photos, one at a time
async function picture(file, most) {
  if (!file || typeof file.arrayBuffer !== "function") throw new No(400, "That photo could not be read");
  if (file.size > most) throw new No(400, "That photo is too big");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > most) throw new No(400, "That photo is too big");
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new No(400, "That photo could not be read");
  return bytes;
}
export async function upload(ctx, seller, form) {
  const sql = await tables(ctx);
  await calmPhoto(ctx, seller.id);
  // Photos never used: this seller's own, older than a day, go when they upload a new one.
  const stale = await sql`DELETE FROM part_photos WHERE seller = ${seller.id} AND part IS NULL
    AND made < now() - interval '1 day' RETURNING id`;
  await forgetPhotos(ctx, stale.map((r) => r.id));
  const big = await picture(form.get("big"), BIG);
  const small = await picture(form.get("small"), SMALL);
  const id = b64(crypto.getRandomValues(new Uint8Array(24)));
  await sql`INSERT INTO part_photos (id, seller) VALUES (${id}, ${seller.id})`; // the row first, then the bucket
  try {
    if (!ctx.photos) throw new Error("no bucket");
    await Promise.all([
      ctx.photos.put(`${id}/big`, big, { httpMetadata: { contentType: "image/jpeg" } }),
      ctx.photos.put(`${id}/small`, small, { httpMetadata: { contentType: "image/jpeg" } }),
    ]);
  } catch {
    await sql`DELETE FROM part_photos WHERE id = ${id}`.catch(() => {});
    await forgetPhotos(ctx, [id]);
    throw new No(503, "Our side did not answer. Try again");
  }
  return { id };
}

export async function photo(ctx, pid, size, sellerId, owner = false) {
  // Whether this photo may open, and for whom. While a part is not live, only its seller may open its
  // photos, and the owner may open every photo that is on a part; a photo not yet on a part is its
  // seller's only, the owner's included. The file itself is streamed by the caller.
  if (!["small", "big"].includes(size) || typeof pid !== "string" || !pid) throw new No(404, "That photo is gone");
  const sql = await tables(ctx);
  const row = (await sql`SELECT ph.seller, ph.part, pa.state FROM part_photos ph LEFT JOIN parts pa ON pa.id = ph.part
    WHERE ph.id = ${pid}`)[0];
  if (!row || (row.state !== "live" && row.seller !== sellerId && !(owner && row.part))) {
    throw new No(404, "That photo is gone");
  }
  return row.state === "live";
}

// ---- the owner's desk: approve, turn down, take down. The caller has already checked the owner.
const CHANGED = "The seller changed it. Look again";
async function deskRows(ctx, state, order) {
  const sql = await tables(ctx);
  const rows = await sql.query(
    `SELECT p.id, p.turn, p.title, p.category, p.make, p.model, p.from_year, p.to_year, p.price,
       p.county, p.note, p.uber, (extract(epoch from p.sent) * 1000)::bigint AS sent_ms, s.name AS seller, s.phone, s.email
     FROM parts p JOIN sellers s ON s.id = p.seller
     WHERE p.state = $1 ORDER BY p.sent ${order}, p.id ${order} LIMIT 89`, [state]);
  const pics = {};
  if (rows.length) {
    const ids = JSON.stringify(rows.map((r) => r.id));
    for (const x of await sql`SELECT id, part FROM part_photos
        WHERE part IN (SELECT value FROM jsonb_array_elements_text(${ids}::jsonb)) ORDER BY pos`) {
      (pics[x.part] ||= []).push({ id: x.id, big: `/photo/${x.id}/big` });
    }
  }
  return rows.map((r) => ({
    id: r.id, turn: Number(r.turn), title: r.title, category: r.category, make: r.make, model: r.model,
    from: Number(r.from_year), to: Number(r.to_year), price: Number(r.price), county: r.county,
    note: r.note, uber: r.uber === true, sent: new Date(Number(r.sent_ms)).toISOString(),
    seller: r.seller, phone: shownPhone(r.phone), email: r.email, photos: pics[r.id] || [],
  }));
}
export async function desk(ctx) {
  // Waiting oldest first, live newest first, at most 89 of each.
  return { waiting: await deskRows(ctx, "waiting", "ASC"), live: await deskRows(ctx, "live", "DESC") };
}
async function deskAct(ctx, d, update) {
  const pid = d && typeof d.id === "string" ? d.id : "";
  const turn = d && Number.isInteger(d.turn) ? d.turn : -1;
  const sql = await tables(ctx);
  const rows = await update(sql, pid, turn);
  if (!rows.length) {
    const was = pid ? (await sql`SELECT id FROM parts WHERE id = ${pid}`)[0] : null;
    if (!was) throw new No(404, "That part is gone");
    throw new No(409, CHANGED); // changed since the look, or in another state: look again either way
  }
  return desk(ctx);
}
export const deskLive = (ctx, d) => deskAct(ctx, d, (sql, pid, turn) =>
  // The turn is checked in the UPDATE itself, so nobody can swap a part between the look and the tap.
  sql`UPDATE parts SET state = 'live', said = ''
      WHERE id = ${pid} AND turn = ${turn} AND state = 'waiting' RETURNING id`);
export async function deskNo(ctx, d) {
  const said = d && typeof d.said === "string" ? d.said.trim() : "";
  if (!(1 <= said.length && said.length <= 144)) throw new No(400, "Say why, in 144 characters or less");
  return deskAct(ctx, d, (sql, pid, turn) =>
    sql`UPDATE parts SET state = 'no', said = ${said}
        WHERE id = ${pid} AND turn = ${turn} AND state IN ('waiting', 'live') RETURNING id`);
}

// ---- finding a part: open to everybody, live parts only, no login and no cookie read
const SKIP = new Set(["a", "an", "the", "for", "in", "of", "and", "near", "me", "part", "parts", "used", "county", "tx", "texas"]);
function readQ(q) {
  // "2016 F-150 alternator, Harris County" -> the year 2016 and the words f150, alternator, harris.
  const years = [], words = [];
  const last = new Date().getFullYear() + 2; // the year after next
  const clean = String(q ?? "").slice(0, 89).toLowerCase().replace(/[^a-z0-9 ]/g, "");
  for (let w of clean.split(" ")) {
    if (!w || SKIP.has(w)) continue;
    if (/^\d{4}$/.test(w) && 1900 <= Number(w) && Number(w) <= last) { years.push(Number(w)); continue; }
    if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1); // headlights finds Headlight
    words.push(w);
  }
  return [years, words];
}
const filter = (v) => String(v ?? "").slice(0, 55);
const yearOf = (v) => {
  const s = String(v ?? "");
  return /^\d{4}$/.test(s) && 1900 <= Number(s) && Number(s) <= new Date().getFullYear() + 2 ? Number(s) : null;
};

export async function search(ctx, u) {
  // Newest first, 21 a page; a 22nd row only says there is another page.
  const sql = await tables(ctx);
  const [years, words] = readQ(u.get("q"));
  const year = yearOf(u.get("year"));
  if (year !== null) years.push(year);
  const pageText = String(u.get("page") ?? "");
  const page = /^\d+$/.test(pageText) && 1 <= Number(pageText) && Number(pageText) <= 89 ? Number(pageText) : 1;
  const rows = await sql.query(
    `SELECT p.id, p.title, p.category, p.make, p.model, p.from_year, p.to_year, p.price, p.county, p.uber,
       (SELECT x.id FROM part_photos x WHERE x.part = p.id ORDER BY x.pos LIMIT 1) AS photo
     FROM parts p
     WHERE p.state = 'live'
       AND ($1 = '' OR lower(p.make) = lower($1)) AND ($2 = '' OR lower(p.model) = lower($2))
       AND ($3 = '' OR p.category = $3) AND ($4 = '' OR p.county = $4)
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text($5::jsonb) y
         WHERE y::int NOT BETWEEN p.from_year AND p.to_year)
       AND ($8 = false OR p.uber)
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text($6::jsonb) w
         WHERE strpos(regexp_replace(lower(concat_ws(' ', p.title, p.category, p.make, p.model, p.county)),
           '[^a-z0-9 ]', '', 'g'), w) = 0)
     ORDER BY p.made DESC, p.id DESC LIMIT 22 OFFSET $7`,
    [filter(u.get("make")), filter(u.get("model")), filter(u.get("category")), filter(u.get("county")),
     JSON.stringify(years), JSON.stringify(words), (page - 1) * 21, u.get("uber") === "1"]);
  return {
    parts: rows.slice(0, 21).map((r) => ({
      id: r.id, title: r.title, category: r.category, make: r.make, model: r.model,
      from: Number(r.from_year), to: Number(r.to_year), price: Number(r.price), county: r.county, uber: r.uber === true,
      photo: r.photo ? `/photo/${r.photo}/small` : null,
    })),
    more: rows.length > 21,
  };
}

export async function detail(ctx, id) {
  // One live part, with who sells it and the number buyers call. Never the seller's email or id.
  const sql = await tables(ctx);
  const pid = String(id ?? "").slice(0, 55);
  const row = pid ? (await sql`SELECT p.id, p.title, p.category, p.make, p.model, p.from_year, p.to_year,
      p.price, p.county, p.note, p.uber, s.name AS seller, s.phone
    FROM parts p JOIN sellers s ON s.id = p.seller WHERE p.id = ${pid} AND p.state = 'live'`)[0] : null;
  if (!row) throw new No(404, "That part is gone");
  const pics = await sql`SELECT id FROM part_photos WHERE part = ${pid} ORDER BY pos`;
  return {
    id: row.id, title: row.title, category: row.category, make: row.make, model: row.model,
    from: Number(row.from_year), to: Number(row.to_year), price: Number(row.price), county: row.county,
    note: row.note, uber: row.uber === true, seller: row.seller, phone: shownPhone(row.phone),
    photos: pics.map((p) => `/photo/${p.id}/big`),
  };
}
