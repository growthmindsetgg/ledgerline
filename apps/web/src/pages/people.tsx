import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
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
  SkeletonRows,
  StatusPill,
  humanError,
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
import { listIdentities, loadAuditorSecret } from "../lib/identity";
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
  | { kind: "approve"; member: Member; unpaid: boolean };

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

/** Approved, but their own on-chain setup isn't finished: nothing for the owner to do. */
const settingUp = (m: Member) =>
  m.status === "active" && (m.role === "manager" || m.role === "employee") && !needsApproval(m) && (m.onchain_status === "pending" || m.onchain_status === "allowlisted");

const roleName = (r: string) => r.charAt(0).toUpperCase() + r.slice(1);

export function People() {
  const { workspace, identity, wallet, switchIdentity, openWorkspace } = useSession();
  const nav = useNavigate();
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
  // Playing both sides in one browser: a member who still has to set up is saved here too, so offer to switch to them.
  const goSetUp = useAction(async (pk: string) => {
    await switchIdentity(pk);
    if (ws) await openWorkspace(ws);
    nav("/setup");
  });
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

  const activeCount = members.filter((m) => m.status === "active").length;
  const onPayroll = employees.filter((e) => e.active).length;
  const demoHere = new Set(listIdentities().flatMap((i) => (i.kind === "demo" && i.publicKey !== identity.publicKey ? [i.publicKey] : [])));
  const showInvites = canManage && pending.length > 0;

  return (
    <div>
      <PageHeader
        title="Team"
        lede={team.data && canManage ? `${activeCount} ${activeCount === 1 ? "person" : "people"}, ${onPayroll} on payroll.` : `Everyone at ${workspace.name}.`}
        primary={canManage ? <Button onClick={() => setDialog({ kind: "invite" })}>Add team member</Button> : undefined}
      />

      {team.error ? (
        <div className="mb-6">
          <LoadError what="the team" error={team.error} onRetry={() => void reload()} />
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-8 xl:grid-cols-12 xl:gap-6">
        <div className={`${tableWrap} min-w-0 ${showInvites ? "xl:col-span-8" : "xl:col-span-12"}`}>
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
                // Without a job title the role stands in for it, which the row already says.
                const title = emp && emp.title !== roleName(m.role) ? emp.title : null;
                // Add pay for active members with no pay record, change it for anyone on payroll. Auditors are never paid (they hold no wallet).
                const payAction = canManage && active ? (!emp ? (m.role === "auditor" ? null : "Set pay") : emp.active ? "Change pay" : null) : null;
                const approve = isOwner && (needsApproval(m) || (!!sealedContract && needsSealedApproval(m)));
                const switchTo = settingUp(m) && demoHere.has(m.stellar_address);
                const actions = canManage ? (
                  <>
                    {approve && <Button size="sm" onClick={() => setDialog({ kind: "approve", member: m, unpaid: !emp })}>Approve wallet</Button>}
                    {switchTo && (
                      <Button size="sm" busy={goSetUp.busy} onClick={() => void goSetUp.run(m.stellar_address)}>Switch to {m.display_name}</Button>
                    )}
                    {/* One next step at a time: approving a wallet can set the pay too. */}
                    {payAction && !(approve && !emp) && (
                      <Button variant="quiet" size="sm" onClick={() => setDialog({ kind: "pay", member: m, employee: emp && emp.active ? emp : undefined })}>
                        {payAction}
                      </Button>
                    )}
                    {isOwner && m.role !== "owner" && active && (
                      <Button variant="ghost" size="sm" onClick={() => setDialog({ kind: "offboard", member: m })}>Offboard</Button>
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
                            <span className="sm:hidden">{roleName(m.role)}{title ? `, ${title}` : ""}</span>
                            <CopyAddress address={m.stellar_address} />
                          </>
                        }
                      />
                      {/* On a phone the row's actions sit under the name, still visible. */}
                      {actions && <div className="mt-2 flex flex-wrap gap-1.5 pl-10 empty:hidden sm:hidden">{actions}</div>}
                    </td>
                    <td className={`${td} hidden sm:table-cell`}>
                      <div>{roleName(m.role)}</div>
                      {title && <div className="mt-0.5 text-xs text-ink-faint">{title}</div>}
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

        {showInvites && (
          <section className="surface min-w-0 self-start rounded-[14px] p-5 min-[1600px]:p-6 xl:col-span-4" aria-labelledby="invites-title">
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
      {goSetUp.error && <div className="mt-4"><Notice tone="error">{goSetUp.error}</Notice></div>}

      <Sheet open={dialog?.kind === "invite"} onClose={close} title="Add team member">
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
        description="Check this address with them first. Only this wallet can be paid."
      >
        {dialog?.kind === "approve" && (
          <ApproveForm ws={workspace.id} member={dialog.member} withPay={dialog.unpaid} onSaved={reload} onDone={afterChange} onCancel={close} />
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
  if (settingUp(m))
    return (
      <>
        <StatusPill status="pending" />
        <div className="mt-1 text-xs text-ink-faint">Setting up their wallet</div>
      </>
    );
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

/** An invite link without the auditor's key on screen. */
const shownLink = (url: string) => url.replace(/#k=.*/, "#k=…");

function CopyLink({ url }: { url: string }) {
  const { copied, copy } = useCopied();
  return (
    <span className="flex min-w-0 items-center gap-3">
      <a className="min-w-0 truncate text-ink underline decoration-ink/25 underline-offset-[3px]" href={url}>{shownLink(url)}</a>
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
  const [role, setRole] = useState("employee");
  const [label, setLabel] = useState("");
  const [created, setCreated] = useState<{ url: string; label: string; role: string } | null>(null);
  const { copied, copy } = useCopied();
  const a = useAction(async () => {
    const sent = { role, label: label.trim() };
    const { code } = await api<{ code: string }>(`/api/workspaces/${ws}/invites`, { body: sent });
    setLabel("");
    setCreated({ ...sent, url: linkFor({ code, role: sent.role }) });
    await onCreated();
  });

  if (created) {
    return (
      <div className="space-y-5">
        <div>
          <p className="text-[13px] font-medium text-ink-soft">Invite link for {created.label}</p>
          <div className="mt-1.5 truncate rounded-[10px] border border-rule bg-lift px-3 py-2.5 text-sm">
            <a className="text-ink underline decoration-ink/25 underline-offset-[3px]" href={created.url}>{shownLink(created.url)}</a>
          </div>
          <p className="mt-2 text-[13px] text-ink-soft">
            {created.role === "auditor" ? "It carries the key that reads every amount, so send it privately." : "Send it to them. Once they join, approve their wallet here."}
          </p>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="quiet" onClick={onClose}>Done</Button>
          <Button type="button" variant="quiet" onClick={() => setCreated(null)}>Add another</Button>
          <Button type="button" onClick={() => copy(created.url)}>{copied ? "Copied" : "Copy link"}</Button>
        </div>
      </div>
    );
  }

  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void a.run(); }}>
      <Field label="Name"><Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Ana Ruiz" maxLength={40} autoFocus /></Field>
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
        <Button type="submit" busy={a.busy} disabled={!label.trim()}>Create invite link</Button>
      </div>
    </form>
  );
}

/** How often someone is paid. */
function FrequencyField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Field label="How often">
      <Select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="monthly">Monthly</option><option value="biweekly">Biweekly</option><option value="weekly">Weekly</option>
      </Select>
    </Field>
  );
}

/** A typed pay amount: the shared amount check, and not zero. */
function readPay(text: string) {
  const pay = parseAmountInput(text);
  return !pay.error && pay.value && !(Number(pay.value) > 0) ? { value: pay.value, error: "Enter an amount above zero." } : pay;
}
const payText = (value: string, freq: string) => `${formatAmount(parseAmount(value))} tUSDC ${freq}`;

/**
 * The owner checks a member's full wallet address and approves it. Their pay can go in at the same time,
 * so a new person needs one visit here, not two. Approving is only ever the button: Enter in the pay
 * field does nothing, and the address is what gets focus.
 */
function ApproveForm({
  ws,
  member,
  withPay,
  onSaved,
  onDone,
  onCancel,
}: {
  ws: string;
  member: Member;
  withPay: boolean;
  onSaved: () => Promise<void>;
  onDone: () => Promise<void>;
  onCancel: () => void;
}) {
  const toast = useToast();
  const [payInput, setPayInput] = useState("");
  const [freq, setFreq] = useState("monthly");
  // Set once the approval is recorded, so trying again after the pay failed doesn't approve twice.
  const [approved, setApproved] = useState(false);
  const pay = readPay(payInput);
  const address = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // After the sheet's own focus (its next frame), which would skip past the address to the pay field.
    let raf = requestAnimationFrame(() => (raf = requestAnimationFrame(() => address.current?.focus())));
    return () => cancelAnimationFrame(raf);
  }, []);
  const a = useAction(async () => {
    if (!approved) await api(`/api/workspaces/${ws}/members/${member.user_id}/approve`, { body: { address: member.stellar_address } });
    setApproved(true);
    if (withPay && pay.value) {
      try {
        await api(`/api/workspaces/${ws}/employees`, { body: { userId: member.user_id, title: roleName(member.role), salary: pay.value, payFrequency: freq } });
      } catch (e) {
        void onSaved();
        throw new Error(`The wallet is approved, but the pay wasn't saved. ${humanError(e)}`);
      }
    }
    const next =
      member.onchain_status === "pending"
        ? "They can finish setting up now."
        : `Their sealed claims can be approved now${member.role === "manager" ? ", and you can add them as an approver on Treasury" : ""}.`;
    toast({ text: `Approved ${member.display_name}'s wallet${withPay && pay.value ? ` and set pay to ${payText(pay.value, freq)}` : ""}. ${next}` });
    await onDone();
  });
  return (
    <div className="space-y-5">
      <div
        ref={address}
        tabIndex={-1}
        role="group"
        aria-label={`${member.display_name}'s wallet address`}
        className="well mt-1 rounded-[10px] px-3 py-2.5 font-mono text-xs leading-relaxed break-all text-ink"
      >
        {member.stellar_address}
      </div>
      {withPay && (
        <div className="grid grid-cols-2 items-start gap-3">
          <Field label="Pay in tUSDC" optional error={pay.error}>
            <Input inputMode="decimal" value={payInput} onChange={(e) => setPayInput(e.target.value)} placeholder="0.00" disabled={a.busy} />
          </Field>
          <FrequencyField value={freq} onChange={setFreq} />
        </div>
      )}
      {a.error && <Notice tone="error">{a.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" disabled={a.busy} onClick={onCancel}>{approved ? "Close" : "Not now"}</Button>
        <Button type="button" busy={a.busy} disabled={withPay && !!pay.error} onClick={() => void a.run()}>{approved && a.error ? "Save pay" : "Approve wallet"}</Button>
      </div>
    </div>
  );
}

function EmployeeForm({ ws, member, existing, onDone, onCancel }: { ws: string; member: Member; existing?: Employee; onDone: () => Promise<void>; onCancel: () => void }) {
  const toast = useToast();
  const [title, setTitle] = useState("");
  const [salaryText, setSalaryText] = useState("");
  const [freq, setFreq] = useState("monthly");
  const salary = readPay(salaryText);
  const a = useAction(async () => {
    if (existing) await api(`/api/workspaces/${ws}/employees/${existing.id}`, { method: "PATCH", body: { title: title.trim() || undefined, salary: salary.value || undefined } });
    else await api(`/api/workspaces/${ws}/employees`, { body: { userId: member.user_id, title: title.trim() || roleName(member.role), salary: salary.value, payFrequency: freq } });
    const per = existing ? existing.pay_frequency : freq;
    const amount = salary.value ? payText(salary.value, per) : null;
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
      <div className={existing ? "" : "grid grid-cols-2 items-start gap-3"}>
        <Field label="Pay per period" error={salary.error}>
          <Input inputMode="decimal" value={salaryText} onChange={(e) => setSalaryText(e.target.value)} placeholder="0.00" autoFocus />
        </Field>
        {!existing && <FrequencyField value={freq} onChange={setFreq} />}
      </div>
      <Field label="Job title" optional><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={existing?.title ?? "Engineer"} maxLength={60} /></Field>
      {a.error && <Notice tone="error">{a.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" onClick={onCancel} disabled={a.busy}>Cancel</Button>
        <Button type="submit" busy={a.busy} disabled={!!salary.error || (existing ? !salary.value && !title.trim() : !salary.value)}>{existing ? "Update pay" : "Add to payroll"}</Button>
      </div>
    </form>
  );
}

function ConfirmAction({
  path,
  confirmLabel,
  keepLabel,
  doneText,
  onDone,
  onCancel,
}: {
  path: string;
  confirmLabel: string;
  keepLabel: string;
  doneText: string;
  onDone: () => Promise<void>;
  onCancel: () => void;
}) {
  const toast = useToast();
  const a = useAction(async () => {
    await api(path, { method: "POST" });
    toast({ text: doneText });
    await onDone();
  });
  return (
    <div className="space-y-4">
      {a.error && <Notice tone="error">{a.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" disabled={a.busy} onClick={onCancel}>{keepLabel}</Button>
        <Button type="button" variant="danger" busy={a.busy} onClick={() => a.run()}>{confirmLabel}</Button>
      </div>
    </div>
  );
}
