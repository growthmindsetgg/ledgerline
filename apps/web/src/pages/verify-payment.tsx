import { useRef, useState, type ReactNode } from "react";
import { formatAmount, parsePaymentProof, verifyPaymentProof, PAYMENT_PROOF_MAX_BYTES, type CheckedPayment, type Deployments } from "@ledgerline/core";
import { Site, btnPrimary } from "../components/landing/site";
import { Notice, TxLink, humanError, usePageTitle } from "../components/ui";
import { api, eventArchive } from "../lib/api";
import { paymentProver } from "../lib/prover";

type State = { step: "idle" } | { step: "checking"; name: string } | { step: "bad"; name: string; why: string } | { step: "ok"; name: string; payment: CheckedPayment };

/** Public page: check a file made with "Prove a payment". The file stays in the browser. */
export function VerifyPayment() {
  usePageTitle("Check a payment");
  const [state, setState] = useState<State>({ step: "idle" });
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const busy = state.step === "checking";

  async function check(file: File | undefined) {
    if (!file || busy) return;
    const name = file.name;
    setState({ step: "checking", name });
    try {
      if (file.size > PAYMENT_PROOF_MAX_BYTES) throw new Error("This isn't a Ledgerline payment proof file.");
      const proof = parsePaymentProof(await file.text());
      const [{ deployments }, { prover, pinnedVk }] = await Promise.all([api<{ deployments: Deployments }>("/api/chain/config"), paymentProver()]);
      setState({ step: "ok", name, payment: await verifyPaymentProof(proof, deployments, prover, pinnedVk, eventArchive) });
    } catch (e) {
      setState({ step: "bad", name, why: humanError(e) });
    } finally {
      if (input.current) input.current.value = "";
    }
  }

  return (
    <Site>
      <div className="mx-auto max-w-[46rem] px-5 pt-12 pb-20 sm:px-6 lg:pt-16">
        <h1 className="text-[clamp(2rem,4vw,2.75rem)] leading-[1.08] font-medium tracking-[-0.03em]">Check a payment</h1>
        <p className="mt-3 max-w-[60ch] text-ink-soft">
          Somebody sent you a Ledgerline proof file? Choose it here to see how much they were paid. The file is checked in this browser against Stellar testnet and isn't uploaded.
        </p>

        <div
          className={`mt-8 rounded-[14px] border border-dashed p-8 text-center transition-colors ${over ? "border-ink bg-card" : "border-field"}`}
          onDragOver={(e) => { e.preventDefault(); setOver(true); }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); void check(e.dataTransfer.files[0]); }}
        >
          <input ref={input} id="proof-file" type="file" accept=".json,application/json" className="peer sr-only" disabled={busy} onChange={(e) => void check(e.target.files?.[0])} />
          <label htmlFor="proof-file" className={`${btnPrimary} cursor-pointer peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ink ${busy ? "pointer-events-none opacity-60" : ""}`}>
            {busy ? "Checking…" : state.step === "idle" ? "Choose proof file" : "Choose another file"}
          </label>
          <p className="mt-3 text-sm break-words text-ink-soft">{state.step === "idle" ? "or drop it here" : state.name}</p>
        </div>

        <div className="mt-6" aria-live="polite">
          {state.step === "bad" ? <Notice tone="error">{state.why}</Notice> : null}
          {state.step === "ok" ? <Result payment={state.payment} /> : null}
        </div>

        <h2 className="mt-14 text-[1.35rem] font-semibold tracking-[-0.02em]">What a proof doesn't show</h2>
        <ul className="mt-4 grid list-disc gap-2 pl-5 text-ink-soft">
          <li>Who gave you the file. A proof can be passed on, so ask the person to show that the receiving address is theirs.</li>
          <li>Which company paid, or what the payment was for. It shows wallet addresses only.</li>
          <li>Whether the money is still there, or any other payment.</li>
          <li>Real money. This is Stellar testnet, and tUSDC is a test dollar. The proof circuit comes from the token's SDK and hasn't been audited.</li>
        </ul>
      </div>
    </Site>
  );
}

function Result({ payment: p }: { payment: CheckedPayment }) {
  const rows: [string, ReactNode][] = [
    ["Paid to", <span className="font-mono text-sm break-all">{p.to}</span>],
    ["Paid from", <span className="font-mono text-sm break-all">{p.from}</span>],
    ["Transaction", <TxLink hash={p.txHash} label="View on Stellar" />],
  ];
  return (
    <section className="surface rounded-[14px] p-5 sm:p-6" aria-labelledby="result">
      <h2 id="result" className="text-sm font-medium text-ok">This proof is valid</h2>
      <p className="mt-2 text-[2rem] leading-tight font-medium tracking-[-0.03em] tabular-nums">{formatAmount(p.amount)} tUSDC</p>
      <dl className="mt-5 grid gap-3">
        {rows.map(([k, v]) => (
          <div key={k} className="grid gap-0.5 border-t border-rule pt-3 sm:grid-cols-[8rem_1fr] sm:gap-4">
            <dt className="text-sm text-ink-soft">{k}</dt>
            <dd className="m-0 min-w-0">{v}</dd>
          </div>
        ))}
      </dl>
      {p.source === "archive" ? (
        <p className="mt-4 text-sm text-ink-soft">Stellar's public server no longer keeps this payment's details, so they were read from Ledgerline's saved copy. The transaction link still opens the original.</p>
      ) : null}
    </section>
  );
}
