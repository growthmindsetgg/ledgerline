import { useEffect, useState, useSyncExternalStore } from "react";
import { waitingNow, watchWaiting } from "../lib/co-sign";
import { Button, Sheet } from "./ui";

const list = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}` : (names[0] ?? "the second person"));

/** Shown on whatever page the owner is on while a second person has yet to sign. */
export function CoSignWaiting() {
  const w = useSyncExternalStore(watchWaiting, waitingNow)[0];
  const [now, setNow] = useState(() => Date.now());
  const [stopping, setStopping] = useState<number | null>(null);
  useEffect(() => {
    if (!w) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 15_000);
    // Leaving the page now would lose the signature that is on its way.
    const stay = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", stay);
    return () => {
      clearInterval(t);
      window.removeEventListener("beforeunload", stay);
    };
  }, [w?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!w) return null;
  const minutes = w.until ? Math.max(1, Math.ceil((Date.parse(w.until) - now) / 60_000)) : null;
  const cancel = () => {
    setStopping(w.key);
    w.cancel();
  };
  return (
    <Sheet open onClose={cancel} title="Waiting for the second signature" footer={<Button variant="quiet" busy={stopping === w.key} onClick={cancel}>Cancel request</Button>}>
      <div role="status" className="space-y-2 text-sm text-ink">
        <p>You've signed. Now {list(w.people)} has to sign as well, under Second signature in their own Ledgerline.</p>
        <p className="text-ink-soft">Keep this page open. Nothing is sent before they sign.{minutes ? ` The request runs out in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.` : ""}</p>
      </div>
    </Sheet>
  );
}
