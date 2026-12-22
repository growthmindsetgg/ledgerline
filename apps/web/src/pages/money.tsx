import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Asset, Operation, StrKey } from "@stellar/stellar-sdk";
import { InsufficientBalanceError, formatAmount, horizonUrl, parseAmount, submitOperations, unitsToDecimal, type Allowance, type Balances } from "@ledgerline/core";
import { StackedBars, monthShort } from "../components/charts";
import {
  Amount,
  Button,
  Field,
  Input,
  LoadError,
  LockIcon,
  Notice,
  PageHeader,
  PanelTitle,
  Sealed,
  Select,
  Sheet,
  SkeletonRows,
  StatusPill,
  TxLink,
  fmtDate,
  humanError,
  parseAmountInput,
  rowHover,
  tableCls,
  tableWrap,
  td,
  th,
  useAction,
  useLoad,
  useToast,
} from "../components/ui";
import { api } from "../lib/api";
import { onLive, sameData } from "../lib/live";
import { applyApprovers, approverChanges, finishSealedSetup, startSealedSetup, type ApproverChange } from "../lib/sealed";
import { useSummaryLoad } from "./reports";
import { useSession } from "../lib/session";
import { PROOF_WHY, type ProofKind } from "../lib/proof-text";

const LEDGERS_PER_DAY = 17_280; // ~5 s per ledger
const FAUCET_MAX = 10_000n * 10_000_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fmt = (u: bigint) => formatAmount(u);

/** A typed amount in base units; null when empty, not a plain number, or zero. */
function unitsOf(text: string): bigint | null {
  const { value, error } = parseAmountInput(text);
  if (error || !value || value === ".") return null;
  const u = parseAmount(value.replace(/^\./, "0.").replace(/\.$/, ""));
  return u > 0n ? u : null;
}

/**
 * What the person waits through while a money action runs. Counts are the wallet prompts in
 * packages/core/src/wallet.ts (one per transaction); demo keys sign without asking. An action that
 * makes a zero-knowledge proof names what the proof shows (`proof` set to its kind); `true` keeps
 * the generic line.
 */
export function signingText(kind: string | undefined, { proof, n, upTo, steps }: { proof: boolean | ProofKind; n: number; upTo: boolean; steps: string }) {
  const count = `${upTo ? "up to " : ""}${n}`;
  const body =
    kind === "wallet"
      ? `Approve in your wallet when it asks (${count} ${n === 1 ? "time" : "times"}: ${steps}). Waiting for the ledger after each.`
      : `Sending ${count} ${n === 1 ? "transaction" : "transactions"} with the demo key (${steps}) and waiting for the ledger.`;
  const why = typeof proof === "string" ? ` ${PROOF_WHY[proof]}` : proof ? " A private proof is made in this browser along the way." : "";
  return `${body}${why} Keep this open until it finishes.`;
}

/** Balances decrypted in this browser. */
export function useBalances() {
  const { wallet } = useSession();
  const [balances, setBalances] = useState<Balances | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    if (!wallet) return undefined;
    setError(null);
    try {
      const b = await wallet.balances();
      setBalances(b);
      return b;
    } catch (e) {
      setError(humanError(e));
      return undefined;
    }
  }, [wallet]);
  useEffect(() => {
    void reload();
  }, [reload]);
  // Keep it fresh in the background: when the company changes, and every 15 s for money that arrives from
  // outside. Waits while this wallet is making a payment, and a failed read leaves the figures as they are.
  useEffect(() => {
    if (!wallet) return;
    let stopped = false;
    let running = false;
    const quiet = async () => {
      if (running || wallet.busy || document.visibilityState !== "visible") return;
      running = true;
      try {
        const b = await wallet.balances();
        if (stopped) return;
        setBalances((old) => (sameData(old, b) ? old : b));
        setError(null);
      } catch {
        /* the next one tries again */
      } finally {
        running = false;
      }
    };
    const off = onLive(() => void quiet());
    const h = window.setInterval(() => void quiet(), 15_000);
    return () => {
      stopped = true;
      off();
      window.clearInterval(h);
    };
  }, [wallet]);
  return { balances, error, reload };
}

const LEGEND_BG = ["bg-seal", "bg-series-2", "bg-cat-2", "bg-cat-5"];

