/**
 * Public testnet utilities: the deployment the browser should talk to, the
 * tUSDC faucet, and auditor-key registration (the registry manager key lives
 * on the server). None of these move a user's confidential funds.
 */
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { randomInt } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { faucetPay, parseAmount, registerAuditorKey, TESTNET } from "@ledgerline/core";
import { chainContext, withLock } from "../chain.ts";

const FAUCET_MAX = parseAmount("10000");
const FAUCET_COOLDOWN_MS = 10_000;
const lastFaucet = new Map<string, number>();

export const chainRoutes = new Hono();

chainRoutes.get("/config", async (c) => {
  const ctx = await chainContext();
  return c.json({ network: TESTNET.name, rpcUrl: TESTNET.rpcUrl, deployments: ctx.d, deploymentSource: ctx.source });
});

chainRoutes.post("/faucet", async (c) => {
  const body = z
    .object({ address: z.string().refine((a) => StrKey.isValidEd25519PublicKey(a), "invalid address"), amount: z.string() })
    .parse(await c.req.json());
  const amount = parseAmount(body.amount);
  if (amount <= 0n || amount > FAUCET_MAX) throw new HTTPException(400, { message: "faucet amount must be 0–10,000 tUSDC" });
  const last = lastFaucet.get(body.address) ?? 0;
  if (Date.now() - last < FAUCET_COOLDOWN_MS) throw new HTTPException(429, { message: "faucet cooldown, try again in a few seconds" });
  lastFaucet.set(body.address, Date.now());
  const ctx = await chainContext();
  try {
    const tx = await withLock(ctx.faucet.publicKey, () => faucetPay(ctx.d, ctx.faucet, body.address, amount));
    return c.json({ tx });
  } catch (e) {
    lastFaucet.delete(body.address);
    const msg = String((e as Error).message);
    if (/op_no_trust|NoTrust/i.test(msg)) throw new HTTPException(400, { message: "add a tUSDC trustline first" });
    throw e;
  }
});

chainRoutes.post("/auditor-keys", async (c) => {
  const { publicKeyHex } = z.object({ publicKeyHex: z.string().regex(/^[0-9a-f]{128}$/i) }).parse(await c.req.json());
  const ctx = await chainContext();
  const auditorId = randomInt(1_000_000, 2 ** 31 - 1);
  const tx = await withLock(ctx.registryManager.publicKey, () =>
    registerAuditorKey(ctx.d, ctx.registryManager, auditorId, Buffer.from(publicKeyHex, "hex")),
  );
  return c.json({ auditorId, tx });
});
