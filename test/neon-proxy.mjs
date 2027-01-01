// A stand-in for Neon's HTTP endpoint, backed by a real Postgres (PGlite, Postgres itself in WebAssembly).
// The Worker talks to it exactly as it talks to Neon: POST /sql with {query, params}, or {queries: [...]} for
// a transaction. Answers are raw text rows with field types, as Neon sends them. Test only; never shipped.
import { createServer } from "node:http";

const text = (v) => v === null || v === undefined ? null
  : typeof v === "boolean" ? (v ? "t" : "f")
  : v instanceof Date ? v.toISOString()
  : typeof v === "object" ? JSON.stringify(v)
  : String(v);

export async function startProxy(db) {
  let queue = Promise.resolve();
  const run = (work) => {
    const got = queue.then(work, work);
    queue = got.catch(() => {});
    return got;
  };
  const one = async ({ query, params }) => {
    const r = await db.query(query, params || []);
    return {
      rows: r.rows.map((row) => r.fields.map((f) => text(row[f.name]))),
      fields: r.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
      rowCount: r.rowCount ?? r.rows.length,
      command: r.command || "",
    };
  };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => run(async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
        let out;
        if (Array.isArray(body.queries)) {
          await db.exec("BEGIN");
          try {
            const results = [];
            for (const q of body.queries) results.push(await one(q));
            await db.exec("COMMIT");
            out = { results };
          } catch (e) {
            await db.exec("ROLLBACK").catch(() => {});
            throw e;
          }
        } else {
          out = await one(body);
        }
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" })
          .end(JSON.stringify({ message: e.message, code: e.code || "XX000", severity: "ERROR" }));
      }
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `postgres://test:test@localhost:${port}/locapa`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
