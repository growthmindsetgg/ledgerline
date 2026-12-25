/** An auditor holds no wallet here: the owner confirms the person, and until then they see nothing. */
export const unconfirmedAuditor = (m: { status: string; role: string; awaiting_owner?: number }) => m.status === "active" && m.role === "auditor" && !!m.awaiting_owner;

/** A manager's or employee's wallet waits for the owner's approval before it can go on the token allowlist. */
export const needsApproval = (m: { status: string; role: string; onchain_status: string; approved_address?: string | null; stellar_address: string | null }) =>
  m.status === "active" && (m.role === "manager" || m.role === "employee") && m.onchain_status === "pending" && m.approved_address !== m.stellar_address;
