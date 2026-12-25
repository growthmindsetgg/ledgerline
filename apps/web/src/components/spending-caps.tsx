import { useState } from "react";
import { formatAmount } from "@ledgerline/core";
import { api } from "../lib/api";
import { capText, capsOver, ordinal, readCaps, resetDay, usedShare, WEEKDAYS, type CapBalance, type CapMember, type CapRole, type CapSettings, type PersonCaps } from "../lib/caps";
import { ownZone } from "../lib/month";
import { useSession } from "../lib/session";
import { Amount, AmountInput, Button, Card, Field, Input, LoadError, PanelTitle, Select, Sheet, SkeletonRows, tableCls, tableWrap, td, th, useAction, useConfirm, useLoad, useToast } from "./ui";

const fmt = (units: string | bigint) => formatAmount(BigInt(units));

/** A person's own caps and what is left of them; `person` is null for owners and auditors, who have none. */
function useMyCaps(changed: string) {
  const { workspace } = useSession();
  return useLoad(() => api<{ settings: CapSettings; person: PersonCaps | null }>(`/api/workspaces/${workspace!.id}/spending-caps`), [workspace?.id, changed]);
}

function CapBar({ b }: { b: CapBalance }) {
  const share = usedShare(b);
  return (
    <span aria-hidden className="mt-2 block h-1.5 overflow-hidden rounded-full bg-veil-2">
      {share > 0 ? <span className={`block h-full min-w-1.5 rounded-full ${share >= 100 ? "bg-warn" : "bg-ink"}`} style={{ width: `${share}%` }} /> : null}
    </span>
  );
}

function CapLeft({ label, b, zone }: { label: string; b: CapBalance; zone: string }) {
  return (
    <div className="min-w-0 text-sm">
      <p className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="font-medium text-ink">{label}</span>
        <span className="text-ink-soft tabular-nums">
          <span className="font-medium text-ink"><Amount units={b.left} /></span> left of <Amount units={b.cap} />
        </span>
      </p>
      <CapBar b={b} />
      <p className="mt-1.5 text-xs text-ink-soft tabular-nums">
        {BigInt(b.waiting) > 0n ? `${fmt(b.waiting)} waiting for a manager. ` : ""}Starts again on {resetDay(b.to, zone)}.
      </p>
    </div>
  );
}

/** "What you can still claim": the person's own weekly and monthly balance. Draws nothing for somebody without caps. */
export function MyCaps({ className = "", stacked = false, changed }: { className?: string; stacked?: boolean; /** Anything that differs once a claim was sent, approved or paid: the balances are read again then. */ changed: string }) {
  const mine = useMyCaps(changed);
  if (mine.data && !mine.data.person) return null;
  const p = mine.data?.person;
  return (
    <Card as="section" className={className} aria-labelledby="my-caps-title">
      <PanelTitle id="my-caps-title" title="Left to claim" help="Your weekly and monthly caps, for all your claims together. You can go over them, but then a manager has to approve the claim." />
      {p ? (
        <div className={`mt-3 grid gap-x-10 gap-y-5 ${stacked ? "" : "sm:grid-cols-2"}`}>
          <CapLeft label="This week" b={p.week} zone={mine.data!.settings.zone} />
          <CapLeft label="This month" b={p.month} zone={mine.data!.settings.zone} />
        </div>
      ) : mine.error ? (
        <div className="mt-3"><LoadError what="your caps" error={mine.error} onRetry={() => void mine.reload()} /></div>
      ) : (
        <div className="mt-3"><SkeletonRows rows={1} label="Loading your caps" /></div>
      )}
    </Card>
  );
}

/**
 * For whoever approves a claim: where the person stood in the week and month it was sent in, and where paying it
 * takes them. `amount` is what would be paid, null while that is not known yet (a receipt in another currency).
 */
