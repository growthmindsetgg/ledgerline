import { useEffect, useState } from "react";
import { formatAmount, parseAmount } from "@ledgerline/core";
import {
  Amount,
  Button,
  Field,
  Input,
  LoadError,
  Notice,
  PageHeader,
  PanelTitle,
  Person,
  Select,
  Sheet,
  Skeleton,
  SkeletonRows,
  StatusPill,
  parseAmountInput,
  rowHover,
  shortAddr,
  tableCls,
  tableWrap,
  td,
  th,
  useAction,
  useLoad,
  useToast,
} from "../components/ui";
import { api } from "../lib/api";
import { loadAuditorSecret } from "../lib/identity";
import { isOnChainApprover } from "../lib/sealed";
import { can, useSession } from "../lib/session";

interface Member { user_id: string; display_name: string; stellar_address: string; role: string; status: string; onchain_status: string; approved_address?: string | null }
interface Employee { id: string; user_id: string; title: string; salary: string; pay_frequency: string; active: number; display_name: string; onchain_status: string }
interface Invite { code: string; role: string; label: string | null; accepted_by: string | null; created_at: string }

type Dialog =
  | { kind: "invite" }
  | { kind: "pay"; member: Member; employee?: Employee }
  | { kind: "offboard"; member: Member }
  | { kind: "close"; member: Member }
  | { kind: "approve"; member: Member };

/** A manager's or employee's wallet waits for the owner's approval before it can go on the token allowlist. */
const needsApproval = (m: Member) =>
  m.status === "active" && (m.role === "manager" || m.role === "employee") && m.onchain_status === "pending" && m.approved_address !== m.stellar_address;

/**
 * With sealed claims on, an approver signs only a claim that pays the claimant's owner-approved wallet, and only
 * managers with an approved wallet can be approvers. Members already on chain from before wallet approvals
 * have no approval yet, so the owner can approve their current wallet here too.
 */
const needsSealedApproval = (m: Member) =>
  m.status === "active" && (m.role === "manager" || m.role === "employee") && m.onchain_status !== "pending" && m.approved_address !== m.stellar_address;

const roleName = (r: string) => r.charAt(0).toUpperCase() + r.slice(1);

