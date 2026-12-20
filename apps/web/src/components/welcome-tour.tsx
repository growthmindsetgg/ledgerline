import { useEffect, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { Banknote, Eye, FileCheck2, KeyRound, LockKeyhole, ReceiptText, Send, ShieldCheck, Sparkles, Users, Wallet } from "lucide-react";
import { Button, Sheet } from "./ui";
import { useSession } from "../lib/session";

/**
 * The first-login tour: four short cards for the person's view (company,
 * employee or auditor), shown once per person and company on this device.
 * Skippable; Admin (owners) and the account menu bring it back.
 */
const key = (pk: string, ws: string) => `ledgerline.tour.${pk}.${ws}`;
export const resetTour = (pk: string, ws: string) => localStorage.removeItem(key(pk, ws));
export const TOUR_EVENT = "ledgerline:tour";

interface Card {
  title: string;
  lede: string;
  points: { icon: typeof Wallet; text: ReactNode }[];
}

function cardsFor(role: string, company: string): Card[] {
  const privacy: Card = {
    title: "Private by design",
    lede: "What stays sealed, and who can open it.",
    points: [
      { icon: LockKeyhole, text: <>Amounts are encrypted on chain. Anyone can see <b>who</b> was paid, never <b>how much</b>.</> },
      { icon: KeyRound, text: <>Your keys stay in your wallet (or in this browser for a demo account). Ledgerline only sees the signatures you approve.</> },
      { icon: ShieldCheck, text: <>A new wallet can only be paid after the owner approves its exact address, so nobody can slip another one in.</> },
      { icon: Eye, text: <>The company's auditor can read the history with a separate key, and can't move money.</> },
    ],
  };
  if (role === "employee")
    return [
      {
        title: `Welcome to ${company}`,
        lede: "Your pay, your claims and your money, in one place.",
        points: [
          { icon: Banknote, text: <>See each pay period and when it arrived.</> },
          { icon: ReceiptText, text: <>Upload an invoice to get money back for work costs.</> },
          { icon: Send, text: <>Withdraw to a Stellar address that holds tUSDC, or send to a teammate privately.</> },
        ],
      },
      {
        title: "How your pay works",
        lede: "Pay lands in your private balance on Stellar.",
        points: [
          { icon: Wallet, text: <>Find it under <b>My wallet</b>. On chain, only you and the company's auditor can read the amount.</> },
          { icon: Send, text: <>Choose <b>Withdraw</b> to move it to a public address. That amount becomes public on the way out.</> },
        ],
      },
      {
        title: "How claims work",
        lede: "Upload, check, submit. The rules do the rest.",
        points: [
          { icon: ReceiptText, text: <>Choose <b>Upload invoice</b>. Ledgerline reads the vendor, amount and date; you check them before you submit.</> },
          { icon: FileCheck2, text: <>Small receipted claims are approved automatically. Others wait for a manager; fakes and duplicates are stopped.</> },
          { icon: Wallet, text: <>Approved claims are paid to the wallet the owner approved, saved when you submitted.</> },
        ],
      },
      privacy,
    ];
  if (role === "auditor")
    return [
      {
        title: `Welcome to ${company}`,
        lede: "You have a read-only view of the books.",
        points: [
          { icon: Eye, text: <>Open <b>Reports</b> for totals and <b>Audit</b> for every event, in order, with its chain record.</> },
          { icon: KeyRound, text: <>Your auditor key lives in this browser. It decrypts amounts and nothing else.</> },
        ],
      },
      privacy,
    ];
  return [
    {
      title: `Welcome to ${company}`,
      lede: "Payroll and expenses in USDC on Stellar, with every amount kept private.",
      points: [
        { icon: Users, text: <>Add your team with invite links, then approve each person's wallet.</> },
        { icon: Banknote, text: <>Run payroll in one step, every pay period.</> },
        { icon: ReceiptText, text: <>Let expense claims check themselves against your limits.</> },
      ],
    },
    {
      title: "How payroll works",
      lede: "Fund, set pay, send.",
      points: [
        { icon: Wallet, text: <>Add funds to the <b>Treasury</b>. On testnet the dollars are free test funds.</> },
        { icon: Users, text: <>Set each person's pay on <b>Team</b>.</> },
        { icon: Send, text: <>On <b>Payroll</b>, prepare a pay run and send it. Each payment is a private transfer you can follow on chain.</> },
      ],
    },
    {
      title: "How claims work",
      lede: "Your limits decide; you only see what needs you.",
      points: [
        { icon: ReceiptText, text: <>Employees upload an invoice and Ledgerline reads it.</> },
        { icon: FileCheck2, text: <>Small receipted claims under your limits are approved. Bigger, odd or edited ones wait for you; fakes and duplicates are stopped.</> },
        { icon: Sparkles, text: <>Approved claims are paid from the treasury, by itself once you set an expense allowance, to the address saved when the claim was made.</> },
      ],
    },
    privacy,
  ];
}

export function WelcomeTour({ suppressed }: { suppressed: boolean }) {
  const { identity, workspace } = useSession();
  const { pathname } = useLocation();
  const [i, setI] = useState(0);
  const [, force] = useState(0);
  // Re-read on the reopen event (account menu), without a reload.
  useEffect(() => {
    const on = () => {
      setI(0);
      force((n) => n + 1);
    };
    window.addEventListener(TOUR_EVENT, on);
    return () => window.removeEventListener(TOUR_EVENT, on);
  }, []);
  if (!identity || !workspace || suppressed || pathname !== "/") return null;
  const me = workspace.me;
  if (me.status !== "active") return null;
  // Employees and managers see it once their wallet is set up, not over the waiting or setup screens.
  if ((me.role === "employee" || me.role === "manager") && me.onchain_status !== "registered") return null;
  const k = key(identity.publicKey, workspace.id);
  if (localStorage.getItem(k)) return null;

  const cards = cardsFor(me.role, workspace.name);
  const card = cards[Math.min(i, cards.length - 1)]!;
  const last = i >= cards.length - 1;
  const done = () => {
    localStorage.setItem(k, new Date().toISOString());
    force((n) => n + 1);
  };

  return (
    <Sheet
      open
      onClose={done}
      title={card.title}
      description={card.lede}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5" aria-label={`Step ${i + 1} of ${cards.length}`} role="img">
            {cards.map((_, n) => (
              <span key={n} className={`tour-dot h-1.5 rounded-full transition-all duration-200 ${n === i ? "w-5 bg-ink" : "w-1.5 bg-ink/20"}`} />
            ))}
          </div>
          <div className="flex gap-2">
            {i === 0 ? (
              <Button variant="ghost" onClick={done}>Skip tour</Button>
            ) : (
              <Button variant="ghost" onClick={() => setI(i - 1)}>Back</Button>
            )}
            <Button onClick={() => (last ? done() : setI(i + 1))} autoFocus>{last ? "Get started" : "Next"}</Button>
          </div>
        </div>
      }
    >
      <ul className="space-y-3.5">
        {card.points.map((p, n) => (
          <li key={n} className="flex gap-3 text-sm text-ink-soft [&_b]:font-medium [&_b]:text-ink">
            <span className="key-tile grid size-8 shrink-0 place-items-center rounded-[9px] border bg-card text-ink" aria-hidden>
              <p.icon className="size-4" strokeWidth={1.7} />
            </span>
            <span className="pt-1.5">{p.text}</span>
          </li>
        ))}
      </ul>
      {i === 0 && <p className="mt-5 text-xs text-ink-faint">Stellar testnet: test funds only. {cards.length} short cards; skip any time.</p>}
    </Sheet>
  );
}