/** The hero: confidential balance, then where the company's tUSDC sits (balance, operator allowances, public). */
export function BalanceHero({
  title,
  balances,
  error,
  parts,
  balanceMeta = "Ready to pay people",
  emptyText = "Nothing here yet. Use Add funds to get test tUSDC and move it into the private balance.",
  unregisteredText = "Set up your private wallet first, then use Add funds.",
  note,
  children,
}: {
  title: string;
  balanceMeta?: string;
  balances: Balances | null;
  error: string | null;
  /** Extra confidential holdings beside the balance, e.g. operator allowances. */
  parts?: { label: string; meta?: string; units: bigint | null | undefined }[];
  emptyText?: string;
  unregisteredText?: string;
  /** A line under the headline, e.g. what is set aside in allowances. */
  note?: ReactNode;
  children?: ReactNode;
}) {
  const rows: { label: string; meta?: string; units: bigint | null | undefined }[] = [
    // Before the private wallet is set up the balance cannot be read: show a dash, not a zero.
    { label: "Confidential balance", meta: balanceMeta, units: balances ? (balances.registered ? balances.spendable + balances.receiving : null) : undefined },
    ...(parts ?? []),
    { label: "Public tUSDC", meta: "Not in the private balance yet, visible on chain", units: balances ? balances.publicBalance : undefined },
  ];
  const known = rows.every((r) => r.units !== undefined);
  const total = rows.reduce((a, r) => a + (r.units ?? 0n), 0n);
  const share = (v: bigint) => (total > 0n ? Number((v * 10_000n) / total) / 100 : 0);
  return (
    <section className="surface h-full rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="balance-title">
      <PanelTitle
        id="balance-title"
        title={title}
        help="Encrypted on chain and decrypted in this browser. Anyone can see this account exists; only you and the workspace auditor can read the amount. Public tUSDC is visible to anyone on chain."
      />
      <div className="mt-3 text-[2rem] leading-10 font-medium tracking-[-0.03em] sm:text-[2.5rem] sm:leading-[48px]">
        {balances && !balances.registered ? (
          <span className="inline-flex items-center gap-2.5 text-seal">
            <LockIcon className="size-7" />
            <span aria-hidden className="tracking-[0.08em]">••••</span>
            <span className="sr-only">Sealed amount</span>
          </span>
        ) : balances ? <Sealed units={balances.spendable + balances.receiving} /> : <Sealed label="decrypting…" />}
      </div>
      <p className="mt-1.5 text-sm text-ink-soft">
        {balances && !balances.registered ? (
          <>
            Sealed until your private wallet is set up.{" "}
            <Link to="/setup" className="text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">Set up your private wallet</Link>
          </>
        ) : balances && balances.receiving > 0n ? (
          <>Includes <Amount units={balances.receiving} /> just received.</>
        ) : balances ? (
          <>Encrypted on chain. Only you and the company auditor can read it.</>
        ) : error ? (
          "Couldn't decrypt the balance."
        ) : (
          "Decrypting in this browser…"
        )}
      </p>
      {note ? <p className="mt-1 text-sm text-ink-soft">{note}</p> : null}
      {children ? <div className="mt-5 flex flex-wrap gap-2">{children}</div> : null}

      <div className="mt-6 border-t border-rule pt-5">
        <h3 className="text-[13px] font-medium text-ink-soft">Where your tUSDC is</h3>
        {!known ? (
          <span className="skeleton mt-4 block h-2 rounded-full" aria-hidden />
        ) : total === 0n ? (
          <>
            <div className="mt-4 h-2 rounded-full bg-veil" aria-hidden />
            <p className="mt-4 text-sm text-ink-soft">
              {balances && !balances.registered ? unregisteredText : emptyText}
            </p>
          </>
        ) : (
          <div className="mt-4 flex h-2 gap-0.5 overflow-hidden rounded-full" role="img" aria-label={rows.map((r) => `${r.label} ${share(r.units ?? 0n).toFixed(0)}%`).join(", ")}>
            {rows.map((r, i) =>
              (r.units ?? 0n) > 0n ? (
                <span key={r.label} className={`bar-grow-x h-full ${LEGEND_BG[i % LEGEND_BG.length]}`} style={{ width: `${share(r.units ?? 0n)}%`, animationDelay: `${i * 30}ms` }} />
              ) : null,
            )}
          </div>
        )}
        <ul className="m-0 mt-4 grid list-none gap-x-10 p-0 md:grid-cols-2">
          {rows.map((r, i) => (
            <li key={r.label} className="flex min-h-12 items-center gap-2.5 border-t border-rule py-2 text-sm">
              <span className={`size-2 shrink-0 rounded-[2px] ${LEGEND_BG[i % LEGEND_BG.length]}`} aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block text-ink">{r.label}</span>
                {r.meta ? <span className="block text-xs text-ink-faint">{r.meta}</span> : null}
              </span>
              <span className="text-right font-medium tabular-nums">
                {r.units === undefined ? <span className="skeleton inline-block h-4 w-16 rounded" aria-hidden /> : r.units === null ? <span className="text-ink-faint">–</span> : <Amount units={r.units} />}
              </span>
            </li>
          ))}
        </ul>
      </div>
      {error && <div className="mt-5"><Notice tone="error">{error}</Notice></div>}
    </section>
  );
}

/**
 * One amount and its action. The amount is checked as typed (no silent rewriting) and against `check`
 * before anything is sent; while the action runs, `busyText` says what is happening.
 */
function AmountForm({
  label,
  action,
  cta,
  hint,
  primary = false,
  check,
  busyText,
  onBusy,
  blocked = false,
}: {
  label: string;
  action: (units: bigint) => Promise<unknown>;
  cta: string;
  hint?: ReactNode;
  primary?: boolean;
  /** An error sentence if this amount can't be used, else null. */
  check?: (units: bigint) => string | null;
  busyText?: ReactNode;
  onBusy?: (busy: boolean) => void;
  /** Another action in the same sheet is running. */
  blocked?: boolean;
}) {
  const id = useId();
  const [v, setV] = useState("");
  const [tried, setTried] = useState(false);
  const typed = parseAmountInput(v).error;
  const units = typed ? null : unitsOf(v);
  const fieldError = typed ?? (units ? (check?.(units) ?? null) : tried ? "Enter an amount above 0." : null);
  const a = useAction(async (u: bigint) => {
    onBusy?.(true);
    try {
      await action(u);
      setV("");
      setTried(false);
    } finally {
      onBusy?.(false);
    }
  });
  const describedBy = [fieldError ? `${id}-err` : null, hint ? `${id}-hint` : null].filter(Boolean).join(" ") || undefined;
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        if (units && !check?.(units) && !blocked) void a.run(units);
      }}
    >
      <label className="block text-[13px] font-medium text-ink-soft" htmlFor={`${id}-amt`}>{label}</label>
      <div className="mt-1.5 flex gap-2">
        <Input
          id={`${id}-amt`}
          className="min-w-0 flex-1 text-right"
          inputMode="decimal"
          value={v}
          onChange={(e) => setV(e.target.value)}
          placeholder="0.00"
          aria-invalid={fieldError ? true : undefined}
          aria-describedby={describedBy}
          disabled={a.busy || blocked}
        />
        <Button variant={primary ? "primary" : "quiet"} className="whitespace-nowrap" busy={a.busy} disabled={blocked}>{cta}</Button>
      </div>
      {fieldError && <p id={`${id}-err`} role="alert" className="mt-1 text-xs text-alert">{fieldError}</p>}
      {hint && <p id={`${id}-hint`} className="mt-1 text-xs text-ink-faint">{hint}</p>}
      {a.busy && busyText ? <p role="status" className="mt-2 text-xs text-ink-soft">{busyText}</p> : null}
      {a.error && <p role="alert" className="mt-1 text-sm text-alert">{a.error}</p>}
    </form>
  );
}

const privateTotal = (b: Balances | null) => (b?.registered ? b.spendable + b.receiving : null);

/** The withdraw sheet body, shared by Treasury, My wallet and the employee Overview. */
export function WithdrawForm({ balances, onDone, onBusy, hint }: { balances: Balances | null; onDone: () => Promise<void>; onBusy: (b: boolean) => void; hint: string }) {
  const { wallet, identity } = useSession();
  const toast = useToast();
  const avail = privateTotal(balances);
  return (
    <AmountForm
      label="Amount to move to public tUSDC"
      cta="Withdraw"
      primary
      hint={<>{hint} In the private balance: <Amount units={avail} /></>}
      check={(u) => (avail !== null && u > avail ? `You have ${fmt(avail)} tUSDC in the private balance. Enter that or less.` : null)}
      busyText={signingText(identity?.kind, { proof: "withdrawal", n: 3, upTo: true, steps: "a trustline if needed, a merge of received funds, the withdrawal" })}
      onBusy={onBusy}
      action={async (u) => {
        const tx = await wallet!.withdraw(u);
        toast({ text: `Withdrew ${fmt(u)} tUSDC to your public balance. That amount is now public on chain.`, tx });
        await onDone();
      }}
    />
  );
}