export function People() {
  const { workspace, identity, wallet } = useSession();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const ws = workspace?.id;
  const sealedContract = workspace?.sealed?.status === "ready" ? workspace.sealed.contract : null;
  // Offboarding doesn't touch the SealedPay contract: an approver stays one on chain until the owner signs the removal.
  const [approverOnChain, setApproverOnChain] = useState(false);
  const offboarding = dialog?.kind === "offboard" ? dialog.member : null;
  useEffect(() => {
    setApproverOnChain(false);
    if (!offboarding || !sealedContract) return;
    if (!wallet) return setApproverOnChain(offboarding.role === "manager");
    isOnChainApprover(wallet, sealedContract, offboarding.stellar_address)
      .then(setApproverOnChain)
      .catch(() => setApproverOnChain(offboarding.role === "manager")); // can't tell: say it anyway for a manager
  }, [offboarding, sealedContract, wallet]);
  const manages = workspace?.me.role === "owner" || workspace?.me.role === "manager";
  const team = useLoad(async () => {
    if (!ws) return new Promise<{ members: Member[]; employees: Employee[]; invites: Invite[] }>(() => {});
    const [members, employees, invites] = await Promise.all([
      api<Member[]>(`/api/workspaces/${ws}/members`),
      api<Employee[]>(`/api/workspaces/${ws}/employees`),
      // Only owners and managers may list invites; everyone else simply has none to see.
      manages ? api<Invite[]>(`/api/workspaces/${ws}/invites`).catch(() => [] as Invite[]) : Promise.resolve([] as Invite[]),
    ]);
    return { members, employees, invites };
  }, [ws, manages]);
  if (!workspace || !identity) return null;
  const { members = [], employees = [], invites = [] } = team.data ?? {};
  const isOwner = workspace.me.role === "owner";
  const canManage = can(workspace, "owner", "manager");
  const auditorSecret = loadAuditorSecret(identity.publicKey, workspace.id);
  const inviteLink = (i: { code: string; role: string }) => `${location.origin}/join/${i.code}${i.role === "auditor" && auditorSecret ? `#k=${auditorSecret}` : ""}`;
  const pending = invites.filter((i) => !i.accepted_by);
  const close = () => setDialog(null);
  const reload = async () => {
    await team.reload();
  };
  const afterChange = async () => {
    await reload();
    close();
  };

  return (
    <div>
      <PageHeader
        title="Team"
        lede={canManage ? `Everyone at ${workspace.name}. Add team members with an invite link, then set their pay.` : `Everyone at ${workspace.name}.`}
        primary={canManage ? <Button onClick={() => setDialog({ kind: "invite" })}>Add team member</Button> : undefined}
      />

      {team.error ? (
        <div className="mb-6">
          <LoadError what="the team" error={team.error} onRetry={() => void reload()} />
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-8 xl:grid-cols-12 xl:gap-6">
        <div className={`${tableWrap} min-w-0 xl:col-span-8`}>
          <table className={tableCls}>
            <thead>
              <tr>
                <th className={th}>Name</th>
                <th className={`${th} hidden sm:table-cell`}>Role</th>
                <th className={`${th} text-right`}>Pay per period</th>
                <th className={`${th} hidden sm:table-cell`}>Status</th>
                {canManage && <th className={`${th} hidden sm:table-cell`}><span className="sr-only">Actions</span></th>}
              </tr>
            </thead>
            <tbody>
              {members.map((m) => {
                const emp = employees.find((e) => e.user_id === m.user_id);
                const active = m.status === "active";
                // Add pay for active members with no pay record, change it for anyone on payroll. Auditors are never paid (they hold no wallet).
                const payAction = canManage && active ? (!emp ? (m.role === "auditor" ? null : "Set pay") : emp.active ? "Change pay" : null) : null;
                const actions = canManage ? (
                  <>
                    {isOwner && (needsApproval(m) || (!!sealedContract && needsSealedApproval(m))) && (
                      <Button size="sm" onClick={() => setDialog({ kind: "approve", member: m })}>Approve wallet</Button>
                    )}
                    {payAction && (
                      <Button variant="quiet" size="sm" onClick={() => setDialog({ kind: "pay", member: m, employee: emp && emp.active ? emp : undefined })}>
                        {payAction}
                      </Button>
                    )}
                    {isOwner && m.role !== "owner" && active && (
                      <Button variant="danger" size="sm" onClick={() => setDialog({ kind: "offboard", member: m })}>Offboard</Button>
                    )}
                    {isOwner && m.status === "offboarding" && (
                      <Button variant="quiet" size="sm" onClick={() => setDialog({ kind: "close", member: m })}>Close account</Button>
                    )}
                  </>
                ) : null;
                return (
                  <tr key={m.user_id} className={`${rowHover} ${active ? "" : "text-ink-soft"}`}>
                    <td className={`${td} h-[60px]`}>
                      <Person
                        name={m.display_name}
                        meta={
                          <>
                            <span className="sm:hidden">{roleName(m.role)}{emp?.title ? `, ${emp.title}` : ""}</span>
                            <CopyAddress address={m.stellar_address} />
                          </>
                        }
                      />
                      {/* On a phone the row's actions sit under the name, still visible. */}
                      {actions && <div className="mt-2 flex flex-wrap gap-1.5 pl-10 empty:hidden sm:hidden">{actions}</div>}
                    </td>
                    <td className={`${td} hidden sm:table-cell`}>
                      <div>{roleName(m.role)}</div>
                      {emp?.title && <div className="mt-0.5 text-xs text-ink-faint">{emp.title}</div>}
                    </td>
                    <td className={`${td} text-right whitespace-nowrap`}>
                      {emp && emp.active ? (
                        <>
                          <span className="font-medium tabular-nums"><Amount units={emp.salary} /></span> <span className="text-xs text-ink-faint">{emp.pay_frequency}</span>
                        </>
                      ) : emp ? (
                        <span className="text-xs text-ink-faint">off payroll</span>
                      ) : (
                        <span className="text-ink-faint">–</span>
                      )}
                      <div className="mt-1 sm:hidden"><MemberStatus member={m} /></div>
                    </td>
                    <td className={`${td} hidden sm:table-cell`}><MemberStatus member={m} /></td>
                    {canManage && (
                      <td className={`${td} hidden text-right sm:table-cell`}>
                        <span className="inline-flex flex-wrap justify-end gap-1.5">{actions}</span>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {team.loading ? <SkeletonRows rows={3} label="Loading the team" /> : null}
        </div>

        <div className="flex min-w-0 flex-col gap-4 sm:gap-6 xl:col-span-4">
          <TeamSummary members={team.data ? members : undefined} employees={employees} />
          {canManage && pending.length > 0 && (
            <section className="surface rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="invites-title">
              <PanelTitle id="invites-title" title={`Pending invites (${pending.length})`} />
              <ul className="m-0 mt-2 list-none divide-y divide-rule p-0">
                {pending.map((i) => (
                  <li key={i.code} className="py-3 text-sm last:pb-0">
                    <div className="flex items-center justify-between gap-3">
                      <span className="font-medium">{i.label ?? "Unnamed"}</span>
                      <span className="text-xs text-ink-soft">{roleName(i.role)}</span>
                    </div>
                    <div className="mt-1.5"><CopyLink url={inviteLink(i)} /></div>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>

      <Sheet open={dialog?.kind === "invite"} onClose={close} title="Add team member" description="Creates an invite link. Send it to them; they join with a wallet or a demo account.">
        <InviteForm ws={workspace.id} isOwner={isOwner} auditorKeyMissing={!auditorSecret} linkFor={inviteLink} onCreated={reload} onClose={close} />
      </Sheet>

      <Sheet
        side
        open={dialog?.kind === "pay"}
        onClose={close}
        title={dialog?.kind === "pay" ? `${dialog.employee ? "Change" : "Set"} pay for ${dialog.member.display_name}` : "Pay"}
      >
        {dialog?.kind === "pay" && <EmployeeForm ws={workspace.id} member={dialog.member} existing={dialog.employee} onDone={afterChange} onCancel={close} />}
      </Sheet>

      <Sheet
        open={dialog?.kind === "approve"}
        onClose={close}
        title={dialog?.kind === "approve" ? `Approve ${dialog.member.display_name}'s wallet?` : "Approve wallet"}
        description="Only this wallet can receive their pay and reimbursements. Check the address with them before you approve."
      >
        {dialog?.kind === "approve" && (
          <div className="space-y-4">
            <div className="well rounded-[10px] px-3 py-2.5 font-mono text-xs leading-relaxed break-all text-ink">{dialog.member.stellar_address}</div>
            <ConfirmAction
              path={`/api/workspaces/${workspace.id}/members/${dialog.member.user_id}/approve`}
              body={{ address: dialog.member.stellar_address }}
              variant="primary"
              confirmLabel="Approve wallet"
              keepLabel="Not now"
              doneText={
                dialog.member.onchain_status === "pending"
                  ? `Approved ${dialog.member.display_name}'s wallet. They can finish wallet setup now.`
                  : `Approved ${dialog.member.display_name}'s wallet. Their sealed claims can be approved now${dialog.member.role === "manager" ? ", and you can add them as an approver on the Treasury page" : ""}.`
              }
              onDone={afterChange}
              onCancel={close}
            />
          </div>
        )}
      </Sheet>

      <Sheet
        open={dialog?.kind === "offboard"}
        onClose={close}
        title={dialog?.kind === "offboard" ? `Offboard ${dialog.member.display_name}?` : "Offboard"}
        description={dialog?.kind === "offboard" ? `Takes ${dialog.member.display_name} off payroll. They can still cash out.` : undefined}
      >
        {dialog?.kind === "offboard" && approverOnChain && (
          <div className="mb-4">
            <Notice tone="info">
              {dialog.member.display_name} is an approver on the sealed-claims contract, and offboarding doesn't change that on chain. After
              offboarding, open Treasury and choose Update approvers to remove them. Approvals they already gave stay valid until a claim is rejected.
            </Notice>
          </div>
        )}
        {dialog?.kind === "offboard" && (
          <ConfirmAction
            path={`/api/workspaces/${workspace.id}/members/${dialog.member.user_id}/offboard`}
            confirmLabel="Confirm offboarding"
            keepLabel="Keep"
            doneText={`Offboarded ${dialog.member.display_name}. They're off payroll and can still cash out.${approverOnChain ? " They are still an approver on chain: open Treasury and choose Update approvers." : ""}`}
            onDone={afterChange}
            onCancel={close}
          />
        )}
      </Sheet>

      <Sheet
        open={dialog?.kind === "close"}
        onClose={close}
        title={dialog?.kind === "close" ? `Close ${dialog.member.display_name}'s account?` : "Close account"}
        description={
          dialog?.kind === "close"
            ? `Removes ${dialog.member.display_name} from the token allowlist. Anything not cashed out stays locked.`
            : undefined
        }
      >
        {dialog?.kind === "close" && (
          <ConfirmAction
            path={`/api/workspaces/${workspace.id}/members/${dialog.member.user_id}/close`}
            confirmLabel="Close account"
            keepLabel="Keep open"
            doneText={`Closed ${dialog.member.display_name}'s account. It's off the token allowlist.`}
            onDone={afterChange}
            onCancel={close}
          />
        )}
      </Sheet>
    </div>
  );
}

/** Who is in the company, by role, and how many are on payroll with a wallet set up. `members` undefined = loading. */
function TeamSummary({ members, employees }: { members: Member[] | undefined; employees: Employee[] }) {
  if (!members)
    return (
      <section className="surface rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="team-title" aria-busy>
        <PanelTitle id="team-title" title="At a glance" />
        <div className="mt-3 space-y-3">
          <Skeleton className="h-8 w-24" />
          <Skeleton className="h-3.5 w-full" />
          <Skeleton className="h-3.5 w-2/3" />
        </div>
      </section>
    );
  const active = members.filter((m) => m.status === "active");
  const roles = ["owner", "manager", "employee", "auditor"].map((r) => ({ r, n: active.filter((m) => m.role === r).length })).filter((x) => x.n > 0);
  const onPayroll = employees.filter((e) => e.active).length;
  const needWallet = active.filter((m) => m.role !== "auditor");
  const walletReady = needWallet.filter((m) => m.onchain_status === "registered").length;
  const row = (label: string, value: string) => (
    <div key={label} className="flex min-h-11 items-center justify-between gap-4 border-b border-rule text-sm last:border-b-0">
      <dt className="text-ink-soft">{label}</dt>
      <dd className="font-medium tabular-nums">{value}</dd>
    </div>
  );
  return (
    <section className="surface rounded-[14px] p-5 min-[1600px]:p-6" aria-labelledby="team-title">
      <PanelTitle id="team-title" title="At a glance" />
      <div className="mt-3 flex items-baseline gap-2">
        <span className="text-[1.75rem] leading-8 font-medium tracking-[-0.02em] tabular-nums">{active.length}</span>
        <span className="text-sm text-ink-soft">{active.length === 1 ? "active member" : "active members"}</span>
      </div>
      <dl className="mt-3">
        {roles.map((x) => row(`${roleName(x.r)}${x.n === 1 ? "" : "s"}`, String(x.n)))}
        {row("On payroll", String(onPayroll))}
        {row("Wallets set up", `${walletReady} of ${needWallet.length}`)}
      </dl>
    </section>
  );
}

/** One status per person: membership first, then wallet registration (auditors need no wallet). */
function MemberStatus({ member: m }: { member: Member }) {
  if (m.status !== "active")
    return (
      <>
        <StatusPill status={m.status} />
        {m.onchain_status === "removed" && <div className="mt-1 text-xs text-ink-faint">Off allowlist</div>}
      </>
    );
  if (needsApproval(m)) return <StatusPill status="needs_approval" />;
  if (m.role !== "auditor" && m.onchain_status !== "registered") return <StatusPill status={m.onchain_status} />;
  return <StatusPill status="active" />;
}

/** "Copied" for two seconds after a copy, then back to the label. */
function useCopied() {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const h = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(h);
  }, [copied]);
  return { copied, copy: (text: string) => void navigator.clipboard.writeText(text).then(() => setCopied(true)) };
}

function CopyAddress({ address }: { address: string }) {
  const { copied, copy } = useCopied();
  return (
    <button
      type="button"
      title={address}
      onClick={() => copy(address)}
      className="hidden text-xs whitespace-nowrap text-ink-faint tabular-nums hover:text-ink sm:block"
    >
      {copied ? "Copied" : <><span className="sr-only">Copy address </span>{shortAddr(address)}</>}
    </button>
  );
}

function CopyLink({ url }: { url: string }) {
  const { copied, copy } = useCopied();
  return (
    <span className="flex min-w-0 items-center gap-3">
      <a className="min-w-0 truncate text-ink underline decoration-ink/25 underline-offset-[3px]" href={url}>{url.replace(/#k=.*/, "#k=…")}</a>
      <Button type="button" variant="quiet" size="sm" className="shrink-0" onClick={() => copy(url)}>
        {copied ? "Copied" : "Copy"}
      </Button>
    </span>
  );
}

function InviteForm({
  ws,
  isOwner,
  auditorKeyMissing,
  linkFor,
  onCreated,
  onClose,
}: {
  ws: string;
  isOwner: boolean;
  auditorKeyMissing: boolean;
  linkFor: (i: { code: string; role: string }) => string;
  onCreated: () => Promise<void>;
  onClose: () => void;
}) {
  const toast = useToast();
  const [role, setRole] = useState("employee");
  const [label, setLabel] = useState("");
  const [created, setCreated] = useState<{ url: string; label: string } | null>(null);
  const a = useAction(async () => {
    const sentRole = role;
    const sentLabel = label;
    const { code } = await api<{ code: string }>(`/api/workspaces/${ws}/invites`, { body: { role, label: label || undefined } });
    setLabel("");
    setCreated({ url: linkFor({ code, role: sentRole }), label: sentLabel });
    toast({ text: `Invite link created${sentLabel ? ` for ${sentLabel}` : ""} (${roleName(sentRole).toLowerCase()}). Copy it and send it to them.` });
    await onCreated();
  });

  if (created) {
    return (
      <div className="space-y-5">
        <div>
          <p className="text-[13px] font-medium text-ink-soft">Invite link{created.label ? ` for ${created.label}` : ""}</p>
          <div className="mt-1.5 rounded-[10px] border border-rule bg-lift px-3 py-2 text-sm"><CopyLink url={created.url} /></div>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="quiet" onClick={() => setCreated(null)}>Add another</Button>
          <Button type="button" onClick={onClose}>Done</Button>
        </div>
      </div>
    );
  }

  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void a.run(); }}>
      <Field label="Name"><Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Ana Ruiz" autoFocus /></Field>
      <Field label="Role">
        <Select value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="employee">Employee</option>
          {isOwner && <option value="manager">Manager</option>}
          {isOwner && <option value="auditor">Auditor</option>}
        </Select>
      </Field>
      {role === "auditor" && auditorKeyMissing && <Notice>The auditor key is not in this browser, so this link will not carry it.</Notice>}
      {a.error && <Notice tone="error">{a.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" onClick={onClose} disabled={a.busy}>Cancel</Button>
        <Button type="submit" busy={a.busy}>Create invite link</Button>
      </div>
    </form>
  );
}

function EmployeeForm({ ws, member, existing, onDone, onCancel }: { ws: string; member: Member; existing?: Employee; onDone: () => Promise<void>; onCancel: () => void }) {
  const toast = useToast();
  const [title, setTitle] = useState("");
  const [salaryText, setSalaryText] = useState("");
  const [freq, setFreq] = useState("monthly");
  const salary = parseAmountInput(salaryText);
  const a = useAction(async () => {
    if (existing) await api(`/api/workspaces/${ws}/employees/${existing.id}`, { method: "PATCH", body: { title: title || undefined, salary: salary.value || undefined } });
    else await api(`/api/workspaces/${ws}/employees`, { body: { userId: member.user_id, title, salary: salary.value, payFrequency: freq } });
    const per = existing ? existing.pay_frequency : freq;
    const amount = salary.value ? `${formatAmount(parseAmount(salary.value))} tUSDC ${per}` : null;
    toast({
      text: existing
        ? amount
          ? `Changed ${member.display_name}'s pay to ${amount}.`
          : `Updated ${member.display_name}'s details. Pay stays the same.`
        : `Added ${member.display_name} to payroll at ${amount}.`,
    });
    await onDone();
  });
  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void a.run(); }}>
      {existing && (
        <p className="text-sm text-ink-soft">
          Now <span className="text-ink"><Amount units={existing.salary} /></span> {existing.pay_frequency}. Empty fields stay the same.
        </p>
      )}
      <Field label="Title"><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={existing?.title ?? "Engineer"} autoFocus /></Field>
      <Field label="Pay per period" error={salary.error}>
        <Input inputMode="decimal" value={salaryText} onChange={(e) => setSalaryText(e.target.value)} placeholder="0.00" />
      </Field>
      {!existing && (
        <Field label="Frequency">
          <Select value={freq} onChange={(e) => setFreq(e.target.value)}>
            <option value="monthly">Monthly</option><option value="biweekly">Biweekly</option><option value="weekly">Weekly</option>
          </Select>
        </Field>
      )}
      {a.error && <Notice tone="error">{a.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" onClick={onCancel} disabled={a.busy}>Cancel</Button>
        <Button type="submit" busy={a.busy} disabled={!!salary.error || (!existing && (!title || !salary.value))}>{existing ? "Update pay" : "Add to payroll"}</Button>
      </div>
    </form>
  );
}

function ConfirmAction({
  path,
  body,
  variant = "danger",
  confirmLabel,
  keepLabel,
  doneText,
  onDone,
  onCancel,
}: {
  path: string;
  body?: unknown;
  variant?: "danger" | "primary";
  confirmLabel: string;
  keepLabel: string;
  doneText: string;
  onDone: () => Promise<void>;
  onCancel: () => void;
}) {
  const toast = useToast();
  const a = useAction(async () => {
    await api(path, body === undefined ? { method: "POST" } : { method: "POST", body });
    toast({ text: doneText });
    await onDone();
  });
  return (
    <div className="space-y-4">
      {a.error && <Notice tone="error">{a.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" disabled={a.busy} onClick={onCancel}>{keepLabel}</Button>
        <Button type="button" variant={variant} busy={a.busy} onClick={() => a.run()}>{confirmLabel}</Button>
      </div>
    </div>
  );
}
