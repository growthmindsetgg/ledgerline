import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { parseAmount, unitsToDecimal, type Allowance, type Balances } from "@ledgerline/core";
import { StackedBars, monthShort } from "../components/charts";
import { Amount, Button, Field, Input, LockIcon, Notice, PageHeader, PanelTitle, Sealed, Sheet, StatusPill, TxLink, humanError, rowHover, tableCls, tableWrap, td, th, useAction } from "../components/ui";
import { api } from "../lib/api";
import { useSummary } from "./reports";
import { useSession } from "../lib/session";

const LEDGERS_PER_DAY = 17_280; // ~5 s per ledger

/** Balances decrypted in this browser. */
export function useBalances() {
  const { wallet } = useSession();
  const [balances, setBalances] = useState<Balances | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    if (!wallet) return;
    setError(null);
    try {
      setBalances(await wallet.balances());
    } catch (e) {
      setError(humanError(e));
    }
  }, [wallet]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { balances, error, reload };
}

const LEGEND_BG = ["bg-seal", "bg-series-2", "bg-cat-2", "bg-cat-5"];

/** The hero: confidential balance, then where the company's tUSDC sits (balance, operator allowances, public). */
function BalanceHero({
  title,
  balances,
  error,
  parts,
  balanceMeta = "Ready to pay people",
  children,
}: {
  title: string;
  balanceMeta?: string;
  balances: Balances | null;
  error: string | null;
  /** Extra confidential holdings beside the balance, e.g. operator allowances. */
  parts?: { label: string; meta?: string; units: bigint | null | undefined }[];
  children?: ReactNode;
}) {
  const rows: { label: string; meta?: string; units: bigint | null | undefined }[] = [
    // Before the private wallet is set up the balance cannot be read: show a dash, not a zero.
    { label: "Confidential balance", meta: balanceMeta, units: balances ? (balances.registered ? balances.spendable + balances.receiving : null) : undefined },
    ...(parts ?? []),
    { label: "Public tUSDC", meta: "Not wrapped yet, visible on chain", units: balances ? balances.publicBalance : undefined },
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
        ) : (
          "Decrypting in this browser…"
        )}
      </p>
      {children ? <div className="mt-5 flex flex-wrap gap-2">{children}</div> : null}

      <div className="mt-6 border-t border-rule pt-5">
        <h3 className="text-[13px] font-medium text-ink-soft">Where your tUSDC is</h3>
        {!known ? (
          <span className="skeleton mt-4 block h-2 rounded-full" aria-hidden />
        ) : total === 0n ? (
          <>
            <div className="mt-4 h-2 rounded-full bg-veil" aria-hidden />
            <p className="mt-4 text-sm text-ink-soft">
              {balances && !balances.registered ? "Set up your private wallet first, then request tUSDC and wrap it with Add funds." : "Nothing here yet. Request tUSDC and wrap it with Add funds."}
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

function AmountForm({ label, action, cta, hint, primary = false }: { label: string; action: (units: bigint) => Promise<unknown>; cta: string; hint?: string; primary?: boolean }) {
  const [v, setV] = useState("");
  const a = useAction(async () => {
    await action(parseAmount(v));
    setV("");
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (Number(v) > 0) void a.run();
      }}
    >
      <label className="block text-[13px] font-medium text-ink-soft" htmlFor={`amt-${cta}`}>{label}</label>
      <div className="mt-1.5 flex gap-2">
        <Input id={`amt-${cta}`} className="min-w-0 flex-1" inputMode="decimal" value={v} onChange={(e) => setV(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0.00" />
        <Button variant={primary ? "primary" : "quiet"} className="whitespace-nowrap" busy={a.busy} disabled={!(Number(v) > 0)}>{cta}</Button>
      </div>
      {hint && <p className="mt-1 text-xs text-ink-faint">{hint}</p>}
      {a.error && <p className="mt-1 text-sm text-alert">{a.error}</p>}
    </form>
  );
}

/** Owner: company treasury, faucet, wrap/unwrap, and the two operator allowances. */
export function Treasury() {
  const { workspace, wallet, identity, refresh } = useSession();
  const { balances, error, reload } = useBalances();
  const [last, setLast] = useState<{ label: string; tx: string } | null>(null);
  const [fundOpen, setFundOpen] = useState(false);
  const [faucetTx, setFaucetTx] = useState<string | null>(null);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [allow, setAllow] = useState<Record<string, Allowance | null | undefined>>({});
  const summary = useSummary();
  if (!workspace || !wallet || !identity) return null;
  const done = async (label: string, tx: string | null | undefined) => {
    if (tx) setLast({ label, tx });
    await reload();
  };
  const seen = (label: string) => (a: Allowance | null | undefined) => setAllow((m) => (m[label] === a ? m : { ...m, [label]: a }));
  const allowancePart = (label: string) => {
    const a = allow[label];
    return { label: `${label} allowance`, meta: a ? (a.status === "expired" ? "Expired, revoke to return it" : "Set aside for the operator") : "None granted", units: a === undefined ? undefined : a ? a.v : 0n };
  };
  return (
    <div>
      <PageHeader
        title="Treasury"
        help="Wrap public tUSDC into your company's confidential balance. Payroll and reimbursements draw from it; amounts stay encrypted on chain."
        actions={
          <>
            <Button variant="quiet" onClick={() => setWithdrawOpen(true)}>Withdraw</Button>
            <Button variant="ghost" onClick={() => { void refresh(); void reload(); }}>Refresh</Button>
          </>
        }
        primary={
          <Button
            onClick={() => {
              setFaucetTx(null);
              setFundOpen(true);
            }}
          >
            Add funds
          </Button>
        }
      />
      {last && <div className="mb-4"><Notice tone="ok">{last.label}: <TxLink hash={last.tx} label="view transaction" /></Notice></div>}

      <div className="grid grid-cols-1 gap-4 sm:gap-6 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-8">
          <BalanceHero title="Company balance" balances={balances} error={error} parts={[allowancePart("Payroll operator"), allowancePart("Expense operator")]} />
        </div>
        <section className="surface min-w-0 self-start rounded-[14px] p-5 min-[1600px]:p-6 lg:col-span-4" aria-labelledby="allow-title">
          <PanelTitle
            id="allow-title"
            title="Operator allowances"
            help="Payroll and approved expenses can be paid by server operators without you signing each payment. Each operator can only spend from a confidential allowance you grant here, until it runs out or expires. The token contract enforces both limits. Granting sets the amount aside from your balance; revoking returns whatever is left."
          />
          <div className="mt-2 divide-y divide-rule">
            <AllowanceRow label="Payroll operator" spender={workspace.payrollOperator} ready={workspace.operatorsStatus} onChange={done} onLoaded={seen("Payroll operator")} />
            <AllowanceRow label="Expense operator" spender={workspace.expenseOperator} ready={workspace.operatorsStatus} onChange={done} onLoaded={seen("Expense operator")} />
          </div>
        </section>
        <section className="surface min-w-0 rounded-[14px] p-5 min-[1600px]:p-6 lg:col-span-12" aria-labelledby="out-title">
          <PanelTitle id="out-title" title="Paid out of the treasury, last 6 months" />
          <div className="mt-4">
            {summary ? (
              <StackedBars
                months={summary.trend.map((t) => t.month)}
                series={[
                  { key: "payroll", label: "Payroll", color: "seal" },
                  { key: "expenses", label: "Expenses", color: "series-2" },
                ]}
                values={[summary.trend.map((t) => BigInt(t.payroll)), summary.trend.map((t) => BigInt(t.expenses))]}
                rangeLabel={summary.trend.length ? `${monthShort(summary.trend[0]!.month, true)} to ${monthShort(summary.trend[summary.trend.length - 1]!.month, true)}` : undefined}
                empty={<p className="max-w-[40ch] text-sm text-ink-soft">Your payroll and expenses appear here, month by month, after the first payment.</p>}
              />
            ) : (
              <span className="skeleton block h-[208px] rounded-lg" aria-hidden />
            )}
          </div>
        </section>
      </div>

      <Sheet open={fundOpen} onClose={() => setFundOpen(false)} title="Add funds">
        <div className="space-y-6">
          <div>
            <AmountForm
              label="1. Get test dollars"
              cta="Request tUSDC"
              hint="Up to 10,000"
              action={async (u) => {
                const r = await api<{ tx: string }>("/api/chain/faucet", { body: { address: identity.publicKey, amount: unitsToDecimal(u) } });
                setFaucetTx(r.tx);
                await done("Faucet sent tUSDC", r.tx);
                setTimeout(() => void reload(), 4000); // Horizon trails the ledger by a few seconds
              }}
            />
            {faucetTx && <p className="mt-2 text-sm text-ok">Faucet sent tUSDC: <TxLink hash={faucetTx} label="view transaction" /></p>}
          </div>
          <div className="border-t border-rule pt-5">
            <AmountForm
              label="2. Wrap into your private balance"
              cta="Wrap"
              primary
              hint="The wrapped amount is public"
              action={async (u) => {
                await done("Wrapped", (await wallet.deposit(u)).depositTx);
                setFundOpen(false);
              }}
            />
            <p className="mt-1 text-xs text-ink-faint">Available: <Amount units={balances?.publicBalance ?? null} /></p>
          </div>
        </div>
      </Sheet>

      <Sheet open={withdrawOpen} onClose={() => setWithdrawOpen(false)} title="Withdraw">
        <AmountForm
          label="Unwrap to public tUSDC"
          cta="Unwrap"
          primary
          hint="The unwrapped amount becomes public"
          action={async (u) => {
            await done("Unwrapped", await wallet.withdraw(u));
            setWithdrawOpen(false);
          }}
        />
      </Sheet>
    </div>
  );
}

function AllowanceRow({
  label,
  spender,
  ready,
  onChange,
  onLoaded,
}: {
  label: string;
  spender: string;
  ready: string;
  onChange: (l: string, tx: string | null) => Promise<void>;
  onLoaded?: (a: Allowance | null | undefined) => void;
}) {
  const { wallet } = useSession();
  const [allowance, setAllowance] = useState<Allowance | null | undefined>(undefined);
  const [amount, setAmount] = useState("");
  const [days, setDays] = useState("30");
  const [open, setOpen] = useState(false);
  const load = useCallback(async () => {
    if (wallet) setAllowance(await wallet.delegation(spender).catch(() => null));
  }, [wallet, spender]);
  useEffect(() => {
    void load();
  }, [load]);
  // Tell the page what was read, for the balance breakdown. A ref keeps the callback out of the effect's deps.
  const loaded = useRef(onLoaded);
  loaded.current = onLoaded;
  useEffect(() => loaded.current?.(allowance), [allowance]);
  const grant = useAction(async () => {
    if (!wallet) return;
    let granted = false;
    try {
      if (allowance) await wallet.revokeSpender(spender); // one delegation per operator: replace it
      const latest = await wallet.client.latestLedger();
      const tx = await wallet.setSpender(spender, parseAmount(amount), latest + Math.round(Number(days) * LEDGERS_PER_DAY));
      granted = true;
      setAmount("");
      setAllowance(undefined); // "Reading allowance…" until the RPC catches up, instead of a stale "No allowance"
      await onChange(`${label} allowance granted`, tx);
      setOpen(false);
    } finally {
      if (!granted) await load(); // if the revoke landed but the grant failed, show that there is no allowance now
      else
        for (let i = 0; i < 8; i++) {
          const a = await wallet.delegation(spender).catch(() => null);
          if (a || i === 7) {
            setAllowance(a);
            break;
          }
          await new Promise((r) => setTimeout(r, 1500));
        }
    }
  });
  const revoke = useAction(async () => {
    if (!wallet) return;
    const tx = await wallet.revokeSpender(spender);
    await onChange(`${label} allowance revoked`, tx);
    await load();
  });
  const cta = allowance ? "Change allowance" : "Grant allowance";
  return (
    <div className="py-4 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h3 className="text-sm font-medium">{label}</h3>
            {ready !== "ready" ? <StatusPill status={ready} /> : allowance ? <StatusPill status={allowance.status} /> : null}
          </div>
          <div className="mt-1 text-sm text-ink-soft">
            {allowance === undefined ? (
              "Reading…"
            ) : allowance ? (
              <>
                <span className="text-ink"><Sealed units={allowance.v} /></span> left, {allowance.status === "expired" ? "expired" : `expires in ~${Math.max(0, Math.round(allowance.ledgersRemaining / LEDGERS_PER_DAY))} days`}
              </>
            ) : (
              "No allowance"
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="quiet"
            disabled={ready !== "ready"}
            onClick={() => {
              grant.setError(null);
              setOpen(true);
            }}
          >
            {cta}
          </Button>
          {allowance && <Button type="button" variant="danger" busy={revoke.busy} onClick={() => revoke.run()}>Revoke</Button>}
        </div>
      </div>
      {revoke.error && <div className="mt-3"><Notice tone="error">{revoke.error}</Notice></div>}
      <Sheet
        open={open}
        onClose={() => !grant.busy && setOpen(false)}
        title={`${label}: ${cta.toLowerCase()}`}
        description={allowance ? "Replaces the current allowance." : "Set aside from your balance until spent or expired."}
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void grant.run();
          }}
        >
          <div className="grid grid-cols-[1fr_7rem] gap-3">
            <Field label="Amount"><Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0.00" autoFocus /></Field>
            <Field label="Days"><Input inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value.replace(/\D/g, ""))} /></Field>
          </div>
          {grant.error && <Notice tone="error">{grant.error}</Notice>}
          <div className="flex justify-end">
            <Button busy={grant.busy} disabled={!(Number(amount) > 0) || !(Number(days) > 0) || ready !== "ready"}>{cta}</Button>
          </div>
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

const fmtDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** Everyone: my confidential wallet, my pay, withdraw. */
export function Wallet() {
  const { workspace, wallet } = useSession();
  const { balances, error, reload } = useBalances();
  const [pay, setPay] = useState<{ id: string; amount: string; status: string; tx_hash: string | null; period_label: string; created_at: string }[]>([]);
  const [last, setLast] = useState<string | null>(null);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  useEffect(() => {
    if (workspace) api<typeof pay>(`/api/workspaces/${workspace.id}/payroll/mine`).then(setPay, () => {});
  }, [workspace]);
  if (!workspace || !wallet) return null;
  const months = lastSixMonths();
  const paid = pay.filter((p) => p.status === "paid");
  const perMonth = months.map((m) => paid.filter((p) => p.created_at.slice(0, 7) === m).reduce((a, p) => a + BigInt(p.amount), 0n));
  const latest = pay[0];
  const paidTotal = paid.reduce((a, p) => a + BigInt(p.amount), 0n);
  return (
    <div>
      <PageHeader
        title="My wallet"
        help="Your balance is decrypted here with keys derived from your Stellar key. On chain, others see that you were paid, not how much."
        actions={
          <>
            <Button variant="quiet" onClick={() => setWithdrawOpen(true)}>Withdraw</Button>
            <Button variant="ghost" onClick={() => reload()}>Refresh</Button>
          </>
        }
      />
      {last && <div className="mb-4"><Notice tone="ok">Unwrapped: <TxLink hash={last} label="view transaction" /></Notice></div>}

      <div className="grid grid-cols-1 gap-4 sm:gap-6 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-8">
          <BalanceHero title="My balance" balanceMeta="Yours, readable only by you and the auditor" balances={balances} error={error} />
        </div>
        <section className="surface min-w-0 self-start rounded-[14px] p-5 min-[1600px]:p-6 lg:col-span-4" aria-labelledby="latest-title">
          <PanelTitle id="latest-title" title="Latest pay" />
          {latest ? (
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
          <StackedBars
            months={months}
            series={[{ key: "pay", label: "Pay received", color: "seal" }]}
            values={[perMonth]}
            rangeLabel={`${monthShort(months[0]!, true)} to ${monthShort(months[5]!, true)}`}
            empty={<p className="max-w-[40ch] text-sm text-ink-soft">Your pay appears here, month by month, after your first payslip.</p>}
          />
        </div>
        {pay.length > 0 && (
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
                      <div className="text-xs text-ink-faint tabular-nums sm:hidden">{fmtDay(p.created_at)}</div>
                    </td>
                    <td className={`${td} hidden text-ink-soft tabular-nums sm:table-cell`}>{fmtDay(p.created_at)}</td>
                    <td className={`${td} text-right`}>
                      <div className="font-medium tabular-nums"><Amount units={p.amount} /></div>
                      <div className="mt-1 sm:hidden"><StatusPill status={p.status} /></div>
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

      <Sheet open={withdrawOpen} onClose={() => setWithdrawOpen(false)} title="Withdraw">
        <AmountForm
          label="Unwrap to public tUSDC"
          cta="Unwrap"
          primary
          hint="The unwrapped amount becomes public on chain"
          action={async (u) => {
            setLast(await wallet.withdraw(u));
            await reload();
            setWithdrawOpen(false);
          }}
        />
      </Sheet>
    </div>
  );
}