export function ClaimCaps({ claimId, amount }: { claimId: string; amount: bigint | null }) {
  const { workspace } = useSession();
  const caps = useLoad(() => api<{ person: PersonCaps | null }>(`/api/workspaces/${workspace!.id}/expenses/${claimId}/caps`), [workspace?.id, claimId]);
  if (caps.error && !caps.data) return <LoadError what="their caps" error={caps.error} onRetry={() => void caps.reload()} />;
  const p = caps.data?.person;
  if (!p) return null; // an owner has no caps; while it loads, the claim itself is already there to read
  const over = amount === null ? [] : capsOver(p, amount);
  const row = (label: string, b: CapBalance, passed: boolean) => (
    <tr>
      <th scope="row" className="py-1.5 pr-3 text-left font-normal text-ink-soft">{label}</th>
      <td className="py-1.5 pr-3 text-right tabular-nums"><Amount units={b.cap} /></td>
      <td className="py-1.5 pr-3 text-right tabular-nums"><Amount units={b.used} /></td>
      <td className={`py-1.5 text-right font-medium tabular-nums ${passed ? "text-warn" : ""}`}>{amount === null ? "" : <Amount units={BigInt(b.used) + amount} />}</td>
    </tr>
  );
  return (
    <div className="rounded-[10px] border border-rule px-3 py-2.5 text-sm">
      <p className={over.length ? "font-medium text-warn" : "font-medium"}>
        {over.length ? `Over their ${over.join(" and ")} cap. Approving lets this one through.` : amount === null ? `Their ${p.role.name} caps` : "Within their weekly and monthly caps."}
      </p>
      <table className="mt-1 w-full">
        <thead>
          <tr className="text-xs text-ink-soft">
            <th scope="col" className="text-left font-normal"><span className="sr-only">Period</span></th>
            <th scope="col" className="pr-3 text-right font-normal">Cap</th>
            <th scope="col" className="pr-3 text-right font-normal">Used</th>
            <th scope="col" className="text-right font-normal">{amount === null ? "" : "With this"}</th>
          </tr>
        </thead>
        <tbody>
          {row("Week", p.week, over.includes("weekly"))}
          {row("Month", p.month, over.includes("monthly"))}
        </tbody>
      </table>
    </div>
  );
}

type Editing = { kind: "role"; role: CapRole | null } | { kind: "person"; person: CapMember } | { kind: "periods" };

