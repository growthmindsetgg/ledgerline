import { useCallback, useEffect, useState } from "react";
import { Amount, Button, Card, Field, Input, Notice, PageHeader, Select, Sheet, StatusPill, shortAddr, useAction } from "../components/ui";
import { api } from "../lib/api";
import { loadAuditorSecret } from "../lib/identity";
import { can, useSession } from "../lib/session";

interface Member { user_id: string; display_name: string; stellar_address: string; role: string; status: string; onchain_status: string }
interface Employee { id: string; user_id: string; title: string; salary: string; pay_frequency: string; active: number; display_name: string; onchain_status: string }
interface Invite { code: string; role: string; label: string | null; accepted_by: string | null; created_at: string }

type Dialog =
  | { kind: "invite" }
  | { kind: "pay"; member: Member; employee?: Employee }
  | { kind: "offboard"; member: Member }
  | { kind: "close"; member: Member };

const th = "px-5 py-3 text-left text-xs font-medium whitespace-nowrap text-ink-faint";
const td = "border-t border-rule/70 px-5 py-3 align-top";
const roleName = (r: string) => r.charAt(0).toUpperCase() + r.slice(1);

export function People() {
  const { workspace, identity } = useSession();
  const [members, setMembers] = useState<Member[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [showInvites, setShowInvites] = useState(false);
  const ws = workspace?.id;
  const load = useCallback(async () => {
    if (!ws) return;
    const [m, e, i] = await Promise.all([
      api<Member[]>(`/api/workspaces/${ws}/members`),
      api<Employee[]>(`/api/workspaces/${ws}/employees`),
      api<Invite[]>(`/api/workspaces/${ws}/invites`).catch(() => []),
    ]);
    setMembers(m);
    setEmployees(e);
    setInvites(i);
  }, [ws]);
  useEffect(() => {
    void load();
  }, [load]);
  if (!workspace || !identity) return null;
  const isOwner = workspace.me.role === "owner";
  const canManage = can(workspace, "owner", "manager");
  const auditorSecret = loadAuditorSecret(identity.publicKey, workspace.id);
  const inviteLink = (i: { code: string; role: string }) => `${location.origin}/join/${i.code}${i.role === "auditor" && auditorSecret ? `#k=${auditorSecret}` : ""}`;
  const pending = invites.filter((i) => !i.accepted_by);
  const close = () => setDialog(null);
  const afterChange = async () => {
    await load();
    close();
  };

  return (
    <div>
      <PageHeader title="People" actions={canManage ? <Button onClick={() => setDialog({ kind: "invite" })}>Invite someone</Button> : undefined} />

      <Card flush>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] text-sm">
            <thead>
              <tr>
                <th className={th}>Name</th>
                <th className={th}>Role</th>
                <th className={`${th} text-right`}>Pay per period</th>
                <th className={th}>Status</th>
                {canManage && <th className={th}><span className="sr-only">Actions</span></th>}
              </tr>
            </thead>
            <tbody>
              {members.map((m) => {
                const emp = employees.find((e) => e.user_id === m.user_id);
                const active = m.status === "active";
                // Same eligibility as before: add pay for active members with no pay record, change it for anyone on payroll.
                const payAction = canManage && active ? (!emp ? "Set pay" : emp.active ? "Change pay" : null) : null;
                return (
                  <tr key={m.user_id} className={active ? "" : "text-ink-soft"}>
                    <td className={td}>
                      <div className="font-medium">{m.display_name}</div>
                      <CopyAddress address={m.stellar_address} />
                    </td>
                    <td className={td}>
                      <div>{roleName(m.role)}</div>
                      {emp?.title && <div className="mt-0.5 text-xs text-ink-faint">{emp.title}</div>}
                    </td>
                    <td className={`${td} text-right whitespace-nowrap`}>
                      {emp && emp.active ? (
                        <>
                          <Amount units={emp.salary} /> <span className="text-xs text-ink-faint">{emp.pay_frequency}</span>
                        </>
                      ) : emp ? (
                        <span className="text-xs text-ink-faint">off payroll</span>
                      ) : (
                        <span className="text-ink-faint">–</span>
                      )}
                    </td>
                    <td className={td}><MemberStatus member={m} /></td>
                    {canManage && (
                      <td className={`${td} text-right`}>
                        <span className="inline-flex flex-wrap justify-end gap-1.5">
                          {payAction && (
                            <RowButton onClick={() => setDialog({ kind: "pay", member: m, employee: emp && emp.active ? emp : undefined })}>{payAction}</RowButton>
                          )}
                          {isOwner && m.role !== "owner" && active && <RowButton danger onClick={() => setDialog({ kind: "offboard", member: m })}>Offboard</RowButton>}
                          {isOwner && m.status === "offboarding" && <RowButton onClick={() => setDialog({ kind: "close", member: m })}>Close account</RowButton>}
                        </span>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {canManage && pending.length > 0 && (
        <section className="mt-10">
          <button
            type="button"
            aria-expanded={showInvites}
            onClick={() => setShowInvites((s) => !s)}
            className="flex items-center gap-2 text-sm font-medium text-ink-soft hover:text-ink"
          >
            <svg viewBox="0 0 16 16" className={`size-3.5 text-ink-faint transition-transform ${showInvites ? "rotate-90" : ""}`} fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
              <path d="M6 4l4 4-4 4" />
            </svg>
            Pending invites ({pending.length})
          </button>
          {showInvites && (
            <ul className="mt-3 divide-y divide-rule/70 rounded-2xl border border-rule/70">
              {pending.map((i) => (
                <li key={i.code} className="flex flex-wrap items-center gap-x-6 gap-y-1 px-5 py-3 text-sm">
                  <span className="min-w-32 font-medium">{i.label ?? "Unnamed"}</span>
                  <span className="w-20 text-ink-soft">{roleName(i.role)}</span>
                  <span className="min-w-0 flex-1"><CopyLink url={inviteLink(i)} /></span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <Sheet open={dialog?.kind === "invite"} onClose={close} title="Invite someone" description="Creates a link they open to join this workspace.">
        <InviteForm ws={workspace.id} isOwner={isOwner} auditorKeyMissing={!auditorSecret} linkFor={inviteLink} onCreated={load} onClose={close} />
      </Sheet>

      <Sheet
        side
        open={dialog?.kind === "pay"}
        onClose={close}
        title={dialog?.kind === "pay" ? `${dialog.employee ? "Change" : "Set"} pay for ${dialog.member.display_name}` : "Pay"}
        description="Salaries are encrypted at rest and paid confidentially."
      >
        {dialog?.kind === "pay" && <EmployeeForm ws={workspace.id} member={dialog.member} existing={dialog.employee} onDone={afterChange} onCancel={close} />}
      </Sheet>

      <Sheet
        open={dialog?.kind === "offboard"}
        onClose={close}
        title={dialog?.kind === "offboard" ? `Offboard ${dialog.member.display_name}?` : "Offboard"}
        description={dialog?.kind === "offboard" ? `Takes ${dialog.member.display_name} off payroll and closes their access, except cashing out.` : undefined}
      >
        {dialog?.kind === "offboard" && (
          <ConfirmAction
            path={`/api/workspaces/${workspace.id}/members/${dialog.member.user_id}/offboard`}
            confirmLabel="Confirm offboarding"
            keepLabel="Keep"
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
            ? `Removes ${dialog.member.display_name} from the token allowlist. Anything they have not cashed out stays locked until they are allowed again.`
            : undefined
        }
      >
        {dialog?.kind === "close" && (
          <ConfirmAction
            path={`/api/workspaces/${workspace.id}/members/${dialog.member.user_id}/close`}
            confirmLabel="Close account"
            keepLabel="Keep open"
            onDone={afterChange}
            onCancel={close}
          />
        )}
      </Sheet>
    </div>
  );
}

function RowButton({ danger, onClick, children }: { danger?: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${danger ? "text-alert hover:bg-alert-soft" : "text-ink-soft hover:bg-lift hover:text-ink"}`}
    >
      {children}
    </button>
  );
}

/** One status per person: membership first, then wallet registration (auditors need no wallet). */
function MemberStatus({ member: m }: { member: Member }) {
  if (m.status !== "active")
    return (
      <>
        <StatusPill status={m.status} />
        {m.onchain_status === "removed" && <div className="mt-1 text-xs text-ink-faint">Off the allowlist</div>}
      </>
    );
  if (m.role !== "auditor" && m.onchain_status !== "registered") return <StatusPill status={m.onchain_status} />;
  return <span className="text-ink-soft">Active</span>;
}

function CopyAddress({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title={address}
      aria-label={`Copy address ${address}`}
      onClick={() => navigator.clipboard.writeText(address).then(() => setCopied(true))}
      className="mt-0.5 text-xs text-ink-faint tabular-nums hover:text-ink"
    >
      {copied ? "Copied" : shortAddr(address)}
    </button>
  );
}

function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="flex min-w-0 items-center gap-3">
      <a className="min-w-0 truncate text-intaglio underline decoration-intaglio/35 underline-offset-[3px]" href={url}>{url.replace(/#k=.*/, "#k=…")}</a>
      <button type="button" className="shrink-0 text-xs text-ink-soft hover:text-ink" onClick={() => navigator.clipboard.writeText(url).then(() => setCopied(true))}>
        {copied ? "Copied" : "Copy"}
      </button>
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
  const [created, setCreated] = useState<{ url: string; label: string } | null>(null);
  const a = useAction(async () => {
    const sentRole = role;
    const sentLabel = label;
    const { code } = await api<{ code: string }>(`/api/workspaces/${ws}/invites`, { body: { role, label: label || undefined } });
    setLabel("");
    setCreated({ url: linkFor({ code, role: sentRole }), label: sentLabel });
    await onCreated();
  });

  if (created) {
    return (
      <div className="space-y-5">
        <div>
          <p className="text-sm text-ink-soft">Invite link{created.label ? ` for ${created.label}` : ""}</p>
          <div className="mt-2 rounded-lg border border-rule bg-rail/60 px-3 py-2.5 text-sm"><CopyLink url={created.url} /></div>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="quiet" onClick={() => setCreated(null)}>Invite another</Button>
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
      {role === "auditor" && auditorKeyMissing && <Notice>The auditor key for this workspace is not in this browser, so auditor links will not carry it.</Notice>}
      {a.error && <Notice tone="error">{a.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" onClick={onClose} disabled={a.busy}>Cancel</Button>
        <Button type="submit" busy={a.busy}>Create invite link</Button>
      </div>
    </form>
  );
}

function EmployeeForm({ ws, member, existing, onDone, onCancel }: { ws: string; member: Member; existing?: Employee; onDone: () => Promise<void>; onCancel: () => void }) {
  const [title, setTitle] = useState("");
  const [salary, setSalary] = useState("");
  const [freq, setFreq] = useState("monthly");
  const a = useAction(async () => {
    if (existing) await api(`/api/workspaces/${ws}/employees/${existing.id}`, { method: "PATCH", body: { title: title || undefined, salary: salary || undefined } });
    else await api(`/api/workspaces/${ws}/employees`, { body: { userId: member.user_id, title, salary, payFrequency: freq } });
    await onDone();
  });
  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void a.run(); }}>
      {existing && (
        <p className="text-sm text-ink-soft">
          Now <span className="text-ink"><Amount units={existing.salary} /></span> {existing.pay_frequency}. Leave a field empty to keep it.
        </p>
      )}
      <Field label="Title"><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={existing?.title ?? "Engineer"} autoFocus /></Field>
      <Field label="Pay per period"><Input inputMode="decimal" value={salary} onChange={(e) => setSalary(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0.00" /></Field>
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
        <Button type="submit" busy={a.busy} disabled={!existing && (!title || !salary)}>{existing ? "Update pay" : "Add to payroll"}</Button>
      </div>
    </form>
  );
}

function ConfirmAction({ path, confirmLabel, keepLabel, onDone, onCancel }: { path: string; confirmLabel: string; keepLabel: string; onDone: () => Promise<void>; onCancel: () => void }) {
  const a = useAction(async () => {
    await api(path, { method: "POST" });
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
