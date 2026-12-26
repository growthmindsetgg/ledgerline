import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Asset, Operation, StrKey } from "@stellar/stellar-sdk";
import { InsufficientBalanceError, formatAmount, horizonUrl, parseAmount, submitOperations, unitsToDecimal, type Allowance, type Balances, type ConfidentialWallet } from "@ledgerline/core";
import { StackedBars } from "../components/charts";
import { ProvePaymentSheet, type ProvablePayment } from "../components/prove-payment";
import {
  Address,
  Amount,
  AmountInput,
  BalanceFigure,
  Button,
  Card,
  Field,
  Input,
  LoadError,
  LockIcon,
  Notice,
  PageHeader,
  PanelTitle,
  PayNotes,
  Sealed,
  Select,
  Sheet,
  SkeletonRows,
  Status,
  StatusPill,
  TxLink,
  colMain,
  colSide,
  cols,
  fmtDate,
  humanError,
  pageGrid,
  parseAmountInput,
  rowHover,
  tableCls,
  tableWrap,
  td,
  th,
  useAction,
  useChanged,
  useConfirm,
  useLoad,
  useRise,
  useToast,
} from "../components/ui";
import { api } from "../lib/api";
import { onLive, sameData } from "../lib/live";
import type { ClaimLite } from "../lib/overview";
import { WAITING_TEXT, balanceHelp, depositMoved, inTurn, paidOn, untilPublic } from "../lib/money";
import { monthOf } from "../lib/month";
import { applyApprovers, approverChanges, finishSealedSetup, startSealedSetup, type ApproverChange } from "../lib/sealed";
import { useSession } from "../lib/session";
import { feesCovered } from "../lib/sponsor";
import { PROOF_WHY, type ProofKind } from "../lib/proof-text";

const LEDGERS_PER_DAY = 17_280; // ~5 s per ledger
const FAUCET_MAX = 10_000n * 10_000_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fmt = (u: bigint) => formatAmount(u);
/** An amount as someone would type it: 100, 12.5. */
const typedAmount = (u: bigint) => unitsToDecimal(u).replace(/\.?0+$/, "");

/** A typed amount in base units; null when empty, not a plain number, or zero. */
function unitsOf(text: string): bigint | null {
  const { value, error } = parseAmountInput(text);
  if (error || !value || value === ".") return null;
  const u = parseAmount(value.replace(/^\./, "0.").replace(/\.$/, ""));
  return u > 0n ? u : null;
}

/**
 * What the person waits through while a money action runs. Counts are the wallet prompts in
 * packages/core/src/wallet.ts (one per transaction), with what each one is for; demo keys sign without
 * asking. An action that makes a proof says why it takes longer (`proof` set to its kind).
 * The sheet around it says to keep it open.
 */
export function signingText(kind: string | undefined, { proof, n, upTo, steps }: { proof: boolean | ProofKind; n: number; upTo: boolean; steps: string }) {
  const count = `${upTo ? "up to " : ""}${n}`;
  const body =
    kind === "wallet"
      ? `Approve in your wallet when it asks (${count} ${n === 1 ? "time" : "times"}: ${steps}).`
      : "This can take up to a minute.";
  const why = typeof proof === "string" ? ` ${PROOF_WHY[proof]}` : proof ? ` ${PROOF_WHY.payment}` : "";
  return `${body}${why}`;
}

/** Nobody can say yet whether the money moved. The form empties, so the same amount isn't one click from going twice. */
class UnsureError extends Error {}
const unsure = (e: unknown) => e instanceof UnsureError || (e instanceof Error && /confirmation timed out/.test(e.message));

/** What a payment is waiting for; after a while also that this isn't the usual wait, and how it ends. */
function Wait({ children }: { children: ReactNode }) {
  const [long, setLong] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setLong(true), 90_000);
    return () => clearTimeout(t);
  }, []);
  return (
    <p role="status" className="mt-2 text-xs text-ink-soft">
      {children}
      {long ? " It is taking longer than usual. If Stellar doesn't answer, this stops after a few minutes and says what happened." : null}
    </p>
  );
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
      // The private balance is known, the public one isn't.
      setError(b.publicProblem ?? null);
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
        setError(b.publicProblem ?? null);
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

