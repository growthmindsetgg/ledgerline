/**
 * Ledgerline's mark: a ledger page with two lines, the second one sealed.
 * Original artwork, drawn here.
 */
export function Mark({ size = 24 }: { size?: number; animate?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden focusable="false">
      <rect width="24" height="24" rx="6" className="mark-tile fill-lift-2" />
      <rect x="5.5" y="7.5" width="13" height="2.2" rx="1.1" className="mark-ink fill-ink" />
      <rect x="5.5" y="14.3" width="9" height="2.2" rx="1.1" className="mark-seal fill-seal" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="inline-flex items-center gap-2">
      <Mark />
      <span className="text-[1.05rem] font-semibold tracking-[-0.02em] text-ink">Ledgerline</span>
    </span>
  );
}
