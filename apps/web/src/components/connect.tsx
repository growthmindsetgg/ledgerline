/**
 * The two ways in: connect a Stellar wallet, or create a demo account kept in
 * this browser. Used by the sign-in screen and the invite page.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Button, Card, Field, Input, Notice, humanError } from "./ui";
import { api } from "../lib/api";
import { addWalletIdentity, listIdentities, loadToken, saveToken, signMessage } from "../lib/identity";
import { WrongNetworkError, connectWallet, detectWallets, walletOptions, type WalletOption } from "../lib/wallets";

/**
 * Sign a connected wallet in and remember it on this device; the caller then switches to it, with no
 * second signature. Nothing is saved if the person declines. With no `name`, the server keeps the one
 * this account already has, so a returning person is never renamed.
 */
export async function walletSignIn(address: string, walletId: string, name = ""): Promise<void> {
  const known = listIdentities().find((i) => i.publicKey === address);
  const as = name.trim() || known?.name || "";
  if (known && as === known.name && loadToken(address)) {
    addWalletIdentity(known.name, address, walletId);
    return;
  }
  const { message, nonce } = await api<{ message: string; nonce: string }>("/api/auth/challenge", { body: { address } });
  const signature = await signMessage({ kind: "wallet", name: as, publicKey: address, walletId }, message);
  const { token, user } = await api<{ token: string; user: { display_name: string } }>("/api/auth/verify", { body: { address, signature, displayName: as, nonce } });
  saveToken(address, token);
  addWalletIdentity(user.display_name, address, walletId);
}

/** The name the server gives a wallet that signed in without one: the start of its address. */
export const isUnnamed = (name: string, address: string) => name === address.slice(0, 6);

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

/** How many wallets to offer for install before the rest fold away. */
const INSTALL_SHOWN = 3;

/**
 * The wallets found in this browser, each with Connect; resolves with the connected address. With none
 * found, it offers the first few to install. A wallet on the wrong network is named right under its row,
 * with how to fix it. `guard` runs on the click, before the wallet opens; false stops there.
 */
export function WalletPicker({
  onConnected,
  busyLabel = "Connecting…",
  noWallet,
  guard,
}: {
  onConnected: (address: string, walletId: string, walletName: string) => Promise<void>;
  busyLabel?: string;
  noWallet?: ReactNode;
  guard?: () => boolean;
}) {
  const [found, setFound] = useState<Record<string, boolean> | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [network, setNetwork] = useState<{ walletId: string; message: string } | null>(null);
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    void detectWallets().then(setFound);
  }, []);

  if (!found)
    return (
      <Card flush role="status" className="flex min-h-[62px] items-center gap-3 px-4 text-sm text-ink-soft">
        <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />
        Looking for your wallet…
      </Card>
    );

  const sorted = [...walletOptions()].sort((a, b) => Number(!!found[b.id]) - Number(!!found[a.id]));
  const detected = sorted.filter((w) => found[w.id]).length;
  const visible = showAll ? sorted : sorted.slice(0, detected || INSTALL_SHOWN);

  const connect = async (w: WalletOption) => {
    setError(null);
    setNetwork(null);
    if (guard && !guard()) return;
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
      {detected === 0 && (
        <div className="mb-3"><Notice>{noWallet ?? "No Stellar wallet found in this browser. Install one, set it to Testnet, then reload this page."}</Notice></div>
      )}
      <Card flush className="overflow-hidden">
        <ul>
          {visible.map((w, i) => (
            <li key={w.id} className="flex flex-wrap items-center gap-3 px-4 py-3 [&+li]:border-t [&+li]:border-rule">
              <WalletIcon wallet={w} />
              <span className="min-w-0 flex-1 font-medium">{w.name}</span>
              {found[w.id] ? (
                <Button type="button" variant={i === 0 ? "primary" : "quiet"} className="min-h-10 max-sm:min-h-11" busy={busy === w.id} disabled={!!busy} aria-label={busy === w.id ? undefined : `Connect ${w.name}`} onClick={() => void connect(w)}>
                  {busy === w.id ? busyLabel : "Connect"}
                </Button>
              ) : w.url ? (
                <a
                  className="min-h-10 content-center rounded-full px-3.5 max-sm:min-h-11 text-sm text-ink-soft hover:bg-veil hover:text-ink"
                  href={w.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Install ${w.name}`}
                >
                  Install
                </a>
              ) : null}
              {busy === w.id && <p role="status" className="w-full text-[13px] text-ink-soft">Approve the requests in {w.name}.</p>}
              {network?.walletId === w.id && (
                <p role="alert" className="w-full rounded-[10px] border border-warn/30 bg-warn-soft px-3 py-2 text-sm text-ink">
                  <span className="font-medium text-warn">Wrong network. </span>
                  {network.message}
                </p>
              )}
            </li>
          ))}
        </ul>
      </Card>
      {sorted.length > (detected || INSTALL_SHOWN) && (
        <button type="button" className="mt-1.5 min-h-10 text-sm text-ink-soft hover:text-ink max-sm:min-h-11" aria-expanded={showAll} onClick={() => setShowAll((s) => !s)}>
          {showAll ? "Fewer wallets" : "More wallets"}
        </button>
      )}
      {error && <div className="mt-3"><Notice tone="error">{error}</Notice></div>}
    </div>
  );
}

/** Create a demo person: a fresh testnet key kept in this browser. `quiet` where the page already has a yellow button. */
export function DemoAccountForm({
  onCreate,
  cta = "Create demo account",
  defaultName = "",
  hintText = "",
  quiet = false,
}: { onCreate: (name: string) => Promise<void>; cta?: string; defaultName?: string; hintText?: string; quiet?: boolean }) {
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
          setError(humanError(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <Field label="Your name" hint={hintText || undefined}>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Olivia" autoComplete="name" maxLength={40} required />
      </Field>
      <Button variant={quiet ? "quiet" : "primary"} className="mt-4 min-h-11 w-full" busy={busy} disabled={!name.trim()}>{cta}</Button>
      {error && <div className="mt-3"><Notice tone="error">{error}</Notice></div>}
    </form>
  );
}