/** The hero: the private balance and, when money also sits elsewhere, a breakdown (private, set aside, public). */
export function BalanceHero({
  title,
  balances,
  error,
  parts,
  emptyText = "Nothing here yet. Choose Add funds to start.",
  unregisteredText = "Set up your private wallet to add funds.",
  help = balanceHelp(true),
  children,
}: {
  title: string;
  balances: Balances | null;
  error: string | null;
  /** Extra private holdings beside the balance, e.g. money set aside in allowances. */
  parts?: { label: string; units: bigint | null | undefined }[];
  emptyText?: string;
  unregisteredText?: string;
  /** Who can read the balance; the default is for the owner's own. */
  help?: string;
  children?: ReactNode;
}) {
  const spendable = balances?.registered ? balances.spendable + balances.receiving : null;
  const rises = useRise(spendable);
  const rows: { label: string; units: bigint | null | undefined }[] = [
    // Before the private wallet is set up the balance cannot be read: show a dash, not a zero.
    { label: title === "Private balance" ? "Available" : "Private balance", units: balances ? spendable : undefined },
    ...(parts ?? []),
    { label: "Public balance", units: balances ? balances.publicBalance : undefined },
  ];
  const known = rows.every((r) => r.units !== undefined);
  const total = rows.reduce((a, r) => a + (r.units ?? 0n), 0n);
  // With everything in the private balance the breakdown would only repeat the headline. A part that couldn't be read still shows.
  const elsewhere = rows.slice(1).some((r) => r.units === null || (r.units ?? 0n) > 0n);
  const breakdown = known && (balances?.registered ? elsewhere : total > 0n);
  const hint = known && total === 0n ? (balances && !balances.registered ? unregisteredText : emptyText) : null;
  const share = (v: bigint) => (total > 0n ? Number((v * 10_000n) / total) / 100 : 0);
  return (
    <Card as="section" raised shine={rises} className="h-full" aria-labelledby="balance-title">
      <PanelTitle id="balance-title" title={title} icon={<LockIcon className="size-3.5 text-seal" />} help={help} />
      <BalanceFigure
        className="mt-3"
        units={spendable}
        state={balances ? "Sealed: wallet not set up" : error ? "Sealed: couldn't be read" : "Sealed: decrypting"}
      />
      <p className="mt-1.5 text-sm text-ink-soft empty:hidden">
        {balances && !balances.registered ? (
          <>
            <Link to="/setup" className="text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">Set up your private wallet</Link> to see it.
          </>
        ) : !balances && error ? (
          "Couldn't read the balance."
        ) : !balances ? (
          "Reading the balance…"
        ) : null}
      </p>
      {hint ? <p className="mt-1.5 text-sm text-ink-soft">{hint}</p> : null}
      {children ? <div className="mt-5 flex flex-wrap gap-2">{children}</div> : null}

      {breakdown ? (
        <div className="mt-6 border-t border-rule pt-5">
          <h3 className="sr-only">Where your tUSDC is</h3>
          <div className="flex h-2 gap-0.5 overflow-hidden rounded-full" role="img" aria-label={rows.map((r) => `${r.label} ${share(r.units ?? 0n).toFixed(0)}%`).join(", ")}>
            {rows.map((r, i) =>
              (r.units ?? 0n) > 0n ? (
                <span key={r.label} className={`bar-grow-x h-full ${LEGEND_BG[i % LEGEND_BG.length]}`} style={{ width: `${share(r.units ?? 0n)}%`, animationDelay: `${i * 30}ms` }} />
              ) : null,
            )}
          </div>
          <ul className="m-0 mt-3 list-none p-0">
            {rows.map((r, i) => (i > 0 && r.units === 0n ? null : (
              <li key={r.label} className="flex min-h-11 items-center gap-2.5 border-b border-rule text-sm last:border-b-0">
                <span className={`size-2 shrink-0 rounded-[2px] ${LEGEND_BG[i % LEGEND_BG.length]}`} aria-hidden />
                <span className="min-w-0 flex-1 text-ink-soft">{r.label}</span>
                <span className="text-right font-medium tabular-nums">{r.units === null ? <span className="text-ink-faint">Couldn't read it</span> : <Amount units={r.units} />}</span>
              </li>
            )))}
            {/* No total while one of them couldn't be read: it would be too low. */}
            {rows.every((r) => r.units !== null) ? (
              <li className="flex min-h-11 items-center gap-2.5 text-sm font-medium">
                <span className="size-2 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1">Total</span>
                <Amount units={total} className="text-right" />
              </li>
            ) : null}
          </ul>
        </div>
      ) : null}
      {error && <div className="mt-5"><Notice tone="error">{error}</Notice></div>}
    </Card>
  );
}

/**
 * One amount and its action. The amount is checked as typed (no silent rewriting) and against `check`
 * before anything is sent; while the action runs, `busyText` says what is happening. With `formId` it draws
 * no button and no failure: the sheet around it has both, right above and in its footer.
 */
function AmountForm({
  label,
  action,
  cta,
  hint,
  primary = false,
  check,
  others,
  busyText,
  onBusy,
  blocked = false,
  fill,
  wallet,
  text,
  onText,
  formId,
  onFailed,
}: {
  label: string;
  action: (units: bigint) => Promise<unknown>;
  cta: string;
  hint?: ReactNode;
  primary?: boolean;
  /** An error sentence if this amount can't be used, else null. */
  check?: (units: bigint) => string | null;
  /** Asked when they press the button: are the other fields right? Each says on its own field what is missing. */
  others?: () => boolean;
  busyText?: ReactNode;
  onBusy?: (busy: boolean) => void;
  /** Another action in the same sheet is running. */
  blocked?: boolean;
  /** An amount to put in the field, each time a new object is passed (e.g. what the step before made available). */
  fill?: { units: bigint } | null;
  /** The wallet that signs this: the action waits for whatever that wallet is still doing. */
  wallet?: ConfidentialWallet;
  /** The typed text, when the page keeps it (to carry it over to another form). */
  text?: string;
  onText?: (text: string) => void;
  formId?: string;
  onFailed?: (failed: { text: string; tx: string | null } | null) => void;
}) {
  const id = useId();
  const [own, setOwn] = useState("");
  const v = text ?? own;
  const setV = onText ?? setOwn;
  useEffect(() => {
    if (fill) setV(typedAmount(fill.units));
  }, [fill]); // eslint-disable-line react-hooks/exhaustive-deps
  const [tried, setTried] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const typed = parseAmountInput(v).error;
  const units = typed ? null : unitsOf(v);
  const a = useAction(async (u: bigint) => {
    onBusy?.(true);
    try {
      await (wallet ? inTurn(wallet, () => action(u), setWaiting) : action(u));
      setV("");
      setTried(false);
    } catch (e) {
      if (unsure(e)) {
        setV("");
        setTried(false);
      }
      throw e;
    } finally {
      onBusy?.(false);
    }
  });
  const failed = useRef(onFailed);
  failed.current = onFailed;
  useEffect(() => failed.current?.(a.error ? { text: a.error, tx: a.tx } : null), [a.error, a.tx]);
  // Not while it runs: the money has left the balance by then, so a payment that worked would look like a mistake.
  const fieldError = a.busy ? null : (typed ?? (units ? (check?.(units) ?? null) : tried ? "Enter an amount above 0." : null));
  const describedBy = [fieldError ? `${id}-err` : null, hint ? `${id}-hint` : null].filter(Boolean).join(" ") || undefined;
  return (
    <form
      id={formId}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        const othersFine = others?.() ?? true;
        if (units && !check?.(units) && othersFine && !blocked) void a.run(units);
      }}
    >
      <label className="block text-[13px] font-medium text-ink-soft" htmlFor={`${id}-amt`}>{label}</label>
      {/* On a phone the button goes under the field and what is said about it, over the full width. */}
      <div className={`mt-1.5 grid grid-cols-1 gap-x-2 ${formId ? "" : "sm:grid-cols-[minmax(0,1fr)_auto]"}`}>
        <AmountInput
          id={`${id}-amt`}
          value={v}
          onChange={(e) => setV(e.target.value)}
          aria-invalid={fieldError ? true : undefined}
          aria-describedby={describedBy}
          disabled={a.busy || blocked}
        />
        <div className={formId ? "" : "sm:col-span-2 sm:row-start-2"}>
          {fieldError && <p id={`${id}-err`} role="alert" className="mt-1 text-xs text-alert">{fieldError}</p>}
          {hint && <p id={`${id}-hint`} className="mt-1 text-xs text-ink-faint">{hint}</p>}
          {a.busy && (waiting || busyText) ? <Wait>{waiting ? WAITING_TEXT : busyText}</Wait> : null}
        </div>
        {formId ? null : (
          <Button variant={primary ? "primary" : "quiet"} className="whitespace-nowrap max-sm:mt-4 max-sm:min-h-11 sm:col-start-2 sm:row-start-1" busy={a.busy} disabled={blocked}>{cta}</Button>
        )}
      </div>
      {a.error && !formId ? <div className="mt-4"><Notice tone="error" tx={a.tx}>{a.error}</Notice></div> : null}
    </form>
  );
}

const privateTotal = (b: Balances | null) => (b?.registered ? b.spendable + b.receiving : null);

