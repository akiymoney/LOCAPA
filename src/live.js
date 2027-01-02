import { DurableObject } from "cloudflare:workers";

// Who is here now, one Durable Object per seller. Hibernating WebSockets only, so an open chat
// that is silent costs nothing. A socket says which side it is (seller, buyer, watcher) and, for
// a buyer, their peer mark; never a seller's or buyer's id. Lines only come in through the
// Worker (POST /api/chat/say); anything a page sends except its ping is ignored.
// It must extend DurableObject: without it Cloudflare refuses who(), line(), gone() and bye() from the Worker.
export class Live extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // The page pings every 34 seconds; answering here does not wake the object.
    if (typeof WebSocketRequestResponsePair !== "undefined" && ctx.setWebSocketAutoResponse) {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }
  sockets() { return this.ctx.getWebSockets ? this.ctx.getWebSockets() : []; }
  att(ws) { try { return ws.deserializeAttachment() || {}; } catch { return {}; } }
  presence(except) {
    let seller = false;
    const peers = new Set();
    for (const ws of this.sockets()) {
      if (except && except.has(ws)) continue;
      const a = this.att(ws);
      if (a.side === "s") seller = true;
      else if (a.side === "b" && a.peer) peers.add(a.peer);
    }
    return { seller, peers };
  }
  send(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch { /* gone already */ } }
  tell(before, after, except) {
    for (const ws of this.sockets()) {
      if (except && except.has(ws)) continue;
      const a = this.att(ws);
      if (a.side === "s") {
        for (const peer of after.peers) if (!before.peers.has(peer)) this.send(ws, { t: "live", peer, on: true });
        for (const peer of before.peers) if (!after.peers.has(peer)) this.send(ws, { t: "live", peer, on: false });
      } else if (before.seller !== after.seller) {
        this.send(ws, { t: "live", on: after.seller });
      }
    }
  }
  async arm() {
    if (this.sockets().length && this.ctx.storage && this.ctx.storage.setAlarm) {
      await this.ctx.storage.setAlarm(Date.now() + 55000);
    }
  }
  // One socket joins. Split from fetch so it can be tested with stand-in sockets.
  async join(ws, side, peer) {
    const before = this.presence();
    ws.serializeAttachment({ side, peer: peer || null, at: Date.now() });
    this.ctx.acceptWebSocket(ws);
    const after = this.presence();
    if (side === "s") {
      for (const p of after.peers) this.send(ws, { t: "live", peer: p, on: true });
    } else {
      this.send(ws, { t: "live", on: after.seller });
    }
    this.tell(before, after, new Set([ws]));
    await this.arm();
  }
  async fetch(request) {
    // The Worker has already found out who this is and set these headers itself.
    const side = request.headers.get("x-locapa-side");
    if (!["s", "b", "w"].includes(side)) return new Response("Not Found", { status: 404 });
    const pair = new WebSocketPair();
    await this.join(pair[1], side, request.headers.get("x-locapa-peer"));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  leave(ws) {
    // The closing socket may already be out of getWebSockets, so count it in "before" by hand.
    const gone = new Set([ws]);
    const after = this.presence(gone);
    const before = { seller: after.seller, peers: new Set(after.peers) };
    const a = this.att(ws);
    if (a.side === "s") before.seller = true;
    else if (a.side === "b" && a.peer) before.peers.add(a.peer);
    this.tell(before, after, gone);
  }
  webSocketClose(ws) { this.leave(ws); }
  webSocketError(ws) { this.leave(ws); }
  webSocketMessage() { /* lines only come in through say; pings are answered without waking */ }
  async alarm() {
    // A phone that lost its signal never says goodbye: no ping for over 89 seconds is gone.
    const before = this.presence();
    const stale = new Set();
    for (const ws of this.sockets()) {
      let last = this.att(ws).at || 0;
      if (this.ctx.getWebSocketAutoResponseTimestamp) {
        const t = this.ctx.getWebSocketAutoResponseTimestamp(ws);
        if (t) last = Math.max(last, t.getTime ? t.getTime() : Number(t));
      }
      if (Date.now() - last > 89000) stale.add(ws);
    }
    for (const ws of stale) { try { ws.close(1000, "away"); } catch { /* gone */ } }
    if (stale.size) this.tell(before, this.presence(stale), stale);
    await this.arm();
  }
  // ---- methods for the Worker
  who() {
    const p = this.presence();
    return { seller: p.seller, peers: [...p.peers] };
  }
  line(msg) {
    // To the seller's sockets and that buyer's; a watcher never gets a line, and buyer A
    // never gets buyer B's. `mine` is worked out for each socket.
    for (const ws of this.sockets()) {
      const a = this.att(ws);
      if (a.side === "w") continue;
      if (a.side === "b" && a.peer !== msg.peer) continue;
      this.send(ws, { t: "line", chat: msg.chat, id: msg.id, text: msg.text, at: msg.at,
                      key: msg.key, mine: a.side === msg.side });
    }
  }
  gone(msg) {
    for (const ws of this.sockets()) {
      const a = this.att(ws);
      if (a.side === "w") continue;
      if (a.side === "b" && a.peer !== msg.peer) continue;
      this.send(ws, { t: "gone", chat: msg.chat });
    }
  }
  bye() {
    for (const ws of this.sockets()) { try { ws.close(1000, "gone"); } catch { /* gone */ } }
  }
}