interface TeamMember { user_id: string; display_name: string; stellar_address: string; role: string; status: string; onchain_status: string }
type SendMode = "teammate" | "address";

/** A tUSDC trustline on an account, read from Horizon: undefined = no account, null = no trustline. */
async function trustlineOf(address: string, asset: Asset, net: Parameters<typeof horizonUrl>[0]): Promise<{ authorized: boolean } | null | undefined> {
  const res = await fetch(`${horizonUrl(net)}/accounts/${address}`);
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`Couldn't check that account (${res.status}). Try again.`);
  const acct = (await res.json()) as { balances: { asset_code?: string; asset_issuer?: string; is_authorized?: boolean }[] };
  const line = acct.balances.find((b) => b.asset_code === asset.getCode() && b.asset_issuer === asset.getIssuer());
  return line ? { authorized: line.is_authorized !== false } : null;
}

/**
 * Send money, two ways, both real on testnet:
 * - to a teammate: a confidential transfer on the company token (wallet.pay). The chain shows who
 *   paid whom and when; the amount stays encrypted (readable by both people and the auditor).
 * - to any Stellar address: a plain tUSDC payment from the public balance. Amount and both
 *   addresses are public. Money moves from private to public only through Withdraw, on purpose:
 *   two separate steps, so a failed send never leaves funds half-moved.
 */
export function TransferForm({
  balances,
  onDone,
  onBusy,
  onWithdraw,
}: {
  balances: Balances | null;
  onDone: () => Promise<void>;
  onBusy: (b: boolean) => void;
  /** Open the Withdraw sheet, for moving private funds to the public balance first. */
  onWithdraw?: () => void;
}) {
  const { wallet, identity, workspace } = useSession();
  const toast = useToast();
  const modeName = useId();
  const [mode, setMode] = useState<SendMode>("teammate");
  // While a send runs, nothing else in this form may start another transaction from the same account.
  const [busy, setBusy] = useState(false);
  const busyNow = (b: boolean) => {
    setBusy(b);
    onBusy(b);
  };
  const [to, setTo] = useState("");
  const [address, setAddress] = useState("");
  const ws = workspace?.id;
  const team = useLoad(() => (ws ? api<TeamMember[]>(`/api/workspaces/${ws}/members`) : Promise.resolve([] as TeamMember[])), [ws]);
  if (!workspace || !wallet || !identity) return null;
  const mates = (team.data ?? []).filter(
    (m) => m.stellar_address !== identity.publicKey && m.status === "active" && m.role !== "auditor" && m.onchain_status === "registered",
  );
  const mate = mates.find((m) => m.stellar_address === to);
  const avail = privateTotal(balances);
  const pub = balances?.publicBalance ?? null;
  const addr = address.trim();
  const addrError = !addr
    ? null
    : !StrKey.isValidEd25519PublicKey(addr)
      ? "Enter a Stellar address: 56 characters starting with G."
      : addr === identity.publicKey
        ? "That's your own address."
        : null;
  const [code, issuer] = workspace.deployments.underlying.asset.split(":") as [string, string];
  const asset = new Asset(code, issuer);
  const modes: { id: SendMode; label: string }[] = [
    { id: "teammate", label: "To a teammate, private" },
    { id: "address", label: "To any Stellar address, public" },
  ];

  return (
    <div className="space-y-5">
      <fieldset>
        <legend className="text-[13px] font-medium text-ink-soft">Send</legend>
        <div className="seg-track mt-1.5 inline-flex flex-wrap rounded-[10px] bg-lift p-0.5">
          {modes.map((m) => (
            <label
              key={m.id}
              className={`choice-key inline-flex min-h-9 cursor-pointer items-center rounded-lg px-3 text-sm font-medium transition-colors duration-[120ms] ${
                mode === m.id ? "seg-key bg-lift-2 text-ink" : "text-ink-soft hover:text-ink"
              }`}
            >
              <input type="radio" name={modeName} className="sr-only" checked={mode === m.id} disabled={busy} onChange={() => setMode(m.id)} />
              {m.label}
            </label>
          ))}
        </div>
      </fieldset>

      {mode === "teammate" ? (
        <>
          <Field label="Teammate" hint={team.data && mates.length === 0 ? "Nobody else here has set up a private wallet yet." : undefined}>
            <Select value={to} onChange={(e) => setTo(e.target.value)} disabled={!team.data || busy}>
              <option value="">{team.data ? "Choose a teammate" : "Loading the team…"}</option>
              {mates.map((m) => (
                <option key={m.user_id} value={m.stellar_address}>
                  {m.display_name} ({m.stellar_address.slice(0, 4)}…{m.stellar_address.slice(-4)})
                </option>
              ))}
            </Select>
          </Field>
          {team.error && <LoadError what="the team" error={team.error} onRetry={() => void team.reload()} />}
          <AmountForm
            label="Amount"
            cta="Send privately"
            primary
            hint={
              <>
                From your private balance (<Amount units={avail} />). The chain shows that you paid {mate?.display_name ?? "them"} and when, never how much; you,{" "}
                {mate?.display_name ?? "they"} and the company auditor can read it. It's not a company payment, so Audit lists it outside the books.
              </>
            }
            check={(u) =>
              !mate ? "Choose a teammate first." : avail !== null && u > avail ? `You have ${fmt(avail)} tUSDC in the private balance. Enter that or less.` : null
            }
            busyText={signingText(identity.kind, { proof: "payment", n: 2, upTo: true, steps: "a merge of received funds if needed, the transfer" })}
            onBusy={busyNow}
            action={async (u) => {
              const name = mate!.display_name;
              const tx = await wallet.pay(mate!.stellar_address, u);
              toast({ text: `Sent ${fmt(u)} tUSDC to ${name}. The amount stays private on chain.`, tx });
              await onDone();
            }}
          />
        </>
      ) : (
        <>
          <Field label="Stellar address" error={addrError}>
            <Input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="G…" autoComplete="off" spellCheck={false} disabled={busy} className="font-mono text-[13px]" />
          </Field>
          <AmountForm
            label="Amount"
            cta="Send publicly"
            primary
            hint={
              <>
                From your public tUSDC (<Amount units={pub} />). The amount and both addresses are public on chain. The address needs a tUSDC trustline.
                {onWithdraw ? (
                  <>
                    {" "}
                    Money in your private balance moves here only with{" "}
                    <button type="button" disabled={busy} onClick={() => !busy && onWithdraw()} className="font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">
                      Withdraw
                    </button>
                    , which makes that amount public.
                  </>
                ) : null}
              </>
            }
            check={(u) =>
              !addr || addrError
                ? "Enter the Stellar address to send to."
                : pub === null || pub === 0n
                  ? "You have no public tUSDC. Withdraw from your private balance first."
                  : u > pub
                    ? `You have ${fmt(pub)} public tUSDC. Enter that or less, or withdraw more first.`
                    : null
            }
            busyText={signingText(identity.kind, { proof: false, n: 1, upTo: false, steps: "the payment" })}
            onBusy={busyNow}
            action={async (u) => {
              const line = await trustlineOf(addr, asset, wallet.net);
              if (line === undefined) throw new Error("That account doesn't exist on testnet yet. It needs XLM and a tUSDC trustline before it can receive tUSDC.");
              if (line === null) throw new Error("That account has no tUSDC trustline, so it can't receive tUSDC. Ask them to add one, then send again.");
              if (!line.authorized) throw new Error("That account's tUSDC trustline isn't authorised by the issuer, so it can't receive tUSDC.");
              const r = await submitOperations(wallet.signer, [Operation.payment({ destination: addr, asset, amount: unitsToDecimal(u) })], wallet.net);
              toast({ text: `Sent ${fmt(u)} tUSDC to ${addr.slice(0, 4)}…${addr.slice(-4)}. The amount and both addresses are public on chain.`, tx: r.hash });
              setAddress("");
              await onDone();
            }}
          />
        </>
      )}
    </div>
  );
}

