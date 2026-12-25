import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Check, Copy } from "lucide-react";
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
  tableCls,
  tableWrap,
  td,
  th,
  useAction,
  useConfirm,
  useLoad,
  useToast,
} from "../components/ui";
import { api } from "../lib/api";
import { listIdentities, loadAuditorSecret } from "../lib/identity";
import { mayHoldMoney, offboardWords } from "../lib/offboard";
import { isOnChainApprover } from "../lib/sealed";
import { can, useSession } from "../lib/session";

/** Employees get no address but their own. `same_name` is for owners and managers. */
interface Member { user_id: string; display_name: string; stellar_address: string | null; role: string; status: string; onchain_status: string; approved_address?: string | null; same_name?: boolean }
interface Employee { id: string; user_id: string; title: string; salary: string; pay_frequency: string; active: number; display_name: string; onchain_status: string }
interface Invite { code: string; role: string; label: string | null; accepted_by: string | null; created_at: string }

type Dialog =
  | { kind: "invite" }
  | { kind: "pay"; member: Member; employee?: Employee }
  | { kind: "offboard"; member: Member }
  | { kind: "close"; member: Member }
  | { kind: "reopen"; member: Member }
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
  const { workspace, identity, wallet, memberships, switchIdentity, openWorkspace } = useSession();
  const nav = useNavigate();
  const toast = useToast();
  const [search, setSearch] = useSearchParams();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [saving, setSaving] = useState(false);
  const ws = workspace?.id;
  const sealedContract = workspace?.sealed?.status === "ready" ? workspace.sealed.contract : null;
  // Offboarding doesn't touch the SealedPay contract: an approver stays one on chain until the owner signs the removal.
  const [approverOnChain, setApproverOnChain] = useState(false);
  const offboarding = dialog?.kind === "offboard" ? dialog.member : null;
  useEffect(() => {
    setApproverOnChain(false);
    if (!offboarding || !sealedContract) return;
    if (!wallet) return setApproverOnChain(offboarding.role === "manager");
    isOnChainApprover(wallet, sealedContract, offboarding.stellar_address!)
      .then(setApproverOnChain)
      .catch(() => setApproverOnChain(offboarding.role === "manager")); // can't tell: say it anyway for a manager
  }, [offboarding, sealedContract, wallet]);
  const manages = workspace?.me.role === "owner" || workspace?.me.role === "manager";
  const team = useLoad(async () => {
    if (!ws) return new Promise<{ ws: string; members: Member[]; employees: Employee[] }>(() => {});
    const [members, employees] = await Promise.all([
      api<Member[]>(`/api/workspaces/${ws}/members`),
      api<Employee[]>(`/api/workspaces/${ws}/employees`),
    ]);
    return { ws, members, employees };
  }, [ws]);
  // On their own, so the team still shows when only the invites fail. Only owners and managers may list them.
  const invited = useLoad(async () => (ws && manages ? api<Invite[]>(`/api/workspaces/${ws}/invites`) : []), [ws, manages]);
  // Playing both sides in one browser: a member who still has to set up is saved here too, so offer to switch to them.
  const [ask, confirmDialog] = useConfirm();
  const cancelInvite = useAction(async (code: string) => {
    // Refused means it was used or cancelled in the meantime, so the list is out of date then too.
    await api(`/api/workspaces/${ws}/invites/${code}`, { method: "DELETE" }).finally(() => invited.reload());
  });
  // The link a waiting person sends the owner (/people?company=…&approve=…). It opens the approval and approves nothing.
  const linkCompany = search.get("company");
  const linkApprove = search.get("approve");
  const isOwnerHere = workspace?.me.role === "owner";
  useEffect(() => {
    if (!linkApprove || !ws) return;
    if (linkCompany && linkCompany !== ws && memberships.some((m) => m.workspace_id === linkCompany)) {
      openWorkspace(linkCompany).catch((e) => {
        setSearch({}, { replace: true });
        toast({ tone: "error", text: `Couldn't open the company in that approval link. ${humanError(e)}` });
      });
      return;
    }
    if (linkCompany && linkCompany !== ws) {
      setSearch({}, { replace: true });
      toast({ text: "That approval link is for a company you are not in. Sign in as its owner and open it again." });
      return;
    }
    // Another company's list can still be showing just after a switch, so wait for this one's.
    if (team.data?.ws !== ws) return;
    const member = team.data.members.find((m) => m.user_id === linkApprove);
    setSearch({}, { replace: true });
    if (!isOwnerHere) toast({ text: "Only the owner can approve a wallet." });
    else if (!member) toast({ tone: "error", text: `Nobody on ${workspace?.name}'s team matches that approval link. Ask them to copy it again.` });
    else if (needsApproval(member)) setDialog({ kind: "approve", member, unpaid: !team.data.employees.some((e) => e.user_id === member.user_id) });
    else toast({ text: `${member.display_name}'s wallet has no approval waiting.` });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkApprove, linkCompany, ws, isOwnerHere, memberships, team.data]);
  const goSetUp = useAction(async (pk: string) => {
    await switchIdentity(pk);
    if (ws) await openWorkspace(ws);
    nav("/setup");
  });
  if (!workspace || !identity) return null;
  const { members = [], employees = [] } = team.data ?? {};
  const isOwner = workspace.me.role === "owner";
  const canManage = can(workspace, "owner", "manager");
  const auditorSecret = loadAuditorSecret(identity.publicKey, workspace.id);
  const inviteLink = (i: { code: string; role: string }) => `${location.origin}/join/${i.code}${i.role === "auditor" && auditorSecret ? `#k=${auditorSecret}` : ""}`;
  const pending = (invited.data ?? []).filter((i) => !i.accepted_by);
  const mayHold = (m: Member) => mayHoldMoney(m, employees, invited.data);
  const close = () => setDialog(null);
  // Not while something is being saved: the sheet would take its error with it.
  const dismiss = () => {
    if (!saving) close();
  };
  const reload = async () => {
    await Promise.all([team.reload(), invited.reload()]);
  };
  const afterChange = async () => {
    await reload();
    close();
  };

  const demoHere = new Set(listIdentities().flatMap((i) => (i.kind === "demo" && i.publicKey !== identity.publicKey ? [i.publicKey] : [])));
  const showInvites = canManage && pending.length > 0;

  return (
    <div>
      <PageHeader
        title="Team"
        primary={canManage ? <Button onClick={() => setDialog({ kind: "invite" })}>Add team member</Button> : undefined}
      />

      {team.error ? (
        <div className="mb-6">
          <LoadError what="the team" error={team.error} onRetry={() => void reload()} />
        </div>
      ) : invited.error ? (
        <div className="mb-6">
          <LoadError what="the pending invites" error={invited.error} onRetry={() => void invited.reload()} />
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-8 xl:grid-cols-12 xl:gap-6">
        <div className={`${tableWrap} min-w-0 ${showInvites ? "xl:col-span-8" : "xl:col-span-12"}`}>
          <table className={tableCls}>
            <thead>
              <tr>
                <th className={th}>Name</th>
                <th className={`${th} hidden sm:table-cell`}>Role</th>
                <th className={`${th} text-right`}>Pay</th>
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
                const payAction = canManage && active && (isOwner || m.role === "employee") ? (emp?.active ? "Change pay" : m.role === "auditor" ? null : "Set pay") : null; // someone who came back keeps an inactive pay record
                // Only the owner sets pay for managers (the server refuses it too).
                const approve = isOwner && (needsApproval(m) || (!!sealedContract && needsSealedApproval(m)));
                const switchTo = settingUp(m) && !!m.stellar_address && demoHere.has(m.stellar_address);
                const actions = canManage ? (
                  <>
                    {approve && <Button size="sm" onClick={() => setDialog({ kind: "approve", member: m, unpaid: !emp })}>Approve wallet</Button>}
                    {switchTo && (
                      <Button size="sm" busy={goSetUp.busy} onClick={() => void goSetUp.run(m.stellar_address!)}>Switch to {m.display_name}</Button>
                    )}
                    {/* One next step at a time: approving a wallet can set the pay too. */}
                    {payAction && !(approve && !emp) && (
                      <Button variant="quiet" size="sm" onClick={() => setDialog({ kind: "pay", member: m, employee: emp })}>
                        {payAction}
                      </Button>
                    )}
                    {isOwner && m.role !== "owner" && active && (
                      <Button variant="ghost" size="sm" onClick={() => setDialog({ kind: "offboard", member: m })}>Offboard</Button>
                    )}
                    {isOwner && m.status === "offboarding" && (
                      <Button variant="quiet" size="sm" onClick={() => setDialog({ kind: "close", member: m })}>Close account</Button>
                    )}
                    {isOwner && m.status === "offboarded" && mayHold(m) && (
                      <Button variant="ghost" size="sm" onClick={() => setDialog({ kind: "reopen", member: m })}>Reopen account</Button>
                    )}
                  </>
                ) : null;
                return (
                  <tr key={m.user_id} className={`group ${rowHover} ${active ? "" : "text-ink-soft"}`}>
                    <td className={`${td} h-[60px]`}>
                      <span className="flex min-w-0 items-center gap-1">
                        <Person name={m.display_name} meta={<span className="sm:hidden">{roleName(m.role)}{title ? `, ${title}` : ""}</span>} />
                        {m.stellar_address && <CopyAddress name={m.display_name} address={m.stellar_address} />}
                      </span>
                      {m.same_name && needsApproval(m) && <div className="mt-1 pl-10 text-xs text-warn">Same name as someone else here</div>}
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
                <li key={i.code} className="flex flex-wrap items-center gap-x-3 py-2.5 text-sm last:pb-0">
                  <span className="min-w-36 flex-1">
                    <span className="block truncate font-medium">{i.label ?? "Unnamed"}</span>
                    <span className="block text-xs text-ink-faint">{roleName(i.role)}</span>
                  </span>
                  <span className="ml-auto flex shrink-0 items-center gap-3">
                    <button
                      type="button"
                      className="min-h-10 text-[13px] text-ink-soft hover:text-alert"
                      aria-label={`Cancel ${i.label ? `${i.label}'s` : "this"} invite`}
                      onClick={() => {
                        ask({ title: `Cancel ${i.label ? `${i.label}'s` : "this"} invite?`, body: "The link stops working.", yes: "Cancel invite", onYes: () => void cancelInvite.run(i.code) });
                      }}
                    >
                      Cancel
                    </button>
                    <CopyLink url={inviteLink(i)} />
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      {confirmDialog}
      {(goSetUp.error ?? cancelInvite.error) && <div className="mt-4"><Notice tone="error">{goSetUp.error ?? cancelInvite.error}</Notice></div>}

      <Sheet open={dialog?.kind === "invite"} onClose={dismiss} title="Add team member">
        <InviteForm ws={workspace.id} isOwner={isOwner} auditorKeyMissing={!auditorSecret} linkFor={inviteLink} onCreated={reload} onClose={close} onBusy={setSaving} />
      </Sheet>

      <Sheet
        side
        open={dialog?.kind === "pay"}
        onClose={dismiss}
        title={dialog?.kind === "pay" ? `${dialog.employee?.active ? "Change" : "Set"} pay for ${dialog.member.display_name}` : "Pay"}
      >
        {dialog?.kind === "pay" && <EmployeeForm ws={workspace.id} member={dialog.member} existing={dialog.employee} onDone={afterChange} onCancel={close} onBusy={setSaving} />}
      </Sheet>

      <Sheet
        open={dialog?.kind === "approve"}
        onClose={dismiss}
        title={dialog?.kind === "approve" ? `Approve ${dialog.member.display_name}'s wallet?` : "Approve wallet"}
        description="Check this address with them first. Only this wallet can be paid."
      >
        {dialog?.kind === "approve" && (
          <ApproveForm ws={workspace.id} member={dialog.member} withPay={dialog.unpaid} onSaved={reload} onDone={afterChange} onCancel={close} onBusy={setSaving} />
        )}
      </Sheet>

      <Sheet
        open={dialog?.kind === "offboard"}
        onClose={dismiss}
        title={dialog?.kind === "offboard" ? `Offboard ${dialog.member.display_name}?` : "Offboard"}
        description={dialog?.kind === "offboard" ? offboardWords(dialog.member).before : undefined}
      >
        {dialog?.kind === "offboard" && approverOnChain && (
          <div className="mb-4">
            <Notice tone="info">
              {dialog.member.display_name} can still approve sealed claims after this. To stop that, open Treasury and choose Update approvers.
              Approvals already given stay valid until you reject the claim.
            </Notice>
          </div>
        )}
        {dialog?.kind === "offboard" && dialog.member.role === "manager" && (!invited.data || pending.some((i) => i.role === "employee")) && (
          <p className="mb-4 text-sm text-ink-soft">Unused employee invites stop working too, because {dialog.member.display_name} could have copied them. Send new ones after this.</p>
        )}
        {dialog?.kind === "offboard" && (
          <ConfirmAction
            path={`/api/workspaces/${workspace.id}/members/${dialog.member.user_id}/offboard`}
            confirmLabel="Confirm offboarding"
            keepLabel="Keep"
            doneText={`${offboardWords(dialog.member).after}${approverOnChain ? " They can still approve sealed claims: open Treasury and choose Update approvers." : ""}`}
            onDone={afterChange}
            onCancel={close}
            onBusy={setSaving}
          />
        )}
      </Sheet>

      <Sheet
        open={dialog?.kind === "close"}
        onClose={dismiss}
        title={dialog?.kind === "close" ? `Close ${dialog.member.display_name}'s account?` : "Close account"}
        description={
          dialog?.kind !== "close"
            ? undefined
            : `${
                mayHold(dialog.member)
                  ? `Ask ${dialog.member.display_name} to cash out first. Once closed, anything left in their balance is locked until you reopen the account.`
                  : `${dialog.member.display_name} won't be able to open this company any more.`
              }${dialog.member.role === "auditor" ? " If they have the auditor key, they can still read this company's amounts." : ""}`
        }
      >
        {dialog?.kind === "close" && (
          <ConfirmAction
            path={`/api/workspaces/${workspace.id}/members/${dialog.member.user_id}/close`}
            mustConfirm={mayHold(dialog.member) ? `${dialog.member.display_name} has cashed out, or has nothing left to cash out` : undefined}
            confirmLabel="Close account"
            keepLabel="Keep open"
            doneText={`Closed ${dialog.member.display_name}'s account.`}
            onDone={afterChange}
            onCancel={close}
            onBusy={setSaving}
          />
        )}
      </Sheet>

      <Sheet
        open={dialog?.kind === "reopen"}
        onClose={dismiss}
        title={dialog?.kind === "reopen" ? `Reopen ${dialog.member.display_name}'s account?` : "Reopen account"}
        description="They can cash out what's left. They stay off payroll. To bring them back to work, send a new invite instead."
      >
        {dialog?.kind === "reopen" && (
          <ConfirmAction
            path={`/api/workspaces/${workspace.id}/members/${dialog.member.user_id}/reopen`}
            confirmLabel="Reopen account"
            confirmTone="primary"
            keepLabel="Keep closed"
            doneText={`Reopened ${dialog.member.display_name}'s account. They can cash out from My wallet.`}
            onDone={afterChange}
            onCancel={close}
            onBusy={setSaving}
          />
        )}
      </Sheet>
    </div>
  );
}

/** One status per person: membership first, then wallet registration (auditors need no wallet). */
function MemberStatus({ member: m }: { member: Member }) {
  if (m.status !== "active") return <StatusPill status={m.status} />;
  if (needsApproval(m)) return <StatusPill status="needs_approval" />;
  if (m.role !== "auditor" && m.onchain_status !== "registered") return <StatusPill status={m.onchain_status === "removed" ? "removed" : "setting_up"} />;
  return <StatusPill status="active" />;
}

/** Tells the page while a form in a sheet is saving, so the sheet stays open until it's done. */
function useSaving(busy: boolean, onBusy: (busy: boolean) => void) {
  useEffect(() => {
    onBusy(busy);
    return () => onBusy(false);
  }, [busy, onBusy]);
}

/** "Copied" for two seconds after a copy, then back to the label. `onBlocked` says what to do when the browser refuses. */
function useCopied(onBlocked: () => void) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const h = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(h);
  }, [copied]);
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text); // no clipboard at all on a page without https
      setCopied(true);
    } catch {
      onBlocked();
    }
  };
  return { copied, copy };
}

