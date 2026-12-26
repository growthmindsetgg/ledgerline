/**
 * Actions that need the person's own signature, not only their session.
 *
 * A session token is a copy-able string: whoever steals the owner's could otherwise approve their own wallet, set their
 * own pay and be paid from the money set aside. So these routes answer 428 with a message that says in words what is
 * about to happen. The browser has the wallet sign it (SEP-53, as at sign-in) and sends the same request again. The
 * signature counts once, within 5 minutes, for this person and for exactly this request: changing one character of it
 * makes another message.
 */
import { createHash, randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { sep53Digest, siteName, type AppEnv } from "./auth.ts";
import { CO_SIGN_SECONDS } from "@ledgerline/core";
import { coSignersOf } from "./co-sign.ts";
import { now } from "./db.ts";
import { LIMITS, limitKey, takeSlot } from "./ratelimit.ts";

const MINUTES = 5;
export const NONCE_HEADER = "x-confirm-nonce";
export const SIGNATURE_HEADER = "x-confirm-signature";
/** The second person's signature on the same message, where the owner doesn't sign alone (co-sign.ts). */
export const COSIGNATURE_HEADER = "x-confirm-cosignature";

/** One line, with nothing that could look like another line of the message. */
export const oneLine = (s: unknown, max = 80) =>
  String(s ?? "")
    .replace(/[\s\p{C}]+/gu, " ")
    .trim()
    .slice(0, max);

const messageOf = (what: string, company: string, account: string, request: string, nonce: string) =>
  `Confirm in Ledgerline\nwebsite: ${siteName()}\nOnly sign this if your browser shows that website and you asked for this.\ncompany: ${company}\naction: ${what}\naccount: ${account}\nrequest: ${request}\nnonce: ${nonce}`;

/**
 * Ask for a signature before the route runs. `describe` says what the request does, or null when this one needs none.
 * It sees the body before the route has checked it, so everything it puts in the text goes through `oneLine`.
 * Goes after requireMember.
 */
export function signed(describe: (c: Context<AppEnv>, body: Record<string, unknown>) => string | null): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const text = await c.req.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      // The route refuses it, or needs none.
    }
    const what = describe(c, body && typeof body === "object" ? (body as Record<string, unknown>) : {});
    if (what === null) return next();
    const db = c.get("db");
    const user = c.get("user");
    const url = new URL(c.req.url);
    const request = createHash("sha256").update(`${c.req.method}\n${url.pathname}${url.search}\n${text}`).digest("hex").slice(0, 32);
    const { name } = db.prepare("SELECT name FROM workspaces WHERE id = ?").get(c.req.param("ws")!) as { name: string };
    const message = (nonce: string) => messageOf(what, oneLine(name, 60), user.stellar_address, request, nonce);

    const cosigners = c.get("member")?.role === "owner" ? coSignersOf(db, c.req.param("ws")!) : [];
    const [nonce, signature] = [c.req.header(NONCE_HEADER), c.req.header(SIGNATURE_HEADER)];
    if (!nonce || !signature) {
      const slot = takeSlot(db, LIMITS.confirm, limitKey("user", user.id));
      if (!slot.ok) throw new HTTPException(429, { message: "Too many confirmations asked for. Wait a few minutes and try again." });
      const fresh = randomBytes(16).toString("hex");
      db.prepare("DELETE FROM action_challenges WHERE expires_at < ?").run(now());
      db.prepare("INSERT INTO action_challenges (nonce, user_id, expires_at) VALUES (?, ?, ?)").run(fresh, user.id, new Date(Date.now() + (cosigners.length ? CO_SIGN_SECONDS * 1000 : MINUTES * 60_000)).toISOString());
      return c.json({ error: "Confirm this with your wallet. If nothing asks you to, reload the page and try again.", confirm: { nonce: fresh, message: message(fresh), ...(cosigners.length ? { cosign: true } : {}) } }, 428);
    }
    const sig = Buffer.from(signature.slice(0, 100), "base64");
    if (sig.length !== 64 || !Keypair.fromPublicKey(user.stellar_address).verify(sep53Digest(message(nonce)), sig)) {
      throw new HTTPException(403, { message: "That signature isn't for this action. Try again." });
    }
    if (cosigners.length) {
      const second = Buffer.from((c.req.header(COSIGNATURE_HEADER) ?? "").slice(0, 100), "base64");
      if (second.length !== 64 || !cosigners.some((a) => Keypair.fromPublicKey(a).verify(sep53Digest(message(nonce)), second))) {
        throw new HTTPException(403, { message: "This company needs a second person's signature for that. Reload the page and try again." });
      }
    }
    // Used up in one statement: of two requests with the same signature, one gets through.
    const used = db.prepare("DELETE FROM action_challenges WHERE nonce = ? AND user_id = ? AND expires_at >= ?").run(nonce, user.id, now());
    if (!used.changes) throw new HTTPException(403, { message: "That confirmation has run out or was already used. Try again." });
    c.set("confirmed", true);
    await next();
  };
}

/** "Ana Ruiz", as the company knows them. For the text of a confirmation. */
export function personIn(c: Context<AppEnv>, userId: unknown): { name: string; address: string; role: string } | null {
  if (typeof userId !== "string") return null;
  const r = c
    .get("db")
    .prepare("SELECT COALESCE(m.joined_name, u.display_name) AS name, u.stellar_address AS address, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.user_id = ?")
    .get(c.req.param("ws")!, userId) as { name: string; address: string; role: string } | undefined;
  return r ? { ...r, name: oneLine(r.name, 60) } : null;
}
