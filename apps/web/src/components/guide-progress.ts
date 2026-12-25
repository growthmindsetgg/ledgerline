import { useEffect, useState } from "react";
import type { ConfidentialWallet } from "@ledgerline/core";
import { api } from "../lib/api";
import { listIdentities } from "../lib/identity";
import type { Role } from "../lib/session";

/**
 * What the guided demo can see of the company, to tell when a step is done.
 * Every signal is something the app already reads: members (with their wallet
 * approval and on-chain status), invites, expense claims, pay runs, and the
 * expense operator's on-chain allowance (the same check as the owner's setup
 * progress). A fetch that fails or isn't allowed for the person acting now
 * leaves the last known value, never "not done".
 */
export interface MemberRow {
  user_id: string;
  display_name: string;
  /** Null for a teammate when an employee is acting, unless this browser has seen it (see `fillIn`). */
  stellar_address: string | null;
  role: Role;
  status: string;
  onchain_status: string;
  approved_address: string | null;
}
interface InviteRow { role: string }
interface ExpenseRow { employee_user_id: string; status: string }
/** `approval` is set on a payslip the owner approved on chain, and stays once it is paid. */
interface RunRow { items: { status: string; approval?: string | null }[] }

/**
 * The guide offers "Switch to Olivia" to whoever is acting, employees too, but employees aren't given their
 * teammates' addresses. So the ones of people saved in this browser are remembered when someone who gets them acts.
 */
function fillIn(wsId: string, rows: MemberRow[]): MemberRow[] {
  const key = `ledgerline:here:${wsId}`;
  let seen: Record<string, string> = {};
  try {
    seen = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, string>;
  } catch {
    // unreadable: start again
  }
  const here = new Set(listIdentities().map((i) => i.publicKey));
  const now = { ...seen, ...Object.fromEntries(rows.flatMap((m) => (m.stellar_address && here.has(m.stellar_address) ? [[m.user_id, m.stellar_address]] : []))) };
  try {
    if (JSON.stringify(now) !== JSON.stringify(seen)) localStorage.setItem(key, JSON.stringify(now));
  } catch {
    // storage full or blocked: the guide only loses its Switch button
  }
  return rows.map((m) => ({ ...m, stellar_address: m.stellar_address ?? now[m.user_id] ?? null }));
}

export interface Signals {
  members: MemberRow[] | null;
  invites: InviteRow[] | null;
  expenses: ExpenseRow[] | null;
  runs: RunRow[] | null;
  /** The expense operator holds a live allowance; undefined until the owner's wallet has been asked. */
  allowance: boolean | undefined;
}
const EMPTY: Signals = { members: null, invites: null, expenses: null, runs: null, allowance: undefined };

export function useGuideSignals(o: {
  wsId: string | undefined;
  role: Role | undefined;
  registered: boolean;
  wallet: ConfidentialWallet | null;
  expenseOperator: string | undefined;
  /** Ask the chain for the allowance (only the funding step needs it; it costs an RPC call). */
  needAllowance: boolean;
  /** The guide is open: read data. Minimised, it reads nothing. */
  active: boolean;
  /** Keep checking every few seconds (the step on screen isn't done yet). */
  poll: boolean;
  /** Changes when the person, the step or the page changes: read again at once. */
  refreshKey: string;
}): Signals {
  const [sig, setSig] = useState<Signals>(EMPTY);
  const [tick, setTick] = useState(0);
  useEffect(() => setSig(EMPTY), [o.wsId]);

  useEffect(() => {
    const on = () => document.visibilityState === "visible" && setTick((n) => n + 1);
    window.addEventListener("focus", on);
    document.addEventListener("visibilitychange", on);
    return () => {
      window.removeEventListener("focus", on);
      document.removeEventListener("visibilitychange", on);
    };
  }, []);

  useEffect(() => {
    if (!o.active || !o.poll) return;
    const t = setInterval(() => document.visibilityState === "visible" && setTick((n) => n + 1), 7000);
    return () => clearInterval(t);
  }, [o.active, o.poll]);

  const { wsId, role, registered, wallet, expenseOperator, needAllowance, active, refreshKey } = o;
  useEffect(() => {
    if (!wsId || !active) return;
    let live = true;
    const set =
      <K extends keyof Signals>(k: K) =>
      (v: Signals[K]) =>
        live && setSig((s) => ({ ...s, [k]: v }));
    const base = `/api/workspaces/${wsId}`;
    api<MemberRow[]>(`${base}/members`).then((rows) => set("members")(fillIn(wsId, rows)), () => {});
    // Employees see only their own claims, which are the ones the demo is about.
    api<ExpenseRow[]>(`${base}/expenses`).then(set("expenses"), () => {});
    if (role === "owner" || role === "manager") api<InviteRow[]>(`${base}/invites`).then(set("invites"), () => {});
    if (role === "owner" || role === "manager" || role === "auditor") api<RunRow[]>(`${base}/payroll/runs`).then(set("runs"), () => {});
    if (needAllowance && role === "owner" && registered && wallet && expenseOperator)
      wallet.delegation(expenseOperator).then(
        (a) => set("allowance")(!!a && a.status !== "expired"),
        () => {},
      );
    return () => {
      live = false;
    };
  }, [wsId, role, registered, wallet, expenseOperator, needAllowance, active, refreshKey, tick]);

  return sig;
}