/** A quiet copy button for the wallet address: it appears with the row's hover or keyboard focus, and always where there is no hover. */
function CopyAddress({ name, address }: { name: string; address: string }) {
  const toast = useToast();
  const { copied, copy } = useCopied(() =>
    toast({ tone: "error", text: <>Your browser didn't allow copying. {name}'s wallet address is <span className="break-all">{address}</span></> }),
  );
  const Icon = copied ? Check : Copy;
  return (
    <button
      type="button"
      title={copied ? "Copied" : "Copy wallet address"}
      aria-label={copied ? "Copied" : `Copy ${name}'s wallet address`}
      onClick={() => void copy(address)}
      className={`relative hidden size-6 shrink-0 place-items-center rounded-full text-ink-faint transition-opacity duration-[120ms] before:absolute before:-inset-2 before:content-[''] hover:bg-veil hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 sm:grid [@media(hover:none)]:opacity-100 ${copied ? "" : "opacity-0"}`}
    >
      <Icon className="size-3.5" aria-hidden />
    </button>
  );
}

/** An invite link without the auditor's key on screen. */
const shownLink = (url: string) => url.replace(/#k=.*/, "#k=…");
const COPY_BY_HAND = "Your browser didn't allow copying. Press and hold the link, or right-click it, and copy it from the menu.";

function CopyLink({ url }: { url: string }) {
  const toast = useToast();
  const { copied, copy } = useCopied(() => toast({ tone: "error", text: COPY_BY_HAND }));
  return (
    <span className="flex shrink-0 items-center gap-3">
      <a className="text-[13px] whitespace-nowrap text-ink-soft underline decoration-ink/25 underline-offset-[3px] hover:text-ink" href={url}>Open link</a>
      <Button type="button" variant="quiet" size="sm" className="shrink-0" onClick={() => void copy(url)}>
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
  onBusy,
}: {
  ws: string;
  isOwner: boolean;
  auditorKeyMissing: boolean;
  linkFor: (i: { code: string; role: string }) => string;
  onCreated: () => Promise<void>;
  onClose: () => void;
  onBusy: (busy: boolean) => void;
}) {
  const [role, setRole] = useState("employee");
  const [label, setLabel] = useState("");
  const [created, setCreated] = useState<{ url: string; label: string; role: string } | null>(null);
  // Said in the sheet, not in a toast that goes away: it stays with the link until a copy works.
  const [blocked, setBlocked] = useState(false);
  const { copied, copy } = useCopied(() => setBlocked(true));
  const a = useAction(async () => {
    const sent = { role, label: label.trim() };
    const { code } = await api<{ code: string }>(`/api/workspaces/${ws}/invites`, { body: sent });
    setLabel("");
    setCreated({ ...sent, url: linkFor({ code, role: sent.role }) });
    setBlocked(false);
    await onCreated();
  });
  useSaving(a.busy && !created, onBusy);

  if (created) {
    return (
      <div className="space-y-5">
        <div>
          <p className="text-[13px] font-medium text-ink-soft">Invite link for {created.label}</p>
          <div className="mt-1.5 truncate rounded-[10px] border border-rule bg-lift px-3 py-2.5 text-sm">
            <a className="text-ink underline decoration-ink/25 underline-offset-[3px]" href={created.url}>{shownLink(created.url)}</a>
          </div>
          <p className="mt-2 text-[13px] text-ink-soft">
            {created.role !== "auditor"
              ? `Send it to them. Once they join, ${isOwner ? "approve their wallet here" : "the owner approves their wallet"}.`
              : auditorKeyMissing
                ? "Send it to them. It doesn't hold the auditor key, so it won't let them read amounts."
                : "Anyone with this link can read every amount, so send it privately. The key inside can't be changed later: removing them from the team doesn't take it back."}
          </p>
        </div>
        {blocked && <Notice tone="error">{COPY_BY_HAND}</Notice>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="quiet" onClick={onClose}>Done</Button>
          <Button type="button" variant="quiet" onClick={() => setCreated(null)}>Add another</Button>
          <Button type="button" onClick={() => { setBlocked(false); void copy(created.url); }}>{copied ? "Copied" : "Copy link"}</Button>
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
      {role === "auditor" && auditorKeyMissing && <Notice>This browser doesn't have the auditor key, so this link won't let them read amounts.</Notice>}
      {a.error && <Notice tone="error">{a.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" onClick={onClose} disabled={a.busy}>Cancel</Button>
        <Button type="submit" busy={a.busy} disabled={!label.trim()}>Create invite link</Button>
      </div>
    </form>
  );
}

/** A typed pay amount: the shared amount check, and not zero. */
function readPay(text: string) {
  const pay = parseAmountInput(text);
  return !pay.error && pay.value && !(Number(pay.value) > 0) ? { value: pay.value, error: "Enter an amount above zero." } : pay;
}
const payText = (value: string) => `${formatAmount(parseAmount(value))} tUSDC a month`;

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
  onBusy,
}: {
  ws: string;
  member: Member;
  withPay: boolean;
  onSaved: () => Promise<void>;
  onDone: () => Promise<void>;
  onCancel: () => void;
  onBusy: (busy: boolean) => void;
}) {
  const toast = useToast();
  const [payInput, setPayInput] = useState("");
  // Set when the wallet was approved but the pay failed, so trying again only saves the pay.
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
    if (withPay && pay.value) {
      try {
        await api(`/api/workspaces/${ws}/employees`, { body: { userId: member.user_id, title: roleName(member.role), salary: pay.value, payFrequency: "monthly" } });
      } catch (e) {
        setApproved(true);
        void onSaved();
        throw new Error(`The wallet is approved, but the pay wasn't saved. ${humanError(e)}`);
      }
    }
    const next =
      member.onchain_status === "pending"
        ? "They can finish setting up now."
        : `Their sealed claims can be approved now${member.role === "manager" ? ", and you can add them as an approver on Treasury" : ""}.`;
    toast({ text: `Approved ${member.display_name}'s wallet${withPay && pay.value ? ` and set pay to ${payText(pay.value)}` : ""}. ${next}` });
    await onDone();
  });
  useSaving(a.busy, onBusy);
  return (
    <div className="space-y-5">
      {member.same_name && (
        <Notice tone="error">Someone else on Team has the same name. Call the person you invited and check this address with them.</Notice>
      )}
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
        <Field label="Pay a month, in tUSDC" optional error={pay.error}>
          <Input inputMode="decimal" value={payInput} onChange={(e) => setPayInput(e.target.value)} placeholder="0.00" disabled={a.busy} />
        </Field>
      )}
      {a.error && <Notice tone="error">{a.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" disabled={a.busy} onClick={onCancel}>{approved ? "Close" : "Not now"}</Button>
        <Button type="button" busy={a.busy} disabled={withPay && !!pay.error} onClick={() => void a.run()}>{approved ? "Save pay" : "Approve wallet"}</Button>
      </div>
    </div>
  );
}

function EmployeeForm({ ws, member, existing, onDone, onCancel, onBusy }: { ws: string; member: Member; existing?: Employee; onDone: () => Promise<void>; onCancel: () => void; onBusy: (busy: boolean) => void }) {
  const toast = useToast();
  const [title, setTitle] = useState("");
  const [salaryText, setSalaryText] = useState("");
  const salary = readPay(salaryText);
  const returning = !!existing && !existing.active; // back on a new invite: their old record is switched on with new pay
  const a = useAction(async () => {
    if (existing) await api(`/api/workspaces/${ws}/employees/${existing.id}`, { method: "PATCH", body: { title: title.trim() || undefined, salary: salary.value || undefined, ...(returning ? { active: true } : {}) } });
    else await api(`/api/workspaces/${ws}/employees`, { body: { userId: member.user_id, title: title.trim() || roleName(member.role), salary: salary.value, payFrequency: "monthly" } });
    const amount = salary.value ? payText(salary.value) : null;
    toast({
      text: existing && !returning
        ? amount
          ? `Changed ${member.display_name}'s pay to ${amount}.`
          : `Updated ${member.display_name}'s details. Pay stays the same.`
        : `Added ${member.display_name} to payroll at ${amount}.`,
    });
    await onDone();
  });
  useSaving(a.busy, onBusy);
  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void a.run(); }}>
      {existing && !returning && (
        <p className="text-sm text-ink-soft">
          Now <span className="text-ink"><Amount units={existing.salary} /></span> {existing.pay_frequency}. Empty fields stay the same.
        </p>
      )}
      <Field label="Pay a month, in tUSDC" error={salary.error}>
        <Input inputMode="decimal" value={salaryText} onChange={(e) => setSalaryText(e.target.value)} placeholder="0.00" autoFocus />
      </Field>
      <Field label="Job title" optional><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={existing?.title ?? "Engineer"} maxLength={60} /></Field>
      {a.error && <Notice tone="error">{a.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" onClick={onCancel} disabled={a.busy}>Cancel</Button>
        <Button type="submit" busy={a.busy} disabled={!!salary.error || (existing && !returning ? !salary.value && !title.trim() : !salary.value)}>{existing && !returning ? "Update pay" : "Add to payroll"}</Button>
      </div>
    </form>
  );
}

