/**
 * The steps of the in-browser self-test (lib/lab.ts), in plain words. Kept apart from lab.ts so a
 * page can show the list before the test starts without loading the provers.
 */
export const LAB_STEPS = [
  { id: "accounts", label: "Create two throwaway test accounts", what: "A company owner and an employee, Ana. Both exist only in this tab." },
  { id: "auditor", label: "Register the company auditor's key", what: "The public half goes on the network. The secret half stays in this tab." },
  { id: "company", label: "Deploy the test company's private dollar", what: "The company gets its own private test dollars." },
  { id: "owner-setup", label: "Set up the owner's private account", what: "Lets the owner hold test dollars in a balance others can't read." },
  { id: "ana-setup", label: "Set up Ana's private account", what: "The same setup for Ana." },
  { id: "faucet", label: "Get 1,000 test dollars", what: "They arrive in the owner's public balance." },
  { id: "deposit", label: "Move them into the owner's private balance", what: "The amount moved in is public. After this, balances are hidden." },
  { id: "pay", label: "Pay Ana 120 privately", what: "Anyone can see that the owner paid Ana, not how much." },
  { id: "withdraw", label: "Ana cashes out 20", what: "The amount she cashes out is public." },
  { id: "audit", label: "Read it back as the auditor", what: "The auditor's key opens every amount." },
] as const;

export type LabStepId = (typeof LAB_STEPS)[number]["id"];

export type LabEvent =
  | { kind: "start"; step: LabStepId }
  | { kind: "tx"; step: LabStepId; label: string; tx: string }
  | { kind: "done"; step: LabStepId; detail?: string }
  | { kind: "result"; lines: string[] };
