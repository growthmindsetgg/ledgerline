/**
 * Sign-in with a Stellar account: the server issues a one-time nonce, the
 * client signs a SEP-53 message containing it (any wallet that implements
 * SEP-53 signMessage, or a local key), the server verifies the ed25519
 * signature and issues a session token. No passwords are stored.
 *
 * RBAC: every workspace route goes through requireMember(roles), which loads
 * the caller's membership and refuses anything outside the listed roles.
 */
import { createHash, randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { DEFAULT_APP_URL } from "./alerts.ts";
import { sessionKey } from "./crypto.ts";
import { now, type DB } from "./db.ts";

export type Role = "owner" | "manager" | "employee" | "auditor";

export interface SessionUser {
  id: string;
  stellar_address: string;
  display_name: string;
}

export interface Membership {
  workspace_id: string;
  user_id: string;
  role: Role;
  status: "active" | "offboarding" | "offboarded";
  onchain_status: "pending" | "allowlisted" | "registered" | "removed";
  /** The name they joined under, which the owner saw when approving them. Null only on a row from before it was kept. */
  joined_name: string | null;
  /** A manager or an auditor the owner hasn't confirmed yet. They have none of the role's powers. */
  awaiting_owner?: number;
}

/** `confirmed`: the person's wallet signed this very request (confirm.ts). */
export type AppEnv = { Variables: { user: SessionUser; member: Membership; db: DB; confirmed?: boolean } };

const SESSION_DAYS = 7;
const CHALLENGE_MINUTES = 5;
const SEP53_PREFIX = "Stellar Signed Message:\n";

/**
 * The website people sign in on, as their wallet shows it. It comes from the server's settings and never from the
 * request: a fake site can pass our challenge on to someone, but it can't make the challenge name the fake site.
 */
export function siteName(env: Record<string, string | undefined> = process.env): string {
  const url = env.APP_URL?.trim() || (env.VERCEL ? DEFAULT_APP_URL : "http://localhost:5173");
  return url.replace(/^https?:\/\//i, "").split("/")[0]!;
}

export const signInMessage = (address: string, nonce: string) =>
  `Sign in to Ledgerline\nwebsite: ${siteName()}\nOnly sign this if your browser shows that website.\naccount: ${address}\nnonce: ${nonce}`;

/** SEP-53 payload: sha256(prefix || message). */
export const sep53Digest = (message: string) => createHash("sha256").update(SEP53_PREFIX + message, "utf8").digest();

/**
 * Addresses are public, so anyone can ask for challenges for someone else's or send a wrong signature. Neither may
 * touch the challenge that person is signing right now: challenges only end by being used or after 5 minutes.
 */
export function issueChallenge(db: DB, address: string): { nonce: string; message: string } {
  if (!StrKey.isValidEd25519PublicKey(address)) throw new HTTPException(400, { message: "invalid Stellar address" });
  const nonce = randomBytes(16).toString("hex");
  const expires = new Date(Date.now() + CHALLENGE_MINUTES * 60_000).toISOString();
  db.prepare("DELETE FROM sign_in_challenges WHERE expires_at < ?").run(now());
  db.prepare("INSERT INTO sign_in_challenges (nonce, address, expires_at) VALUES (?, ?, ?)").run(nonce, address, expires);
  return { nonce, message: signInMessage(address, nonce) };
}

export function verifyChallenge(
  db: DB,
  address: string,
  signatureB64: string,
  displayName?: string,
  /** The challenge that was signed. Pages loaded before it was sent leave it out: then the latest few are tried. */
  nonce?: string,
): { token: string; user: SessionUser } {
  const pending = (
    nonce
      ? db.prepare("SELECT nonce FROM sign_in_challenges WHERE address = ? AND expires_at >= ? AND nonce = ?").all(address, now(), nonce)
      : db.prepare("SELECT nonce FROM sign_in_challenges WHERE address = ? AND expires_at >= ? ORDER BY expires_at DESC LIMIT 20").all(address, now())
  ) as { nonce: string }[];
  if (!pending.length) throw new HTTPException(401, { message: "challenge expired; request a new one" });
  const sig = Buffer.from(signatureB64, "base64");
  const key = Keypair.fromPublicKey(address);
  // Anything but 64 bytes is no signature, and the SDK throws on it.
  const match = sig.length === 64 ? pending.find((p) => key.verify(sep53Digest(signInMessage(address, p.nonce)), sig)) : undefined;
  if (!match) throw new HTTPException(401, { message: "signature does not match this account" });
  const used = db.prepare("DELETE FROM sign_in_challenges WHERE nonce = ?").run(match.nonce); // one use only
  if (!used.changes) throw new HTTPException(401, { message: "challenge expired; request a new one" });

  let user = db.prepare("SELECT id, stellar_address, display_name FROM users WHERE stellar_address = ?").get(address) as
    | SessionUser
    | undefined;
  if (!user) {
    user = { id: `usr_${randomBytes(8).toString("hex")}`, stellar_address: address, display_name: displayName?.trim() || address.slice(0, 6) };
    db.prepare("INSERT INTO users (id, stellar_address, display_name, created_at) VALUES (?, ?, ?, ?)").run(
      user.id,
      address,
      user.display_name,
      now(),
    );
  } else if (displayName?.trim() && displayName.trim() !== user.display_name) {
    db.prepare("UPDATE users SET display_name = ? WHERE id = ?").run(displayName.trim(), user.id);
    user.display_name = displayName.trim();
  }
  // The token names its person, so a session row pointed at someone else signs nobody in.
  const token = `${user.id}.${randomBytes(32).toString("base64url")}`;
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
  // requireUser takes only sessions that end after now, so nobody can use these any more.
  db.prepare("DELETE FROM user_sessions WHERE expires_at <= ?").run(now());
  db.prepare("INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(sessionKey(token), user.id, expires);
  return { token, user };
}

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = c.req.header("authorization")?.replace(/^Bearer /, "");
  if (!token) throw new HTTPException(401, { message: "sign in first" });
  const db = c.get("db");
  const user = db
    .prepare(
      "SELECT u.id, u.stellar_address, u.display_name FROM user_sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
    )
    .get(sessionKey(token), now()) as SessionUser | undefined;
  if (!user || !token.startsWith(`${user.id}.`)) throw new HTTPException(401, { message: "session expired; sign in again" });
  c.set("user", user);
  await next();
};

/** All an auditor may open before the owner confirms them: the page that says they are waiting. */
const WAITING_ROOM = /^\/api\/workspaces\/[^/]+(\/pulse|\/notifications(\/read)?)?$/;

/**
 * Load the caller's active membership of :ws and require one of `roles`.
 *
 * An invite link gets whoever opens it first into the company, so a manager's or an auditor's role alone gives nothing:
 * the owner confirms the person first (POST /members/:userId/approve). Until then a manager is treated as an employee,
 * who can set up their wallet, and an auditor sees nothing.
 */
export function requireMember(...roles: Role[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const ws = c.req.param("ws");
    if (!ws) throw new HTTPException(400, { message: "missing workspace" });
    const m = c
      .get("db")
      .prepare("SELECT * FROM memberships WHERE workspace_id = ? AND user_id = ? AND status IN ('active','offboarding')")
      .get(ws, c.get("user").id) as Membership | undefined;
    if (!m) throw new HTTPException(403, { message: "not a member of this workspace" });
    // An offboarding member keeps read access so they can see and cash out their balance (withdrawals go
    // straight to the chain from their browser). Everything else is closed to them.
    if (m.status === "offboarding" && c.req.method !== "GET") {
      throw new HTTPException(403, { message: "you have been offboarded from this workspace; you can still cash out your balance" });
    }
    // Whatever their role was, an offboarding member reads only what an employee may (their own pay and claims).
    const waits = !!m.awaiting_owner && m.role !== "owner";
    if (waits && m.role === "auditor" && !WAITING_ROOM.test(c.req.path)) throw new HTTPException(403, { message: "The owner has to confirm you as auditor first." });
    const role: Role = m.status === "offboarding" || (waits && m.role === "manager") ? "employee" : m.role;
    if (waits && roles.length && !roles.includes(role)) throw new HTTPException(403, { message: "The owner has to confirm you as manager first." });
    if (roles.length && !roles.includes(role)) {
      throw new HTTPException(403, { message: `requires role: ${roles.join(" or ")} (you are ${role})` });
    }
    c.set("member", { ...m, role });
    await next();
  };
}

/**
 * The caller's name as this company knows them: the one they joined under, which the owner saw when approving them.
 * People can sign in again under any name, such as the owner's or an automatic helper's, so what the log, an alert or
 * a notice says about them must not use the display name. For routes behind requireMember.
 */
export const memberName = (c: Context<AppEnv>) => c.get("member")?.joined_name ?? c.get("user").display_name;

/** Who did it, for the log. A person's entry always ends with their own address; an automatic helper's has none. */
export const actorOf = (c: Context<AppEnv>) => `${memberName(c)} <${c.get("user").stellar_address}>`;
