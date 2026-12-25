/**
 * "Set up a test company for me": the real onboarding flows, run back to back in this browser with
 * demo people (testnet keys kept here, like the demo accounts on /demo). It calls the same API
 * endpoints and SDK functions as the manual screens (Create a company, Set up your wallet, Team,
 * Treasury, Payroll), so what it leaves behind is an ordinary company the visitor can keep using.
 *
 * It never touches the session context while it runs (the /demo screen only exists while nobody is
 * signed in): each demo person signs in with their own token here, and the caller switches to the
 * owner at the end. Progress is kept in localStorage so a retry, or a reload, resumes where it stopped.
 */
import {
  ConfidentialWallet,
  LocalStorageStore,
  TESTNET,
  createWorkspaceToken,
  friendbotFund,
  generateAuditorKey,
  parseAmount,
  type Deployments,
} from "@ledgerline/core";
import { ApiError, eventArchive } from "./api";
import { createIdentity, identitySigner, listIdentities, loadToken, saveAuditorSecret, saveToken, signMessage, type DemoIdentity } from "./identity";
import { browserProvers } from "./prover";
import type { WorkspaceInfo } from "./session";
import { companySponsor } from "./sponsor";
import { confirmation } from "./confirm";
import { payslipFor, readAnswer, type PayRun } from "./starting";

export const QUICK_STEPS = [
  {
    id: "people",
    label: "Create three demo people",
    what: "Olivia is the owner, Ana the employee and Avery the auditor.",
  },
  {
    id: "company",
    label: "Create the test company",
    what: "Sets up the company and its own private test dollars.",
  },
  {
    id: "owner-wallet",
    label: "Set up Olivia's private account",
    what: "From here on, her balance is hidden from everyone but her and the auditor.",
  },
  {
    id: "treasury",
    label: "Add 1,000 test dollars to the treasury",
    what: "Money going in is public. What the company pays out is private.",
  },
  {
    id: "invite",
    label: "Invite Ana and approve her wallet",
    what: "Olivia approves Ana's exact wallet, so nobody else can be paid in her name.",
  },
  {
    id: "ana-wallet",
    label: "Set up Ana's private account",
    what: "The same private setup, for Ana.",
  },
  {
    id: "pay",
    label: "Pay Ana privately",
    what: "250 test dollars. Anyone can see that Ana was paid, but not how much.",
  },
  {
    id: "allowance",
    label: "Let approved expenses pay themselves",
    what: "Olivia sets aside 100 test dollars, so approved claims are paid without her.",
  },
  {
    id: "auditor",
    label: "Add Avery as the auditor",
    what: "Avery gets the key that can read every amount.",
  },
] as const;

export type QuickStepId = (typeof QUICK_STEPS)[number]["id"];
export type QuickEvent =
  | { kind: "start"; step: QuickStepId }
  | { kind: "tx"; step: QuickStepId; label: string; tx: string }
  | { kind: "done"; step: QuickStepId; detail?: string };

export class QuickDemoError extends Error {
  constructor(
    readonly step: QuickStepId,
    readonly reason: unknown,
  ) {
    super(reason instanceof Error ? reason.message : String(reason));
  }
}

/** Everything a finished step produced, so a retry picks up where it stopped. */
export interface QuickState {
  v: 1;
  ownerPk?: string;
  employeePk?: string;
  auditorPk?: string;
  users?: { owner: string; employee: string; auditor: string };
  funded?: boolean;
  draft?: { draftId: string; agent: string };
  auditorKey?: { publicHex: string; secretHex: string };
  reg?: { auditorId: number; tx: string };
  created?: { token: string; policy: string; fromLedger: number };
  companyName?: string;
  wsId?: string;
  doneSteps: QuickStepId[];
  faucetTx?: string;
  invite?: string;
  accepted?: boolean;
  approved?: boolean;
  onPayroll?: boolean;
  /** Ana's payslip. Saved by an earlier version of this page, it has no amount. */
  run?: { runId: string; itemId: string; amount?: string };
  payTx?: string;
  auditorInvite?: string;
  finishedAt?: number;
}

const KEY = "ledgerline:quickdemo";
export function loadQuickState(): QuickState | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "null") as QuickState | null;
    return s?.v === 1 ? s : null;
  } catch {
    return null;
  }
}
const saveState = (s: QuickState) => localStorage.setItem(KEY, JSON.stringify(s));
export const clearQuickState = () => localStorage.removeItem(KEY);

const SALARY = "250";
const TREASURY = "1000";
const EXPENSE_ALLOWANCE = "100";
const LEDGERS_PER_DAY = 17_280; // ~5 s per ledger

