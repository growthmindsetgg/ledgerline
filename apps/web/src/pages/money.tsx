import { useCallback, useEffect, useState, type ReactNode } from "react";
import { parseAmount, unitsToDecimal, type Allowance, type Balances } from "@ledgerline/core";
import { Amount, Button, Card, Field, Info, Input, LockIcon, Notice, PageHeader, Sealed, Section, Sheet, StatusPill, TxLink, humanError, shortAddr, useAction } from "../components/ui";
import { api } from "../lib/api";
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

const smallBtn = "min-h-8! px-3! py-1! text-xs!";

/** The balance card: confidential balance as the hero number, public tUSDC small beside it, actions underneath. */
function BalanceCard({ balances, error, children }: { balances: Balances | null; error: string | null; children?: ReactNode }) {
  return (
    <Card>
      <div className="flex flex-wrap items-end justify-between gap-x-10 gap-y-5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm text-ink-soft">
            Confidential balance
            <Info label="About these balances">
              Encrypted on chain and decrypted in this browser. Anyone can see this account exists; only you and the workspace auditor can read the amount. Public tUSDC is visible to
              anyone on chain.
            </Info>
          </div>
          <div className="mt-2 text-[2.6rem] leading-none font-[650] tracking-[-0.02em] tabular-nums sm:text-5xl">
            {balances ? <Sealed units={balances.spendable + balances.receiving} /> : <Sealed label="decrypting…" />}
          </div>
          {balances && balances.receiving > 0n && (
            <div className="mt-2 text-xs text-ink-soft">
              includes <Amount units={balances.receiving} /> received, merged on your next payment
            </div>
          )}
        </div>
        <div className="text-sm">
          <div className="text-ink-soft">Public tUSDC</div>
          <div className="mt-1 text-lg font-medium"><Amount units={balances?.publicBalance ?? null} /></div>
        </div>
      </div>
      {children ? <div className="mt-6 flex flex-wrap gap-2">{children}</div> : null}
      {error && <div className="mt-5"><Notice tone="error">{error}</Notice></div>}
    </Card>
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
      <label className="block text-sm font-medium text-ink" htmlFor={`amt-${cta}`}>{label}</label>
      <div className="mt-1.5 flex gap-2">
        <Input id={`amt-${cta}`} className="min-w-0 flex-1" inputMode="decimal" value={v} onChange={(e) => setV(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0.00" />
        <Button variant={primary ? "primary" : "quiet"} className="whitespace-nowrap" busy={a.busy} disabled={!(Number(v) > 0)}>{cta}</Button>
      </div>
      {hint && <p className="mt-1 text-xs text-ink-soft">{hint}</p>}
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
  if (!workspace || !wallet || !identity) return null;
  const done = async (label: string, tx: string | null | undefined) => {
    if (tx) setLast({ label, tx });
    await reload();
  };
  return (
    <div>
      <PageHeader
        title="Treasury"
        help="Wrap public tUSDC into your company's confidential balance. Payroll and reimbursements draw from it; amounts stay encrypted on chain."
        actions={<Button variant="quiet" className={smallBtn} onClick={() => { void refresh(); void reload(); }}>Refresh</Button>}
      />
      <BalanceCard balances={balances} error={error}>
        <Button
          onClick={() => {
            setFaucetTx(null);
            setFundOpen(true);
          }}
        >
          Add funds
        </Button>
        <Button variant="quiet" onClick={() => setWithdrawOpen(true)}>Withdraw</Button>
      </BalanceCard>
      {last && <div className="mt-4"><Notice tone="ok">{last.label}: <TxLink hash={last.tx} label="view transaction" /></Notice></div>}

      <Sheet open={fundOpen} onClose={() => setFundOpen(false)} title="Add funds" description="Get test tUSDC, then wrap it into the confidential balance.">
        <div className="space-y-6">
          <div>
            <AmountForm
              label="1. Get test dollars"
              cta="Request tUSDC"
              hint="Testnet faucet, up to 10,000"
              action={async (u) => {
                const r = await api<{ tx: string }>("/api/chain/faucet", { body: { address: identity.publicKey, amount: unitsToDecimal(u) } });
                setFaucetTx(r.tx);
                await done("Faucet sent tUSDC", r.tx);
                setTimeout(() => void reload(), 4000); // Horizon trails the ledger by a few seconds
              }}
            />
            {faucetTx && <p className="mt-2 text-sm text-ok">Faucet sent tUSDC: <TxLink hash={faucetTx} label="view transaction" /></p>}
          </div>
          <div className="border-t border-rule/70 pt-5">
            <AmountForm
              label="2. Wrap into confidential"
              cta="Wrap"
              primary
              hint="The wrapped amount is public; later payments are not"
              action={async (u) => {
                await done("Wrapped", (await wallet.deposit(u)).depositTx);
                setFundOpen(false);
              }}
            />
            <p className="mt-2 text-xs text-ink-soft">Public tUSDC available: <Amount units={balances?.publicBalance ?? null} /></p>
          </div>
        </div>
      </Sheet>

      <Sheet open={withdrawOpen} onClose={() => setWithdrawOpen(false)} title="Withdraw" description="Unwrap confidential tUSDC back to public tUSDC. The unwrapped amount becomes public.">
        <AmountForm
          label="Unwrap to public"
          cta="Unwrap"
          primary
          hint="The unwrapped amount becomes public"
          action={async (u) => {
            await done("Unwrapped", await wallet.withdraw(u));
            setWithdrawOpen(false);
          }}
        />
      </Sheet>

      <Section
        title="Operator allowances"
        help="Payroll and approved expenses can be paid by server operators without you signing each payment. Each operator can only spend from a confidential allowance you grant here, until it runs out or expires. The token contract enforces both limits. Granting sets the amount aside from your balance; revoking returns whatever is left."
      >
        <Card flush className="divide-y divide-rule/70">
          <AllowanceRow label="Payroll operator" spender={workspace.payrollOperator} ready={workspace.operatorsStatus} onChange={done} />
          <AllowanceRow label="Expense operator" spender={workspace.expenseOperator} ready={workspace.operatorsStatus} onChange={done} />
        </Card>
      </Section>
    </div>
  );
}

function AllowanceRow({ label, spender, ready, onChange }: { label: string; spender: string; ready: string; onChange: (l: string, tx: string | null) => Promise<void> }) {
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
    <div className="px-5 py-4 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h3 className="text-[0.95rem] font-medium">{label}</h3>
            <span className="text-xs text-ink-faint tabular-nums" title={spender}>{shortAddr(spender)}</span>
            {ready !== "ready" ? <StatusPill status={ready} /> : allowance ? <StatusPill status={allowance.status} /> : null}
          </div>
          <div className="mt-1 text-sm text-ink-soft">
            {allowance === undefined ? (
              "Reading allowance…"
            ) : allowance ? (
              <>
                <span className="text-ink"><Sealed units={allowance.v} /></span> left, {allowance.status === "expired" ? "expired" : `expires in ~${Math.max(0, Math.round(allowance.ledgersRemaining / LEDGERS_PER_DAY))} days`}
              </>
            ) : (
              "No allowance. This operator cannot pay anything."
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
        description={allowance ? "The current allowance is revoked first, then the new one is granted." : "The amount is set aside from your confidential balance until it is spent or expires."}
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
  return (
    <div>
      <PageHeader
        title="My wallet"
        help="Your balance is decrypted here with keys derived from your Stellar key. On chain, others see that you were paid, not how much."
        actions={<Button variant="quiet" className={smallBtn} onClick={() => reload()}>Refresh</Button>}
      />
      <BalanceCard balances={balances} error={error}>
        <Button variant="quiet" onClick={() => setWithdrawOpen(true)}>Withdraw</Button>
      </BalanceCard>
      {last && <div className="mt-4"><Notice tone="ok">Unwrapped: <TxLink hash={last} label="view transaction" /></Notice></div>}
      <Sheet open={withdrawOpen} onClose={() => setWithdrawOpen(false)} title="Withdraw" description="Unwrap confidential tUSDC to public tUSDC. The unwrapped amount becomes public on chain.">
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
      <Section title="My pay">
        {pay.length === 0 ? (
          <p className="text-sm text-ink-soft">No pay runs include you yet.</p>
        ) : (
          <Card flush>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[32rem] border-collapse text-sm">
                <thead>
                  <tr className="text-left text-xs font-medium text-ink-faint">
                    <th className="px-5 py-3 font-medium sm:px-6">Period</th>
                    <th className="px-5 py-3 text-right font-medium">Amount</th>
                    <th className="px-5 py-3 font-medium">Status</th>
                    <th className="px-5 py-3 font-medium sm:pr-6">
                      <span className="inline-flex items-center gap-1.5" title="The amount is sealed on chain">
                        On chain <LockIcon className="size-3 text-seal" />
                      </span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {pay.map((p) => (
                    <tr key={p.id} className="border-t border-rule/70">
                      <td className="px-5 py-3 sm:px-6">{p.period_label}</td>
                      <td className="px-5 py-3 text-right"><Amount units={p.amount} /></td>
                      <td className="px-5 py-3"><StatusPill status={p.status} /></td>
                      <td className="px-5 py-3 sm:pr-6">{p.tx_hash ? <TxLink hash={p.tx_hash} /> : <span className="text-ink-faint">–</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}
      </Section>
    </div>
  );
}
