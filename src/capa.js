// Capa, the assistant on /capa. It can read everything the person can, with the person's own rights
// and no more: a visitor searches, a seller also sees their own parts, the owner also sees the desk.
//
// Writing never happens here. When the model calls a writing tool, this file only checks it and hands
// it back in `acts`; the page shows a card with one button, and the tap sends it through the door that
// already exists (/api/sell/part, part/sold, part/delete, out, delete, /api/desk/live, /api/desk/no),
// with all its own checks. The model reads notes written by strangers, and a note must never be able
// to change anything.
//
// Memory: a seller's notes live in seller_notes in their account; a visitor's stay on their device and
// come in with each message. When a visitor logs in, the notes they bring join the account. Nothing
// a person writes is ever logged, only an error's name, as elsewhere.
import { No, calmCapa, open } from "./accounts.js";
import * as parts from "./parts.js";
import * as chat from "./chat.js";
import { MODEL, READ, READY, WRITE, keep, words } from "./capa-words.js";

const MOST_NOTES = 34, MOST_ACTS = 5, MOST_CALLS = 5;
const RESTING = "Capa is resting. Search still works";
const PART_FIELDS = ["title", "category", "make", "model", "from", "to", "price", "county", "note", "uber"];

// ---- the body, cleaned to what the spec allows; anything else is dropped, never trusted
const cleanNotes = (v) => {
  const out = [], seen = new Set();
  if (!Array.isArray(v)) return out;
  for (const n of v.slice(0, MOST_NOTES)) {
    if (typeof n !== "string") continue;
    const note = n.trim().slice(0, 144);
    if (!note || seen.has(note.toLowerCase())) continue;
    seen.add(note.toLowerCase());
    out.push(note);
  }
  return out;
};
function cleaned(d) {
  const say = typeof d.say === "string" ? d.say.trim() : "";
  if (!(1 <= say.length && say.length <= 610)) throw new No(400, "Say something first");
  if (!Number.isInteger(d.photos) || !(0 <= d.photos && d.photos <= 5)) {
    throw new No(400, "That could not be read");
  }
  const talk = (Array.isArray(d.talk) ? d.talk.slice(-13) : [])
    .filter((m) => m && ["me", "capa", "did"].includes(m.who) && typeof m.text === "string")
    .map((m) => ({ who: m.who, text: m.text.slice(0, 1597) }));
  const screen = (Array.isArray(d.screen) ? d.screen : [])
    .filter((p) => p && typeof p.id === "string" && /^[0-9a-f]{32}$/.test(p.id))
    .slice(0, 8)
    .map((p) => ({ id: p.id, title: typeof p.title === "string" ? p.title.slice(0, 55) : "" }));
  const see = (Array.isArray(d.see) ? d.see : [])
    .filter((s) => typeof s === "string" && s.startsWith("data:image/jpeg;base64,") && s.length <= 89 * 1024)
    .slice(0, 3);
  return { say, talk, screen, photos: d.photos, see, memory: cleanNotes(d.memory) };
}

// ---- memory in the account
async function notesOf(ctx, sellerId) {
  const sql = await open(ctx);
  const rows = await sql`SELECT note FROM seller_notes WHERE seller = ${sellerId} ORDER BY id`;
  return rows.map((r) => r.note);
}
async function keepNotes(ctx, sellerId, notes) {
  // The whole list, in order, or none of it. The list is at most 34 short notes.
  const sql = await open(ctx);
  await sql.transaction([
    sql`DELETE FROM seller_notes WHERE seller = ${sellerId}`,
    ...notes.map((note) => sql`INSERT INTO seller_notes (seller, note) VALUES (${sellerId}, ${note})`),
  ]);
}
async function joinedMemory(ctx, who, brought) {
  // A seller's memory is the rows in the database, after first adding any the device brought that
  // are not there yet (a visitor's notes joining the account they logged in to).
  const mine = await notesOf(ctx, who.id);
  const have = new Set(mine.map((n) => n.toLowerCase()));
  const added = brought.filter((n) => !have.has(n.toLowerCase()));
  if (!added.length) return mine;
  const all = [...mine, ...added].slice(-MOST_NOTES); // at most 34; the oldest goes first
  await keepNotes(ctx, who.id, all);
  return all;
}

export async function hello(ctx, who) {
  if (!who) return { name: null, owner: false, memory: [] };
  return { name: who.name, owner: who.owner, memory: await notesOf(ctx, who.id) };
}

