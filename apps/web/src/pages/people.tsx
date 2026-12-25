import { useEffect, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { formatAmount, parseAmount } from "@ledgerline/core";
import {
  Address,
  Amount,
  AmountInput,
  Button,
  Card,
  CardLink,
  CardRow,
  Field,
  Input,
  LoadError,
  MoreMenu,
  Notice,
  PageHeader,
  PanelTitle,
  Person,
  RowEnd,
  Select,
  Sheet,
  Skeleton,
  SkeletonRows,
  Status,
  cols,
  humanError,
  parseAmountInput,
  rowHover,
  tableCls,
  tableWrap,
  td,
  th,
  useAction,
  useChanged,
  useConfirm,
  useLoad,
  useToast,
  type MenuItem,
} from "../components/ui";
import { api } from "../lib/api";
import type { CapRole } from "../lib/caps";
import { editable } from "../lib/amount";
import { findAuditorKey } from "../lib/auditor-key";
import { activeKey, listIdentities } from "../lib/identity";
import { needsApproval, unconfirmedAuditor } from "../lib/members";
import { mayHoldMoney, offboardWords } from "../lib/offboard";
import { isOnChainApprover } from "../lib/sealed";
import { can, useSession } from "../lib/session";

/** Employees get no address but their own. `same_name` is for owners and managers. */
interface Member { user_id: string; display_name: string; stellar_address: string | null; role: string; status: string; onchain_status: string; approved_address?: string | null; same_name?: boolean; awaiting_owner?: number }
interface Employee { id: string; user_id: string; title: string; salary: string; pay_frequency: string; active: number; display_name: string; onchain_status: string }
interface Invite { code: string; role: string; label: string | null; accepted_by: string | null; created_at: string }

type Dialog =
  | { kind: "invite" }
  | { kind: "pay"; member: Member; employee?: Employee }
  | { kind: "offboard"; member: Member }
  | { kind: "close"; member: Member }
  | { kind: "reopen"; member: Member }
  | { kind: "approve"; member: Member; unpaid: boolean };

/**
 * With sealed claims on, an approver signs only a claim that pays the claimant's owner-approved wallet, and only
 * managers with an approved wallet can be approvers. Members already on chain from before wallet approvals
 * have no approval yet, so the owner can approve their current wallet here too.
 */
const needsSealedApproval = (m: Member) =>
  m.status === "active" && (m.role === "manager" || m.role === "employee") && m.onchain_status !== "pending" && m.approved_address !== m.stellar_address;

/** What a manager asked the owner to pay someone. */
interface PayRequest { user_id: string; title: string; salary: string; by: string }

/** Approved, but their own on-chain setup isn't finished: nothing for the owner to do. */
const settingUp = (m: Member) =>
  m.status === "active" && (m.role === "manager" || m.role === "employee") && !needsApproval(m) && (m.onchain_status === "pending" || m.onchain_status === "allowlisted");

const roleName = (r: string) => r.charAt(0).toUpperCase() + r.slice(1);

/** Waiting for something, then active, then leaving, then gone. The names keep the server's order inside each. */
const place = (m: Member) => (m.status === "offboarding" ? 2 : m.status !== "active" ? 3 : needsApproval(m) || unconfirmedAuditor(m) || settingUp(m) ? 0 : 1);

/** Pending invites shown before "Show all". */
const FEW = 3;

export function People() {
  const { workspace, identity, memberships, switchIdentity, openWorkspace } = useSession();
  const nav = useNavigate();
  const toast = useToast();
  const [search, setSearch] = useSearchParams();
  // `n` makes each opening a fresh dialog. It stays there after it closes, so the browser gives the focus back.
  const [sheet, setSheet] = useState<{ n: number; open: boolean; show: Dialog } | null>(null);
  const setDialog = (show: Dialog) => setSheet((s) => ({ n: (s?.n ?? 0) + 1, open: true, show }));
  const [allInvites, setAllInvites] = useState(false);
  const ws = workspace?.id;
  const sealedContract = workspace?.sealed?.status === "ready" ? workspace.sealed.contract : null;
  const manages = workspace?.me.role === "owner" || workspace?.me.role === "manager";
  const team = useLoad(async () => {
    if (!ws) return new Promise<{ ws: string; members: Member[]; employees: Employee[]; asked: PayRequest[] }>(() => {});
    const [members, employees, asked] = await Promise.all([
      api<Member[]>(`/api/workspaces/${ws}/members`),
      api<Employee[]>(`/api/workspaces/${ws}/employees`),
      manages ? api<PayRequest[]>(`/api/workspaces/${ws}/pay-requests`) : [],
    ]);
    return { ws, members, employees, asked };
  }, [ws, manages]);
  // On their own, so the team still shows when only the invites fail. Only owners and managers may list them.
  const invited = useLoad(async () => (ws && manages ? api<Invite[]>(`/api/workspaces/${ws}/invites`) : []), [ws, manages]);
  const payOf = (m: Member) => team.data?.employees.find((e) => e.user_id === m.user_id);
  const changed = useChanged(
    team.data?.members,
    (m) => m.user_id,
    (m) => [m.role, m.status, m.onchain_status, m.approved_address, m.awaiting_owner, payOf(m)?.title, payOf(m)?.salary, payOf(m)?.active].join("|"),
  );
  const [ask, confirmDialog] = useConfirm();
  const cancelInvite = useAction(async (code: string) => {
    // Refused means it was used or cancelled in the meantime, so the list is out of date then too.
    await api(`/api/workspaces/${ws}/invites/${code}`, { method: "DELETE" }).finally(() => invited.reload());
  });
  /** The owner says no to a manager's pay request, or the manager takes it back. */
  const dropRequest = useAction(async (userId: string) => {
    await api(`/api/workspaces/${ws}/pay-requests/${userId}`, { method: "DELETE" }).finally(() => team.reload());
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
    else if (needsApproval(member) || unconfirmedAuditor(member)) setDialog({ kind: "approve", member, unpaid: !team.data.employees.some((e) => e.user_id === member.user_id) });
    else toast({ text: `${member.display_name}'s wallet has no approval waiting.` });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkApprove, linkCompany, ws, isOwnerHere, memberships, team.data]);
  // Playing both sides in one browser: a member who still has to set up is saved here too, so offer to switch to them.
  const goSetUp = useAction(async (pk: string) => {
    await switchIdentity(pk);
    if (activeKey() !== pk) return; // somebody else was chosen meanwhile
    if (ws) await openWorkspace(ws);
    nav("/setup");
  });
  if (!workspace || !identity) return null;
  const { members = [], employees = [], asked = [] } = team.data ?? {};
  const isOwner = workspace.me.role === "owner";
  const canManage = can(workspace, "owner", "manager");
  // An employee sees who works here, and only their own pay: in their own row, which comes first.
  const seesPay = workspace.me.role !== "employee";
  const isMe = (m: Member) => m.stellar_address === identity.publicKey;
  const rows = [...members].sort((a, b) => (seesPay ? 0 : Number(isMe(b)) - Number(isMe(a))) || place(a) - place(b));
  const auditorSecret = findAuditorKey(identity.publicKey, workspace);
  const inviteLink = (i: { code: string; role: string }) => `${location.origin}/join/${i.code}${i.role === "auditor" && auditorSecret ? `#k=${auditorSecret}` : ""}`;
  const pending = (invited.data ?? []).filter((i) => !i.accepted_by);
  const mayHold = (m: Member) => mayHoldMoney(m, employees, invited.data);
  const reload = async () => {
    await Promise.all([team.reload(), invited.reload()]);
  };
  const close = () => setSheet((s) => s && { ...s, open: false });
  const afterChange = async () => {
    await reload();
    close();
  };
  const copyAddress = async (m: Member) => {
    try {
      await navigator.clipboard.writeText(m.stellar_address!); // no clipboard at all on a page without https
      toast({ text: `Copied ${m.display_name}'s wallet address.` });
    } catch {
      toast({ tone: "error", text: <>Your browser didn't allow copying. {m.display_name}'s wallet address is <span className="break-all">{m.stellar_address}</span></> });
    }
  };

  const demoHere = new Set(listIdentities().flatMap((i) => (i.kind === "demo" && i.publicKey !== identity.publicKey ? [i.publicKey] : [])));
  const failed = goSetUp.error ?? cancelInvite.error ?? dropRequest.error;
  const show = sheet?.show;

  return (
    <div>
      <PageHeader
        title="Team"
        primary={canManage ? <Button onClick={() => setDialog({ kind: "invite" })}>Add team member</Button> : undefined}
      />

      <div className="mb-4 space-y-3 empty:hidden sm:mb-6">
        {team.error ? (
          <LoadError what="the team" error={team.error} onRetry={() => void reload()} />
        ) : invited.error ? (
          <LoadError what="the pending invites" error={invited.error} onRetry={() => void invited.reload()} />
        ) : null}
        {failed && <Notice tone="error">{failed}</Notice>}
      </div>

      {canManage && pending.length > 0 && (
        <Card as="section" aria-labelledby="invites-title" className="mb-4 sm:mb-6">
          <PanelTitle
            id="invites-title"
            title={`Pending invites (${pending.length})`}
            aside={
              pending.length > FEW ? (
                <Button variant="ghost" size="sm" className="-mr-2" aria-expanded={allInvites} onClick={() => setAllInvites((a) => !a)}>
                  {allInvites ? "Show fewer" : `Show all ${pending.length}`}
                </Button>
              ) : undefined
            }
          />
          <div className="mt-2 -mb-2">
            {(allInvites ? pending : pending.slice(0, FEW)).map((i) => {
              const whose = i.label ? `${i.label}'s` : "this";
              return (
                <CardRow key={i.code} label={<span className="block font-medium break-words">{i.label ?? "Unnamed"}</span>} meta={roleName(i.role)}>
                  <span className="flex items-center gap-2 sm:gap-3">
                    <CopyLink url={inviteLink(i)} whose={whose} />
                    <MoreMenu
                      name={i.label ?? "this invite"}
                      items={[
                        {
                          label: "Cancel invite",
                          danger: true,
                          disabled: cancelInvite.busy,
                          onSelect: () => ask({ title: `Cancel ${whose} invite?`, body: "The link stops working.", yes: "Cancel invite", no: "Keep invite", onYes: () => void cancelInvite.run(i.code) }),
                        },
                      ]}
                    />
                  </span>
                </CardRow>
              );
            })}
          </div>
        </Card>
      )}

      <div className={tableWrap}>
        <table className={tableCls} aria-label="Team">
          <thead>
            <tr>
              <th scope="col" className={`${th} ${cols.name}`}>Name</th>
              <th scope="col" className={`${th} ${cols.extra}`}>Role</th>
              {seesPay ? (
                <>
                  <th scope="col" className={`${th} ${cols.amount}`}>Pay a month</th>
                  <th scope="col" className={`${th} ${cols.status}`}>Status</th>
                  <th scope="col" className={`${th} ${canManage ? cols.end : cols.slot}`}><span className="sr-only">Actions</span></th>
                </>
              ) : (
                <th scope="col" className={`${th} w-36 text-right`}>Status</th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((m) => {
              const emp = employees.find((e) => e.user_id === m.user_id);
              const active = m.status === "active";
              const role = roleName(m.role);
              // Without a job title the role stands in for it, which the row already says.
              const title = emp && emp.title !== role ? emp.title : null;
              const me = isMe(m) && "You";
              // Only the owner sets pay for managers (the server refuses it too). Auditors are never paid (they hold no
              // wallet). Someone who came back keeps an inactive pay record, so theirs is set again.
              const mayPay = canManage && active && (isOwner || m.role === "employee");
              const wants = asked.find((r) => r.user_id === m.user_id);
              const auditor = isOwner && unconfirmedAuditor(m);
              const approve = isOwner && (needsApproval(m) || (!!sealedContract && needsSealedApproval(m)));
              const switchTo = canManage && settingUp(m) && !!m.stellar_address && demoHere.has(m.stellar_address);
              const pay = () => setDialog({ kind: "pay", member: m, employee: emp });
              // What the row waits for, first; its button is the first one that applies and the rest go in the menu.
              // One next step at a time: approving a wallet can set the pay too, so "Set pay" waits for it.
              const steps: Step[] = [
                auditor && { label: "Confirm auditor", onSelect: () => setDialog({ kind: "approve", member: m, unpaid: false }) },
                approve && { label: "Approve wallet", onSelect: () => setDialog({ kind: "approve", member: m, unpaid: !emp }) },
                switchTo && { label: `Switch to ${m.display_name}`, busy: goSetUp.busy, onSelect: () => void goSetUp.run(m.stellar_address!) },
                isOwner && wants && !approve && { label: "Review pay", onSelect: pay },
                mayPay && !wants && !emp?.active && m.role !== "auditor" && !(approve && !emp) && { label: "Set pay", onSelect: pay },
                isOwner && m.status === "offboarding" && { label: "Close account", onSelect: () => setDialog({ kind: "close", member: m }) },
              ].filter((s) => !!s);
              const change = mayPay && !wants && !!emp?.active;
              const step = steps[0];
              const more: MenuItem[] = [
                ...steps.slice(1).map(({ label, onSelect, busy }) => ({ label, onSelect, disabled: busy })),
                ...(change ? [{ label: "Change pay", onSelect: pay, phoneOnly: !step }] : []),
                ...(isOwner && m.status === "offboarded" && mayHold(m) ? [{ label: "Reopen account", onSelect: () => setDialog({ kind: "reopen", member: m }) }] : []),
                ...(wants && canManage ? [{ label: isOwner ? "Decline pay change" : "Cancel pay request", onSelect: () => void dropRequest.run(m.user_id) }] : []),
                ...(m.stellar_address ? [{ label: "Copy wallet address", onSelect: () => void copyAddress(m) }] : []),
                ...(isOwner && m.role !== "owner" && active ? [{ label: "Offboard", danger: true, onSelect: () => setDialog({ kind: "offboard", member: m }) }] : []),
              ];
              return (
                <tr key={m.user_id} className={`${rowHover} ${active ? "" : "text-ink-soft"} ${changed.has(m.user_id) ? "row-changed" : ""}`}>
                  <td className={`${td} ${cols.name}`}>
                    <Person
                      name={m.display_name}
                      meta={
                        <>
                          <span className="xl:hidden">{[me, role, title].filter(Boolean).join(", ")}</span>
                          <span className="hidden xl:inline">{[me, title].filter(Boolean).join(", ")}</span>
                        </>
                      }
                    >
                      {!seesPay && emp?.active ? <span className="block text-xs text-ink-soft">Your pay: <Amount units={emp.salary} /> a month</span> : null}
                      {m.same_name && needsApproval(m) && <span className="block text-xs text-warn">Same name as someone else here</span>}
                      {/* On a phone the step this row waits for sits under the name, still visible. */}
                      {step && <StepButton step={step} name={m.display_name} className="mt-2 min-h-11 sm:hidden" />}
                    </Person>
                  </td>
                  <td className={`${td} ${cols.extra}`}>{role}</td>
                  {seesPay ? (
                    <>
                      <td className={`${td} ${cols.amount} whitespace-nowrap`}>
                        {emp && emp.active ? (
                          <>
                            <span className="font-medium"><Amount units={emp.salary} /></span>
                            {emp.pay_frequency !== "monthly" && <span className="block text-xs text-ink-faint">{emp.pay_frequency}</span>}
                          </>
                        ) : emp ? (
                          <span className="text-xs text-ink-faint">Off payroll</span>
                        ) : (
                          <span className="text-ink-faint">–</span>
                        )}
                        {wants && <span className="block text-xs text-warn">{isOwner ? `${wants.by} asks for ` : "Waiting for the owner: "}<Amount units={wants.salary} /></span>}
                        <div className="mt-0.5 lg:hidden"><MemberStatus member={m} /></div>
                      </td>
                      <td className={`${td} ${cols.status}`}><MemberStatus member={m} /></td>
                      <td className={`${td} ${canManage ? cols.end : cols.slot}`}>
                        <RowEnd
                          name={m.display_name}
                          action={
                            step ? (
                              <StepButton step={step} name={m.display_name} />
                            ) : change ? (
                              <StepButton step={{ label: "Change pay", onSelect: pay }} name={m.display_name} />
                            ) : undefined
                          }
                          menu={more}
                        />
                      </td>
                    </>
                  ) : (
                    <td className={`${td} w-36 text-right`}><MemberStatus member={m} /></td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
        {team.loading ? <SkeletonRows rows={3} label="Loading the team" /> : null}
      </div>
      {confirmDialog}

      {show?.kind === "invite" && (
        <InviteSheet key={sheet!.n} open={sheet!.open} ws={workspace.id} isOwner={isOwner} auditorKeyMissing={!auditorSecret} linkFor={inviteLink} onCreated={reload} onClose={close} />
      )}
      {show?.kind === "pay" && <PaySheet key={sheet!.n} open={sheet!.open} ws={workspace.id} member={show.member} existing={show.employee} asked={isOwner ? asked.find((r) => r.user_id === show.member.user_id) : undefined} onDone={afterChange} onClose={close} />}
      {show?.kind === "approve" && (
        <ApproveSheet key={sheet!.n} open={sheet!.open} ws={workspace.id} member={show.member} withPay={show.unpaid} asked={asked.find((r) => r.user_id === show.member.user_id)} onDone={afterChange} onClose={close} />
      )}
      {show?.kind === "offboard" && (
        <OffboardSheet
          key={sheet!.n}
          open={sheet!.open}
          ws={workspace.id}
          member={show.member}
          sealedContract={sealedContract}
          endsInvites={show.member.role === "manager" && (!invited.data || pending.some((i) => i.role === "employee"))}
          onDone={afterChange}
          onClose={close}
        />
      )}
      {show?.kind === "close" && (
        <ConfirmSheet
          key={sheet!.n}
          open={sheet!.open}
          title={`Close ${show.member.display_name}'s account?`}
          description={`${
            mayHold(show.member)
              ? `Ask ${show.member.display_name} to cash out first. Once closed, anything left in their balance is locked until you reopen the account.`
              : `${show.member.display_name} won't be able to open this company any more.`
          }${show.member.role === "auditor" ? " If they have the auditor key, they can still read this company's amounts." : ""}`}
          path={`/api/workspaces/${workspace.id}/members/${show.member.user_id}/close`}
          mustConfirm={mayHold(show.member) ? `${show.member.display_name} has cashed out, or has nothing left to cash out` : undefined}
          confirmLabel="Close account"
          keepLabel="Keep open"
          doneText={`Closed ${show.member.display_name}'s account.`}
          onDone={afterChange}
          onClose={close}
        >
          {sheet!.open && <StillOwed ws={workspace.id} member={show.member} closing />}
        </ConfirmSheet>
      )}
      {show?.kind === "reopen" && (
        <ConfirmSheet
          key={sheet!.n}
          open={sheet!.open}
          title={`Reopen ${show.member.display_name}'s account?`}
          description="They can cash out what's left. They stay off payroll. To bring them back to work, send a new invite instead."
          path={`/api/workspaces/${workspace.id}/members/${show.member.user_id}/reopen`}
          confirmLabel="Reopen account"
          confirmTone="primary"
          keepLabel="Keep closed"
          doneText={`Reopened ${show.member.display_name}'s account. They can cash out from My wallet.`}
          onDone={afterChange}
          onClose={close}
        />
      )}
    </div>
  );
}

/** One thing the owner or a manager can do for a person. */
interface Step { label: string; onSelect: () => void; busy?: boolean }

/** A long "Switch to …" is cut off inside the column; the full name is in the label. */
function StepButton({ step, name, className = "" }: { step: Step; name: string; className?: string }) {
  const { label, onSelect, busy } = step;
  return (
    <Button variant="quiet" size="sm" busy={busy} className={`max-w-32 ${className}`} title={label.startsWith("Switch") ? label : undefined} aria-label={label.includes(name) ? label : `${label} for ${name}`} onClick={onSelect}>
      <span className="truncate">{label}</span>
    </Button>
  );
}

/** One status per person: membership first, then wallet registration (auditors need no wallet). */
function MemberStatus({ member: m }: { member: Member }) {
  if (m.status !== "active") return <Status status={m.status} />;
  if (needsApproval(m)) return <Status status="needs_approval" />;
  if (unconfirmedAuditor(m)) return <Status status="to_confirm" />;
  if (m.role !== "auditor" && m.onchain_status !== "registered") return <Status status={m.onchain_status === "removed" ? "removed" : "setting_up"} />;
  return <Status status="active" />;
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

/** An invite link without the auditor's key on screen. */
const shownLink = (url: string) => url.replace(/#k=.*/, "#k=…");
const COPY_BY_HAND = "Your browser didn't allow copying. Press and hold the link, or right-click it, and copy it from the menu.";

function CopyLink({ url, whose }: { url: string; whose: string }) {
  const toast = useToast();
  const { copied, copy } = useCopied(() => toast({ tone: "error", text: COPY_BY_HAND }));
  return (
    <>
      <a
        className="inline-flex min-h-11 items-center text-[13px] whitespace-nowrap text-ink-soft underline decoration-ink/25 underline-offset-[3px] hover:text-ink sm:min-h-8"
        aria-label={`Open link for ${whose} invite`}
        href={url}
      >
        Open link
      </a>
      <Button type="button" variant="quiet" size="sm" className="max-sm:min-h-11" aria-label={copied ? "Copied" : `Copy ${whose} invite link`} onClick={() => void copy(url)}>
        {copied ? "Copied" : "Copy"}
      </Button>
    </>
  );
}

function InviteSheet({
  open,
  ws,
  isOwner,
  auditorKeyMissing,
  linkFor,
  onCreated,
  onClose,
}: {
  open: boolean;
  ws: string;
  isOwner: boolean;
  auditorKeyMissing: boolean;
  linkFor: (i: { code: string; role: string }) => string;
  onCreated: () => Promise<void>;
  onClose: () => void;
}) {
  const [role, setRole] = useState("employee");
  const [label, setLabel] = useState("");
  // Only the owner decides about caps. "" is the standard role that goes with the job.
  const [spending, setSpending] = useState("");
  const caps = useLoad(() => (open && isOwner ? api<{ roles: CapRole[] }>(`/api/workspaces/${ws}/spending-caps/people`) : Promise.resolve(undefined)), [open, isOwner, ws]);
  const capRoles = role === "auditor" ? [] : (caps.data?.roles ?? []);
  const capRole = capRoles.find((r) => r.id === (spending || role));
  const [created, setCreated] = useState<{ url: string; label: string; role: string } | null>(null);
  // Said in the sheet, not in a toast that goes away: it stays with the link until a copy works.
  const [blocked, setBlocked] = useState(false);
  const { copied, copy } = useCopied(() => setBlocked(true));
  const a = useAction(async () => {
    const sent = { role, label: label.trim() };
    const { code } = await api<{ code: string }>(`/api/workspaces/${ws}/invites`, { body: { ...sent, ...(spending && role !== "auditor" ? { spendingRoleId: spending } : {}) } });
    // The next person starts plain: a role kept from the last one could make somebody a manager by accident.
    setLabel("");
    setRole("employee");
    setSpending("");
    setCreated({ ...sent, url: linkFor({ code, role: sent.role }) });
    setBlocked(false);
    await onCreated();
  });
  // The button that was pressed is gone after each step, so the focus moves to what comes next.
  const [stepped, setStepped] = useState(false);
  useEffect(() => {
    if (created) setStepped(true);
    if (created || stepped) document.getElementById(created ? "invite-copy" : "invite-name")?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [created]);

  return (
    <Sheet
      open={open}
      // Not while it is being saved: the sheet would take its error, or the new link, with it.
      onClose={() => {
        if (!a.busy || created) onClose();
      }}
      title="Add team member"
      error={created ? (blocked ? COPY_BY_HAND : null) : a.error}
      footer={
        created ? (
          <>
            <Button key="done" variant="quiet" onClick={onClose}>Done</Button>
            <Button key="another" variant="quiet" onClick={() => setCreated(null)}>Add another</Button>
            <Button key="copy" id="invite-copy" onClick={() => { setBlocked(false); void copy(created.url); }}>{copied ? "Copied" : "Copy link"}</Button>
          </>
        ) : (
          <>
            <Button key="cancel" variant="quiet" onClick={onClose} disabled={a.busy}>Cancel</Button>
            <Button key="create" type="submit" form="invite-form" busy={a.busy} disabled={!label.trim()}>Create invite link</Button>
          </>
        )
      }
    >
      {created ? (
        <div>
          <p className="text-[13px] font-medium text-ink-soft">Invite link for {created.label}</p>
          <div className="mt-1.5 truncate rounded-[10px] border border-rule bg-lift px-3 py-2.5 text-sm">
            <a className="text-ink underline decoration-ink/25 underline-offset-[3px]" href={created.url}>{shownLink(created.url)}</a>
          </div>
          <p className="mt-2 text-[13px] text-ink-soft">
            {created.role !== "auditor"
              ? `Send it to them. Once they join, ${isOwner ? `approve their wallet here${created.role === "manager" ? ". They can't manage anything until then" : ""}` : "the owner approves their wallet"}.`
              : auditorKeyMissing
                ? "Send it to them, then confirm them here once they join. It doesn't hold the auditor key, so it won't let them read amounts."
                : "Anyone with this link can read every amount, so send it privately. The key inside can't be changed later: removing them from the team doesn't take it back."}
          </p>
        </div>
      ) : (
        <form id="invite-form" className="space-y-5" onSubmit={(e) => { e.preventDefault(); void a.run(); }}>
          <Field label="Name"><Input id="invite-name" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Ana Ruiz" maxLength={40} /></Field>
          <Field label="Role">
            <Select value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="employee">Employee</option>
              {isOwner && <option value="manager">Manager</option>}
              {isOwner && <option value="auditor">Auditor</option>}
            </Select>
          </Field>
          {capRoles.length > 0 && (
            <Field label="Spending role" hint={capRole ? `${formatAmount(BigInt(capRole.week))} a week, ${formatAmount(BigInt(capRole.month))} a month. Over that, a manager approves each claim.` : undefined}>
              <Select value={spending} onChange={(e) => setSpending(e.target.value)}>
                <option value="">{capRoles.find((r) => r.id === role)?.name ?? "Standard"}</option>
                {capRoles.filter((r) => !r.standard).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </Select>
            </Field>
          )}
          {role === "auditor" && auditorKeyMissing && <Notice>This browser doesn't have the auditor key, so this link won't let them read amounts.</Notice>}
        </form>
      )}
    </Sheet>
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
function ApproveSheet({
  open,
  ws,
  member,
  withPay,
  asked,
  onDone,
  onClose,
}: {
  open: boolean;
  ws: string;
  member: Member;
  withPay: boolean;
  asked?: PayRequest;
  onDone: () => Promise<void>;
  onClose: () => void;
}) {
  const toast = useToast();
  const [payInput, setPayInput] = useState(withPay && asked ? editable(BigInt(asked.salary)) : "");
  const auditor = member.role === "auditor";
  const pay = readPay(payInput);
  const a = useAction(async () => {
    // Both at once, so a connected wallet asks once.
    await api(`/api/workspaces/${ws}/members/${member.user_id}/approve`, { body: { address: member.stellar_address, ...(withPay && pay.value ? { pay: pay.value } : {}) } });
    if (auditor) {
      toast({ text: `${member.display_name} can now read this company's books.` });
      return onDone();
    }
    const next =
      member.onchain_status === "pending"
        ? "They can finish setting up now."
        : `Their sealed claims can be approved now${member.role === "manager" ? ", and you can add them as an approver on Treasury" : ""}.`;
    toast({ text: `Approved ${member.display_name}'s wallet${withPay && pay.value ? ` and set pay to ${payText(pay.value)}` : ""}. ${next}` });
    await onDone();
  });
  return (
    <Sheet
      open={open}
      onClose={() => {
        if (!a.busy) onClose();
      }}
      title={auditor ? `Confirm ${member.display_name} as auditor?` : `Approve ${member.display_name}'s wallet?`}
      description={
        auditor
          ? "Check this address with them first. They will see everyone's pay and every claim."
          : `Check this address with them first. Only this wallet can be paid.${member.role === "manager" ? " As a manager, they will see everyone's pay." : ""}`
      }
      error={a.error}
      footer={
        <>
          <Button variant="quiet" disabled={a.busy} onClick={onClose}>Not now</Button>
          <Button busy={a.busy} disabled={withPay && !!pay.error} onClick={() => void a.run()}>{auditor ? "Confirm auditor" : "Approve wallet"}</Button>
        </>
      }
    >
      <div className="space-y-5">
        {member.same_name && (
          <Notice tone="error">Someone else on Team has the same name. Call the person you invited and check this address with them.</Notice>
        )}
        {/* Focused first, before the pay field: the address is what has to be checked. */}
        <div data-autofocus="" tabIndex={-1} role="group" aria-label={`${member.display_name}'s wallet address`} className="mt-1 rounded-xl">
          <Address value={member.stellar_address ?? ""} />
        </div>
        {withPay && (
          <Field label="Pay a month" optional error={pay.error}>
            <AmountInput value={payInput} onChange={(e) => setPayInput(e.target.value)} disabled={a.busy} />
          </Field>
        )}
      </div>
    </Sheet>
  );
}

/** The run a pay change came too late for, as the server reports it. */
type OldPay = { period: string; paid: boolean };
const oldPayText = ({ period, paid }: OldPay) => {
  const month = new Date(`${period}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
  return paid ? `${month} was already paid with the old pay.` : `The ${month} run still has the old pay: discard it on Payroll and prepare it again.`;
};

/** Sets or changes someone's pay and job title. A change starts from what is saved, and only what differs is sent. */
function PaySheet({ open, ws, member, existing, asked, onDone, onClose }: { open: boolean; ws: string; member: Member; existing?: Employee; asked?: PayRequest; onDone: () => Promise<void>; onClose: () => void }) {
  const toast = useToast();
  const returning = !!existing && !existing.active; // back on a new invite: their old record is switched on with new pay
  const change = !!existing && !returning;
  // Without a job title the role is saved in its place; it isn't one to edit.
  const oldTitle = existing && existing.title !== roleName(member.role) ? existing.title : "";
  const [title, setTitle] = useState(asked && asked.title !== roleName(member.role) ? asked.title : oldTitle);
  const [salaryText, setSalaryText] = useState(asked ? editable(BigInt(asked.salary)) : change ? editable(BigInt(existing.salary)) : "");
  const salary = readPay(salaryText);
  const newTitle = title.trim() !== oldTitle ? title.trim() || roleName(member.role) : undefined;
  const newSalary = !salary.error && salary.value && !(change && parseAmount(salary.value) === BigInt(existing.salary)) ? salary.value : undefined;
  const a = useAction(async () => {
    let stale: OldPay | null | undefined;
    let waiting: boolean | undefined;
    if (existing) ({ stale, waiting } = await api<{ stale?: OldPay | null; waiting?: boolean }>(`/api/workspaces/${ws}/employees/${existing.id}`, { method: "PATCH", body: { title: newTitle, salary: newSalary, ...(returning ? { active: true } : {}) } }));
    else ({ waiting } = await api<{ waiting?: boolean }>(`/api/workspaces/${ws}/employees`, { body: { userId: member.user_id, title: title.trim() || roleName(member.role), salary: salary.value, payFrequency: "monthly" } }));
    const amount = newSalary ? payText(newSalary) : null;
    if (waiting) toast({ text: `Asked the owner to set ${member.display_name}'s pay to ${payText(salary.value)}.` });
    else toast({
      text: change
        ? amount
          ? `Changed ${member.display_name}'s pay to ${amount}.${stale ? ` ${oldPayText(stale)}` : ""}`
          : `Updated ${member.display_name}'s details. Pay stays the same.`
        : `Added ${member.display_name} to payroll at ${amount}.`,
    });
    await onDone();
  });
  return (
    <Sheet
      open={open}
      onClose={() => {
        if (!a.busy) onClose();
      }}
      title={`${change ? "Change" : "Set"} pay for ${member.display_name}`}
      error={a.error}
      footer={
        <>
          <Button variant="quiet" onClick={onClose} disabled={a.busy}>Cancel</Button>
          <Button type="submit" form="pay-form" busy={a.busy} disabled={!salary.value || !!salary.error || (change && !newSalary && !newTitle)}>{change ? "Update pay" : "Add to payroll"}</Button>
        </>
      }
    >
      <form id="pay-form" className="space-y-5" onSubmit={(e) => { e.preventDefault(); void a.run(); }}>
        {asked && <p className="text-sm text-ink-soft">{asked.by} asked for {payText(formatAmount(BigInt(asked.salary)).replace(/,/g, ""))}.</p>}
        <Field label="Pay a month" error={salary.error}>
          <AmountInput value={salaryText} onChange={(e) => setSalaryText(e.target.value)} />
        </Field>
        <Field label="Job title" optional><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Engineer" maxLength={60} /></Field>
      </form>
    </Sheet>
  );
}

interface Owed {
  payslips: { id: string; runId: string; period: string; status: string; amount: string }[];
  claims: { id: string; vendor: string | null; status: "flagged" | "approved" | "paying" | "failed"; amount: string }[];
}
const OWED_STATUS: Record<string, string> = { flagged: "Needs review", approved: "Approved, not paid yet", paying: "Being paid now", failed: "Payment failed" };

/**
 * What someone who is leaving is still owed. It never stops the owner: with nothing owed it says nothing, and when it
 * can't be read it says so.
 */
function StillOwed({ ws, member, closing = false }: { ws: string; member: Member; closing?: boolean }) {
  const { data, error, loading } = useLoad(() => api<Owed>(`/api/workspaces/${ws}/members/${member.user_id}/unpaid`), [ws, member.user_id]);
  if (error && !data) return <p className="text-sm text-ink-soft">Couldn't check if {member.display_name} is still owed anything.</p>;
  if (loading || !data) return <Skeleton className="h-5 w-2/3" />;
  const { payslips, claims } = data;
  if (!payslips.length && !claims.length) return null;
  return (
    <div role="status" className="space-y-4">
      {closing && <p className="text-sm text-ink">These can't be paid while the account is closed, so pay or reject them first. Reopening the account makes them payable again.</p>}
      {payslips.length > 0 && (
        <OwedList title="Unpaid payslips" link={<CardLink to="/payroll">Open Payroll</CardLink>} rows={payslips.map((p) => ({ id: p.id, label: p.period, meta: OWED_STATUS[p.status], amount: p.amount }))}>
          {!closing && "Pay these first. Scheduled payroll skips people who have left."}
        </OwedList>
      )}
      {claims.length > 0 && (
        <OwedList title="Open claims" link={<CardLink to="/expenses">Open Expenses</CardLink>} rows={claims.map((e) => ({ id: e.id, label: e.vendor ?? "Claim", meta: OWED_STATUS[e.status], amount: e.amount }))} />
      )}
    </div>
  );
}

function OwedList({ title, link, rows, children }: { title: string; link: ReactNode; rows: { id: string; label: string; meta?: string; amount: string }[]; children?: ReactNode }) {
  const shown = rows.length > FEW + 1 ? rows.slice(0, FEW) : rows;
  return (
    <div>
      <div className="flex min-h-8 items-center justify-between gap-4">
        <h3 className="text-sm font-medium text-ink">{title}</h3>
        {link}
      </div>
      {children ? <p className="text-[13px] text-ink-soft">{children}</p> : null}
      {shown.map((r) => (
        <CardRow key={r.id} label={<span className="block truncate">{r.label}</span>} meta={r.meta}>
          <Amount units={r.amount} />
        </CardRow>
      ))}
      {shown.length < rows.length && <p className="pt-2 text-[13px] text-ink-soft">And {rows.length - shown.length} more</p>}
    </div>
  );
}

function OffboardSheet({
  open,
  ws,
  member,
  sealedContract,
  endsInvites,
  onDone,
  onClose,
}: {
  open: boolean;
  ws: string;
  member: Member;
  sealedContract: string | null;
  endsInvites: boolean;
  onDone: () => Promise<void>;
  onClose: () => void;
}) {
  const { wallet } = useSession();
  // Offboarding doesn't touch the SealedPay contract: an approver stays one on chain until the owner signs the removal.
  const [approverOnChain, setApproverOnChain] = useState(false);
  useEffect(() => {
    if (!open) return;
    setApproverOnChain(false);
    if (!sealedContract) return;
    if (!wallet) return setApproverOnChain(member.role === "manager");
    let gone = false;
    isOnChainApprover(wallet, sealedContract, member.stellar_address!)
      .catch(() => member.role === "manager") // can't tell: say it anyway for a manager
      .then((is) => {
        if (!gone) setApproverOnChain(is);
      });
    return () => {
      gone = true;
    };
  }, [open, member, sealedContract, wallet]);
  const words = offboardWords(member);
  return (
    <ConfirmSheet
      open={open}
      title={`Offboard ${member.display_name}?`}
      description={words.before}
      path={`/api/workspaces/${ws}/members/${member.user_id}/offboard`}
      confirmLabel="Confirm offboarding"
      keepLabel="Keep"
      doneText={`${words.after}${approverOnChain ? " They can still approve sealed claims: open Treasury and choose Update approvers." : ""}`}
      onDone={onDone}
      onClose={onClose}
    >
      {open && <StillOwed ws={ws} member={member} />}
      {approverOnChain && (
        <Notice tone="info">
          {member.display_name} can still approve sealed claims after this. To stop that, open Treasury and choose Update approvers.
          Approvals already given stay valid until you reject the claim.
        </Notice>
      )}
      {endsInvites && (
        <p className="text-sm text-ink-soft">Unused employee invites stop working too, because {member.display_name} could have copied them. Send new ones after this.</p>
      )}
    </ConfirmSheet>
  );
}

function ConfirmSheet({
  open,
  title,
  description,
  path,
  mustConfirm,
  confirmTone = "danger",
  confirmLabel,
  keepLabel,
  doneText,
  onDone,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  description: string;
  path: string;
  /** A statement the owner has to tick first, for something they can't check on screen. */
  mustConfirm?: string;
  confirmTone?: "danger" | "primary";
  confirmLabel: string;
  keepLabel: string;
  doneText: string;
  onDone: () => Promise<void>;
  onClose: () => void;
  children?: ReactNode;
}) {
  const toast = useToast();
  const [ticked, setTicked] = useState(false);
  const a = useAction(async () => {
    await api(path, { method: "POST" });
    toast({ text: doneText });
    await onDone();
  });
  return (
    <Sheet
      open={open}
      onClose={() => {
        if (!a.busy) onClose();
      }}
      title={title}
      description={description}
      error={a.error}
      footer={
        <>
          <Button variant="quiet" disabled={a.busy} onClick={onClose}>{keepLabel}</Button>
          <Button variant={confirmTone} busy={a.busy} disabled={!!mustConfirm && !ticked} onClick={() => void a.run()}>{confirmLabel}</Button>
        </>
      }
    >
      <div className="space-y-4">
        {children}
        {mustConfirm && (
          <label className="flex min-h-11 items-center gap-2.5 text-sm">
            <input type="checkbox" className="size-4 shrink-0 accent-current" checked={ticked} disabled={a.busy} onChange={(e) => setTicked(e.target.checked)} />
            {mustConfirm}
          </label>
        )}
      </div>
    </Sheet>
  );
}