function ConfirmAction({
  path,
  mustConfirm,
  confirmTone = "danger",
  confirmLabel,
  keepLabel,
  doneText,
  onDone,
  onCancel,
  onBusy,
}: {
  path: string;
  /** A statement the owner has to tick first, for something they can't check on screen. */
  mustConfirm?: string;
  confirmTone?: "danger" | "primary";
  confirmLabel: string;
  keepLabel: string;
  doneText: string;
  onDone: () => Promise<void>;
  onCancel: () => void;
  onBusy: (busy: boolean) => void;
}) {
  const toast = useToast();
  const [ticked, setTicked] = useState(false);
  const a = useAction(async () => {
    await api(path, { method: "POST" });
    toast({ text: doneText });
    await onDone();
  });
  useSaving(a.busy, onBusy);
  return (
    <div className="space-y-4">
      {mustConfirm && (
        <label className="flex min-h-10 items-center gap-2.5 text-sm">
          <input type="checkbox" className="size-4 accent-current" checked={ticked} disabled={a.busy} onChange={(e) => setTicked(e.target.checked)} />
          {mustConfirm}
        </label>
      )}
      {a.error && <Notice tone="error">{a.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="quiet" disabled={a.busy} onClick={onCancel}>{keepLabel}</Button>
        <Button type="button" variant={confirmTone} busy={a.busy} disabled={!!mustConfirm && !ticked} onClick={() => a.run()}>{confirmLabel}</Button>
      </div>
    </div>
  );
}