/** Owner: company treasury, faucet, wrap/unwrap, and the two operator allowances. */
export function Treasury() {
  const { workspace, wallet, identity, refresh } = useSession();
  const toast = useToast();
  const { balances, error, reload } = useBalances();
  const [fundOpen, setFundOpen] = useState(false);
  const [faucetBusy, setFaucetBusy] = useState(false);
  const [wrapBusy, setWrapBusy] = useState(false);
  const fundBusy = faucetBusy || wrapBusy;
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const [allow, setAllow] = useState<Record<string, { a: Allowance | null | undefined; failed: boolean }>>({});
  const summary = useSummaryLoad();
  const refreshing = useAction(async () => {
    await Promise.all([refresh(), reload()]);
  });
  const seen = useCallback(
    (label: string) => (a: Allowance | null | undefined, failed: boolean) =>
      setAllow((m) => (m[label]?.a === a && m[label]?.failed === failed ? m : { ...m, [label]: { a, failed } })),
    [],
  );
  const seenPayroll = useCallback((a: Allowance | null | undefined, f: boolean) => seen("Payroll operator")(a, f), [seen]);
  const seenSealed = useCallback((a: Allowance | null | undefined, f: boolean) => seen("Sealed claims")(a, f), [seen]);
  const seenExpense = useCallback((a: Allowance | null | undefined, f: boolean) => seen("Expense operator")(a, f), [seen]);
  if (!workspace || !wallet || !identity) return null;
  const changed = async () => {
    await reload();
  };
  const allowancePart = (label: string) => {
    const s = allow[label];
    const a = s?.a;
    if (s?.failed && a === undefined) return { label: `${label} allowance`, meta: "Couldn't read it", units: null };
    return { label: `${label} allowance`, meta: a ? (a.status === "expired" ? "Expired, revoke to return it" : "Set aside for the operator") : "None granted", units: a === undefined ? undefined : a ? a.v : 0n };
  };
  const setAside = Object.values(allow).reduce((sum, s) => sum + (s.a ? s.a.v : 0n), 0n);
  const pub = balances ? (balances.publicBalance ?? 0n) : null;
  return (
    <div>
      <PageHeader
        title="Treasury"
        help="Move public tUSDC into your company's private balance. Payroll and reimbursements draw from it; amounts stay encrypted on chain."
        actions={
          <>
            <Button variant="quiet" onClick={() => setWithdrawOpen(true)}>Withdraw</Button>
            <Button variant="ghost" busy={refreshing.busy} onClick={() => void refreshing.run()}>Refresh</Button>
          </>
        }
        primary={<Button onClick={() => setFundOpen(true)}>Add funds</Button>}
      />

      <div className="grid grid-cols-1 gap-4 sm:gap-6 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-8">
          <BalanceHero
            title="Company balance"
            balances={balances}
            error={error}
            parts={[allowancePart("Payroll operator"), allowancePart("Expense operator"), ...(workspace.sealed?.status === "ready" ? [allowancePart("Sealed claims")] : [])]}
            note={setAside > 0n ? <>Plus <Amount units={setAside} /> tUSDC set aside in operator allowances.</> : undefined}
          />
        </div>
        <section className="surface min-w-0 self-start rounded-[14px] p-5 min-[1600px]:p-6 lg:col-span-4" aria-labelledby="allow-title">
          <PanelTitle
            id="allow-title"
            title="Operator allowances"
            help="Payroll and approved expenses can be paid by server operators without you signing each payment. Each operator can only spend from a confidential allowance you grant here, until it runs out or expires. The token contract enforces both limits. Granting sets the amount aside from your balance; revoking returns whatever is left."
          />
          <div className="mt-2 divide-y divide-rule">
            <AllowanceRow label="Payroll operator" spender={workspace.payrollOperator} ready={workspace.operatorsStatus} available={privateTotal(balances)} onChanged={changed} onLoaded={seenPayroll} />
            <AllowanceRow label="Expense operator" spender={workspace.expenseOperator} ready={workspace.operatorsStatus} available={privateTotal(balances)} onChanged={changed} onLoaded={seenExpense} />
            <SealedClaims available={privateTotal(balances)} onChanged={changed} onLoaded={seenSealed} />
          </div>
        </section>
        <section className="surface min-w-0 rounded-[14px] p-5 min-[1600px]:p-6 lg:col-span-12" aria-labelledby="out-title">
          <PanelTitle id="out-title" title="Paid out of the treasury, last 6 months" />
          <div className="mt-4">
            {summary.data ? (
              <StackedBars
                months={summary.data.trend.map((t) => t.month)}
                series={[
                  { key: "payroll", label: "Payroll", color: "seal" },
                  { key: "expenses", label: "Expenses", color: "series-2" },
                ]}
                values={[summary.data.trend.map((t) => BigInt(t.payroll)), summary.data.trend.map((t) => BigInt(t.expenses))]}
                rangeLabel={summary.data.trend.length ? `${monthShort(summary.data.trend[0]!.month, true)} to ${monthShort(summary.data.trend[summary.data.trend.length - 1]!.month, true)}` : undefined}
                empty={<p className="max-w-[40ch] text-sm text-ink-soft">Your payroll and expenses appear here, month by month, after the first payment.</p>}
              />
            ) : summary.error ? (
              <LoadError what="the payment history" error={summary.error} onRetry={() => void summary.reload()} />
            ) : (
              <span className="skeleton block h-[208px] rounded-lg" aria-hidden />
            )}
          </div>
        </section>
      </div>

      <Sheet
        open={fundOpen}
        onClose={() => !fundBusy && setFundOpen(false)}
        title="Add funds"
        description={fundBusy ? "Working… keep this open until it finishes." : undefined}
      >
        <div className="space-y-6">
          <AmountForm
            label="1. Get test dollars"
            cta="Request tUSDC"
            hint="Up to 10,000 at a time. Free test funds; this amount is public."
            check={(u) => (u > FAUCET_MAX ? "Request at most 10,000 tUSDC at a time." : null)}
            busyText="Asking the faucet to send test tUSDC. This can take up to a minute. Keep this open until it finishes."
            onBusy={setFaucetBusy}
            blocked={wrapBusy}
            action={async (u) => {
              const before = balances?.publicBalance ?? null;
              const r = await api<{ tx: string }>("/api/chain/faucet", { body: { address: identity.publicKey, amount: unitsToDecimal(u) } });
              toast({ text: `The faucet sent ${fmt(u)} tUSDC to your public balance.`, tx: r.tx });
              // Horizon trails the ledger by a few seconds: wait for the public balance to move.
              for (let i = 0; i < 8; i++) {
                const b = await reload();
                if (b && b.publicBalance !== before) break;
                await sleep(2000);
              }
            }}
          />
          <div className="border-t border-rule pt-5">
            <AmountForm
              label="2. Move into your private balance"
              cta="Add to private balance"
              primary
              hint={<>The amount you add is public on chain. Available: <Amount units={balances ? pub : null} /></>}
              check={(u) =>
                pub !== null && u > pub ? (pub > 0n ? `You have ${fmt(pub)} public tUSDC. Enter that or less.` : "You have no public tUSDC yet. Request some above first.") : null
              }
              busyText={signingText(identity.kind, { proof: false, n: 2, upTo: false, steps: "the deposit, then a merge into the balance" })}
              onBusy={setWrapBusy}
              blocked={faucetBusy}
              action={async (u) => {
                try {
                  const r = await wallet.deposit(u);
                  toast({ text: `Added ${fmt(u)} tUSDC to the private balance.`, tx: r.depositTx });
                } catch (e) {
                  // deposit() checks the public balance, not the private one.
                  if (e instanceof InsufficientBalanceError) throw new Error(`You have ${fmt(e.available)} public tUSDC. Enter that or less.`);
                  throw e;
                }
                await reload();
                setFundOpen(false);
              }}
            />
          </div>
        </div>
      </Sheet>

      <Sheet
        open={withdrawOpen}
        onClose={() => !withdrawBusy && setWithdrawOpen(false)}
        title="Withdraw"
        description={withdrawBusy ? "Working… keep this open until it finishes." : undefined}
      >
        <WithdrawForm
          balances={balances}
          hint="The amount you withdraw becomes public."
          onBusy={setWithdrawBusy}
          onDone={async () => {
            await reload();
            setWithdrawOpen(false);
          }}
        />
      </Sheet>
    </div>
  );
}

