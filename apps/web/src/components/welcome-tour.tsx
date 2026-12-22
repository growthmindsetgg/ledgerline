import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { Banknote, Eye, FileCheck2, KeyRound, LockKeyhole, ReceiptText, Send, ShieldCheck, Sparkles, Users, Wallet, X } from "lucide-react";
import { Button, Sheet } from "./ui";
import { loadIntent } from "../lib/identity";
import { useSession } from "../lib/session";

/**
 * The welcome tour: up to three short cards for the person's view (owner,
 * manager, employee or auditor), the last one always what is private and what
 * is not. It never opens by itself: the top bar's "Quick tour" button and the
 * account menu open it, and on a first visit to the Overview a small inline
 * prompt offers it once. Admin's "Show welcome tour" calls resetTour, which
 * also asks for the tour to open on the next load.
 */
const key = (pk: string, ws: string) => `ledgerline.tour.${pk}.${ws}`;
const OPEN_KEY = "ledgerline.tourOpen";
export const resetTour = (pk: string, ws: string) => {
  try {
    localStorage.removeItem(key(pk, ws));
    localStorage.setItem(OPEN_KEY, `${pk}.${ws}`);
  } catch {
    /* storage unavailable */
  }
};
/** Dispatch on window to open the tour from anywhere. */
export const TOUR_EVENT = "ledgerline:tour";
export const openTour = () => window.dispatchEvent(new Event(TOUR_EVENT));

interface Card {
  title: string;
  lede: string;
  points: { icon: typeof Wallet; text: ReactNode }[];
}

const PRIVACY: Card = {
  title: "What's private, and what isn't",
  lede: "Payments run on a public network, but amounts stay hidden.",
  points: [
    { icon: LockKeyhole, text: <><b>Private:</b> payment amounts and balances.</> },
    { icon: Eye, text: <><b>Public:</b> who paid whom and when, and any money you add, cash out or invest.</> },
    {
      icon: KeyRound,
      text: (
        <>
          <b>Who can read amounts:</b> the sender, the recipient, the auditor and the Ledgerline server. The auditor and the server can't move treasury money.
        </>
      ),
    },
  ],
};

