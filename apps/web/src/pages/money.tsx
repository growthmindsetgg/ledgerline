import { useCallback, useEffect, useState } from "react";
import { parseAmount, unitsToDecimal, type Allowance, type Balances } from "@ledgerline/core";
import { Amount, Button, Field, Input, Notice, PageHeader, Sealed, Section, StatusPill, TxLink, humanError, shortAddr, useAction } from "../components/ui";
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

function BalancePanel({ balances, error }: { balances: Balances | null; error: string | null }) {
  return (
    <div className="grid overflow-hidden rounded-2xl border border-rule bg-sheet/70 sm:grid-cols-[1.4fr_1fr]">
      <div className="relative border-b border-rule bg-gradient-to-br from-seal/[0.10] via-transparent to-transparent px-6 py-5 sm:border-r sm:border-b-0">
        <div className="flex items-center gap-2 text-sm text-ink-soft"><span className="size-2 rounded-full bg-seal shadow-[0_0_8px_var(--color-seal)]" aria-hidden />Confidential balance</div>
        <div className="mt-2 text-[2rem] leading-tight font-semibold tracking-tight tabular-nums">
          {balances ? <Sealed units={balances.spendable + balances.receiving} /> : <Sealed label="decrypting…" />}
        </div>
        {balances && balances.receiving > 0n && (
          <div className="mt-1 text-xs text-ink-soft">
            includes <Amount units={balances.receiving} /> received, merged on your next payment
          </div>
        )}
      </div>
      <div className="px-6 py-5">
        <div className="flex items-center gap-2 text-sm text-ink-soft"><span className="size-2 rounded-full border border-ink-soft" aria-hidden />Public tUSDC</div>
        <div className="mt-2 text-[2rem] leading-tight font-semibold tracking-tight"><Amount units={balances?.publicBalance ?? null} /></div>
        <div className="mt-1 text-xs text-ink-soft">Visible to anyone on chain</div>
      </div>
      {error && <div className="border-t border-rule p-4 sm:col-span-2"><Notice tone="error">{error}</Notice></div>}
    </div>
  );
}

function AmountForm({ label, action, cta, hint }: { label: string; action: (units: bigint) => Promise<unknown>; cta: string; hint?: string }) {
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
        <Button variant="quiet" className="whitespace-nowrap" busy={a.busy} disabled={!(Number(v) > 0)}>{cta}</Button>
      </div>
      {hint && <p className="mt-1 text-xs text-ink-soft">{hint}</p>}
      {a.error && <p className="mt-1 text-sm text-alert">{a.error}</p>}
    </form>
  );
}

/** Owner: company treasury, faucet, wrap/unwrap, and the two operator allowances. */
export function Treasury() {
  const { workspace, wallet, identity } = useSession();
  const { balances, error, reload } = useBalances();
  const [last, setLast] = useState<{ label: string; tx: string } | null>(null);
  if (!workspace || !wallet || !identity) return null;
  const done = async (label: string, tx: string | null | undefined) => {
    if (tx) setLast({ label, tx });
    await reload();
  };
  return (
    <div>
      <PageHeader
        title="Treasury"
        lede="Wrap public tUSDC into your company's confidential balance. Payroll and reimbursements draw from it; amounts stay encrypted on chain."
        actions={<Button variant="quiet" onClick={() => reload()}>Refresh</Button>}
      />
      <BalancePanel balances={balances} error={error} />
      {last && <div className="mt-6"><Notice tone="ok">{last.label}: <TxLink hash={last.tx} label="view transaction" /></Notice></div>}

      <Section title="Move funds">
        <div className="grid gap-6 md:grid-cols-3">
          <AmountForm
            label="Get test dollars"
            cta="Request tUSDC"
            hint="Testnet faucet, up to 10,000"
            action={async (u) => {
              const r = await api<{ tx: string }>("/api/chain/faucet", { body: { address: identity.publicKey, amount: unitsToDecimal(u) } });
              await done("Faucet sent tUSDC", r.tx);
              setTimeout(() => void reload(), 4000); // Horizon trails the ledger by a few seconds
            }}
          />
          <AmountForm label="Wrap into confidential" cta="Wrap" hint="The wrapped amount is public; later payments are not" action={async (u) => done("Wrapped", (await wallet.deposit(u)).depositTx)} />
          <AmountForm label="Unwrap to public" cta="Unwrap" hint="The unwrapped amount becomes public" action={async (u) => done("Unwrapped", await wallet.withdraw(u))} />
        </div>
      </Section>

      <Section title="Operator allowances">
        <p className="mb-4 max-w-2xl text-sm text-ink-soft">
          Payroll and approved expenses can be paid by server operators without you signing each payment. Each operator can only spend from a
          confidential allowance you grant here, until it runs out or expires. The token contract enforces both limits. Granting sets the
          amount aside from your balance; revoking returns whatever is left.
        </p>
        <div className="space-y-6">
          <AllowanceRow label="Payroll operator" spender={workspace.payrollOperator} ready={workspace.operatorsStatus} onChange={done} />
          <AllowanceRow label="Expense operator" spender={workspace.expenseOperator} ready={workspace.operatorsStatus} onChange={done} />
        </div>
      </Section>
    </div>
  );
}