/** The withdraw sheet body, shared by Treasury, My wallet and the employee Overview. */
export function WithdrawForm({ balances, onDone, onBusy, hint, start }: { balances: Balances | null; onDone: () => Promise<void>; onBusy: (b: boolean) => void; hint: string; /** An amount to start with. */ start?: bigint }) {
  const { wallet, identity } = useSession();
  const toast = useToast();
  const [fill] = useState(() => (start ? { units: start } : null));
  const [updating, setUpdating] = useState(false);
  const avail = privateTotal(balances);
  if (balances && !balances.registered)
    return (
      <Notice>
        You don't have a private wallet yet, so there is nothing to withdraw. <Link to="/setup" className="text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">Set up wallet</Link>
      </Notice>
    );
  return (
    <AmountForm
      wallet={wallet ?? undefined}
      label="Amount"
      cta="Withdraw"
      primary
      hint={<>Available: <Amount units={avail} />. {hint}</>}
      check={(u) => (avail === null ? "Still reading your balance. Try again in a moment." : u > avail ? `You have ${fmt(avail)} tUSDC in the private balance. Enter that or less.` : null)}
      busyText={updating ? "Withdrawn. Updating your public balance…" : signingText(identity?.kind, { proof: "withdrawal", n: 3, upTo: true, steps: "a one-time setup if needed, collecting money you received, the withdrawal" })}
      onBusy={onBusy}
      fill={fill}
      action={async (u) => {
        const before = (await wallet!.publicBalance().catch(() => null)) ?? balances?.publicBalance ?? 0n;
        const tx = await wallet!.withdraw(u);
        toast({ text: `Withdrew ${fmt(u)} tUSDC to your public balance. That amount is now public.`, tx });
        setUpdating(true);
        try {
          await untilPublic(wallet!, (now) => now >= before + u);
          await onDone();
        } finally {
          setUpdating(false);
        }
      }}
    />
  );
}

interface TeamMember { user_id: string; display_name: string; role: string; status: string; onchain_status: string }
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
  const [amount, setAmount] = useState(""); // kept when switching between the two ways
  /** They typed an amount for a private payment, then switched to a public one. */
  const [madePublic, setMadePublic] = useState(false);
  // While a send runs, nothing else in this form may start another transaction from the same account.
  const [busy, setBusy] = useState(false);
  const busyNow = (b: boolean) => {
    setBusy(b);
    onBusy(b);
  };
  const [to, setTo] = useState("");
  const [address, setAddress] = useState("");
  const [memo, setMemo] = useState("");
  /** They pressed Send: say on its own field what is still missing. */
  const [tried, setTried] = useState(false);
  const ws = workspace?.id;
  const team = useLoad(() => (ws ? api<TeamMember[]>(`/api/workspaces/${ws}/members`) : Promise.resolve([] as TeamMember[])), [ws]);
  // The team list has no addresses for an employee, so the chosen person's is asked for. It says whose it is: while
  // another choice loads, the last one's address must not be paid.
  const wanted = useLoad(
    async () => (ws && to ? { user: to, ...(await api<{ address: string }>(`/api/workspaces/${ws}/members/${to}/address`)) } : null),
    [ws, to],
    { live: false },
  );
  if (!workspace || !wallet || !identity) return null;
  const mates = (team.data ?? []).filter(
    (m) => m.user_id !== workspace.me.user_id && m.status === "active" && m.role !== "auditor" && m.onchain_status === "registered",
  );
  const mate = mates.find((m) => m.user_id === to);
  const mateAddress = mate && wanted.data?.user === mate.user_id ? wanted.data.address : null;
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
  const memoError = new TextEncoder().encode(memo.trim()).length > 28 ? "A memo can be 28 characters at most." : null;
  const [code, issuer] = workspace.deployments.underlying.asset.split(":") as [string, string];
  const asset = new Asset(code, issuer);
  const modes: { id: SendMode; label: string }[] = [
    { id: "teammate", label: "Teammate (private)" },
    { id: "address", label: "Any address (public)" },
  ];

  return (
    <div className="space-y-5">
      <fieldset>
        <legend className="text-[13px] font-medium text-ink-soft">Send</legend>
        <div className="seg-track mt-1.5 grid w-full grid-cols-2 rounded-[10px] bg-lift p-0.5">
          {modes.map((m) => (
            <label
              key={m.id}
              className={`choice-key flex min-h-9 cursor-pointer items-center justify-center rounded-lg px-1.5 text-center text-[13px] font-medium transition-colors max-sm:min-h-10 sm:text-sm duration-[120ms] ${
                mode === m.id ? "seg-key bg-lift-2 text-ink" : "text-ink-soft hover:text-ink"
              }`}
            >
              <input type="radio" name={modeName} data-autofocus={mode === m.id || undefined} className="sr-only" checked={mode === m.id} disabled={busy} onChange={() => { setMode(m.id); setTried(false); setMadePublic(m.id === "address" && amount.trim() !== ""); }} />
              {m.label}
            </label>
          ))}
        </div>
      </fieldset>

      {mode === "teammate" ? (
        <>
          <Field
            label="Teammate"
            error={!tried || busy ? null : !mate ? "Choose a teammate first." : !mateAddress && !wanted.error ? "Still looking up their wallet. Try again in a moment." : null}
            hint={
              team.data && mates.length === 0
                ? "Nobody else here has set up a private wallet yet."
                : mateAddress
                  ? `Goes to their wallet, ${mateAddress.slice(0, 4)}…${mateAddress.slice(-4)}.`
                  : undefined
            }
          >
            <Select value={to} onChange={(e) => setTo(e.target.value)} disabled={!team.data || busy}>
              <option value="">{team.data ? "Choose a teammate" : "Loading the team…"}</option>
              {mates.map((m) => (
                <option key={m.user_id} value={m.user_id}>
                  {m.display_name}, {m.role}
                </option>
              ))}
            </Select>
          </Field>
          {team.error && <LoadError what="the team" error={team.error} onRetry={() => void team.reload()} />}
          {mate && wanted.error && <LoadError what="their wallet" error={wanted.error} onRetry={() => void wanted.reload()} />}
          {/* The keys keep the two forms apart: an error of a private payment must not show under the public one. */}
          <AmountForm
            key="teammate"
            wallet={wallet}
            text={amount}
            onText={setAmount}
            label="Amount"
            cta="Send privately"
            primary
            hint={
              <>
                Available: <Amount units={avail} />. The amount stays private.
              </>
            }
            check={(u) => (avail !== null && u > avail ? `You have ${fmt(avail)} tUSDC in the private balance. Enter that or less.` : null)}
            others={() => {
              setTried(true);
              return !!mate && !!mateAddress;
            }}
            busyText={signingText(identity.kind, { proof: "payment", n: 2, upTo: true, steps: "collecting money you received if needed, then the payment" })}
            onBusy={busyNow}
            action={async (u) => {
              const name = mate!.display_name;
              const tx = await wallet.pay(mateAddress!, u);
              toast({ text: `Sent ${fmt(u)} tUSDC to ${name}. The amount stays private.`, tx });
              setTried(false);
              await onDone();
            }}
          />
        </>
      ) : (
        <>
          <Field label="Stellar address" error={addrError ?? (tried && !busy && !addr ? "Enter the Stellar address to send to." : null)}>
            <Input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="G…" autoComplete="off" spellCheck={false} disabled={busy} className="font-mono text-[13px]" />
          </Field>
          <Field
            label="Memo"
            optional
            hint="Sending to an exchange? Paste the memo it gave you, or the money may not reach your account there. Anyone can read it."
            error={memoError}
          >
            <Input value={memo} onChange={(e) => setMemo(e.target.value)} autoComplete="off" spellCheck={false} disabled={busy} />
          </Field>
          {madePublic && <Notice>This is a public payment now. Anyone can see the amount and both addresses. To keep the amount private, choose Teammate (private).</Notice>}
          <AmountForm
            key="address"
            wallet={wallet}
            text={amount}
            onText={setAmount}
            label="Amount"
            cta="Send publicly"
            primary
            hint={
              <>
                Available in public: <Amount units={pub} />. Anyone can see this payment.
                {onWithdraw ? (
                  <>
                    {" "}
                    Need more?{" "}
                    <button type="button" disabled={busy} onClick={() => !busy && onWithdraw()} className="font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">
                      Withdraw
                    </button>{" "}
                    first.
                  </>
                ) : null}
              </>
            }
            check={(u) =>
              pub === null || pub === 0n
                ? "You have no public tUSDC. Withdraw from your private balance first."
                : u > pub
                  ? `You have ${fmt(pub)} public tUSDC. Enter that or less, or withdraw more first.`
                  : null
            }
            others={() => {
              setTried(true);
              return !!addr && !addrError && !memoError;
            }}
            busyText={signingText(identity.kind, { proof: false, n: 1, upTo: false, steps: "the payment" })}
            onBusy={busyNow}
            action={async (u) => {
              const line = await trustlineOf(addr, asset, wallet.net);
              if (line === undefined) throw new Error("That account doesn't exist on Stellar testnet yet, so it can't receive money. Check the address with them.");
              if (line === null) throw new Error("That account can't receive tUSDC yet. Ask them to add the tUSDC asset in their wallet, then send again.");
              if (!line.authorized) throw new Error("That account isn't allowed to receive tUSDC, so nothing was sent.");
              const r = await submitOperations(wallet.signer, [Operation.payment({ destination: addr, asset, amount: unitsToDecimal(u) })], wallet.net, memo.trim());
              toast({ text: `Sent ${fmt(u)} tUSDC to ${addr.slice(0, 4)}…${addr.slice(-4)}. Anyone can see this payment.`, tx: r.hash });
              setTried(false);
              if (pub !== null) await untilPublic(wallet, (now) => now <= pub - u);
              await onDone();
              setAddress("");
              setMemo("");
              setMadePublic(false);
            }}
          />
        </>
      )}
    </div>
  );
}