/**
 * Sealed claims: off, or an allowance held by the SealedPay contract instead of a server key. Also keeps
 * the contract's approver list in step with who is an owner or manager here. Every approver change is
 * shown to the owner, with each full address, before it is signed.
 */
function SealedClaims({ available, onChanged, onLoaded }: { available: bigint | null; onChanged: () => Promise<void>; onLoaded: (a: Allowance | null | undefined, failed: boolean) => void }) {
  const { workspace, wallet, identity, refresh } = useSession();
  const toast = useToast();
  const [changes, setChanges] = useState<ApproverChange[]>([]);
  /** What the owner is reviewing: exactly these changes are signed if they confirm. */
  const [review, setReview] = useState<{ contract: string; changes: ApproverChange[]; setup: boolean } | null>(null);
  const contract = workspace?.sealed?.status === "ready" ? workspace.sealed.contract : null;
  const check = useCallback(async () => {
    if (wallet && workspace && contract) setChanges(await approverChanges(wallet, workspace, contract));
  }, [wallet, workspace, contract]);
  useEffect(() => {
    check().catch((e) => console.error(e)); // only an update offer: the contract enforces its own list
  }, [check]);
  const finish = async (c: string, reviewed: ApproverChange[]) => {
    await finishSealedSetup(wallet!, workspace!, c, reviewed);
    setReview(null);
    toast({ text: "Sealed claims are on. Grant the contract an allowance to pay from." });
    await refresh();
  };
  const setup = useAction(async () => {
    const started = await startSealedSetup(wallet!, workspace!);
    if (started.changes.length === 0) await finish(started.contract, []);
    else setReview({ contract: started.contract, changes: started.changes, setup: true });
  });
  const confirm = useAction(async () => {
    if (!review) return;
    if (review.setup) return finish(review.contract, review.changes);
    await applyApprovers(wallet!, workspace!, review.contract, review.changes);
    setReview(null);
    toast({ text: "Approvers updated." });
    await check();
  });
  if (!workspace || !wallet) return null;
  const sheet = (
    <Sheet
      open={!!review}
      onClose={() => !confirm.busy && setReview(null)}
      title="Check the approver changes"
      description="Your wallet signs these on the sealed-claims contract. An approver can approve claims the contract then pays, so check each address with the person before you confirm."
    >
      {review && (
        <div className="space-y-4">
          <ApproverChangeList changes={review.changes} />
          {review.setup && <p className="text-xs leading-relaxed text-ink-soft">Sealed claims switch on once these are signed. If you cancel, nothing is switched on and you can choose Turn on again.</p>}
          {confirm.error && <Notice tone="error">{confirm.error}</Notice>}
          <div className="flex flex-wrap gap-2">
            <Button busy={confirm.busy} onClick={() => void confirm.run()}>
              {`Sign ${review.changes.length} change${review.changes.length === 1 ? "" : "s"}`}
            </Button>
            <Button variant="quiet" disabled={confirm.busy} onClick={() => setReview(null)}>Cancel</Button>
          </div>
        </div>
      )}
    </Sheet>
  );
  if (!contract)
    return (
      <div className="py-4 last:pb-0">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <h3 className="text-sm font-medium">Sealed claims</h3>
          <Button variant="quiet" busy={setup.busy} disabled={workspace.operatorsStatus !== "ready"} onClick={() => void setup.run()}>Turn on</Button>
        </div>
        <p className="mt-1 text-sm text-ink-soft">
          {setup.busy
            ? identity?.kind === "wallet"
              ? "Setting up the contract. Approve the registration in your wallet; you'll then check the approvers before signing them."
              : "Setting up the contract and signing with the demo key. This takes about a minute."
            : "Claims you or a manager approve are paid by a contract that needs that person's signature. Once a claim is filed and signed, the server can't change its amount or payee. The contract is not audited."}
        </p>
        {setup.error && <div className="mt-3"><Notice tone="error">{setup.error}</Notice></div>}
        {sheet}
      </div>
    );
  return (
    <div>
      <AllowanceRow label="Sealed claims" spender={contract} ready="ready" available={available} onChanged={onChanged} onLoaded={onLoaded} />
      {changes.length > 0 && (
        <div className="mb-4 rounded-xl border border-warn/30 bg-warn-soft px-3.5 py-3 text-sm">
          <p className="text-ink">
            {changes.map((c) => `${c.name} ${c.allowed ? "can't approve on chain yet" : "can still approve on chain"}`).join(". ")}.
          </p>
          <div className="mt-2.5">
            <Button size="sm" variant="quiet" onClick={() => setReview({ contract, changes, setup: false })}>Update approvers</Button>
          </div>
        </div>
      )}
      {sheet}
    </div>
  );
}