export async function forget(ctx, who, d) {
  // Login is checked by the caller. One exact note, or all of them.
  if (d.all === true) {
    await keepNotes(ctx, who.id, []);
  } else if (typeof d.note === "string") {
    const sql = await open(ctx);
    await sql`DELETE FROM seller_notes WHERE seller = ${who.id} AND note = ${d.note}`;
  } else {
    throw new No(400, "That could not be read");
  }
  return { memory: await notesOf(ctx, who.id) };
}

// ---- shapes the page and the model share
const partOf = (p) => Object.fromEntries(PART_FIELDS.map((k) => [k, p[k]]));
const haveOf = (photos) => photos.map((p) => ({ id: p.id, small: `/photo/${p.id}/small` }));
const cardOf = (p) => ({ // a part as /api/parts gives it, for the cards on the screen
  id: p.id, title: p.title, make: p.make, model: p.model, from: p.from, to: p.to,
  price: p.price, county: p.county, category: p.category, uber: p.uber === true, photo: p.photo ?? null,
});

// Numbers may come as strings; clean whole numbers become numbers.
function numified(args) {
  const out = { ...args };
  for (const k of ["from", "to", "price", "year"]) {
    if (typeof out[k] === "string" && /^-?\d+$/.test(out[k].trim())) out[k] = Number(out[k].trim());
  }
  if (typeof out.uber === "string" && ["true", "false"].includes(out.uber.trim().toLowerCase())) {
    out.uber = out.uber.trim().toLowerCase() === "true";
  }
  return out;
}
function checkedPart(fields) {
  // The same field checks a save uses, shared: a dummy photo stands in for the attached ones,
  // which only reach the server when the person taps.
  try {
    return parts.checked({ ...fields, photos: ["capa"] })[0];
  } catch (e) {
    if (e instanceof No) throw new No(400, e.text);
    throw e;
  }
}

export async function talk(ctx, who, d, me = null) {
  const body = cleaned(d);
  if (!ctx.env.AI || typeof ctx.env.AI.run !== "function") throw new No(503, RESTING);
  await calmCapa(ctx, who); // 89 an hour per seller, 21 per address for visitors, counted like the others
  const memory = who ? await joinedMemory(ctx, who, body.memory) : body.memory;

  const today = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago", weekday: "long", year: "numeric", month: "long", day: "numeric",
  }).format(new Date());
  const messages = [{ role: "system", content: words({
    today, who, memory, screen: body.screen, photos: body.photos,
  }) }];
  for (const m of body.talk) {
    const role = m.who === "capa" ? "assistant" : "user";
    const text = m.who === "did" ? `(I tapped the button. Done: ${m.text})` : m.text;
    const last = messages[messages.length - 1];
    if (last.role === role && messages.length > 1) last.content += "\n" + text; // join neighbours
    else messages.push({ role, content: text });
  }
  messages.push({
    role: "user",
    content: body.see.length
      ? [{ type: "text", text: body.say },
         ...body.see.map((url) => ({ type: "image_url", image_url: { url } }))]
      : body.say,
  });

  const tools = [...READ.all, ...WRITE.all,
    ...(who ? [...READ.seller, ...WRITE.seller] : []),
    ...(who && who.owner ? [...READ.owner, ...WRITE.owner] : [])];
  const allowed = new Set(tools.map((t) => t.function.name));
  const state = { parts: [], acts: [] };

  // The memory question goes out at the same time as the first call, on every message. If it
  // fails or cannot be read, the memory stays as it was and the turn carries on.
  const before = [...body.talk].reverse().find((m) => m.who === "capa");
  const memoryCall = (async () => {
    try {
      const answer = await ctx.env.AI.run(MODEL, {
        temperature: 0, max_tokens: 144, chat_template_kwargs: { enable_thinking: false },
        messages: [
          { role: "system", content: keep(memory, before ? before.text : "") },
          { role: "user", content: "The person's last message: " + JSON.stringify(body.say) },
        ],
      });
      const text = answer?.choices?.[0]?.message?.content;
      if (typeof text !== "string") return null;
      const from = text.indexOf("{"), to = text.lastIndexOf("}");
      if (from < 0 || to < from) return null;
      const got = JSON.parse(text.slice(from, to + 1)); // it sometimes wraps it in a code fence
      if (!got || !Array.isArray(got.add) || !Array.isArray(got.drop)) return null;
      return got;
    } catch {
      return null;
    }
  })();

  let said = "";
  for (let call = 1; call <= MOST_CALLS; call++) {
    let answer;
    try {
      answer = await ctx.env.AI.run(MODEL, {
        messages, temperature: 0.2, max_tokens: 610,
        chat_template_kwargs: { enable_thinking: false },
        ...(call < MOST_CALLS ? { tools } : {}), // on the fifth call, no tools
      });
    } catch (e) {
      console.log("[sell] %s", e && e.name ? e.name : "Error");
      throw new No(503, RESTING);
    }
    const message = answer?.choices?.[0]?.message;
    if (!message || typeof message !== "object") throw new No(503, RESTING);
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (!calls.length || call === MOST_CALLS) {
      said = typeof message.content === "string" ? message.content : "";
      break;
    }
    messages.push({ role: "assistant", content: message.content ?? "", tool_calls: calls });
    for (const one of calls) {
      const result = await runTool(ctx, who, body, allowed, state, one, me);
      messages.push({ role: "tool", tool_call_id: one.id, content: JSON.stringify(result) });
    }
  }

  // First remove the drop numbers (counted from 1 in the list that was sent), then add.
  let kept = memory;
  const got = await memoryCall;
  if (got) {
    const drop = new Set(got.drop.filter((n) => Number.isInteger(n) && 1 <= n && n <= memory.length));
    kept = memory.filter((_, i) => !drop.has(i + 1));
    const have = new Set(kept.map((n) => n.toLowerCase()));
    for (const n of got.add) {
      if (typeof n !== "string") continue;
      const note = n.trim();
      if (!(1 <= note.length && note.length <= 144) || have.has(note.toLowerCase())) continue;
      have.add(note.toLowerCase());
      kept.push(note);
    }
    kept = kept.slice(-MOST_NOTES); // at most 34; the oldest goes first
    if (who && JSON.stringify(kept) !== JSON.stringify(memory)) await keepNotes(ctx, who.id, kept);
  }

  const say = said.replaceAll("**", "").replaceAll("#", "").trim()
    || (state.acts.length ? "It is ready below." : "Could you say that another way?");
  return { name: who ? who.name : null, say, parts: state.parts, acts: state.acts, memory: kept };
}

