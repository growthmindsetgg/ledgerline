/**
 * The steps of the in-browser self-test (lib/lab.ts), in plain words. Kept apart from lab.ts so a
 * page can show the list before the test starts without loading the provers.
 */
export const LAB_STEPS = [
  { id: "accounts", label: "Create two throwaway test accounts", what: "A company owner and an employee, Ana, each a fresh Stellar testnet key in this tab, funded with free test XLM." },
  { id: "auditor", label: "Register the company auditor's key", what: "The server records the public half of a new auditor key on chain. The secret half stays in this tab." },
  { id: "company", label: "Deploy the test company's private dollar", what: "The owner signs a deployment of the company's own confidential tUSDC token and its allowlist." },
  { id: "owner-setup", label: "Set up the owner's private account", what: "A tUSDC trustline, a place on the allowlist, and a registration proof made in this tab." },
  { id: "ana-setup", label: "Set up Ana's private account", what: "The same three steps for Ana: trustline, allowlist, registration proof." },
  { id: "faucet", label: "Get 1,000 test dollars", what: "The test-dollar faucet sends 1,000 tUSDC to the owner's public balance." },
  { id: "deposit", label: "Move them into the owner's private balance", what: "The amount moved in is public; from here on, balances are encrypted." },
  { id: "pay", label: "Pay Ana 120 privately", what: "A transfer proof made in this tab. The chain records that the owner paid Ana, not how much." },
  { id: "withdraw", label: "Ana cashes out 20", what: "Ana folds the payment into her balance, then withdraws 20 with a proof made in this tab." },
  { id: "audit", label: "Read it back as the auditor", what: "The auditor key decrypts every amount from the chain's own records." },
] as const;

export type LabStepId = (typeof LAB_STEPS)[number]["id"];

export type LabEvent =
  | { kind: "start"; step: LabStepId }
  | { kind: "tx"; step: LabStepId; label: string; tx: string }
  | { kind: "done"; step: LabStepId; detail?: string }
  | { kind: "result"; lines: string[] };
