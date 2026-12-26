/**
 * Two-person signing: the owner asks, a co-signer signs or says no, the owner's browser sends it off.
 *
 * Nothing here can move money. The server passes a transaction the owner has already signed to the co-signers and passes
 * a signature back; Stellar checks both. For actions that happen only in this app, confirm.ts checks both.
 */
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { Keypair, type Transaction } from "@stellar/stellar-sdk";
import { z } from "zod";
import { CO_SIGN_SECONDS, ownersConfirmation, ownersTransaction, readSigning } from "@ledgerline/core";
import { appendAudit } from "../audit.ts";
import { actorOf, requireMember, requireUser, sep53Digest, type AppEnv } from "../auth.ts";
import { chosen, coSignersOf, companiesOf, eligible } from "../co-sign.ts";
import { oneLine } from "../confirm.ts";
import { decText, encText } from "../crypto.ts";
import { now, tx } from "../db.ts";
import { LIMITS, rateLimit } from "../ratelimit.ts";
import { body, errMsg, membersWithRole, newId, notify } from "../util.ts";
import { getWorkspace, ownerAddress } from "../workspace-service.ts";

export const coSignRoutes = new Hono<AppEnv>();

/** The network's word on an account. Tests put their own network here. */
export const network = { signing: (address: string) => readSigning(address) };

type Row = { id: string; kind: "transaction" | "message"; payload_enc: string; status: string; signer_address: string | null; signature: string | null; created_at: string; expires_at: string };
const belongs = (id: string) => `co_sign_requests|${id}`;

/** The base64 signature, if `address` made it over `digest`. */
function signatureOf(address: string, digest: Buffer, signature: string): boolean {
  const raw = Buffer.from(signature, "base64");
  return raw.length === 64 && Keypair.fromPublicKey(address).verify(digest, raw);
}

function signsHere(c: Context<AppEnv>): boolean {
  return coSignersOf(c.get("db"), c.req.param("ws")!).includes(c.get("user").stellar_address);
}

/** Who signs with the owner, and who could. */
coSignRoutes.get("/workspaces/:ws/co-sign", requireUser, requireMember("owner"), (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const others = companiesOf(db, ws.owner_user_id).filter((w) => w.id !== ws.id);
  // One account signs for all of this owner's companies, so a co-signer has to belong to all of them.
  const everywhere = others.map((w) => new Set(eligible(db, w.id).map((p) => p.address)));
  return c.json({ signers: coSignersOf(db, ws.id), people: eligible(db, ws.id).filter((p) => everywhere.every((s) => s.has(p.address))), otherCompanies: others.map((w) => w.name) });
});

/** Look at the account on Stellar and note what it says. Needs no confirmation: it can only repeat what the account's own signatures did. */
coSignRoutes.post("/workspaces/:ws/co-sign/refresh", requireUser, requireMember("owner"), rateLimit(LIMITS.cosign, "user"), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const rules = await network.signing(ownerAddress(db, ws)).catch(() => null);
  if (!rules) throw new HTTPException(503, { message: "Stellar didn't answer. Try again in a moment." });
  const next = chosen(db, ws.owner_user_id, rules);
  if (typeof next === "string") throw new HTTPException(409, { message: next });
  for (const w of companiesOf(db, ws.owner_user_id)) noteCoSigners(c, w.id, next);
  return c.json({ signers: next });
});

function noteCoSigners(c: Context<AppEnv>, wsId: string, next: string[]): void {
  const db = c.get("db");
  tx(db, () => {
    const was = coSignersOf(db, wsId);
    if (was.length === next.length && next.every((a) => was.includes(a))) return;
    db.prepare("UPDATE workspaces SET cosigners = ?, ownership_alert = NULL WHERE id = ?").run(next.length ? JSON.stringify(next) : null, wsId);
    const names = eligible(db, wsId).filter((p) => next.includes(p.address));
    appendAudit(db, wsId, actorOf(c), next.length ? "co-sign.on" : "co-sign.off", wsId, { signers: next });
    notify(db, wsId, membersWithRole(db, wsId, "owner"), "security", next.length ? `Two-person signing is on: ${names.map((p) => p.name).join(" or ")} signs with you` : "Two-person signing is off: your wallet signs alone", "/company");
    const added = names.filter((p) => !was.includes(p.address)).map((p) => p.userId);
    if (added.length) notify(db, wsId, added, "security", "The owner chose you to sign with them. Keep your wallet safe: without your signature the company can't act", "/co-sign");
  });
}

