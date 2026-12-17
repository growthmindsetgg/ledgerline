import { useCallback, useEffect, useState } from "react";
import { Amount, Button, Field, Input, Notice, PageHeader, Section, Select, StatusPill, TxLink, shortAddr, useAction } from "../components/ui";
import { api } from "../lib/api";
import { loadAuditorSecret } from "../lib/identity";
import { can, useSession } from "../lib/session";

interface Member { user_id: string; display_name: string; stellar_address: string; role: string; status: string; onchain_status: string }
interface Employee { id: string; user_id: string; title: string; salary: string; pay_frequency: string; active: number; display_name: string; onchain_status: string }
interface Invite { code: string; role: string; label: string | null; accepted_by: string | null; created_at: string }

export function People() {
  const { workspace, identity } = useSession();
  const [members, setMembers] = useState<Member[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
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
  const auditorSecret = loadAuditorSecret(identity.publicKey, workspace.id);
  const inviteLink = (i: Invite) => `${location.origin}/join/${i.code}${i.role === "auditor" && auditorSecret ? `#k=${auditorSecret}` : ""}`;

  return (
    <div>
      <PageHeader title="People" lede="Invite your team, set compensation, and offboard. Salaries are encrypted at rest and paid confidentially." />

      <Section title="Team">
        <div className="table-wrap"><table className="ledger min-w-[42rem]">
          <thead><tr><th>Name</th><th>Role</th><th>Wallet</th><th>Title</th><th className="num">Pay per period</th><th /></tr></thead>
          <tbody>
            {members.map((m) => {
              const emp = employees.find((e) => e.user_id === m.user_id);
              return (
                <tr key={m.user_id} className={m.status !== "active" ? "text-ink-soft" : ""}>
                  <td><span className="font-medium">{m.display_name}</span> <span className="text-xs text-ink-soft tabular-nums">{shortAddr(m.stellar_address)}</span></td>
                  <td>{m.role}{m.status !== "active" && <> <StatusPill status={m.status} /></>}</td>
                  <td>{m.role === "auditor" ? <span className="text-xs text-ink-soft">not needed</span> : <StatusPill status={m.onchain_status} />}</td>
                  <td>{emp?.title ?? "–"}</td>
                  <td className="num">{emp && emp.active ? <><Amount units={emp.salary} /> <span className="text-xs text-ink-soft">{emp.pay_frequency}</span></> : emp ? <span className="text-xs">off payroll</span> : "–"}</td>
                  <td className="text-right">
                    {isOwner && m.role !== "owner" && m.status === "active" && <OffboardButton ws={workspace.id} member={m} onDone={load} />}
                    {isOwner && m.status === "offboarding" && <CloseAccountButton ws={workspace.id} member={m} onDone={load} />}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table></div>
      </Section>

      {can(workspace, "owner", "manager") && (
        <>
          <Section title="Compensation">
            <EmployeeForm ws={workspace.id} members={members.filter((m) => m.status === "active" && !employees.some((e) => e.user_id === m.user_id))} employees={employees.filter((e) => e.active)} onDone={load} />
          </Section>
          <Section title="Invites">
            <InviteForm ws={workspace.id} isOwner={isOwner} onDone={load} />
            {invites.length > 0 && (
              <div className="table-wrap"><table className="ledger mt-4 min-w-[32rem]">
                <thead><tr><th>For</th><th>Role</th><th>Link</th><th>Status</th></tr></thead>
                <tbody>
                  {invites.map((i) => (
                    <tr key={i.code}>
                      <td>{i.label ?? "–"}</td>
                      <td>{i.role}</td>
                      <td>{i.accepted_by ? "–" : <CopyLink url={inviteLink(i)} />}</td>
                      <td>{i.accepted_by ? <StatusPill status="accepted" /> : <StatusPill status="open" />}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            )}
            {isOwner && !auditorSecret && <div className="mt-3"><Notice>The auditor key for this workspace is not in this browser, so auditor links will not carry it.</Notice></div>}
          </Section>
        </>
      )}
    </div>
  );
}

function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="flex items-center gap-2">
      <a className="max-w-64 truncate text-intaglio underline" href={url}>{url.replace(/#k=.*/, "#k=…")}</a>
      <button className="text-xs text-ink-soft hover:text-ink" onClick={() => navigator.clipboard.writeText(url).then(() => setCopied(true))}>
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}

function InviteForm({ ws, isOwner, onDone }: { ws: string; isOwner: boolean; onDone: () => Promise<void> }) {
  const [role, setRole] = useState("employee");
  const [label, setLabel] = useState("");
  const a = useAction(async () => {
    await api(`/api/workspaces/${ws}/invites`, { body: { role, label: label || undefined } });
    setLabel("");
    await onDone();
  });
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void a.run(); }}>
      <div className="w-48"><Field label="Name"><Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Ana Ruiz" /></Field></div>
      <div className="w-40">
        <Field label="Role">
          <Select value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="employee">Employee</option>
            {isOwner && <option value="manager">Manager</option>}
            {isOwner && <option value="auditor">Auditor</option>}
          </Select>
        </Field>
      </div>
      <Button busy={a.busy}>Create invite link</Button>
      {a.error && <span className="pb-2 text-sm text-alert">{a.error}</span>}
    </form>
  );
}

function EmployeeForm({ ws, members, employees, onDone }: { ws: string; members: Member[]; employees: Employee[]; onDone: () => Promise<void> }) {
  const [target, setTarget] = useState("");
  const [title, setTitle] = useState("");
  const [salary, setSalary] = useState("");
  const [freq, setFreq] = useState("monthly");
  const existing = employees.find((e) => e.id === target);
  const a = useAction(async () => {
    if (existing) await api(`/api/workspaces/${ws}/employees/${existing.id}`, { method: "PATCH", body: { title: title || undefined, salary: salary || undefined } });
    else await api(`/api/workspaces/${ws}/employees`, { body: { userId: target, title, salary, payFrequency: freq } });
    setTitle("");
    setSalary("");
    setTarget("");
    await onDone();
  });
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void a.run(); }}>
      <div className="w-52">
        <Field label="Person">
          <Select value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">Choose…</option>
            {members.length > 0 && <optgroup label="Add pay for">{members.map((m) => <option key={m.user_id} value={m.user_id}>{m.display_name}</option>)}</optgroup>}
            {employees.length > 0 && <optgroup label="Change pay for">{employees.map((e) => <option key={e.id} value={e.id}>{e.display_name}</option>)}</optgroup>}
          </Select>
        </Field>
      </div>
      <div className="w-44"><Field label="Title"><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={existing?.title ?? "Engineer"} /></Field></div>
      <div className="w-36"><Field label="Pay per period"><Input inputMode="decimal" value={salary} onChange={(e) => setSalary(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0.00" /></Field></div>
      {!existing && (
        <div className="w-32">
          <Field label="Frequency">
            <Select value={freq} onChange={(e) => setFreq(e.target.value)}>
              <option value="monthly">Monthly</option><option value="biweekly">Biweekly</option><option value="weekly">Weekly</option>
            </Select>
          </Field>
        </div>
      )}
      <Button busy={a.busy} disabled={!target || (!existing && (!title || !salary))}>{existing ? "Update pay" : "Add to payroll"}</Button>
      {a.error && <span className="pb-2 text-sm text-alert">{a.error}</span>}
    </form>
  );
}

function OffboardButton({ ws, member, onDone }: { ws: string; member: Member; onDone: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const a = useAction(async () => {
    await api(`/api/workspaces/${ws}/members/${member.user_id}/offboard`, { method: "POST" });
    setConfirming(false);
    await onDone();
  });
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-2">
      {confirming ? (
        <>
          <span className="text-xs text-ink-soft">Takes {member.display_name} off payroll and closes their access, except cashing out.</span>
          <Button variant="danger" className="px-2 py-1 text-xs" busy={a.busy} onClick={() => a.run()}>Confirm offboarding</Button>
          <Button variant="quiet" className="px-2 py-1 text-xs" disabled={a.busy} onClick={() => setConfirming(false)}>Keep</Button>
        </>
      ) : (
        <Button variant="danger" className="px-2 py-1 text-xs" onClick={() => setConfirming(true)}>Offboard</Button>
      )}
      {a.error && <span className="text-xs text-alert">{a.error}</span>}
    </span>
  );
}

function CloseAccountButton({ ws, member, onDone }: { ws: string; member: Member; onDone: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const a = useAction(async () => {
    await api(`/api/workspaces/${ws}/members/${member.user_id}/close`, { method: "POST" });
    setConfirming(false);
    await onDone();
  });
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-2">
      {confirming ? (
        <>
          <span className="text-xs text-ink-soft">
            Removes {member.display_name} from the token allowlist. Anything they have not cashed out stays locked until they are allowed again.
          </span>
          <Button variant="danger" className="px-2 py-1 text-xs" busy={a.busy} onClick={() => a.run()}>Close account</Button>
          <Button variant="quiet" className="px-2 py-1 text-xs" disabled={a.busy} onClick={() => setConfirming(false)}>Keep open</Button>
        </>
      ) : (
        <Button variant="quiet" className="px-2 py-1 text-xs" onClick={() => setConfirming(true)}>Close account</Button>
      )}
      {a.error && <span className="text-xs text-alert">{a.error}</span>}
    </span>
  );
}
