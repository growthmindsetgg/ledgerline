/**
 * One plain sentence per kind of zero-knowledge proof the browser makes, shown only while an
 * action that makes that proof is running. Kept apart from the pages so onboarding can use it
 * without loading the money pages.
 */
export type ProofKind = "payment" | "withdrawal" | "allowance" | "register";

export const PROOF_WHY: Record<ProofKind, string> = {
  payment: "Your browser is proving this payment is valid without revealing the amount. The network checks the proof, not the number.",
  withdrawal: "Your browser is proving you have the funds without revealing your balance. The network checks the proof, not the number.",
  allowance: "Your browser is proving your balance covers this allowance without revealing either amount. The network checks the proof, not the numbers.",
  register: "Your browser is proving this private balance is yours without revealing your keys. The network checks the proof, not the keys.",
};