/** The API as one demo person, with their own token (never the app's session). Re-signs in once on 401. */
async function as<T>(id: DemoIdentity, path: string, body?: unknown, method?: string): Promise<T> {
  const send = (token: string, confirmed: Record<string, string> = {}) =>
    fetch(path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), authorization: `Bearer ${token}`, ...confirmed },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  let token = loadToken(id.publicKey) ?? (await signIn(id));
  let res = await send(token);
  if (res.status === 401) res = await send((token = await signIn(id)));
  if (res.status === 428) {
    const confirmed = await confirmation(res.status, await res.clone().json(), (message) => signMessage(id, message));
    if (confirmed) res = await send(token, confirmed);
  }
  return readAnswer<T>(res, await res.text());
}

async function signIn(id: DemoIdentity): Promise<string> {
  const post = async <T,>(path: string, body: unknown): Promise<T> => {
    const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return readAnswer<T>(res, await res.text());
  };
  const ch = await post<{ message: string; nonce: string }>("/api/auth/challenge", { address: id.publicKey });
  const r = await post<{ token: string }>("/api/auth/verify", { address: id.publicKey, signature: await signMessage(id, ch.message), displayName: id.name, nonce: ch.nonce });
  saveToken(id.publicKey, r.token);
  return r.token;
}