function AllowanceRow({ label, spender, ready, onChange }: { label: string; spender: string; ready: string; onChange: (l: string, tx: string | null) => Promise<void> }) {
  const { wallet } = useSession();
  const [allowance, setAllowance] = useState<Allowance | null | undefined>(undefined);
  const [amount, setAmount] = useState("");
  const [days, setDays] = useState("30");
  const load = useCallback(async () => {
    if (wallet) setAllowance(await wallet.delegation(spender).catch(() => null));
  }, [wallet, spender]);
  useEffect(() => {
    void load();
  }, [load]);
  const grant = useAction(async () => {
    if (!wallet) return;
    try {
      if (allowance) await wallet.revokeSpender(spender); // one delegation per operator: replace it
      const latest = await wallet.client.latestLedger();
      const tx = await wallet.setSpender(spender, parseAmount(amount), latest + Math.round(Number(days) * LEDGERS_PER_DAY));
      setAmount("");
      await onChange(`${label} allowance granted`, tx);
    } finally {
      await load(); // if the revoke landed but the grant failed, show that there is no allowance now
    }
  });
  const revoke = useAction(async () => {
    if (!wallet) return;
    const tx = await wallet.revokeSpender(spender);
    await onChange(`${label} allowance revoked`, tx);
    await load();
  });
  return (
    <div className="grid gap-4 border-b border-rule pb-6 last:border-b-0 md:grid-cols-[1fr_auto]">
      <div>
        <h3>{label}</h3>
        <div className="mt-0.5 text-sm text-ink-soft"><span className="tabular-nums">{shortAddr(spender)}</span> · {ready === "ready" ? "registered" : <StatusPill status={ready} />}</div>
        <div className="mt-2 text-sm">
          {allowance === undefined ? (
            "Reading allowance…"
          ) : allowance ? (
            <>
              <Sealed units={allowance.v} /> left, <StatusPill status={allowance.status} /> for ~{Math.max(0, Math.round(allowance.ledgersRemaining / LEDGERS_PER_DAY))} more days
            </>
          ) : (
            "No allowance. This operator cannot pay anything."
          )}
        </div>
      </div>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void grant.run();
        }}
      >
        <div className="w-32"><Field label="Allowance"><Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0.00" /></Field></div>
        <div className="w-20"><Field label="Days"><Input inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value.replace(/\D/g, ""))} /></Field></div>
        <Button busy={grant.busy} disabled={!(Number(amount) > 0) || !(Number(days) > 0) || ready !== "ready"}>{allowance ? "Replace allowance" : "Grant allowance"}</Button>
        {allowance && <Button type="button" variant="danger" busy={revoke.busy} onClick={() => revoke.run()}>Revoke</Button>}
      </form>
      {(grant.error || revoke.error) && <div className="md:col-span-2"><Notice tone="error">{grant.error ?? revoke.error}</Notice></div>}
    </div>
  );
}

/** Everyone: my confidential wallet, my pay, withdraw. */
export function Wallet() {
  const { workspace, wallet } = useSession();
  const { balances, error, reload } = useBalances();
  const [pay, setPay] = useState<{ id: string; amount: string; status: string; tx_hash: string | null; period_label: string; created_at: string }[]>([]);
  const [last, setLast] = useState<string | null>(null);
  useEffect(() => {
    if (workspace) api<typeof pay>(`/api/workspaces/${workspace.id}/payroll/mine`).then(setPay, () => {});
  }, [workspace]);
  if (!workspace || !wallet) return null;
  return (
    <div>
      <PageHeader
        title="My wallet"
        lede="Your balance is decrypted here with keys derived from your Stellar key. On chain, others see that you were paid, not how much."
        actions={<Button variant="quiet" onClick={() => reload()}>Refresh</Button>}
      />
      <BalancePanel balances={balances} error={error} />
      <Section title="Cash out">
        <AmountForm
          label="Unwrap to public tUSDC"
          cta="Unwrap"
          hint="The unwrapped amount becomes public on chain"
          action={async (u) => {
            setLast(await wallet.withdraw(u));
            await reload();
          }}
        />
        {last && <div className="mt-3"><Notice tone="ok">Unwrapped: <TxLink hash={last} label="view transaction" /></Notice></div>}
      </Section>
      <Section title="My pay">
        {pay.length === 0 ? (
          <p className="text-ink-soft">No pay runs include you yet.</p>
        ) : (
          <div className="table-wrap"><table className="ledger">
            <thead><tr><th>Period</th><th className="num">Amount</th><th>Status</th><th>On chain</th></tr></thead>
            <tbody>
              {pay.map((p) => (
                <tr key={p.id}>
                  <td>{p.period_label}</td>
                  <td className="num"><Amount units={p.amount} /></td>
                  <td><StatusPill status={p.status} /></td>
                  <td>{p.tx_hash ? <><TxLink hash={p.tx_hash} /> <Sealed label="amount sealed" /></> : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </Section>
    </div>
  );
}
