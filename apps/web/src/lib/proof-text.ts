/**
 * One plain sentence per kind of zero-knowledge proof the browser makes, shown only while an
 * action that makes that proof is running: why the wait is a little longer, in everyday words.
 * Kept apart from the pages so onboarding can use it without loading the money pages.
 */
export type ProofKind = "payment" | "withdrawal" | "allowance" | "register";

export const PROOF_WHY: Record<ProofKind, string> = {
  payment: "Keeping the amount private takes a few extra seconds.",
  withdrawal: "Keeping your balance private takes a few extra seconds.",
  allowance: "Keeping the amounts private takes a few extra seconds.",
  register: "Locking the balance to you takes a few extra seconds.",
};