const demoId = (pk: string | undefined): DemoIdentity => {
  const id = listIdentities().find((i) => i.publicKey === pk);
  if (!id || id.kind !== "demo") throw new Error("A demo person this setup made is no longer in this browser. Choose Start over.");
  return id;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** The person's confidential wallet, built exactly as session.tsx builds it, so the app later reads the same local state. */
function walletOf(id: DemoIdentity, ws: WorkspaceInfo, covered = false): ConfidentialWallet {
  return new ConfidentialWallet({
    workspace: ws.contracts,
    deployments: ws.deployments,
    provers: browserProvers,
    fromLedger: ws.fromLedger,
    archive: eventArchive,
    store: new LocalStorageStore(`ledgerline:state:${ws.contracts.token}:`),
    secret: id.secret,
    sponsor: covered ? companySponsor(ws.id, (path, body) => as(id, path, body)) : undefined,
  });
}

/** Run (or resume) the whole setup. Resolves with the owner's public key and the company id. */
export async function runQuickDemo(emit: (e: QuickEvent) => void): Promise<{ ownerPk: string; wsId: string }> {
  const st: QuickState = loadQuickState() ?? { v: 1, doneSteps: [] };
  const save = () => saveState(st);
  save();

  const step = async (id: QuickStepId, fn: (tx: (label: string, hash: string | null | undefined) => void) => Promise<string | void>) => {
    if (st.doneSteps.includes(id)) {
      emit({ kind: "done", step: id });
      return;
    }
    emit({ kind: "start", step: id });
    try {
      const detail = await fn((label, hash) => {
        if (hash) emit({ kind: "tx", step: id, label, tx: hash });
      });
      st.doneSteps.push(id);
      save();
      emit({ kind: "done", step: id, detail: detail || undefined });
    } catch (e) {
      save();
      throw new QuickDemoError(id, e);
    }
  };

  if (!globalThis.crossOriginIsolated)
    throw new QuickDemoError("people", new Error("This tab can't make proofs because it isn't cross-origin isolated. Reload the page; if that doesn't help, use a recent Chrome, Edge, Firefox or Safari."));

  // 1. People: three demo identities in this browser, signed in. Only the owner needs XLM: the company pays Ana's fees.
  await step("people", async () => {
    st.ownerPk ??= createIdentity("Olivia (demo owner)").publicKey;
    st.employeePk ??= createIdentity("Ana (demo employee)").publicKey;
    st.auditorPk ??= createIdentity("Avery (demo auditor)").publicKey;
    save();
    if (!st.users) {
      const me = async (pk: string) => (await as<{ user: { id: string } }>(demoId(pk), "/api/me")).user.id;
      st.users = { owner: await me(st.ownerPk), employee: await me(st.employeePk), auditor: await me(st.auditorPk) };
      save();
    }
    if (!st.funded) {
      await friendbotFund(st.ownerPk, TESTNET);
      st.funded = true;
    }
  });
  const owner = demoId(st.ownerPk);
  const ana = demoId(st.employeePk);
  const avery = demoId(st.auditorPk);

  // 2. Company: as on Create a company (pages/onboarding.tsx CreateWorkspace).
  await step("company", async (tx) => {
    const { deployments } = await as<{ deployments: Deployments }>(owner, "/api/chain/config");
    const draft = (st.draft ??= await as<{ draftId: string; agent: string }>(owner, "/api/workspaces/draft", undefined, "POST"));
    save();
    if (!st.auditorKey) {
      const k = generateAuditorKey();
      st.auditorKey = { publicHex: toHex(k.publicKey), secretHex: k.secret.toString(16) };
      save();
    }
    if (!st.reg) {
      st.reg = await as<{ auditorId: number; tx: string }>(owner, "/api/chain/auditor-keys", { publicKeyHex: st.auditorKey.publicHex });
      save();
    }
    tx("Auditor key", st.reg.tx);
    if (!st.created) {
      const c = await createWorkspaceToken(deployments, identitySigner(owner), st.reg.auditorId, TESTNET, draft.agent);
      st.created = { token: c.token, policy: c.policy, fromLedger: c.fromLedger };
      save();
    }
    st.companyName ??= `Test company · ${owner.publicKey.slice(-4)}`;
    if (!st.wsId) {
      const ws = await as<{ id: string }>(owner, "/api/workspaces", {
        draftId: draft.draftId,
        name: st.companyName,
        token: st.created.token,
        policy: st.created.policy,
        auditorId: st.reg.auditorId,
        fromLedger: st.created.fromLedger,
      });
      st.wsId = ws.id;
      save();
    }
    saveAuditorSecret(owner.publicKey, st.wsId, st.auditorKey.secretHex);
    return `${st.companyName}, token ${st.created.token.slice(0, 4)}…${st.created.token.slice(-4)}`;
  });
  const wsId = st.wsId!;
  const ws = await as<WorkspaceInfo>(owner, `/api/workspaces/${wsId}`);
  const ownerWallet = walletOf(owner, ws);
  const anaWallet = walletOf(ana, ws, true);

  /** As on Set up your wallet (WalletSetup): trustline, allowlist (the server's agent), registration proof here, confirm. */
  const setUp = async (who: DemoIdentity, w: ConfidentialWallet, tx: (label: string, hash: string | null | undefined) => void) => {
    tx("Trustline", await w.ensureTrustline());
    tx("Allowlist", (await as<{ tx: string | null }>(who, `/api/workspaces/${wsId}/members/me/allowlist`, undefined, "POST")).tx);
    const reg = await w.register();
    tx("Registration", reg);
    await as(who, `/api/workspaces/${wsId}/members/me/registered`, { tx: reg });
  };

  // 3. The owner's wallet.
  await step("owner-wallet", (tx) => setUp(owner, ownerWallet, tx));

  // 4. Treasury: as on Treasury, Add funds (faucet, then into the private balance).
  await step("treasury", async (tx) => {
    const need = parseAmount(TREASURY);
    const b = await ownerWallet.balances();
    if (b.spendable + b.receiving >= parseAmount(SALARY)) return "already funded";
    if (!st.faucetTx && (b.publicBalance ?? 0n) < need) {
      st.faucetTx = (await as<{ tx: string }>(owner, "/api/chain/faucet", { address: owner.publicKey, amount: TREASURY })).tx;
      save();
    }
    tx("Faucet", st.faucetTx);
    // Horizon trails the ledger by a few seconds, and deposit() reads the public balance from it.
    let pub = 0n;
    for (let i = 0; i < 15; i++) {
      pub = (await ownerWallet.publicBalance()) ?? 0n;
      if (pub >= need) break;
      await sleep(2000);
    }
    if (pub <= 0n) throw new Error("The test dollars haven't shown up in Olivia's public balance yet. Wait a few seconds and choose Retry.");
    const r = await ownerWallet.deposit(pub < need ? pub : need);
    tx("Deposit", r.depositTx);
    tx("Merge", r.mergeTx);
  });

  // 5. Ana joins: invite, accept, the owner approves her exact address (as on Team), then a pay record.
  await step("invite", async () => {
    st.invite ??= (await as<{ code: string }>(owner, `/api/workspaces/${wsId}/invites`, { role: "employee", label: ana.name })).code;
    save();
    if (!st.accepted) {
      await as(ana, `/api/invites/${st.invite}/accept`, undefined, "POST");
      st.accepted = true;
      save();
    }
    if (!st.approved) {
      await as(owner, `/api/workspaces/${wsId}/members/${st.users!.employee}/approve`, { address: ana.publicKey });
      st.approved = true;
      save();
    }
    if (!st.onPayroll) {
      try {
        await as(owner, `/api/workspaces/${wsId}/employees`, { userId: st.users!.employee, title: "Designer", salary: SALARY, payFrequency: "monthly" });
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 409)) throw e; // already on payroll
      }
      st.onPayroll = true;
      save();
    }
  });

  // 6. Ana's wallet.
  await step("ana-wallet", (tx) => setUp(ana, anaWallet, tx));

  // 7. One private payment, through payroll so it shows in the app (owner-signed, as on Payroll).
  await step("pay", async (tx) => {
    if (!st.run) {
      const runs = `/api/workspaces/${wsId}/payroll/runs`;
      const month = new Date().toLocaleDateString("en-GB", { month: "long", year: "numeric" });
      // An earlier try may have made the pay run and lost the answer: a second one for the same month is refused, so use that one.
      const slip =
        payslipFor(await as<PayRun[]>(owner, runs), ana.publicKey) ??
        payslipFor([await as<PayRun>(owner, runs, { periodLabel: `${month} (test)` })], ana.publicKey);
      if (!slip) throw new Error("Ana isn't in the pay run. Choose Start over to set up a new test company.");
      st.run = slip;
      save();
    }
    const base = `/api/workspaces/${wsId}/payroll/runs/${st.run.runId}/items/${st.run.itemId}`;
    if (!st.payTx) {
      // The server looks an earlier attempt up on chain before it lets this one start (sent-payments.ts).
      for (let again = false; ; again = true) {
        try {
          await as(owner, `${base}/start`, undefined, "POST");
          break;
        } catch (e) {
          if (!(e instanceof ApiError && e.status === 409)) throw e;
          const run = await as<{ items: { id: string; status: string }[] }>(owner, `/api/workspaces/${wsId}/payroll/runs/${st.run.runId}`);
          const status = run.items.find((i) => i.id === st.run!.itemId)?.status;
          if (status === "paid") return "already paid";
          if (status !== "paying" || again) throw e;
          // Left "paying" by an attempt this page didn't finish: set it aside, then claim it again.
          await as(owner, `${base}/result`, { error: "interrupted; retried" });
        }
      }
      try {
        st.payTx = await ownerWallet.pay(ana.publicKey, st.run.amount ? BigInt(st.run.amount) : parseAmount(SALARY), (sent) => as(owner, `${base}/sent`, sent).then(() => {}));
      } catch (e) {
        // Sent, outcome unknown: keep the hash and let the server check it on chain, as Payroll does. Never pay twice.
        const sent = /\b[0-9a-f]{64}\b/.exec(e instanceof Error ? e.message : String(e))?.[0];
        if (!sent) {
          // Nothing reached the chain, so the payslip can safely be paid again on Retry.
          await as(owner, `${base}/result`, { error: String((e as Error).message).slice(0, 300) }).catch(() => {});
          throw e;
        }
        st.payTx = sent;
      }
      save();
    }
    tx("Private payment", st.payTx);
    // Recorded and checked on chain by the server; Horizon/RPC may lag, so retry a few times. Never pay again once a hash exists.
    let last: unknown = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt) await sleep(2000 * attempt);
      try {
        await as(owner, `${base}/result`, { tx: st.payTx });
        return;
      } catch (e) {
        if (e instanceof ApiError && e.status === 409 && /item is paid/i.test(e.message)) return;
        last = e;
      }
    }
    throw last;
  });

  // 8. The expense allowance, as on Treasury > Automatic payments. The operators are set up in the
  // background after Create company, so wait for them; a finished earlier run without this step gets it on resume.
  await step("allowance", async (tx) => {
    let info = ws;
    let asked = false;
    for (let i = 0; i < 30 && info.operatorsStatus !== "ready"; i++) {
      if (info.operatorsStatus.startsWith("failed")) {
        if (asked) throw new Error("Automatic payments couldn't be set up.");
        // The server doesn't start a failed setup again by itself, and Overview can't be opened from here: ask for it, once per try.
        asked = true;
        i = 0;
        await as(owner, `/api/workspaces/${wsId}/operators/retry`, undefined, "POST").catch((e) => {
          if (!(e instanceof ApiError && e.status === 409)) throw e; // already under way, or ready by now
        });
      }
      await sleep(3000);
      info = await as<WorkspaceInfo>(owner, `/api/workspaces/${wsId}`);
    }
    if (info.operatorsStatus !== "ready") throw new Error("Automatic payments are still being set up. Wait a few seconds and choose Retry.");
    if (await ownerWallet.delegation(info.expenseOperator)) return "already granted";
    const latest = await ownerWallet.client.latestLedger();
    tx("Money set aside", await ownerWallet.setSpender(info.expenseOperator, parseAmount(EXPENSE_ALLOWANCE), latest + 30 * LEDGERS_PER_DAY));
  });

  // 9. The auditor: an auditor invite; the key travels as on the invite link (#k=), straight into Avery's storage here.
  await step("auditor", async () => {
    st.auditorInvite ??= (await as<{ code: string }>(owner, `/api/workspaces/${wsId}/invites`, { role: "auditor", label: avery.name })).code;
    save();
    await as(avery, `/api/invites/${st.auditorInvite}/accept`, undefined, "POST");
    await as(owner, `/api/workspaces/${wsId}/members/${st.users!.auditor}/approve`, { address: avery.publicKey });
    saveAuditorSecret(avery.publicKey, wsId, st.auditorKey!.secretHex);
  });

  st.finishedAt ??= Date.now();
  save();
  return { ownerPk: owner.publicKey, wsId };
}