/**
 * The account that pays the team's network fees (apps/api/src/sponsor.ts), and when it needs a top-up.
 * On Settings; Treasury passes `onlyLow` and shows it only when it needs money.
 */
export function NetworkFees({ wsId, onlyLow = false }: { wsId: string; onlyLow?: boolean }) {
  const { data, error, reload } = useLoad(() => api<{ sponsor: { address: string; spare: string; low: boolean } | null }>(`/api/workspaces/${wsId}/sponsor`), [wsId]);
  const s = data?.sponsor;
  if (onlyLow && !s?.low) return null;
  return (
    <Card as="section" aria-labelledby="fees-title">
      <PanelTitle
        id="fees-title"
        title="Network fees"
        help="Stellar charges a small fee in XLM, its own coin. Your company pays it, so your team never needs XLM. This account can only pay fees."
      />
      {error && !data ? (
        <div className="mt-3"><LoadError what="the fee account" error={error} onRetry={() => void reload()} /></div>
      ) : !data ? (
        <div className="mt-3"><SkeletonRows rows={1} label="Loading the fee account" /></div>
      ) : !s ? (
        <p className="mt-2 text-sm text-ink-soft">Your company pays these for your team. This starts when the first person joins.</p>
      ) : (
        <>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-x-6 gap-y-1 text-sm">
            <span className="text-ink-soft">Your company pays these for your team</span>
            <span className="font-medium tabular-nums">{Number(BigInt(s.spare) / 10_000_000n).toLocaleString("en-US")} XLM left</span>
          </div>
          {s.low && (
            <div className="mt-3">
              <Notice tone="error">
                Running low. Send XLM to <span className="font-mono text-xs break-all">{s.address}</span> so your team can keep cashing out without XLM of their own.
              </Notice>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

/** After Add funds failed: did the money move? Asked a few times, because the balances trail the network. */
async function whereDeposit(wallet: ConfidentialWallet, before: Balances | null, units: bigint) {
  let moved: ReturnType<typeof depositMoved> = "unknown";
  for (let i = 0; before && i < 4; i++) {
    await sleep(2000);
    const now = await wallet.balances().catch(() => null);
    moved = now ? depositMoved(before, now, units) : "unknown";
    if (moved === "yes") break;
  }
  return moved;
}

/** Owner: the private balance, faucet, wrap/unwrap, and the money set aside for automatic payments. */
export function Treasury() {
  const { workspace, wallet, identity } = useSession();
  const toast = useToast();
  const { balances, error, reload } = useBalances();
  const [fundOpen, setFundOpen] = useState(false);
  /** After step 1 of Add funds: what step 2 can move, already filled in. */
  const [toMove, setToMove] = useState<{ units: bigint } | null>(null);
  const [faucetBusy, setFaucetBusy] = useState(false);
  const [wrapBusy, setWrapBusy] = useState(false);
  /** Add funds stopped between its two transactions: this much is in the private balance, still to be collected. */
  const [unfinished, setUnfinished] = useState<bigint | null>(null);
  const [checking, setChecking] = useState(false);
  const [wrapFailed, setWrapFailed] = useState<{ text: string; tx: string | null } | null>(null);
  const wrapForm = useId();
  const [finishWaiting, setFinishWaiting] = useState(false);
  const closeFund = () => {
    setToMove(null);
    setUnfinished(null);
    finish.setError(null);
    setWrapFailed(null);
    setFundOpen(false);
  };
  const finish = useAction(async (u: bigint) => {
    const tx = await inTurn(wallet!, () => wallet!.merge(), setFinishWaiting);
    toast({ text: `Added ${fmt(u)} tUSDC to the private balance.`, tx: tx ?? undefined });
    await reload();
    closeFund();
  });
  const fundBusy = faucetBusy || wrapBusy || finish.busy;
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const [allow, setAllow] = useState<Record<string, { a: Allowance | null | undefined; failed: boolean }>>({});
  const seen = useCallback(
    (label: string) => (a: Allowance | null | undefined, failed: boolean) =>
      setAllow((m) => (m[label]?.a === a && m[label]?.failed === failed ? m : { ...m, [label]: { a, failed } })),
    [],
  );
  const seenPayroll = useCallback((a: Allowance | null | undefined, f: boolean) => seen("Payroll")(a, f), [seen]);
  const seenSealed = useCallback((a: Allowance | null | undefined, f: boolean) => seen("Sealed claims")(a, f), [seen]);
  const seenExpense = useCallback((a: Allowance | null | undefined, f: boolean) => seen("Expenses")(a, f), [seen]);
  // "Add funds" elsewhere links here with ?add=1: open the dialog once, then take it out of the address.
  const [params, setParams] = useSearchParams();
  const asked = params.get("add") === "1" && !!workspace && !!wallet && !!identity;
  const isOwner = workspace?.me.role === "owner";
  useEffect(() => {
    if (!asked) return;
    if (isOwner) setFundOpen(true);
    setParams((p) => { const next = new URLSearchParams(p); next.delete("add"); return next; }, { replace: true, preventScrollReset: true });
  }, [asked, isOwner, setParams]);
  if (!workspace || !wallet || !identity) return null;
  const changed = async () => {
    await reload();
  };
  // One line for all allowances (the card beside lists each): unknown while any is still being read, a dash if one can't be.
  const asides = ["Payroll", "Expenses", ...(workspace.sealed?.status === "ready" ? ["Sealed claims"] : [])].map((l) => allow[l]);
  const setAside = asides.some((s) => s?.failed && s.a === undefined) ? null : asides.some((s) => !s || s.a === undefined) ? undefined : asides.reduce((sum, s) => sum + (s?.a?.v ?? 0n), 0n);
  const pub = !balances || (balances.publicProblem && balances.publicBalance === null) ? null : (balances.publicBalance ?? 0n);
  return (
    <div>
      <PageHeader
        title="Treasury"
        actions={<Button variant="quiet" onClick={() => setWithdrawOpen(true)} disabled={balances?.registered === false}>Withdraw</Button>}
        primary={<Button onClick={() => setFundOpen(true)}>Add funds</Button>}
      />

      <div className={pageGrid}>
        <div className={colMain}>
          <BalanceHero
            title="Private balance"
            balances={balances}
            error={error}
            parts={[{ label: "Set aside for automatic payments", units: setAside }]}
          />
        </div>
        <div className={colSide}>
          <Card as="section" aria-labelledby="allow-title">
            <PanelTitle
              id="allow-title"
              title="Automatic payments"
              help="Set money aside once, and pay or approved claims go out without your signature. Take it back any time."
            />
            <div className="mt-2 divide-y divide-rule">
              <AllowanceRow label="Payroll" spender={workspace.payrollOperator} ready={workspace.operatorsStatus} available={privateTotal(balances)} onChanged={changed} onLoaded={seenPayroll} />
              <AllowanceRow label="Expenses" spender={workspace.expenseOperator} ready={workspace.operatorsStatus} available={privateTotal(balances)} onChanged={changed} onLoaded={seenExpense} />
              {/* Optional and off for most companies: tucked away until it is on. */}
              {workspace.sealed?.status === "ready" ? (
                <SealedClaims available={privateTotal(balances)} onChanged={changed} onLoaded={seenSealed} />
              ) : (
                <details className="pt-3">
                  <summary className="cursor-pointer text-[13px] text-ink-soft hover:text-ink">Advanced</summary>
                  <SealedClaims available={privateTotal(balances)} onChanged={changed} onLoaded={seenSealed} />
                </details>
              )}
            </div>
          </Card>
          <NetworkFees wsId={workspace.id} onlyLow />
        </div>
      </div>

      <Sheet
        open={fundOpen}
        onClose={() => !fundBusy && closeFund()}
        title="Add funds"
        description={fundBusy ? "Working… keep this open until it finishes." : undefined}
        error={finish.error ? `${finish.error} The money is still safe in your private balance.` : wrapFailed?.text}
        tx={finish.error ? finish.tx : wrapFailed?.tx}
        footer={
          <>
            <Button variant="quiet" className="max-sm:basis-20!" disabled={fundBusy} onClick={closeFund}>Cancel</Button>
            {/* Yellow once there is something to add; before that, asking for test dollars is the step to take. */}
            <Button type="submit" form={wrapForm} className="max-sm:basis-auto!" variant={pub === 0n || unfinished !== null ? "quiet" : "primary"} busy={wrapBusy} disabled={faucetBusy || finish.busy}>Add to private balance</Button>
          </>
        }
      >
        <div className="space-y-6">
          <AmountForm
            label="1. Get test dollars"
            cta="Request tUSDC"
            primary={pub === 0n && unfinished === null}
            hint="Free, up to 10,000 at a time."
            check={(u) => (u > FAUCET_MAX ? "Request at most 10,000 tUSDC at a time." : null)}
            busyText="This can take up to a minute."
            onBusy={setFaucetBusy}
            blocked={wrapBusy || finish.busy}
            action={async (u) => {
              const before = balances?.publicBalance ?? null;
              const r = await api<{ tx: string }>("/api/chain/faucet", { body: { address: identity.publicKey, amount: unitsToDecimal(u) } });
              toast({ text: `${fmt(u)} test tUSDC arrived in your public balance.`, tx: r.tx });
              // Horizon trails the ledger by a few seconds: wait for the public balance to move.
              let now: bigint | null = null;
              for (let i = 0; i < 8; i++) {
                const b = await reload();
                if (b) now = b.publicBalance;
                if (b && b.publicBalance !== before) break;
                await sleep(2000);
              }
              if (now) setToMove({ units: now });
            }}
          />
          <div className="space-y-4 border-t border-rule pt-5">
            {unfinished !== null && (
              <Notice>
                <p>
                  {fmt(unfinished)} tUSDC left your public balance and is safe in your private balance. One step is left before you can pay with it. Don't add it again: finish here, or your next payment does it for you.
                </p>
                <div className="mt-2.5">
                  <Button size="sm" busy={finish.busy} disabled={faucetBusy || wrapBusy} onClick={() => void finish.run(unfinished)}>Finish</Button>
                </div>
                {finish.busy && <p className="mt-2 text-xs">{finishWaiting ? WAITING_TEXT : signingText(identity.kind, { proof: false, n: 1, upTo: false, steps: "adding the money to the private balance" })}</p>}
              </Notice>
            )}
            <AmountForm
              wallet={wallet}
              label="2. Move into your private balance"
              cta="Add to private balance"
              formId={wrapForm}
              onFailed={setWrapFailed}
              hint={<>Available: <Amount units={balances ? pub : null} />. This amount is public; what you pay out isn't.</>}
              check={(u) =>
                pub !== null && u > pub ? (pub > 0n ? `You have ${fmt(pub)} public tUSDC. Enter that or less.` : "You have no public tUSDC yet. Request some above first.") : null
              }
              busyText={checking ? "That didn't finish. Checking where the money is…" : signingText(identity.kind, { proof: false, n: 2, upTo: false, steps: "moving the money, then adding it to the private balance" })}
              onBusy={setWrapBusy}
              blocked={faucetBusy || finish.busy}
              fill={toMove}
              action={async (u) => {
                finish.setError(null); // about the last amount, not this one
                const before = await wallet.balances().catch(() => balances);
                try {
                  const r = await wallet.deposit(u);
                  toast({ text: `Added ${fmt(u)} tUSDC to the private balance.`, tx: r.depositTx });
                } catch (e) {
                  // deposit() checks the public balance, not the private one.
                  if (e instanceof InsufficientBalanceError) throw new Error(`You have ${fmt(e.available)} public tUSDC. Enter that or less.`);
                  // Two transactions: the first moves the money, the second makes it ready to pay with. Say how far it got.
                  setChecking(true);
                  const moved = await whereDeposit(wallet, before, u).finally(() => setChecking(false));
                  if (moved === "no") throw new Error(`${humanError(e)} The money is still in your public balance.`, { cause: e });
                  if (moved === "unknown") throw new UnsureError("This didn't finish, and we can't tell yet whether the money left your public balance. It is safe in one of your two balances. Wait a minute, then reload the page and check both before you add it again.", { cause: e });
                  await reload();
                  setUnfinished(u);
                  return;
                }
                await reload();
                closeFund();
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
  const [waiting, setWaiting] = useState(false);
  const contract = workspace?.sealed?.status === "ready" ? workspace.sealed.contract : null;
  const check = useCallback(async () => {
    if (wallet && workspace && contract) setChanges(await approverChanges(wallet, workspace, contract));
  }, [wallet, workspace, contract]);
  useEffect(() => {
    check().catch((e) => console.error(e)); // only an update offer: the contract enforces its own list
  }, [check]);
  const finish = async (c: string, reviewed: ApproverChange[]) => {
    await inTurn(wallet!, () => finishSealedSetup(wallet!, workspace!, c, reviewed), setWaiting);
    setReview(null);
    toast({ text: "Sealed claims and pay are on. Next, set money aside for them." });
    await refresh();
  };
  const setup = useAction(async () => {
    const started = await inTurn(wallet!, () => startSealedSetup(wallet!, workspace!), setWaiting);
    if (started.changes.length === 0) await finish(started.contract, []);
    else {
      confirm.setError(null);
      setReview({ contract: started.contract, changes: started.changes, setup: true });
    }
  });
  const confirm = useAction(async () => {
    if (!review) return;
    if (review.setup) return finish(review.contract, review.changes);
    await inTurn(wallet!, () => applyApprovers(wallet!, workspace!, review.contract, review.changes), setWaiting);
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
      description="Approvers can approve claims that then get paid. Check each address with the person before you sign."
      error={confirm.error}
      tx={confirm.tx}
      footer={
        <>
          <Button variant="quiet" disabled={confirm.busy} onClick={() => setReview(null)}>Cancel</Button>
          <Button busy={confirm.busy} onClick={() => void confirm.run()}>
            {`Sign ${review?.changes.length ?? 0} change${review?.changes.length === 1 ? "" : "s"}`}
          </Button>
        </>
      }
    >
      {review && (
        <div className="space-y-4">
          <ApproverChangeList changes={review.changes} />
          {review.setup && <p className="text-xs leading-relaxed text-ink-soft">Sealed claims turn on once you sign.</p>}
          {confirm.busy && waiting && <p role="status" className="text-xs text-ink-soft">{WAITING_TEXT}</p>}
        </div>
      )}
    </Sheet>
  );
  if (!contract)
    return (
      <div className="py-4 last:pb-0">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4">
          <h3 className="text-sm font-medium">Sealed claims and pay</h3>
          <Button variant="quiet" busy={setup.busy} disabled={workspace.operatorsStatus !== "ready"} onClick={() => void setup.run()}>Turn on</Button>
        </div>
        <p className="mt-1 text-sm text-ink-soft">
          {setup.busy
            ? waiting
              ? WAITING_TEXT
              : identity?.kind === "wallet"
              ? "Approve the setup in your wallet. Then you check who can approve claims."
              : "This takes about a minute."
            : "You approve each pay run, and each claim that needs a look, once. Then only those people can be paid, and only those amounts. Claims within your limits are still paid automatically. Not audited yet."}
        </p>
        {setup.error && <div className="mt-3"><Notice tone="error" tx={setup.tx}>{setup.error}</Notice></div>}
        {sheet}
      </div>
    );
  return (
    <div>
      <AllowanceRow label={workspace.sealed?.payroll ? "Sealed claims and pay" : "Sealed claims"} turnOn="Set money aside" off="Nothing set aside" spender={contract} ready="ready" available={available} onChanged={onChanged} onLoaded={onLoaded} />
      {changes.length > 0 && (
        <div className="mb-4">
          <Notice tone="warn">
            <p>{changes.map((c) => `${c.name} ${c.allowed ? "can't approve sealed claims yet" : "can still approve sealed claims"}`).join(". ")}.</p>
            <Button size="sm" variant="quiet" className="mt-2.5" onClick={() => { confirm.setError(null); setReview({ contract, changes, setup: false }); }}>Update approvers</Button>
          </Notice>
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
          <div className="mt-2"><Address value={c.address} /></div>
        </li>
      ))}
    </ul>
  );
}

/** Money set aside for one kind of automatic payment: an on-chain allowance that only that payer can spend, up to the amount and until the date. */
function AllowanceRow({
  label,
  turnOn = "Turn on",
  off = "Off",
  spender,
  ready,
  available,
  onChanged,
  onLoaded,
}: {
  label: string;
  /** The button and the state while nothing is set aside. */
  turnOn?: string;
  off?: string;
  spender: string;
  ready: string;
  /** The private balance (spendable + received), or null if unknown. */
  available: bigint | null;
  onChanged: () => Promise<void>;
  onLoaded?: (a: Allowance | null | undefined, failed: boolean) => void;
}) {
  const { wallet, identity, workspace } = useSession();
  const toast = useToast();
  const [allowance, setAllowance] = useState<Allowance | null | undefined>(undefined);
  const [readError, setReadError] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [days, setDays] = useState("30");
  const [tried, setTried] = useState(false);
  const [open, setOpen] = useState(false);
  const [ask, askDialog] = useConfirm();
  const [waiting, setWaiting] = useState(false);
  const known = useMemo(() => (allowance === undefined ? null : [allowance]), [allowance]);
  const flash = useChanged(known, () => "it", (a) => (a ? `${a.v} ${a.status}` : "off")).size > 0;
  /** One read of the allowance; undefined when the read failed (never shown as "Off"). */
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
        ? `You have ${fmt(room)} tUSDC in the private balance${replacing ? ", counting what's set aside now" : ""}. Enter that or less.`
        : null
      : tried
        ? "Enter an amount above 0."
        : null);
  const daysError = days === "" ? (tried ? "Enter a number of days." : null) : /^\d+$/.test(days) && Number(days) > 0 ? null : "Enter whole days, 1 or more.";

  const grant = useAction(async (u: bigint, d: number) => {
    if (!wallet) return;
    let granted = false;
    let revoked = false;
    let replaced: bigint | null = null;
    changing.current = true;
    try {
      // One allowance per operator, so the old one is revoked first. Read it fresh: the page may be behind.
      const tx = await inTurn(
        wallet,
        async () => {
          const old = await wallet.delegation(spender);
          if (old) {
            replaced = old.v;
            await wallet.revokeSpender(spender);
            revoked = true;
          }
          const latest = await wallet.client.latestLedger();
          return wallet.setSpender(spender, u, latest + Math.round(d * LEDGERS_PER_DAY));
        },
        setWaiting,
      );
      granted = true;
      setAmount("");
      setTried(false);
      setAllowance(undefined); // "Reading…" until the RPC catches up, instead of a stale "Off"
      toast({ text: `${label}: ${fmt(u)} tUSDC set aside for ${d} ${d === 1 ? "day" : "days"}.`, tx });
      setOpen(false);
      await onChanged();
    } catch (e) {
      if (revoked && !granted) throw new Error(`${humanError(e)} What was set aside before is back in the private balance. Set the new amount again.`);
      throw e;
    } finally {
      if (!granted) await load(); // if the revoke landed but the grant failed, show that there is no allowance now
      else
        for (let i = 0; i < 8; i++) {
          const a = await read();
          // A node that is behind still reports the allowance just replaced: wait for the new one, which may
          // already be smaller than what was set aside.
          if ((a && (a.v === u || a.v !== replaced)) || i === 7) {
            if (a !== undefined) setAllowance(a);
            break;
          }
          await sleep(1500);
        }
      changing.current = false;
      // Claims that were waiting for this money. Only now, as the server reads the chain itself; it also
      // tries every minute, so nothing waits for this call and a failure needs no message.
      if (granted && workspace && spender !== workspace.payrollOperator)
        void api(`/api/workspaces/${workspace.id}/expenses/pay-waiting`, { method: "POST" }).catch(() => {});
    }
  });
  const revoke = useAction(async () => {
    if (!wallet) return;
    // Read now: an automatic payment may have gone out since the question was asked.
    const now = await read();
    const left = now === undefined ? null : now ? now.v : null;
    changing.current = true;
    const tx = await inTurn(wallet, () => wallet.revokeSpender(spender), setWaiting).catch((e: unknown) => {
      changing.current = false;
      throw e;
    });
    // The transaction landed, so the allowance is gone even if the RPC still reports it for a few seconds.
    setAllowance(null);
    toast({ text: `${label}: automatic payments are off.${left !== null ? ` ${fmt(left)} tUSDC went back to the private balance.` : ""}`, tx });
    await onChanged();
    for (let i = 0; i < 10; i++) {
      const a = await read();
      if (a === null) break;
      await sleep(1500);
    }
    changing.current = false;
  });
  const cta = allowance ? "Change" : turnOn;
  const formId = `grant-${spender}`;
  return (
    <div className={`py-2 last:pb-0 ${flash ? "row-changed" : ""}`}>
      <div className="-mx-2 grid min-h-14 grid-cols-[minmax(0,1fr)_auto] items-center gap-4 rounded-lg px-2 py-1.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h3 className="text-sm font-medium">{label}</h3>
            {ready !== "ready" ? <StatusPill status={ready.startsWith("failed") ? "failed" : ready} /> : allowance ? <StatusPill status={allowance.status} /> : null}
          </div>
          <div className="mt-1 text-sm text-ink-soft">
            {readError && allowance === undefined ? (
              <span className="text-alert">Couldn't check this.</span>
            ) : allowance === undefined ? (
              "Reading…"
            ) : allowance ? (
              <>
                <span className="text-ink"><Sealed units={allowance.v} /></span> left, <span className="whitespace-nowrap">{allowance.status === "expired" ? "expired" : `about ${Math.max(0, Math.round(allowance.ledgersRemaining / LEDGERS_PER_DAY))} days`}</span>
              </>
            ) : (
              off
            )}
          </div>
          {ready !== "ready" && <p className="mt-1 text-xs text-ink-faint">{ready.startsWith("failed") ? "Setup didn't finish. Try again from Overview." : "Still being set up. This takes about a minute."}</p>}
        </div>
        {readError && allowance === undefined ? (
          <Button variant="quiet" className="max-sm:min-h-11" onClick={() => void load()}>Try again</Button>
        ) : (
          <Button
            variant="quiet"
            className={`max-sm:min-h-11 ${allowance === undefined ? "invisible" : ""}`} // Its label isn't known yet; its place is kept.
            aria-label={`${cta}: ${label}`}
            // Money already set aside can be taken back whatever the set-up says; setting more aside can't (below).
            disabled={allowance === undefined || revoke.busy || (ready !== "ready" && !allowance)}
            onClick={() => {
              grant.setError(null);
              revoke.setError(null);
              setTried(false);
              setAmount(allowance && allowance.v > 0n ? typedAmount(allowance.v) : "");
              setOpen(true);
            }}
          >
            {cta}
          </Button>
        )}
      </div>
      {revoke.busy && allowance && <p role="status" className="mt-1 text-xs text-ink-soft">{waiting ? WAITING_TEXT : identity?.kind === "wallet" ? "Approve this once in your wallet…" : "Turning off…"}</p>}
      {revoke.error && <div className="mt-3"><Notice tone="error" tx={revoke.tx}>{revoke.error}</Notice></div>}
      {readError && allowance !== undefined && <p role="alert" className="mt-2 text-xs text-alert">Couldn't refresh this. {readError}</p>}
      <Sheet
        open={open}
        onClose={() => !grant.busy && setOpen(false)}
        title={`Automatic payments: ${label.toLowerCase()}`}
        description={grant.busy ? "Working… keep this open until it finishes." : allowance ? "Replaces what's set aside now." : "How much may be paid out for you, and for how long."}
        error={grant.error}
        tx={grant.tx}
        footer={
          <>
            {allowance ? (
              <Button
                type="button"
                variant="danger"
                className="mr-auto"
                aria-label={`Turn off: ${label}`}
                disabled={grant.busy || revoke.busy}
                onClick={() => {
                  setOpen(false);
                  ask({
                    title: "Turn off automatic payments?",
                    body: `${label}: automatic payments stop now. What's left goes back to the private balance.`,
                    yes: "Turn off",
                    no: "Keep it",
                    onYes: () => void revoke.run(),
                  });
                }}
              >
                Turn off
              </Button>
            ) : null}
            <Button type="button" variant="quiet" disabled={grant.busy} onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" form={formId} busy={grant.busy} disabled={ready !== "ready"}>Set aside</Button>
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
          <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
            <Field label="Amount" error={amountError} hint={<>Available: <Amount units={room} />{replacing ? ", counting what's set aside now" : ""}</>}>
              <AmountInput value={amount} onChange={(e) => setAmount(e.target.value)} disabled={grant.busy} />
            </Field>
            <Field label="Days" error={daysError}>
              <Input inputMode="numeric" className="text-right" value={days} onChange={(e) => setDays(e.target.value.trim())} disabled={grant.busy} />
            </Field>
          </div>
          {grant.busy && (
            <p role="status" className="text-xs text-ink-soft">
              {waiting ? WAITING_TEXT : signingText(identity?.kind, replacing
                ? { proof: "allowance", n: 3, upTo: true, steps: "taking back the old amount, collecting money you received, setting the new one aside" }
                : { proof: "allowance", n: 2, upTo: true, steps: "collecting money you received, then setting the money aside" })}
            </p>
          )}
        </form>
      </Sheet>
      {askDialog}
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

/** `created_at` is when the pay run was made. `paid_at` is when the money went out. */
export type Payslip = { id: string; amount: string; status: string; tx_hash: string | null; period_label: string; created_at: string; paid_at?: string | null; reason?: string | null; deductions?: { id: string; amount: string; reason: string }[] };

const paidDate = (p: Payslip) => {
  const at = paidOn(p);
  return at ? fmtDate(at) : "Not paid yet";
};

/** Everyone: my confidential wallet, my pay, withdraw. */
export function Wallet() {
  const { workspace, wallet, user } = useSession();
  const { balances, error, reload } = useBalances();
  const ws = workspace?.id;
  const payLoad = useLoad(() => (ws ? api<Payslip[]>(`/api/workspaces/${ws}/payroll/mine`) : Promise.resolve([] as Payslip[])), [ws]);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [sendBusy, setSendBusy] = useState(false);
  const claims = useLoad(() => (ws ? api<(ClaimLite & { employee_user_id: string })[]>(`/api/workspaces/${ws}/expenses`) : Promise.resolve([])), [ws]);
  const [proveOpen, setProveOpen] = useState(false);
  const changed = useChanged(payLoad.data, (p) => p.id, (p) => p.status);
  if (!workspace || !wallet) return null;
  const pay = payLoad.data;
  const months = lastSixMonths();
  const paid = (pay ?? []).filter((p) => p.status === "paid");
  const perMonth = months.map((m) => paid.filter((p) => monthOf(new Date(paidOn(p)!)) === m).reduce((a, p) => a + BigInt(p.amount), 0n));
  const chart = perMonth.filter((v) => v > 0n).length > 1;
  // Pay and reimbursements that reached this wallet, newest first: what "Prove a payment" offers.
  const received: ProvablePayment[] = [
    ...paid.map((p) => ({ key: p.id, title: `Pay for ${p.period_label}`, date: paidOn(p)!, amount: p.amount, tx: p.tx_hash })),
    ...(claims.data ?? []).filter((c) => c.status === "paid" && c.employee_user_id === user?.id).map((c) => ({ key: c.id, title: c.vendor, date: c.paying_since ?? c.expense_date, amount: c.amount, tx: c.tx_hash })),
  ]
    .filter((p): p is ProvablePayment => !!p.tx)
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  return (
    <div>
      <PageHeader
        title="My wallet"
        actions={
          <>
            {received.length ? <Button variant="quiet" onClick={() => setProveOpen(true)}>Prove a payment</Button> : null}
            <Button variant="quiet" onClick={() => setSendOpen(true)} disabled={!balances?.registered}>Transfer</Button>
            <Button variant="quiet" onClick={() => setWithdrawOpen(true)} disabled={balances?.registered === false}>Withdraw</Button>
          </>
        }
      />

      <BalanceHero
        title="My balance"
        help={`${balanceHelp(workspace.me.role === "owner")}${feesCovered(workspace.me.role) ? ` ${workspace.name} pays your network fees.` : ""}`}
        balances={balances}
        error={error}
        emptyText="Nothing here yet. Your pay and reimbursements land here."
        unregisteredText="Set up your private wallet to get paid here."
      />

      {pay && chart ? (
        <Card as="section" className="mt-4 sm:mt-6" aria-labelledby="chart-title">
          <PanelTitle id="chart-title" title="My pay, last 6 months" aside={<span className="text-sm font-medium whitespace-nowrap tabular-nums">{fmt(perMonth.reduce((a, b) => a + b, 0n))} tUSDC</span>} />
          <div className="mt-4">
            <StackedBars months={months} series={[{ key: "pay", label: "My pay", color: "seal" }]} values={[perMonth]} empty={null} />
          </div>
        </Card>
      ) : null}

      <section className={chart ? "mt-6" : "mt-8"} aria-labelledby="pay-title">
        {/* Under the chart, whose title already says it, the table needs no second heading on screen. */}
        {chart ? <h2 id="pay-title" className="sr-only">My pay</h2> : <PanelTitle id="pay-title" title="My pay" />}
        {payLoad.error && !pay ? (
          <div className="mt-3"><LoadError what="your pay" error={payLoad.error} onRetry={() => void payLoad.reload()} /></div>
        ) : !pay ? (
          <div className="mt-3"><SkeletonRows rows={3} label="Loading your pay" /></div>
        ) : pay.length === 0 ? (
          <p className="mt-3 text-sm text-ink-soft">No pay yet.</p>
        ) : null}
        {pay && pay.length > 0 && (
          <div className={`${tableWrap} ${chart ? "" : "mt-2"}`}>
            <table className={tableCls}>
              <thead>
                <tr>
                  <th scope="col" className={`${th} ${cols.name}`}>Period</th>
                  <th scope="col" className={`${th} ${cols.extra}`}>Date</th>
                  <th scope="col" className={`${th} ${cols.amount}`}>Amount</th>
                  <th scope="col" className={`${th} ${cols.status}`}>Status</th>
                  <th scope="col" className={`${th} ${cols.slot} max-sm:w-14`}><span className="sr-only">Transaction</span></th>
                </tr>
              </thead>
              <tbody>
                {pay.map((p) => (
                  <tr key={p.id} className={`${rowHover} ${changed.has(p.id) ? "row-changed" : ""}`}>
                    <td className={`${td} ${cols.name}`}>
                      <div className="truncate font-medium">{p.period_label}</div>
                      <PayNotes slip={p} />
                      <div className="text-xs text-ink-faint tabular-nums xl:hidden">{paidDate(p)}</div>
                    </td>
                    <td className={`${td} ${cols.extra} text-ink-soft tabular-nums`}>{paidDate(p)}</td>
                    <td className={`${td} ${cols.amount}`}>
                      <div className="font-medium tabular-nums"><Amount units={p.amount} /></div>
                      <div className="mt-0.5 lg:hidden"><Status status={p.status} /></div>
                    </td>
                    <td className={`${td} ${cols.status}`}><Status status={p.status} /></td>
                    <td className={`${td} ${cols.slot} max-sm:w-14`}><TxLink hash={p.tx_hash} label="View" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ProvePaymentSheet open={proveOpen} onClose={() => setProveOpen(false)} payments={received} wallet={wallet} token={workspace.contracts.token} />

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
