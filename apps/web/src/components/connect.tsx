/**
 * The two ways in: connect a Stellar wallet, or create a demo account kept in
 * this browser. Used by the sign-in screen and the invite page.
 */
import { useEffect, useState } from "react";
import { Button, Field, Input, Notice } from "./ui";
import { connectWallet, detectWallets, walletOptions, type WalletOption } from "../lib/wallets";

export function WalletIcon({ wallet }: { wallet: WalletOption }) {
  const [broken, setBroken] = useState(false);
  if (!wallet.icon || broken)
    return (
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-edge bg-lift text-sm font-semibold" aria-hidden>
        {wallet.name.charAt(0)}
      </span>
    );
  // crossOrigin is required: the page is cross-origin isolated (COEP require-corp) for the in-browser prover.
  return <img src={wallet.icon} alt="" crossOrigin="anonymous" onError={() => setBroken(true)} className="size-9 shrink-0 rounded-lg bg-lift object-contain p-1" />;
}

/** Lists Stellar wallets with their install state; resolves with the connected address. */
export function WalletPicker({ onConnected, busyLabel = "Connecting…" }: { onConnected: (address: string, walletId: string, walletName: string) => Promise<void>; busyLabel?: string }) {
  const [found, setFound] = useState<Record<string, boolean> | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void detectWallets().then(setFound);
  }, []);
  const options = walletOptions();
  const sorted = found ? [...options].sort((a, b) => Number(!!found[b.id]) - Number(!!found[a.id])) : options;

  const connect = async (w: WalletOption) => {
    setError(null);
    setBusy(w.id);
    try {
      const address = await connectWallet(w.id);
      await onConnected(address, w.id, w.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      <ul className="divide-y divide-rule overflow-hidden rounded-xl border border-rule bg-sheet">
        {sorted.map((w) => {
          const installed = found?.[w.id];
          return (
            <li key={w.id} className="flex items-center gap-3 px-4 py-3">
              <WalletIcon wallet={w} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 font-medium">
                  {w.name}
                  {found && installed && <span className="rounded-full bg-ok-soft px-2 py-0.5 text-[11px] font-medium text-ok">Detected</span>}
                </div>
                <div className="text-xs text-ink-soft">{w.note}</div>
              </div>
              {found === null ? (
                <span className="text-xs text-ink-soft">Checking…</span>
              ) : installed ? (
                <Button className="min-h-11" busy={busy === w.id} disabled={!!busy} onClick={() => void connect(w)}>
                  {busy === w.id ? busyLabel : "Connect"}
                </Button>
              ) : w.url ? (
                <a className="min-h-11 content-center rounded-lg border border-edge px-3 text-sm text-ink-soft hover:border-ink-soft hover:text-ink" href={w.url} target="_blank" rel="noreferrer">
                  Install
                </a>
              ) : null}
            </li>
          );
        })}
      </ul>
      {error && <div className="mt-3"><Notice tone="error">{error}</Notice></div>}
      <p className="mt-3 text-xs leading-relaxed text-ink-soft">
        The wallet must be set to <strong className="text-ink">Testnet</strong> and able to sign messages (SEP-53). You approve one sign-in message, and one more per
        company to unlock your private balance. Each payment asks you to sign its transaction.
      </p>
    </div>
  );
}

/** Create a demo person: a fresh testnet key kept in this browser. */
export function DemoAccountForm({
  onCreate,
  cta = "Create demo account",
  defaultName = "",
  hintText = "Shown to your team. A fresh Stellar testnet key is created and kept in this browser.",
}: { onCreate: (name: string) => Promise<void>; cta?: string; defaultName?: string; hintText?: string }) {
  const [name, setName] = useState(defaultName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (!name.trim()) return;
        setBusy(true);
        setError(null);
        try {
          await onCreate(name.trim());
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <Field label="Your name" hint={hintText}>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Olivia" maxLength={40} required />
      </Field>
      <Button className="mt-4 min-h-11 w-full" busy={busy} disabled={!name.trim()}>{cta}</Button>
      {error && <div className="mt-3"><Notice tone="error">{error}</Notice></div>}
    </form>
  );
}