// ---- one tool call: reading runs here, writing is only checked and put in acts
async function runTool(ctx, who, body, allowed, state, one, me) {
  const name = one?.function?.name;
  if (!allowed.has(name)) return { error: "You cannot do that" };
  let args = one.function.arguments;
  if (typeof args === "string") {
    try { args = JSON.parse(args || "{}"); } catch { args = {}; }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) args = {};
  args = numified(args);
  try {
    return await tool(ctx, who, body, state, name, args, me);
  } catch (e) {
    // Errors go back to the model, in plain words, never to the page.
    if (e instanceof No) return { error: e.text };
    console.log("[sell] %s", e && e.name ? e.name : "Error");
    return { error: "That did not work. Try another way" };
  }
}

async function ownPart(ctx, who, id) {
  const mine = (await parts.page(ctx, who)).parts;
  const found = typeof id === "string" ? mine.find((p) => p.id === id) : null;
  if (!found) throw new No(404, "That part is gone");
  return found;
}

async function tool(ctx, who, body, state, name, args, me) {
  const act = (a) => {
    if (state.acts.length >= MOST_ACTS) throw new No(400, "That is enough for one message");
    state.acts.push(a);
    return READY;
  };
  switch (name) {
    case "find_parts": {
      // The search behind GET /api/parts. A field with an impossible value is ignored.
      const u = new URLSearchParams();
      if (typeof args.q === "string" && args.q.trim()) u.set("q", args.q);
      if (typeof args.make === "string" && args.make.trim()) u.set("make", args.make);
      if (typeof args.model === "string" && args.model.trim()) u.set("model", args.model);
      if (Number.isInteger(args.year) && 1900 <= args.year && args.year <= new Date().getFullYear() + 2) {
        u.set("year", String(args.year));
      }
      if (parts.CATS.includes(args.category)) u.set("category", args.category);
      if (parts.COUNTIES.includes(args.county)) u.set("county", args.county);
      if (args.uber === true) u.set("uber", "1");
      const found = (await parts.search(ctx, u)).parts.slice(0, 5);
      state.parts = found; // as /api/parts gives them; the last search of the turn wins
      return { parts: found.map((p) => ({
        id: p.id, title: p.title, price: p.price, from: p.from, to: p.to,
        make: p.make, model: p.model, category: p.category, county: p.county, uber: p.uber,
      })) };
    }
    case "open_part": {
      const p = await parts.detail(ctx, typeof args.id === "string" ? args.id : "");
      state.parts = [cardOf({ ...p, photo: p.photos.length ? p.photos[0].replace(/\/big$/, "/small") : null })];
      return { ...p, photos: p.photos.length }; // the number of photos, not their addresses
    }
    case "my_parts": {
      const mine = (await parts.page(ctx, who)).parts;
      return { parts: mine.map((p) => ({
        id: p.id, title: p.title, price: p.price, from: p.from, to: p.to, make: p.make,
        model: p.model, category: p.category, county: p.county, note: p.note,
        uber: p.uber, state: p.state, said: p.said, photos: p.photos.length,
      })) };
    }
    case "desk": {
      const d = await parts.desk(ctx);
      const rows = (list) => list.slice(0, 21).map((p) => ({
        id: p.id, turn: p.turn, title: p.title, category: p.category, make: p.make, model: p.model,
        from: p.from, to: p.to, price: p.price, county: p.county, note: p.note, sent: p.sent,
        uber: p.uber, seller: p.seller, phone: p.phone, photos: p.photos.length, // no emails
      }));
      return { waiting: rows(d.waiting), live: rows(d.live) };
    }
    case "sell_part": {
      const part = checkedPart(args);
      if (!(body.photos > 0)) throw new No(400, "Ask them to attach a photo first");
      return act({ do: name, part });
    }
    case "change_part": {
      const was = await ownPart(ctx, who, args.id);
      if (was.state === "sold") throw new No(409, "A sold part cannot be changed");
      const merged = partOf(was);
      for (const k of PART_FIELDS) if (args[k] !== undefined) merged[k] = args[k];
      const part = checkedPart(merged);
      const photos = ["add", "replace"].includes(args.photos) && body.photos > 0 ? args.photos : null;
      if (photos === "add" && was.photos.length + body.photos > parts.MOST) {
        throw new No(400, "Five photos is the most");
      }
      const changed = PART_FIELDS.some((k) => part[k] !== was[k]) || photos !== null;
      if (!changed) throw new No(400, "Nothing would change");
      return act({
        do: name, id: was.id, part, was: partOf(was), have: haveOf(was.photos),
        ...(photos ? { photos } : {}),
      });
    }
    case "mark_sold": {
      const p = await ownPart(ctx, who, args.id);
      if (p.state !== "live") throw new No(409, "Only a live part can be marked sold");
      return act({ do: name, id: p.id, part: partOf(p), have: haveOf(p.photos) });
    }
    case "remove_part": {
      const p = await ownPart(ctx, who, args.id);
      return act({ do: name, id: p.id, part: partOf(p), have: haveOf(p.photos) });
    }
    case "my_chats": {
      const { chats } = await chat.list(ctx, me, 13);
      return { chats: chats.map((c) => ({
        chat: c.id, name: c.name, part: c.title,
        last: c.last ? c.last.text : null, new: c.new, live: c.live,
      })) };
    }
    case "open_chat": {
      const got = await chat.one(ctx, me, new URLSearchParams({ id: typeof args.chat === "string" ? args.chat : "" }));
      return { name: got.chat.name, part: got.chat.title,
               lines: got.lines.slice(-13).map((l) => ({
                 from: l.mine ? "you" : got.chat.name, text: l.text })) };
    }
    case "write_seller": {
      const message = typeof args.message === "string" ? args.message.trim() : "";
      if (!(1 <= message.length && message.length <= 610)) {
        throw new No(400, "Write a short message first");
      }
      const p = await parts.detail(ctx, typeof args.id === "string" ? args.id : ""); // live only
      await chat.one(ctx, me, new URLSearchParams({ part: p.id })); // own part: 409
      return act({ do: "write", part: { ...partOf(p), id: p.id }, to: p.seller, message, need: !me });
    }
    case "reply": {
      const message = typeof args.message === "string" ? args.message.trim() : "";
      if (!(1 <= message.length && message.length <= 610)) {
        throw new No(400, "Write a short message first");
      }
      const got = await chat.one(ctx, me, new URLSearchParams({ id: typeof args.chat === "string" ? args.chat : "" }));
      return act({ do: "write", chat: got.chat.id,
                   part: { title: got.chat.title, price: got.chat.price },
                   to: got.chat.name, message, need: false });
    }
    case "go_live":
    case "turn_down": {
      const d = await parts.desk(ctx);
      const waiting = d.waiting.find((p) => p.id === args.id);
      const live = d.live.find((p) => p.id === args.id);
      if (name === "go_live") {
        if (!waiting) throw new No(409, live ? "That part is already live" : "That part is gone");
        return act({ do: name, id: waiting.id, turn: waiting.turn, part: partOf(waiting), have: haveOf(waiting.photos) });
      }
      const said = typeof args.said === "string" ? args.said.trim() : "";
      if (!(1 <= said.length && said.length <= 144)) throw new No(400, "Say why, in 144 characters or less");
      const p = waiting || live;
      if (!p) throw new No(404, "That part is gone");
      return act({ do: name, id: p.id, turn: p.turn, said, part: partOf(p), have: haveOf(p.photos) });
    }
    case "log_out":
    case "delete_account":
      return act({ do: name });
    default:
      return { error: "You cannot do that" };
  }
}