const roleLabel = (r: string) => r.charAt(0).toUpperCase() + r.slice(1);

/** Each approver change with the person's name, role and full address, so the owner can check it before signing. */
function ApproverChangeList({ changes }: { changes: ApproverChange[] }) {
  return (
    <ul className="m-0 list-none space-y-2.5 p-0">
      {changes.map((c) => (
        <li key={c.address} className="rounded-[10px] border border-rule px-3 py-2.5 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              <span className="font-medium">{c.name}</span> <span className="text-ink-soft">{roleLabel(c.role)}</span>
            </span>
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${c.allowed ? "bg-ok-soft text-ok" : "bg-alert-soft text-alert"}`}>
              {c.allowed ? "Add as approver" : "Remove as approver"}
            </span>
          </div>
          <div className="well mt-2 rounded-[8px] px-2.5 py-2 font-mono text-xs leading-relaxed break-all text-ink">{c.address}</div>
        </li>
      ))}
    </ul>
  );
}

function AllowanceRow({
  label,
  spender,
  ready,
  available,
  onChanged,
  onLoaded,
}: {
  label: string;
  spender: string;
  ready: string;
  /** The private balance (spendable + received), or null if unknown. */
  available: bigint | null;
  onChanged: () => Promise<void>;
  onLoaded?: (a: Allowance | null | undefined, failed: boolean) => void;
}) {
  const { wallet, identity } = useSession();
  const toast = useToast();
  const [allowance, setAllowance] = useState<Allowance | null | undefined>(undefined);
  const [readError, setReadError] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [days, setDays] = useState("30");
  const [tried, setTried] = useState(false);
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  /** One read of the allowance; undefined when the read failed (never shown as "No allowance"). */
  const read = useCallback(async (): Promise<Allowance | null | undefined> => {
    if (!wallet) return undefined;
    try {
      const a = await wallet.delegation(spender);
      setReadError(null);
      return a;
    } catch (e) {
      console.error(e);
      setReadError(humanError(e));
      return undefined;
    }
  }, [wallet, spender]);
  const load = useCallback(async () => {
    const a = await read();
    if (a !== undefined) setAllowance(a);
  }, [read]);
  useEffect(() => {
    void load();
  }, [load]);
  // The operator spends from this without the owner: keep what's left current, except mid-change.
  const changing = useRef(false);
  useEffect(
    () =>
      onLive(() => {
        if (!wallet || wallet.busy || changing.current) return;
        wallet.delegation(spender).then(
          (a) => {
            if (!changing.current) setAllowance((old) => (sameData(old, a) ? old : a));
          },
          () => {},
        );
      }),
    [wallet, spender],
  );
  // Tell the page what was read, for the balance breakdown. A ref keeps the callback out of the effect's deps.
  const loaded = useRef(onLoaded);
  loaded.current = onLoaded;
  useEffect(() => loaded.current?.(allowance, !!readError), [allowance, readError]);

  const replacing = !!allowance;
  const units = parseAmountInput(amount).error ? null : unitsOf(amount);
  const room = available === null ? null : available + (allowance ? allowance.v : 0n);
  const amountError =
    parseAmountInput(amount).error ??
    (units
      ? room !== null && units > room
        ? `You have ${fmt(room)} tUSDC in the private balance${replacing ? ", counting the current allowance" : ""}. Enter that or less.`
        : null
      : tried
        ? "Enter an amount above 0."
        : null);
  const daysError = days === "" ? (tried ? "Enter a number of days." : null) : /^\d+$/.test(days) && Number(days) > 0 ? null : "Enter whole days, 1 or more.";

  const grant = useAction(async (u: bigint, d: number) => {
    if (!wallet) return;
    let granted = false;
    let revoked = false;
    changing.current = true;
    try {
      // One allowance per operator, so the old one is revoked first. Read it fresh: the page may be behind.
      if (await wallet.delegation(spender)) {
        await wallet.revokeSpender(spender);
        revoked = true;
      }
      const latest = await wallet.client.latestLedger();
      const tx = await wallet.setSpender(spender, u, latest + Math.round(d * LEDGERS_PER_DAY));
      granted = true;
      setAmount("");
      setTried(false);
      setAllowance(undefined); // "Reading…" until the RPC catches up, instead of a stale "No allowance"
      toast({ text: `${label} allowance ${revoked ? "changed to" : "set to"} ${fmt(u)} tUSDC for ${d} ${d === 1 ? "day" : "days"}.`, tx });
      setOpen(false);
      await onChanged();
    } catch (e) {
      if (revoked && !granted) throw new Error(`${humanError(e)} The old allowance was already revoked, so what was left of it is back in the company balance. Set the new amount again.`);
      throw e;
    } finally {
      if (!granted) await load(); // if the revoke landed but the grant failed, show that there is no allowance now
      else
        for (let i = 0; i < 8; i++) {
          const a = await read();
          // A node that is behind still reports the allowance just replaced: wait for the new amount.
          if (a?.v === u || i === 7) {
            if (a !== undefined) setAllowance(a);
            break;
          }
          await sleep(1500);
        }
      changing.current = false;
    }
  });
  const revoke = useAction(async () => {
    if (!wallet) return;
    const left = allowance ? allowance.v : null;
    changing.current = true;
    const tx = await wallet.revokeSpender(spender).catch((e: unknown) => {
      changing.current = false;
      throw e;
    });
    setConfirming(false);
    // The transaction landed, so the allowance is gone even if the RPC still reports it for a few seconds.
    setAllowance(null);
    toast({ text: `${label} allowance revoked.${left !== null ? ` ${fmt(left)} tUSDC went back to the company balance.` : ""}`, tx });
    await onChanged();
    for (let i = 0; i < 10; i++) {
      const a = await read();
      if (a === null) break;
      await sleep(1500);
    }
    changing.current = false;
  });
  const cta = allowance ? "Change allowance" : "Grant allowance";
  const formId = `grant-${spender}`;
  return (
    <div className="py-4 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h3 className="text-sm font-medium">{label}</h3>
            {ready !== "ready" ? <StatusPill status={ready} /> : allowance ? <StatusPill status={allowance.status} /> : null}
          </div>
          <div className="mt-1 text-sm text-ink-soft">
            {readError && allowance === undefined ? (
              <span className="text-alert">Couldn't read the allowance.</span>
            ) : allowance === undefined ? (
              "Reading…"
            ) : allowance ? (
              <>
                <span className="text-ink"><Sealed units={allowance.v} /></span> left, {allowance.status === "expired" ? "expired" : `expires in ~${Math.max(0, Math.round(allowance.ledgersRemaining / LEDGERS_PER_DAY))} days`}
              </>
            ) : (
              "No allowance"
            )}
          </div>
          {ready !== "ready" && <p className="mt-1 text-xs text-ink-faint">The operator is still being set up, so allowances can't be granted yet.</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {readError && allowance === undefined ? (
            <Button variant="quiet" onClick={() => void load()}>Try again</Button>
          ) : (
            <Button
              variant="quiet"
              disabled={ready !== "ready" || allowance === undefined || revoke.busy}
              onClick={() => {
                grant.setError(null);
                setTried(false);
                setOpen(true);
              }}
            >
              {cta}
            </Button>
          )}
          {allowance && !confirming && <Button type="button" variant="danger" onClick={() => { revoke.setError(null); setConfirming(true); }}>Revoke</Button>}
        </div>
      </div>
      {confirming && allowance && (
        <div role="group" aria-label={`Revoke the ${label} allowance`} className="mt-3 rounded-xl border border-alert/30 bg-alert-soft px-3.5 py-3 text-sm">
          <p className="text-ink">Revoke the {label.toLowerCase()} allowance? It stops paying from it now, and what's left goes back to the company balance.</p>
          <div className="mt-2.5 flex flex-wrap gap-2">
            <Button size="sm" variant="danger" busy={revoke.busy} onClick={() => void revoke.run()}>Revoke</Button>
            <Button size="sm" variant="ghost" disabled={revoke.busy} onClick={() => setConfirming(false)}>Keep it</Button>
          </div>
          {revoke.busy && identity?.kind === "wallet" && <p role="status" className="mt-2 text-xs text-ink-soft">Approve the revoke in your wallet (it asks once). Waiting for the ledger…</p>}
        </div>
      )}
      {revoke.error && <div className="mt-3"><Notice tone="error">{revoke.error}</Notice></div>}
      {readError && allowance !== undefined && <p role="alert" className="mt-2 text-xs text-alert">Couldn't refresh the allowance. {readError}</p>}
      <Sheet
        open={open}
        onClose={() => !grant.busy && setOpen(false)}
        title={`${label}: ${cta.toLowerCase()}`}
        description={grant.busy ? "Working… keep this open until it finishes." : allowance ? "Replaces the current allowance." : "Set aside from your balance until spent or expired."}
        footer={
          <>
            <Button type="button" variant="quiet" disabled={grant.busy} onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" form={formId} busy={grant.busy} disabled={ready !== "ready"}>{cta}</Button>
          </>
        }
      >
        <form
          id={formId}
          noValidate
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            setTried(true);
            if (units && !amountError && !daysError && days !== "") void grant.run(units, Number(days));
          }}
        >
          <div className="grid grid-cols-[1fr_7rem] gap-3">
            <Field label="Amount" error={amountError} hint={<>In the private balance: <Amount units={available} /></>}>
              <Input inputMode="decimal" className="text-right" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" autoFocus disabled={grant.busy} />
            </Field>
            <Field label="Days" error={daysError}>
              <Input inputMode="numeric" className="text-right" value={days} onChange={(e) => setDays(e.target.value.trim())} disabled={grant.busy} />
            </Field>
          </div>
          {grant.busy && (
            <p role="status" className="text-xs text-ink-soft">
              {signingText(identity?.kind, replacing
                ? { proof: "allowance", n: 3, upTo: true, steps: "revoke the old allowance, merge received funds, set the new one" }
                : { proof: "allowance", n: 2, upTo: true, steps: "merge received funds, then set the allowance" })}
            </p>
          )}
          {grant.error && <Notice tone="error">{grant.error}</Notice>}
        </form>
      </Sheet>
    </div>
  );
}

/** The last six calendar months as "YYYY-MM", oldest first. */
function lastSixMonths(now = new Date()): string[] {
  return Array.from({ length: 6 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - 5 + i, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  });
}

export type Payslip = { id: string; amount: string; status: string; tx_hash: string | null; period_label: string; created_at: string };

/** Everyone: my confidential wallet, my pay, withdraw. */
export function Wallet() {
  const { workspace, wallet } = useSession();
  const { balances, error, reload } = useBalances();
  const ws = workspace?.id;
  const payLoad = useLoad(() => (ws ? api<Payslip[]>(`/api/workspaces/${ws}/payroll/mine`) : Promise.resolve([] as Payslip[])), [ws]);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [sendBusy, setSendBusy] = useState(false);
  const refreshing = useAction(async () => {
    await Promise.all([reload(), payLoad.reload()]);
  });
  if (!workspace || !wallet) return null;
  const pay = payLoad.data;
  const months = lastSixMonths();
  const paid = (pay ?? []).filter((p) => p.status === "paid");
  const perMonth = months.map((m) => paid.filter((p) => p.created_at.slice(0, 7) === m).reduce((a, p) => a + BigInt(p.amount), 0n));
  const latest = pay?.[0];
  const paidTotal = paid.reduce((a, p) => a + BigInt(p.amount), 0n);
  return (
    <div>
      <PageHeader
        title="My wallet"
        help="Your balance is decrypted here with keys derived from your Stellar key. On chain, others see that you were paid, not how much."
        actions={
          <>
            <Button variant="quiet" onClick={() => setSendOpen(true)} disabled={!balances?.registered}>Transfer</Button>
            <Button variant="quiet" onClick={() => setWithdrawOpen(true)}>Withdraw</Button>
            <Button variant="ghost" busy={refreshing.busy} onClick={() => void refreshing.run()}>Refresh</Button>
          </>
        }
      />

      <div className="grid grid-cols-1 gap-4 sm:gap-6 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-8">
          <BalanceHero
            title="My balance"
            balanceMeta="Yours, readable only by you and the auditor"
            balances={balances}
            error={error}
            emptyText="Nothing here yet. Your pay and reimbursements land here."
            unregisteredText="Set up your private wallet first. Your pay and reimbursements land here after that."
          />
        </div>
        <section className="surface min-w-0 self-start rounded-[14px] p-5 min-[1600px]:p-6 lg:col-span-4" aria-labelledby="latest-title">
          <PanelTitle id="latest-title" title="Latest pay" />
          {payLoad.error && !pay ? (
            <div className="mt-3"><LoadError what="your pay" error={payLoad.error} onRetry={() => void payLoad.reload()} /></div>
          ) : !pay ? (
            <div className="mt-3"><SkeletonRows rows={3} label="Loading your pay" /></div>
          ) : latest ? (
            <dl className="mt-3 space-y-0 text-sm">
              <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule">
                <dt className="text-ink-soft">{latest.period_label}</dt>
                <dd className="font-medium tabular-nums"><Amount units={latest.amount} /></dd>
              </div>
              <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule">
                <dt className="text-ink-soft">Status</dt>
                <dd><StatusPill status={latest.status} /></dd>
              </div>
              <div className="flex min-h-11 items-center justify-between gap-4 border-b border-rule">
                <dt className="text-ink-soft">On chain</dt>
                <dd>{latest.tx_hash ? <TxLink hash={latest.tx_hash} /> : <span className="text-ink-faint">–</span>}</dd>
              </div>
              <div className="flex min-h-11 items-center justify-between gap-4">
                <dt className="text-ink-soft">Paid in total</dt>
                <dd className="font-medium tabular-nums"><Amount units={paidTotal} /></dd>
              </div>
            </dl>
          ) : (
            <p className="mt-3 text-sm text-ink-soft">No pay yet. Payslips show up here once your company runs payroll.</p>
          )}
        </section>
      </div>

      <section className="mt-10" aria-labelledby="pay-title">
        <PanelTitle id="pay-title" title="My pay" />
        <div className="surface mt-3 rounded-[14px] p-5 min-[1600px]:p-6">
          {pay ? (
            <StackedBars
              months={months}
              series={[{ key: "pay", label: "Pay received", color: "seal" }]}
              values={[perMonth]}
              rangeLabel={`${monthShort(months[0]!, true)} to ${monthShort(months[5]!, true)}`}
              empty={<p className="max-w-[40ch] text-sm text-ink-soft">Your pay appears here, month by month, after your first payslip.</p>}
            />
          ) : payLoad.error ? (
            <p className="text-sm text-ink-soft">Your pay history couldn't be loaded. Try again above.</p>
          ) : (
            <span className="skeleton block h-[208px] rounded-lg" aria-hidden />
          )}
        </div>
        {pay && pay.length > 0 && (
          <div className={`${tableWrap} mt-6`}>
            <table className={tableCls}>
              <thead>
                <tr>
                  <th className={th}>Period</th>
                  <th className={`${th} hidden sm:table-cell`}>Date</th>
                  <th className={`${th} text-right`}>Amount</th>
                  <th className={`${th} hidden sm:table-cell`}>Status</th>
                  <th className={`${th} hidden sm:table-cell`}>On chain</th>
                </tr>
              </thead>
              <tbody>
                {pay.map((p) => (
                  <tr key={p.id} className={rowHover}>
                    <td className={td}>
                      <div className="font-medium">{p.period_label}</div>
                      <div className="text-xs text-ink-faint tabular-nums sm:hidden">{fmtDate(p.created_at)}</div>
                    </td>
                    <td className={`${td} hidden text-ink-soft tabular-nums sm:table-cell`}>{fmtDate(p.created_at)}</td>
                    <td className={`${td} text-right`}>
                      <div className="font-medium tabular-nums"><Amount units={p.amount} /></div>
                      <div className="mt-1 sm:hidden"><StatusPill status={p.status} /></div>
                      {p.tx_hash && <div className="mt-1 text-xs sm:hidden"><TxLink hash={p.tx_hash} label="View transaction" /></div>}
                    </td>
                    <td className={`${td} hidden sm:table-cell`}><StatusPill status={p.status} /></td>
                    <td className={`${td} hidden sm:table-cell`}>{p.tx_hash ? <TxLink hash={p.tx_hash} /> : <span className="text-ink-faint">–</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Sheet
        open={withdrawOpen}
        onClose={() => !withdrawBusy && setWithdrawOpen(false)}
        title="Withdraw"
        description={withdrawBusy ? "Working… keep this open until it finishes." : undefined}
      >
        <WithdrawForm
          balances={balances}
          hint="The amount you withdraw becomes public on chain."
          onBusy={setWithdrawBusy}
          onDone={async () => {
            await reload();
            setWithdrawOpen(false);
          }}
        />
      </Sheet>

      <Sheet
        open={sendOpen}
        onClose={() => !sendBusy && setSendOpen(false)}
        title="Transfer"
        description={sendBusy ? "Working… keep this open until it finishes." : undefined}
      >
        <TransferForm
          balances={balances}
          onBusy={setSendBusy}
          onWithdraw={() => {
            setSendOpen(false);
            setWithdrawOpen(true);
          }}
          onDone={async () => {
            await reload();
            setSendOpen(false);
          }}
        />
      </Sheet>
    </div>
  );
}
