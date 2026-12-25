/**
 * What offboarding really does to each role, for the question before it and the note after it.
 * The server's part is POST /workspaces/:ws/members/:userId/offboard. The auditor key belongs to the company and
 * nothing changes it, so ending an auditor's access here does not end what the key can read.
 */
export function offboardWords({ display_name: name, role, onchain_status }: { display_name: string; role: string; onchain_status: string }) {
  if (role === "auditor")
    return {
      before: `Ends ${name}'s access to this company's reports, claims and audit log. The auditor key stays the same: if they have it, they can still read this company's amounts, past and future.`,
      after: `Offboarded ${name}. If they have the auditor key, they can still read this company's amounts.`,
    };
  const manager = role === "manager";
  // Without a finished wallet there is nothing to cash out.
  const wallet = onchain_status === "registered";
  return {
    before: `Takes ${name} off payroll${manager ? " and ends their manager access" : ""}.${wallet ? " They can still cash out." : ""}`,
    after: `Offboarded ${name}. They're off payroll${manager ? ", have no manager access" : ""}${wallet ? " and can still cash out" : ""}.`,
  };
}

/**
 * Whether closing this account could lock money in it. An auditor is never paid, but someone who worked here before
 * and came back as auditor may still hold some: they have a pay record, or once joined on another kind of invite.
 * Pass no invites when they couldn't be loaded: then an auditor counts as one who may.
 */
export function mayHoldMoney(
  m: { user_id: string; role: string },
  employees: { user_id: string }[],
  invites: { role: string; accepted_by: string | null }[] | undefined,
): boolean {
  if (m.role !== "auditor" || !invites) return true;
  return employees.some((e) => e.user_id === m.user_id) || invites.some((i) => i.accepted_by === m.user_id && i.role !== "auditor");
}
