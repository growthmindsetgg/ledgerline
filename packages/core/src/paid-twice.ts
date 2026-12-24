/** One payslip as the books hold it. `period` is null on runs made before pay runs recorded their month. */
export interface PaidRun {
  period_label: string;
  period?: string | null;
  kind?: string | null;
  items: { tx_hash: string | null; recipient_address: string; display_name: string }[];
}

export interface PaidTwice {
  name: string;
  period: string;
  txs: string[];
}

/**
 * People who got more than one regular payslip for the same period. Each payment matches the books, so comparing
 * amounts alone never shows it. Bonuses are extra on purpose and don't count; nor do payslips that weren't sent.
 */
export function paidTwice(runs: PaidRun[]): PaidTwice[] {
  const seen = new Map<string, PaidTwice>();
  for (const r of runs) {
    if (r.kind === "bonus") continue;
    const period = r.period ?? r.period_label;
    for (const i of r.items) {
      if (!i.tx_hash) continue;
      const key = `${i.recipient_address} ${period}`;
      const s = seen.get(key) ?? { name: i.display_name, period: r.period_label, txs: [] };
      if (!s.txs.includes(i.tx_hash)) s.txs.push(i.tx_hash);
      seen.set(key, s);
    }
  }
  return [...seen.values()].filter((s) => s.txs.length > 1);
}
