/**
 * Ledgerline's mark: a ledger page with two lines, the second one sealed.
 * Original artwork, drawn here.
 */
export function Mark({ size = 24 }: { size?: number; animate?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden focusable="false">
      <rect width="24" height="24" rx="6" fill="#14161a" />
      <rect x="5.5" y="7.5" width="13" height="2.2" rx="1.1" fill="#ffffff" />
      <rect x="5.5" y="14.3" width="9" height="2.2" rx="1.1" fill="#8f86ff" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="inline-flex items-center gap-2">
      <Mark />
      <span className="text-[1.05rem] font-[660] tracking-[-0.025em] text-ink">Ledgerline</span>
    </span>
  );
}