function cardsFor(role: string, company: string): Card[] {
  if (role === "employee")
    return [
      {
        title: `Welcome to ${company}`,
        lede: "Your pay, your claims and your money, in one place.",
        points: [
          { icon: Banknote, text: <>Your pay lands in your private balance. <b>Overview</b> shows each payment.</> },
          { icon: Send, text: <>Choose <b>Withdraw</b> to cash out; that amount becomes public. Sending to a teammate stays private.</> },
        ],
      },
      {
        title: "How claims work",
        lede: "Upload, check, submit.",
        points: [
          { icon: ReceiptText, text: <>Choose <b>Upload invoice</b>, check the details Ledgerline reads from it, then submit.</> },
          { icon: FileCheck2, text: <>Claims within budget are paid automatically. A manager checks the rest.</> },
        ],
      },
      PRIVACY,
    ];
  if (role === "manager")
    return [
      {
        title: `Welcome to ${company}`,
        lede: "You help run payroll and expenses. The owner holds the treasury.",
        points: [
          { icon: ReceiptText, text: <>On <b>Expenses</b>, approve or reject the claims that need a person.</> },
          { icon: Send, text: <>On <b>Payroll</b>, prepare pay runs. The owner or the payroll operator pays them.</> },
          { icon: Users, text: <>On <b>Team</b>, invite employees. <b>Reports</b> shows the totals.</> },
        ],
      },
      {
        title: "Your own pay",
        lede: "You're paid the same way as everyone else.",
        points: [
          { icon: Wallet, text: <>Pay and reimbursements land in your private balance, under <b>My wallet</b>.</> },
          { icon: Send, text: <>Choose <b>Withdraw</b> to cash out. That amount becomes public.</> },
        ],
      },
      PRIVACY,
    ];
  if (role === "auditor")
    return [
      {
        title: `Welcome to ${company}`,
        lede: "You can see everything and change nothing.",
        points: [
          { icon: Eye, text: <><b>Reports</b> shows the totals. <b>Audit</b> lists everything that happened.</> },
          { icon: KeyRound, text: <>Your auditor key is saved in this browser. It can read amounts, not move money.</> },
        ],
      },
      {
        title: "Check every payment",
        lede: "Compare what was paid with the company's records.",
        points: [
          {
            icon: FileCheck2,
            text: <>On <b>Audit</b>, choose <b>Decrypt with auditor key</b> to match each payment to its pay or claim record.</>,
          },
          { icon: ShieldCheck, text: <>The <b>Tamper check</b> shows whether anyone changed a past entry.</> },
        ],
      },
      PRIVACY,
    ];
  return [
    {
      title: `Welcome to ${company}`,
      lede: "Pay your team and their expenses in test dollars, with every amount private.",
      points: [
        { icon: Users, text: <>On <b>Team</b>, invite people and approve each person's wallet.</> },
        { icon: Wallet, text: <>On <b>Treasury</b>, add test funds and set some aside for automatic payments.</> },
        { icon: Send, text: <>On <b>Payroll</b>, prepare a pay run and send it.</> },
      ],
    },
    {
      title: "How money moves",
      lede: "Straight from your treasury to each person.",
      points: [
        { icon: ReceiptText, text: <>Claims within your limits are paid automatically. The rest wait for you on <b>Expenses</b>.</> },
        { icon: Sparkles, text: <>The payroll and expense operators pay for you, but only from the money you set aside.</> },
        { icon: ShieldCheck, text: <>Nobody can be paid until you approve their wallet on <b>Team</b>.</> },
      ],
    },
    PRIVACY,
  ];
}

/**
 * Mounted once by the app shell, so the top-bar button works on every page and
 * during the guided demo. Renders the first-visit prompt (Overview only) and the tour sheet.
 */
export function WelcomeTour() {
  const { identity, workspace, walletLocked } = useSession();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const [i, setI] = useState(0);
  const [, force] = useState(0);
  const k = identity && workspace ? key(identity.publicKey, workspace.id) : null;

  const show = useCallback(() => {
    setI(0);
    setOpen(true);
  }, []);

  useEffect(() => {
    window.addEventListener(TOUR_EVENT, show);
    return () => window.removeEventListener(TOUR_EVENT, show);
  }, [show]);

  // Admin's "Show welcome tour" resets the tour and reloads: open it once this person's company is loaded.
  useEffect(() => {
    if (!identity || !workspace) return;
    try {
      if (localStorage.getItem(OPEN_KEY) === `${identity.publicKey}.${workspace.id}`) {
        localStorage.removeItem(OPEN_KEY);
        show();
      }
    } catch {
      /* storage unavailable */
    }
  }, [identity, workspace, show]);

  if (!identity) return null;

  const seen = (() => {
    try {
      return !k || !!localStorage.getItem(k);
    } catch {
      return true;
    }
  })();
  const markSeen = () => {
    try {
      if (k) localStorage.setItem(k, new Date().toISOString());
    } catch {
      /* storage unavailable */
    }
    force((n) => n + 1);
  };

  const role = workspace?.me.role ?? (loadIntent() === "employee" ? "employee" : "owner");
  const cards = cardsFor(role, workspace?.name ?? "Ledgerline");
  const card = cards[Math.min(i, cards.length - 1)]!;
  const last = i >= cards.length - 1;
  const done = () => {
    setOpen(false);
    markSeen();
  };

  // The prompt shows once, on the Overview, and not over the unlock, waiting or wallet setup screens.
  const me = workspace?.me;
  const promptable =
    !seen &&
    !open &&
    pathname === "/" &&
    !!me &&
    me.status === "active" &&
    !(walletLocked && me.role !== "auditor") &&
    !((me.role === "employee" || me.role === "manager") && me.onchain_status !== "registered");

  return (
    <>
      {promptable ? (
        <aside aria-label="Quick tour" className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[12px] border border-rule bg-card py-2 pr-2 pl-4 text-sm">
          <p className="min-w-0 flex-1 text-ink-soft">
            <span className="font-medium text-ink">New here?</span> Take a one-minute tour.
          </p>
          <div className="flex items-center gap-1">
            <Button variant="quiet" size="sm" onClick={show}>Start the tour</Button>
            <button
              type="button"
              onClick={markSeen}
              aria-label="Dismiss the tour prompt"
              className="grid size-9 place-items-center rounded-full text-ink-soft transition-colors duration-[120ms] hover:bg-veil hover:text-ink"
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
        </aside>
      ) : null}
      <Sheet
        open={open}
        onClose={done}
        title={card.title}
        description={card.lede}
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-1.5" aria-label={`Card ${i + 1} of ${cards.length}`} role="img">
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
              <Button onClick={() => (last ? done() : setI(i + 1))} autoFocus>{last ? "Done" : "Next"}</Button>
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
        {last ? (
          <p className="mt-5 text-[13px]">
            <Link
              to="/docs#privacy"
              onClick={done}
              className="font-medium text-ink-soft underline decoration-ink/30 underline-offset-[3px] hover:text-ink hover:decoration-ink"
            >
              How it works
            </Link>
          </p>
        ) : null}
      </Sheet>
    </>
  );
}
