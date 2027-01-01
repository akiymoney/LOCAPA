// The one email LOCAPA writes for now, through Cloudflare: a sign-in link the seller just asked for.
//
// Two settings turn it on, only ever in the Worker's secrets: EMAIL_KEY (a key that can only send) and
// EMAIL_ACCOUNT. Without them nothing is sent and nothing breaks. An email that fails never stops what it
// was about; the log says that one failed, never to whom. The address comes from the request: the link
// leads back to the page that was asked from, and the letter is from hello@ at that same name (no www).

const API = "https://api.cloudflare.com/client/v4/accounts/%s/email/sending/send";

export function on(env, host) {
  return Boolean(env.EMAIL_KEY && env.EMAIL_ACCOUNT && host);
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#x27;");

export function letter(head, lines, button) {
  // The same words twice: plain, and dressed. Everything a stranger typed is only ever text.
  const plain = [head, ...lines, ...(button ? [`${button[0]}: ${button[1]}`] : []), "LOCAPA"].join("\n\n");
  const p = lines.map((x) => `<p style="margin:13px 0 0;font-size:17px;line-height:1.6;color:#8db5ab">${esc(x)}</p>`).join("");
  const b = button
    ? `<a href="${esc(button[1])}" style="display:inline-block;margin-top:34px;padding:13px 34px;border-radius:34px;background:#6ef4d3;color:#04130e;font-size:17px;font-weight:700;text-decoration:none">${esc(button[0])}</a>`
    : "";
  return [plain, '<!doctype html><html lang="en"><body style="margin:0;background:#07100f"><div style="max-width:610px;margin:auto;padding:34px 21px;background:#07100f;color:#eafaf6;font-family:Manrope,-apple-system,Segoe UI,Roboto,sans-serif">'
    + `<div style="color:#6ef4d3;font-weight:600">LOCAPA</div><h1 style="margin:34px 0 0;font-size:34px;line-height:1.1;color:#eafaf6">${esc(head)}</h1>${p}${b}</div></body></html>`];
}

async function post(env, host, to, subject, plain, dressed) {
  const body = JSON.stringify({
    to,
    from: { address: "hello@" + host, name: "LOCAPA" },
    reply_to: "info@" + host,
    subject,
    text: plain,
    html: dressed,
  });
  try {
    const r = await fetch(API.replace("%s", String(env.EMAIL_ACCOUNT).trim()), {
      method: "POST",
      headers: { Authorization: "Bearer " + String(env.EMAIL_KEY).trim(), "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(21000),
    });
    if (!r.ok) console.log("[mail] not sent: %s", r.status);
  } catch (e) {
    console.log("[mail] not sent: %s", e && e.name ? e.name : "Error");
  }
}

export function send(ctx, to, subject, head, lines, button) {
  // Off it goes in waitUntil, and nobody waits for it: the answer takes the same time known or not.
  if (on(ctx.env, ctx.rp)) {
    const [plain, dressed] = letter(head, lines, button);
    ctx.waitUntil(post(ctx.env, ctx.rp, to, subject.split(/\s+/).filter(Boolean).join(" ").slice(0, 144), plain, dressed));
  }
}

export function link(ctx, to, token, minutes) {
  send(ctx, to, "Your link to LOCAPA", "Here is your way in.",
    [`This link works once, for ${minutes} minutes. If you did not ask for it, do nothing: nobody gets in without it.`],
    ["Open my page", ctx.origin + "/sell#in=" + token]);
}
