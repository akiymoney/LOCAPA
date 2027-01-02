// Node has no "cloudflare:workers". This gives the tests that import src/ directly the one class they need.
// The copies under wrangler dev use the real one. Test only; never shipped.
import { registerHooks } from "node:module";

const source = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (name, context, next) => name === "cloudflare:workers"
    ? { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true }
    : next(name, context),
});