/** The owner has signed and asks for the second signature. */
coSignRoutes.post("/workspaces/:ws/co-sign/requests", requireUser, requireMember("owner"), rateLimit(LIMITS.cosign, "user"), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const { kind, payload, signature } = await body(c, z.object({ kind: z.enum(["transaction", "message"]), payload: z.string().min(1).max(200_000), signature: z.string().max(100).optional() }));
  const owner = ownerAddress(db, ws);
  const signers = coSignersOf(db, ws.id);
  if (!signers.length) throw new HTTPException(409, { message: "Two-person signing isn't on for this company." });
  let until = Date.now() + CO_SIGN_SECONDS * 1000;
  if (kind === "transaction") {
    let t: Transaction;
    try {
      t = ownersTransaction(payload, owner);
    } catch (e) {
      throw new HTTPException(400, { message: errMsg(e) });
    }
    const ends = Number(t.timeBounds?.maxTime ?? 0) * 1000;
    if (!ends || ends <= Date.now()) throw new HTTPException(400, { message: "That transaction has run out. Start again." });
    until = Math.min(until, ends);
  } else if (!ownersConfirmation(payload, owner) || !signature || !signatureOf(owner, sep53Digest(payload), signature)) {
    throw new HTTPException(400, { message: "That isn't a confirmation the owner signed." });
  }
  const id = newId("cos");
  const people = eligible(db, ws.id).filter((p) => signers.includes(p.address));
  tx(db, () => {
    // They hold what the company is doing, and are of no use once they have run out.
    db.prepare("DELETE FROM co_sign_requests WHERE expires_at < ?").run(new Date(Date.now() - 24 * 60 * 60_000).toISOString());
    db.prepare("INSERT INTO co_sign_requests (id, workspace_id, kind, payload_enc, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'open', ?, ?)").run(id, ws.id, kind, encText(payload, belongs(id)), now(), new Date(until).toISOString());
    notify(db, ws.id, people.map((p) => p.userId), "security", `${oneLine(c.get("user").display_name, 60)} needs your signature within ${Math.max(1, Math.round((until - Date.now()) / 60_000))} minutes`, "/co-sign");
  });
  return c.json({ id, expiresAt: new Date(until).toISOString(), people: people.map((p) => p.name) }, 201);
});

const find = (c: Context<AppEnv>) => {
  const r = c.get("db").prepare("SELECT * FROM co_sign_requests WHERE id = ? AND workspace_id = ?").get(c.req.param("id")!, c.req.param("ws")!) as unknown as Row | undefined;
  if (!r) throw new HTTPException(404, { message: "That request is gone." });
  return { ...r, status: r.status === "open" && r.expires_at < now() ? "expired" : r.status };
};

/** What waits for this co-signer. */
coSignRoutes.get("/workspaces/:ws/co-sign/requests", requireUser, requireMember(), (c) => {
  if (!signsHere(c)) return c.json({ requests: [], owner: null });
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const rows = db.prepare("SELECT * FROM co_sign_requests WHERE workspace_id = ? AND status = 'open' AND expires_at >= ? ORDER BY created_at").all(ws.id, now()) as unknown as Row[];
  // The names the transaction's addresses stand for. Only people here, so a stranger's address stays an address.
  const names = db
    .prepare("SELECT u.stellar_address AS address, COALESCE(m.joined_name, u.display_name) AS name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.status = 'active' AND m.awaiting_owner = 0")
    .all(ws.id) as unknown as { address: string; name: string }[];
  return c.json({
    owner: ownerAddress(db, ws),
    names: Object.fromEntries(names.map((n) => [n.address, n.name])),
    requests: rows.map((r) => ({ id: r.id, kind: r.kind, payload: decText(r.payload_enc, belongs(r.id)), createdAt: r.created_at, expiresAt: r.expires_at })),
  });
});

/** How a request stands, for the owner's waiting browser. */
coSignRoutes.get("/workspaces/:ws/co-sign/requests/:id", requireUser, requireMember("owner"), (c) => {
  const r = find(c);
  return c.json({ status: r.status, address: r.signer_address, signature: r.signature });
});

coSignRoutes.post("/workspaces/:ws/co-sign/requests/:id/sign", requireUser, requireMember(), async (c) => {
  const db = c.get("db");
  if (!signsHere(c)) throw new HTTPException(403, { message: "You don't sign with this company's owner." });
  const { signature } = await body(c, z.object({ signature: z.string().max(100) }));
  const r = find(c);
  if (r.status !== "open") throw new HTTPException(409, { message: "This request is no longer waiting for a signature." });
  const ws = getWorkspace(db, c.req.param("ws"));
  const payload = decText(r.payload_enc, belongs(r.id));
  const digest = r.kind === "transaction" ? ownersTransaction(payload, ownerAddress(db, ws)).hash() : sep53Digest(payload);
  const { stellar_address: address } = c.get("user");
  if (!signatureOf(address, digest, signature)) throw new HTTPException(403, { message: "That signature isn't for this request. Try again." });
  tx(db, () => {
    const done = db.prepare("UPDATE co_sign_requests SET status = 'signed', signer_address = ?, signature = ? WHERE id = ? AND status = 'open' AND expires_at >= ?").run(address, signature, r.id, now());
    if (!done.changes) throw new HTTPException(409, { message: "This request is no longer waiting for a signature." });
    appendAudit(db, ws.id, actorOf(c), "co-sign.signed", r.id, r.kind === "transaction" ? { transaction: digest.toString("hex") } : { action: /^action: (.*)$/m.exec(payload)?.[1] ?? "" });
  });
  return c.json({ status: "signed" });
});

/** The co-signer says no, or the owner stops waiting. */
coSignRoutes.post("/workspaces/:ws/co-sign/requests/:id/stop", requireUser, requireMember(), (c) => {
  const db = c.get("db");
  const owner = c.get("member").role === "owner";
  if (!owner && !signsHere(c)) throw new HTTPException(403, { message: "You don't sign with this company's owner." });
  const r = find(c);
  tx(db, () => {
    const done = db.prepare("UPDATE co_sign_requests SET status = ? WHERE id = ? AND status = 'open'").run(owner ? "cancelled" : "declined", r.id);
    if (done.changes && !owner) appendAudit(db, c.req.param("ws"), actorOf(c), "co-sign.declined", r.id, {});
  });
  return c.json({ status: owner ? "cancelled" : "declined" });
});
