import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import { api } from "../lib/api";
import { explainStepError } from "./step-run";
import { Button, Notice, TxLink, useToast } from "./ui";

/**
 * One click for test dollars: the testnet faucet sends public tUSDC to `address`. The faucet signs and
 * pays, so a connected wallet approves nothing. `after` shows once they are sent. Leaving the page
 * doesn't stop it; the result then arrives as a toast.
 */
export function GetTestDollars({ address, amount, after, onSent }: { address: string; amount: number; after?: ReactNode; onSent?: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [tx, setTx] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const shown = `${amount.toLocaleString("en-US")} tUSDC`;

  const get = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ tx: string }>("/api/chain/faucet", { body: { address, amount: String(amount) } });
      if (!here.current) return toast({ text: `${shown} arrived in your public balance.`, tx: r.tx });
      setTx(r.tx);
      onSent?.();
    } catch (e) {
      console.error(e);
      const message = explainStepError(e);
      if (here.current) setError(message);
      else toast({ text: `No test dollars this time. ${message}`, tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="surface rounded-[14px] p-5" aria-labelledby="test-dollars-h">
      <h2 id="test-dollars-h" className="text-[15px] font-medium text-ink">Test dollars</h2>
      {tx ? (
        <div role="status" className="mt-2 text-sm text-ink-soft">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ink">
            <Check className="size-4 shrink-0 text-ok" strokeWidth={2.25} aria-hidden />
            {shown} sent to your public balance.
            <TxLink hash={tx} label="View transaction" />
          </p>
          {after ? <div className="mt-2">{after}</div> : null}
        </div>
      ) : (
        <>
          <p className="mt-1 text-sm text-ink-soft">{shown}, free on testnet.</p>
          <Button className="mt-4 min-h-11 w-full sm:w-auto sm:px-5" busy={busy} onClick={() => void get()}>
            {busy ? "Sending, up to a minute…" : error ? "Try again" : "Get test dollars"}
          </Button>
          {error && <div className="mt-3"><Notice tone="error">{error}</Notice></div>}
        </>
      )}
    </section>
  );
}
