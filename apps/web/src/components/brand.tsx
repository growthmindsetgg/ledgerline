/**
 * Ledgerline's own mark: a small sun, one tilted orbit, and the ledger line
 * it crosses. Original artwork, drawn here.
 */
export function Mark({ size = 32, animate = true }: { size?: number; animate?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden focusable="false">
      <line x1="1" y1="22.5" x2="31" y2="22.5" stroke="#5a679a" strokeWidth="1" />
      <ellipse cx="16" cy="16" rx="13" ry="6" transform="rotate(-20 16 16)" stroke="#9ba6c6" strokeOpacity=".7" strokeWidth="1" />
      <circle cx="16" cy="16" r="3.6" fill="#f0c36a" />
      <circle cx="16" cy="16" r="6" fill="#f0c36a" fillOpacity=".12" />
      <circle className={animate ? "orbit-body" : undefined} cx={animate ? 0 : 25.6} cy={animate ? 0 : 9.8} r="1.9" fill="#e6eaf6" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="inline-flex items-center gap-2.5">
      <Mark />
      <span className="text-[1.15rem] font-[680] tracking-[-0.02em] text-ink">Ledgerline</span>
    </span>
  );
}

/**
 * The welcome-screen sky: the company ledger at the centre, with the people who
 * touch it on their own orbits. Decorative; the page text says the same thing.
 */
export function OrbitSky({ className = "" }: { className?: string }) {
  const rings = [
    { rx: 70, ry: 26, o: 0.55 },
    { rx: 122, ry: 46, o: 0.4 },
    { rx: 176, ry: 66, o: 0.28 },
    { rx: 232, ry: 88, o: 0.18 },
  ];
  return (
    <svg className={className} viewBox="0 0 520 360" fill="none" aria-hidden focusable="false">
      <defs>
        <radialGradient id="ll-sun" cx="50%" cy="50%" r="50%">
          <stop offset="0" stopColor="#f7d898" />
          <stop offset=".55" stopColor="#f0c36a" />
          <stop offset="1" stopColor="#f0c36a" stopOpacity="0" />
        </radialGradient>
      </defs>
      <g transform="rotate(-18 260 180)">
        {rings.map((r) => (
          <ellipse key={r.rx} cx="260" cy="180" rx={r.rx} ry={r.ry} stroke="#9ba6c6" strokeOpacity={r.o} strokeWidth="1" />
        ))}
        {/* Bodies on their orbits: gold for the owner, starlight for staff, violet for the auditor who reads sealed amounts. */}
        <circle cx={260 + 70 * Math.cos(2.4)} cy={180 + 26 * Math.sin(2.4)} r="5" fill="#f0c36a" />
        <circle cx={260 + 122 * Math.cos(-0.7)} cy={180 + 46 * Math.sin(-0.7)} r="4" fill="#e6eaf6" />
        <circle cx={260 + 122 * Math.cos(3.6)} cy={180 + 46 * Math.sin(3.6)} r="3" fill="#e6eaf6" fillOpacity=".8" />
        <circle cx={260 + 176 * Math.cos(0.5)} cy={180 + 66 * Math.sin(0.5)} r="3.5" fill="#e6eaf6" fillOpacity=".9" />
        <circle cx={260 + 232 * Math.cos(-2.3)} cy={180 + 88 * Math.sin(-2.3)} r="5" fill="#b9a2ff" />
        <circle cx={260 + 232 * Math.cos(-2.3)} cy={180 + 88 * Math.sin(-2.3)} r="10" stroke="#b9a2ff" strokeOpacity=".4" />
      </g>
      <line x1="90" y1="232" x2="520" y2="232" stroke="#5a679a" strokeOpacity=".7" />
      <circle cx="260" cy="180" r="34" fill="url(#ll-sun)" fillOpacity=".35" />
      <circle cx="260" cy="180" r="14" fill="#f0c36a" />
    </svg>
  );
}

/** A corner of an orbital diagram for the balance panel. Decorative. */
export function OrbitArc({ className = "" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 420 220" fill="none" aria-hidden focusable="false">
      <g transform="rotate(-14 300 110)">
        <ellipse cx="300" cy="110" rx="90" ry="34" stroke="#9ba6c6" strokeOpacity=".22" />
        <ellipse cx="300" cy="110" rx="150" ry="58" stroke="#9ba6c6" strokeOpacity=".14" />
        <ellipse cx="300" cy="110" rx="214" ry="84" stroke="#9ba6c6" strokeOpacity=".08" />
        <circle cx={300 + 90 * Math.cos(2.7)} cy={110 + 34 * Math.sin(2.7)} r="3" fill="#e6eaf6" fillOpacity=".55" />
        <circle cx={300 + 150 * Math.cos(2.2)} cy={110 + 58 * Math.sin(2.2)} r="4" fill="#b9a2ff" fillOpacity=".7" />
      </g>
      <circle cx="300" cy="110" r="26" fill="#f0c36a" fillOpacity=".07" />
      <circle cx="300" cy="110" r="9" fill="#f0c36a" fillOpacity=".5" />
    </svg>
  );
}
