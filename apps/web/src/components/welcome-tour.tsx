import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { Banknote, Eye, FileCheck2, KeyRound, LockKeyhole, ReceiptText, Send, ShieldCheck, Sparkles, Users, Wallet, X } from "lucide-react";
import { useGuided } from "./guide-mode";
import { Button, Sheet } from "./ui";
import { loadIntent } from "../lib/identity";
import { useSession } from "../lib/session";

/**
 * The welcome tour: up to three short cards for the person's view (owner,
 * manager, employee or auditor), the last one always what is private and what
 * is not. It never opens by itself: the account menu and How it works open it,
 * and on a first visit to the Overview a small strip (TourPrompt) offers it once. Admin's "Show welcome tour" calls resetTour, which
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

/** The strip on the Overview and the tour itself are mounted apart: this keeps the strip away while the tour is open and once it was seen. */
const CHANGED = "ledgerline:tour-changed";
let tourOpen = false;
const tellPrompt = () => window.dispatchEvent(new Event(CHANGED));
const wasSeen = (k: string | null) => {
  try {
    return !k || !!localStorage.getItem(k);
  } catch {
    return true;
  }
};
const saveSeen = (k: string | null) => {
  try {
    if (k) localStorage.setItem(k, new Date().toISOString());
  } catch {
    /* storage unavailable */
  }
  tellPrompt();
};

interface Card {
  title: string;
  lede: string;
  points: { icon: typeof Wallet; text: ReactNode }[];
}

const PRIVACY: Card = {
  title: "What's private, and what isn't",
  lede: "Payments are public. Amounts are hidden.",
  points: [
    { icon: LockKeyhole, text: <><b>Private:</b> payment amounts and balances.</> },
    { icon: Eye, text: <><b>Public:</b> who was paid and when, and money you add, withdraw or invest.</> },
    {
      icon: KeyRound,
      text: (
        <>
          <b>Who can read amounts:</b> the person paid, the owner and managers, the auditor and the Ledgerline server.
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
          { icon: Banknote, text: <>Your pay lands in your private balance.</> },
          { icon: Send, text: <>Choose <b>Withdraw</b> to cash out. That amount becomes public.</> },
        ],
      },
      {
        title: "How claims work",
        lede: "Add a receipt and submit.",
        points: [
          { icon: ReceiptText, text: <>Choose <b>New claim</b>, add your receipt, check the details and submit.</> },
          { icon: FileCheck2, text: <>Most are paid automatically. A manager checks the rest.</> },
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
          { icon: Send, text: <>On <b>Payroll</b>, prepare pay runs.</> },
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
            text: <>On <b>Audit</b>, choose <b>Show amounts</b> to match each payment to the records.</>,
          },
          { icon: ShieldCheck, text: <>The <b>Tamper check</b> compares the log with its last stamp on Stellar.</> },
        ],
      },
      PRIVACY,
    ];
  return [
    {
      title: `Welcome to ${company}`,
      lede: "Three steps to your first payday.",
      points: [
        { icon: Wallet, text: <>On <b>Treasury</b>, add funds.</> },
        { icon: Users, text: <>On <b>Team</b>, invite people and approve their wallets.</> },
        { icon: Send, text: <>On <b>Payroll</b>, prepare a pay run and send it.</> },
      ],
    },
    {
      title: "Less to approve",
      lede: "Let the routine payments run by themselves.",
      points: [
        { icon: ReceiptText, text: <>Claims within your limits are paid automatically. The rest wait for you on <b>Expenses</b>.</> },
        { icon: Sparkles, text: <>On <b>Treasury</b>, set money aside and pay goes out without your signature.</> },
      ],
    },
    PRIVACY,
  ];
}

/**
 * Mounted once by the app shell, so the account menu opens it on every page and
 * during the guided demo.
 */
export function WelcomeTour() {
  const { identity, workspace } = useSession();
  const [open, setOpen] = useState(false);
  const [i, setI] = useState(0);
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

  useEffect(() => {
    tourOpen = open;
    tellPrompt();
    return () => {
      tourOpen = false;
    };
  }, [open]);

  if (!identity) return null;

  const role = workspace?.me.role ?? (loadIntent() === "employee" ? "employee" : "owner");
  const cards = cardsFor(role, workspace?.name ?? "Ledgerline");
  const card = cards[Math.min(i, cards.length - 1)]!;
  const last = i >= cards.length - 1;
  const done = () => {
    setOpen(false);
    saveSeen(k);
  };

  return (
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
  );
}

/** The one-time offer of the tour, a strip under the Overview's title. */
/** Turns the guided demo on, at the step it was left on. The app reads the switch when it loads. */
function openGuide() {
  try {
    localStorage.setItem("ledgerline.guided", "1");
  } catch {
    /* storage unavailable: the guide can't be turned on */
  }
  location.assign("/");
}

export function TourPrompt() {
  const { identity, workspace, walletLocked } = useSession();
  const { pathname } = useLocation();
  const guided = useGuided();
  const [, force] = useState(0);
  useEffect(() => {
    const again = () => force((n) => n + 1);
    window.addEventListener(CHANGED, again);
    return () => window.removeEventListener(CHANGED, again);
  }, []);
  const me = workspace?.me;
  if (!identity || !workspace || !me) return null;
  const k = key(identity.publicKey, workspace.id);
  // Not over the unlock, waiting or wallet setup screens, or beside the guided demo, which already leads the way.
  const promptable =
    !wasSeen(k) &&
    !tourOpen &&
    !guided &&
    pathname === "/" &&
    me.status === "active" &&
    !(walletLocked && me.role !== "auditor") &&
    !((me.role === "employee" || me.role === "manager") && me.onchain_status !== "registered");
  if (!promptable) return null;
  return (
    <aside aria-label="Quick tour" className="mb-4 flex min-h-12 flex-wrap items-center gap-x-4 gap-y-1 rounded-[12px] border border-rule bg-card py-1.5 pr-1.5 pl-5 text-sm sm:mb-6">
      <p className="min-w-0 flex-1 text-ink-soft max-sm:basis-full max-sm:pt-2">
        <span className="font-medium text-ink">New here?</span> Take a one-minute tour.
      </p>
      <div className="flex items-center gap-1 max-sm:w-full max-sm:[&>:last-child]:ml-auto">
        {identity.kind === "demo" && me.role === "owner" && (
          <Button variant="ghost" size="sm" className="max-sm:-ml-3 max-sm:min-h-11" onClick={openGuide}>Open the guided demo</Button>
        )}
        <Button variant="quiet" size="sm" className="max-sm:min-h-11" onClick={openTour}>Start the tour</Button>
        <button
          type="button"
          onClick={() => saveSeen(k)}
          aria-label="Dismiss the tour prompt"
          className="grid size-9 place-items-center rounded-full text-ink-soft transition-colors duration-[120ms] hover:bg-veil hover:text-ink max-sm:size-11"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
    </aside>
  );
}