/** Settings: the caps of each role, everybody's balance, and when a week and a month start. Only the owner changes them. */
export function SpendingCaps({ wsId, isOwner }: { wsId: string; isOwner: boolean }) {
  const base = `/api/workspaces/${wsId}`;
  const toast = useToast();
  const caps = useLoad(() => api<{ settings: CapSettings; roles: CapRole[]; people: CapMember[] }>(`${base}/spending-caps/people`), [wsId]);
  // `n` makes each opening a fresh form. It stays there after it closes, so the browser gives the focus back.
  const [sheet, setSheet] = useState<{ n: number; open: boolean; show: Editing } | null>(null);
  const edit = (show: Editing) => setSheet((s) => ({ n: (s?.n ?? 0) + 1, open: true, show }));
  const close = () => setSheet((s) => (s ? { ...s, open: false } : s));
  const [ask, confirmDialog] = useConfirm();
  const remove = useAction(async (r: CapRole) => {
    await api(`${base}/spending-roles/${r.id}`, { method: "DELETE" });
    toast({ text: `Deleted the role ${r.name}.` });
    await caps.reload();
  });
  const saved = async (text: string) => {
    toast({ text });
    close();
    await caps.reload();
  };
  const d = caps.data;
  const show = sheet?.show;
  const editBtn = (name: string, e: Editing) => (
    <td className={`${td} w-20 text-right`}>
      <Button variant="quiet" size="sm" className="max-sm:min-h-11" aria-label={`Edit ${name}`} onClick={() => edit(e)}>Edit</Button>
    </td>
  );
  return (
    <Card as="section" aria-labelledby="caps-title">
      <PanelTitle
        id="caps-title"
        title="Weekly and monthly caps"
        help="For all of a person's claims together. Over either cap, a manager has to approve the claim."
        aside={isOwner && d ? <Button variant="quiet" size="sm" className="max-sm:min-h-11" onClick={() => edit({ kind: "role", role: null })}>Add role</Button> : undefined}
      />
      {caps.error && !d ? (
        <div className="mt-3"><LoadError what="the caps" error={caps.error} onRetry={() => void caps.reload()} /></div>
      ) : !d ? (
        <div className="mt-3"><SkeletonRows rows={4} label="Loading the caps" /></div>
      ) : (
        <>
          {remove.error ? <p role="alert" className="mt-2 text-sm text-alert">{remove.error}</p> : null}
          <div className="xl:grid xl:grid-cols-[5fr_7fr] xl:items-start xl:gap-10">
          <div className={`mt-2 ${tableWrap}`}>
            <table className={tableCls} aria-label="Caps by role">
              <thead>
                <tr>
                  <th scope="col" className={th}>Role</th>
                  <th scope="col" className={`${th} text-right`}>Per week</th>
                  <th scope="col" className={`${th} text-right`}>Per month</th>
                  {isOwner ? <th scope="col" className={`${th} w-20`}><span className="sr-only">Actions</span></th> : null}
                </tr>
              </thead>
              <tbody>
                {d.roles.map((r) => (
                  <tr key={r.id}>
                    <td className={td}>
                      <span className="font-medium [overflow-wrap:anywhere]">{r.name}</span>
                      <span className="block text-xs text-ink-faint">{r.people === 1 ? "1 person" : `${r.people} people`}</span>
                    </td>
                    <td className={`${td} text-right tabular-nums`}><Amount units={r.week} /></td>
                    <td className={`${td} text-right tabular-nums`}><Amount units={r.month} /></td>
                    {isOwner ? editBtn(r.name, { kind: "role", role: r }) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {d.people.length ? (
            <div className={`mt-6 xl:mt-2 ${tableWrap}`}>
              <table className={tableCls} aria-label="What each person has left">
                <thead>
                  <tr>
                    <th scope="col" className={th}>Person</th>
                    <th scope="col" className={`${th} text-right max-sm:hidden`}>Left this week</th>
                    <th scope="col" className={`${th} text-right max-sm:hidden`}>Left this month</th>
                    {isOwner ? <th scope="col" className={`${th} w-20`}><span className="sr-only">Actions</span></th> : null}
                  </tr>
                </thead>
                <tbody>
                  {d.people.map((p) => (
                    <tr key={p.userId}>
                      <td className={td}>
                        <span className="font-medium [overflow-wrap:anywhere]">{p.name}</span>
                        <span className="block text-xs text-ink-faint">{p.role.name}{p.own.week !== null || p.own.month !== null ? ", own caps" : ""}</span>
                        {/* A phone has no room for two more columns. */}
                        <span className="mt-1 block text-ink-soft tabular-nums sm:hidden">
                          {([["week", p.week], ["month", p.month]] as const).map(([k, b]) => (
                            <span key={k} className="block"><span className={BigInt(b.left) === 0n ? "text-warn" : "text-ink"}><Amount units={b.left} /></span> of <Amount units={b.cap} /> left this {k}</span>
                          ))}
                        </span>
                      </td>
                      {[p.week, p.month].map((b, i) => (
                        <td key={i} className={`${td} text-right tabular-nums max-sm:hidden`}>
                          <span className={`font-medium ${BigInt(b.left) === 0n ? "text-warn" : ""}`}><Amount units={b.left} /></span>
                          <span className="block text-xs text-ink-faint">of <Amount units={b.cap} /></span>
                        </td>
                      ))}
                      {isOwner ? editBtn(`${p.name}'s caps`, { kind: "person", person: p }) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-sm text-ink-soft">
            <p>
              Weeks start on {WEEKDAYS[d.settings.weekStart]}, months on the {ordinal(d.settings.monthStart)}, in {d.settings.zone.replaceAll("_", " ")} time.
            </p>
            {isOwner ? <Button variant="quiet" size="sm" className="max-sm:min-h-11" onClick={() => edit({ kind: "periods" })}>Change start days</Button> : null}
          </div>
        </>
      )}

      {show?.kind === "role" ? (
        <RoleSheet
          key={sheet!.n}
          open={sheet!.open}
          base={base}
          role={show.role}
          onSaved={saved}
          onClose={close}
          onDelete={(r) => {
            close();
            ask({
              title: `Delete ${r.name}?`,
              body: r.people
                ? `${r.people === 1 ? "The person" : `The ${r.people} people`} with this role get the standard caps instead. Caps set for one person stay.`
                : "Nobody has this role.",
              yes: "Delete role",
              no: "Keep role",
              onYes: () => void remove.run(r),
            });
          }}
        />
      ) : null}
      {show?.kind === "person" && d ? <PersonSheet key={sheet!.n} open={sheet!.open} base={base} person={show.person} roles={d.roles} onSaved={saved} onClose={close} /> : null}
      {show?.kind === "periods" && d ? <PeriodsSheet key={sheet!.n} open={sheet!.open} base={base} settings={d.settings} onSaved={saved} onClose={close} /> : null}
      {confirmDialog}
    </Card>
  );
}

interface SheetProps { open: boolean; base: string; onSaved: (text: string) => Promise<void>; onClose: () => void }

function RoleSheet({ open, base, role, onSaved, onClose, onDelete }: SheetProps & { role: CapRole | null; onDelete: (r: CapRole) => void }) {
  const [name, setName] = useState(role?.name ?? "");
  const [week, setWeek] = useState(capText(role?.week ?? null));
  const [month, setMonth] = useState(capText(role?.month ?? null));
  const [tried, setTried] = useState(false);
  const read = readCaps(week, month);
  const noName = !name.trim();
  const save = useAction(async () => {
    const body = { ...(role?.standard ? {} : { name: name.trim() }), week: read.week, month: read.month };
    await api(role ? `${base}/spending-roles/${role.id}` : `${base}/spending-roles`, { method: role ? "PUT" : "POST", body });
    await onSaved(role ? `Saved the caps for ${name.trim()}.` : `Added the role ${name.trim()}.`);
  });
  return (
    <Sheet
      open={open}
      onClose={() => !save.busy && onClose()}
      title={role ? `${role.name} caps` : "Add role"}
      description={role ? "For everyone with this role, except where a person has caps of their own." : "Give it to people here, or when you invite them."}
      error={save.error}
      footer={
        <>
          {role && !role.standard ? <Button type="button" variant="danger" className="mr-auto" disabled={save.busy} onClick={() => onDelete(role)}>Delete</Button> : null}
          <Button type="button" variant="quiet" disabled={save.busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" form="cap-role-form" busy={save.busy}>{role ? "Save" : "Add role"}</Button>
        </>
      }
    >
      <form id="cap-role-form" noValidate className="space-y-5" onSubmit={(e) => { e.preventDefault(); setTried(true); if (read.ok && !noName) void save.run(); }}>
        {role?.standard ? null : (
          <Field label="Name" error={tried && noName ? "Name the role." : null}><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Sales" maxLength={40} /></Field>
        )}
        <div className="grid grid-cols-2 items-start gap-3">
          <Field label="Per week" error={tried || week ? read.errors.week : null}><AmountInput value={week} readOnly={save.busy} onChange={(e) => setWeek(e.target.value)} /></Field>
          <Field label="Per month" error={tried || month ? read.errors.month : null}><AmountInput value={month} readOnly={save.busy} onChange={(e) => setMonth(e.target.value)} /></Field>
        </div>
        <p className="text-xs text-ink-faint">With a cap of 0, a manager checks every claim.</p>
      </form>
    </Sheet>
  );
}

function PersonSheet({ open, base, person, roles, onSaved, onClose }: SheetProps & { person: CapMember; roles: CapRole[] }) {
  // "" is the standard role that goes with being an employee or a manager here.
  const standard = roles.find((r) => r.standard && r.id === person.memberRole);
  const [roleId, setRoleId] = useState(roles.some((r) => !r.standard && r.id === person.role.id) ? person.role.id : "");
  const [week, setWeek] = useState(capText(person.own.week));
  const [month, setMonth] = useState(capText(person.own.month));
  const role = (roleId ? roles.find((r) => r.id === roleId) : standard) ?? { week: person.week.cap, month: person.month.cap };
  const read = readCaps(week, month, role);
  const save = useAction(async () => {
    await api(`${base}/spending-caps/people/${person.userId}`, { method: "PUT", body: { roleId: roleId || null, week: read.week, month: read.month } });
    await onSaved(`Saved ${person.name}'s caps.`);
  });
  return (
    <Sheet
      open={open}
      onClose={() => !save.busy && onClose()}
      title={`${person.name}'s caps`}
      error={save.error}
      footer={
        <>
          <Button type="button" variant="quiet" disabled={save.busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" form="cap-person-form" busy={save.busy} disabled={!read.ok}>Save</Button>
        </>
      }
    >
      <form id="cap-person-form" noValidate className="space-y-5" onSubmit={(e) => { e.preventDefault(); if (read.ok) void save.run(); }}>
        <Field label="Spending role" hint={`${fmt(role.week)} a week, ${fmt(role.month)} a month.`}>
          <Select value={roleId} disabled={save.busy} onChange={(e) => setRoleId(e.target.value)}>
            <option value="">{standard?.name ?? "Standard"}</option>
            {roles.filter((r) => !r.standard).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </Select>
        </Field>
        <div className="grid grid-cols-2 items-start gap-3">
          <Field label="Own weekly cap" error={read.errors.week}><AmountInput value={week} placeholder={capText(role.week)} readOnly={save.busy} onChange={(e) => setWeek(e.target.value)} /></Field>
          <Field label="Own monthly cap" error={read.errors.month}><AmountInput value={month} placeholder={capText(role.month)} readOnly={save.busy} onChange={(e) => setMonth(e.target.value)} /></Field>
        </div>
        <p className="text-xs text-ink-faint">Leave a cap empty to follow the role. With 0, a manager checks every claim.</p>
      </form>
    </Sheet>
  );
}

function PeriodsSheet({ open, base, settings, onSaved, onClose }: SheetProps & { settings: CapSettings }) {
  const [weekStart, setWeekStart] = useState(settings.weekStart);
  const [monthStart, setMonthStart] = useState(settings.monthStart);
  const zone = ownZone();
  const save = useAction(async () => {
    await api(`${base}/spending-caps/periods`, { method: "PUT", body: { weekStart, monthStart, zone } });
    await onSaved("Start days saved.");
  });
  return (
    <Sheet
      open={open}
      onClose={() => !save.busy && onClose()}
      title="When caps start again"
      description="The current week and month are counted again from the new days."
      error={save.error}
      footer={
        <>
          <Button type="button" variant="quiet" disabled={save.busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" form="cap-periods-form" busy={save.busy}>Save</Button>
        </>
      }
    >
      <form id="cap-periods-form" className="space-y-5" onSubmit={(e) => { e.preventDefault(); void save.run(); }}>
        <Field label="Weeks start on">
          {/* Monday first, Sunday last. */}
          <Select value={weekStart} disabled={save.busy} onChange={(e) => setWeekStart(Number(e.target.value))}>
            {[1, 2, 3, 4, 5, 6, 0].map((n) => <option key={n} value={n}>{WEEKDAYS[n]}</option>)}
          </Select>
        </Field>
        <Field label="Months start on the" hint="Up to the 28th, which every month has.">
          <Select value={monthStart} disabled={save.busy} onChange={(e) => setMonthStart(Number(e.target.value))}>
            {Array.from({ length: 28 }, (_, i) => <option key={i} value={i + 1}>{ordinal(i + 1)}</option>)}
          </Select>
        </Field>
        <p className="text-xs text-ink-faint">Days begin at midnight in {zone.replaceAll("_", " ")}, this browser&rsquo;s time zone.</p>
      </form>
    </Sheet>
  );
}
