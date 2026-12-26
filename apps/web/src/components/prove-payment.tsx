import { useState } from "react";
import { Link } from "react-router-dom";
import { formatAmount, provePayment, type ConfidentialWallet, type Deployments } from "@ledgerline/core";
import { api, eventArchive } from "../lib/api";
import { paymentProver } from "../lib/prover";
import { Button, Field, Notice, Select, Sheet, fmtDate, useAction, useToast } from "./ui";

export interface ProvablePayment {
  key: string;
  title: string;
  date: string;
  amount: string;
  tx: string;
}

/** Pick one payment you received and save a file that proves its amount to whoever you give the file to. */
export function ProvePaymentSheet({ open, onClose, payments, wallet, token }: { open: boolean; onClose: () => void; payments: ProvablePayment[]; wallet: ConfidentialWallet; token: string }) {
  const toast = useToast();
  const [picked, setPicked] = useState("");
  const row = payments.find((p) => p.key === picked) ?? payments[0];
  const make = useAction(async () => {
    if (!row) return;
    const [{ deployments }, { prover }] = await Promise.all([api<{ deployments: Deployments }>("/api/chain/config"), paymentProver()]);
    const file = await provePayment({ address: wallet.address, keys: wallet.keys, token }, row.tx, deployments, prover, eventArchive);
    const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 1)], { type: "application/json" }));
    Object.assign(document.createElement("a"), { href: url, download: `ledgerline-payment-${row.tx.slice(0, 8)}.json` }).click();
    URL.revokeObjectURL(url);
    toast({ text: "Proof saved. Send the file to the person who asked for it." });
    onClose();
  });
  return (
    <Sheet
      open={open}
      onClose={() => !make.busy && onClose()}
      title="Prove a payment"
      description="Show a landlord or a bank that one payment reached you, without showing the others."
      error={make.error}
      footer={<Button onClick={() => void make.run()} busy={make.busy} disabled={!row}>Save proof file</Button>}
    >
      <div className="grid gap-4">
        <Field label="Payment">
          <Select value={row?.key ?? ""} onChange={(e) => setPicked(e.target.value)} disabled={make.busy}>
            {payments.map((p) => <option key={p.key} value={p.key}>{`${p.title}, ${fmtDate(p.date)}, ${formatAmount(BigInt(p.amount))} tUSDC`}</option>)}
          </Select>
        </Field>
        <Notice tone="warn">Anyone who has this file can read this payment's amount and both wallet addresses, and can pass it on. It can't be taken back.</Notice>
        <p className="text-sm text-ink-soft">
          They check it at <Link to="/verify-payment" target="_blank" className="font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">{`${location.host}/verify-payment`}</Link>. No account is needed.
        </p>
      </div>
    </Sheet>
  );
}