/** Claim statuses that mean it was approved (by the rules or a person) and is paid or being paid. */
const PAIDISH = ["approved", "paying", "paid"];

export type StepKey = "company" | "fund" | "invite" | "accept" | "approve" | "employeeWallet" | "claims" | "review" | "payroll" | "oneSignature" | "audit" | "offboard";

/**
 * Whether a step is done, from the signals. `done` is undefined when the data
 * isn't known (or the step can't be seen from data, like the auditor's check);
 * `note` says what was seen, in a sentence.
 */
export function stepProgress(key: StepKey, sig: Signals, emp: MemberRow | undefined): { done?: boolean; note?: string } {
  const { members, invites, expenses, runs } = sig;
  const name = emp?.display_name ?? "The employee";
  switch (key) {
    case "company": {
      if (!members) return {};
      const owner = members.find((m) => m.role === "owner");
      return owner?.onchain_status === "registered" ? { done: true, note: "The company exists and the owner's wallet is set up." } : { done: false };
    }
    case "fund":
      return sig.allowance === undefined ? {} : sig.allowance ? { done: true, note: "Automatic expense payments are on." } : { done: false };
    case "invite": {
      const has = (role: Role) => !!members?.some((m) => m.role === role) || !!invites?.some((i) => i.role === role);
      if (has("employee") && has("auditor")) return { done: true, note: "There's an invite for the employee and one for the auditor." };
      return invites ? { done: false } : {};
    }
    case "accept":
      if (!members) return {};
      return emp ? { done: true, note: `${name} has joined.` } : { done: false };
    case "approve":
      if (!members) return {};
      return emp && ((!!emp.approved_address && emp.approved_address === emp.stellar_address) || emp.onchain_status !== "pending")
        ? { done: true, note: `${name}'s wallet is approved.` }
        : { done: false };
    case "employeeWallet":
      if (!members) return {};
      return emp && (emp.onchain_status === "registered" || emp.onchain_status === "removed")
        ? { done: true, note: `${name}'s wallet is set up.` }
        : { done: false };
    case "claims":
    case "review": {
      if (!expenses || !emp) return members && !emp ? { done: false } : {};
      const mine = expenses.filter((e) => e.employee_user_id === emp.user_id);
      const paid = mine.filter((e) => PAIDISH.includes(e.status)).length;
      const flagged = mine.filter((e) => e.status === "flagged").length;
      if (key === "claims")
        return paid >= 1 && (flagged >= 1 || paid >= 2) ? { done: true, note: "One claim was paid by the rules and one went to review." } : { done: false };
      // A refused operator payment leaves the claim "approved": only "paid" means Pay from treasury now went through.
      const settled = mine.filter((e) => e.status === "paid").length;
      return settled >= 2 && flagged === 0 ? { done: true, note: "The hotel claim is paid." } : { done: false };
    }
    case "payroll":
    case "oneSignature": {
      if (!runs) return {};
      const paid = runs.flatMap((r) => r.items).filter((i) => i.status === "paid");
      if (key === "payroll") return paid.length > 0 ? { done: true, note: "A salary is paid." } : { done: false };
      return paid.some((i) => i.approval === "approved") ? { done: true, note: "You signed once, and the contract paid the run." } : { done: false };
    }
    case "offboard":
      if (!members) return {};
      return emp?.onchain_status === "removed" ? { done: true, note: `${name}'s account is closed.` } : { done: false };
    case "audit":
      // Decrypting happens in the auditor's browser and leaves no record to read.
      return {};
  }
}
