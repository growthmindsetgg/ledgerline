/**
 * The two ways in: connect a Stellar wallet, or create a demo account kept in
 * this browser. Used by the sign-in screen and the invite page.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Button, Field, Input, Notice, humanError } from "./ui";
import { WrongNetworkError, connectWallet, detectWallets, walletOptions, type WalletOption } from "../lib/wallets";

export function WalletIcon({ wallet }: { wallet: WalletOption }) {
  const [broken, setBroken] = useState(false);
  if (!wallet.icon || broken)
    return (
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-rule bg-lift text-sm font-semibold" aria-hidden>
        {wallet.name.charAt(0)}
      </span>
    );
  // crossOrigin is required: the page is cross-origin isolated (COEP require-corp) for the in-browser prover.
  return <img src={wallet.icon} alt="" crossOrigin="anonymous" onError={() => setBroken(true)} className="size-9 shrink-0 rounded-lg bg-lift object-contain p-1" />;
}

/**
 * Lists Stellar wallets with their install state; resolves with the connected address. A wallet on the
 * wrong network is named right under its row, with how to fix it; `noWallet` is shown when none is installed.
 */
export function WalletPicker({
  onConnected,
  busyLabel = "Connecting…",
  noWallet,
}: {
  onConnected: (address: string, walletId: string, walletName: string) => Promise<void>;
  busyLabel?: string;
  noWallet?: ReactNode;
}) {
  const [found, setFound] = useState<Record<string, boolean> | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [network, setNetwork] = useState<{ walletId: string; message: string } | null>(null);
  useEffect(() => {
    void detectWallets().then(setFound);
  }, []);
  const [showAll, setShowAll] = useState(false);
  const options = walletOptions();
  const sorted = found ? [...options].sort((a, b) => Number(!!found[b.id]) - Number(!!found[a.id])) : options;
  const detected = found ? sorted.filter((w) => found[w.id]).length : 0;
  // With a wallet detected, lead with it and fold the rest; with none, show every option to install.
  const visible = detected > 0 && !showAll ? sorted.slice(0, detected) : sorted;

  const connect = async (w: WalletOption) => {
    setError(null);
    setNetwork(null);
    setBusy(w.id);
    try {
      const address = await connectWallet(w.id);
      await onConnected(address, w.id, w.name);
    } catch (e) {
      if (e instanceof WrongNetworkError) setNetwork({ walletId: w.id, message: e.message });
      else setError(humanError(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      {found && detected === 0 && noWallet ? <div className="mb-3"><Notice>{noWallet}</Notice></div> : null}
      <ul className="surface overflow-hidden rounded-[14px]">
        {visible.map((w, i) => {
          const installed = found?.[w.id];
          return (
            <li key={w.id} className="flex flex-wrap items-center gap-3 px-4 py-3 [&+li]:border-t [&+li]:border-rule">
              <WalletIcon wallet={w} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 font-medium">
                  {w.name}
                  {found && installed && <span className="rounded-full bg-ok-soft px-2 py-0.5 text-[11px] font-medium text-ok">Detected</span>}
                </div>
                <div className="text-xs text-ink-faint">{w.note}</div>
              </div>
              {found === null ? (
                <span className="text-xs text-ink-soft">Checking…</span>
              ) : installed ? (
                <Button variant={i === 0 ? "primary" : "quiet"} className="min-h-10" busy={busy === w.id} disabled={!!busy} onClick={() => void connect(w)}>
                  {busy === w.id ? busyLabel : "Connect"}
                </Button>
              ) : w.url ? (
                <a className="min-h-10 content-center rounded-full px-3.5 text-sm text-ink-soft hover:bg-veil hover:text-ink" href={w.url} target="_blank" rel="noreferrer">
                  Install
                </a>
              ) : null}
              {network?.walletId === w.id && (
                <p role="alert" className="w-full rounded-[10px] border border-warn/30 bg-warn-soft px-3 py-2 text-sm text-ink">
                  <span className="font-medium text-warn">Wrong network. </span>
                  {network.message}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {detected > 0 && sorted.length > detected && (
        <button type="button" className="mt-2 min-h-10 text-sm text-ink-soft hover:text-ink" onClick={() => setShowAll((s) => !s)}>
          {showAll ? "Show fewer wallets" : `More wallets (${sorted.length - detected})`}
        </button>
      )}
      {error && <div className="mt-3"><Notice tone="error">{error}</Notice></div>}
    </div>
  );
}

/** Create a demo person: a fresh testnet key kept in this browser. */
export function DemoAccountForm({
  onCreate,
  cta = "Create demo account",
  defaultName = "",
  hintText = "",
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
      <Field label="Your name" hint={hintText || undefined}>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Olivia" maxLength={40} required />
      </Field>
      <Button className="mt-4 min-h-11 w-full" busy={busy} disabled={!name.trim()}>{cta}</Button>
      {error && <div className="mt-3"><Notice tone="error">{error}</Notice></div>}
    </form>
  );
}
