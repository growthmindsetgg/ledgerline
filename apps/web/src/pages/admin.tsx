import { Fragment, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Button, Card, LoadError, Notice, PageHeader, Section, SkeletonRows, fmtDateTime, rowHover, sentence, tableCls, tableWrap, td, th, useAction, useLoad } from "../components/ui";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { resetTour } from "../components/welcome-tour";
import { LiveTest } from "../components/live-test";

type Decision = "auto_approve" | "needs_approval" | "reject";
interface CheckCase {
  id: string;
  group: "valid" | "fake" | "over-budget" | "edge";
  title: string;
  upload: "txt" | "png";
  expected: Decision;
  why: string;
  decision: Decision | null;
  refused: string | null;
  verdict: "PASS" | "GAP" | "SKIP";
  misses: string[];
  summary: string | null;
  failed: string[];
  read: { vendor: string | null; amount: string | null; date: string | null; category: string; confidence: number } | null;
  text: string | null;
}

const DECISION: Record<Decision, string> = { auto_approve: "Auto-approve", needs_approval: "Needs approval", reject: "Reject" };
const GROUP: Record<CheckCase["group"], string> = { valid: "Valid", fake: "Fake", "over-budget": "Over budget", edge: "Edge case" };
/** The suite's raw miss notes, in plain words. */
function plainMiss(m: string): string {
  let r: RegExpMatchArray | null;
  if ((r = m.match(/^decision (\w+), expected (\w+)$/))) return `Decided ${(DECISION[r[1] as Decision] ?? r[1]).toLowerCase()}; a careful team would choose ${(DECISION[r[2] as Decision] ?? r[2]).toLowerCase()}`;
  if ((r = m.match(/^no rule (\S+)$/))) return `No check covers this yet (${r[1]!.replace(/_/g, " ")})`;
  if ((r = m.match(/^rule (\S+) passed$/))) return `The ${r[1]!.replace(/_/g, " ")} check let it through`;
  if ((r = m.match(/^(amount|category|date) (.+), expected (.+)$/))) return `Read the ${r[1]} as ${r[2]}; it is ${r[3]}`;
  if (/^submit refused/.test(m)) return "The claim couldn't be submitted: the reader found no usable amount or date";
  return sentence(m);
}

const FILTERS = [
  { id: "all", label: "All" },
  { id: "gaps", label: "Gaps" },
  { id: "valid", label: "Valid" },
  { id: "fake", label: "Fake" },
  { id: "over-budget", label: "Over budget" },
  { id: "edge", label: "Edge cases" },
] as const;

/**
 * /admin: the owner's testing tools, kept out of the everyday pages.
 * Nothing here changes the company's payroll, claims or balances.
 */
export function Admin() {
  const { workspace } = useSession();
  if (!workspace) return null;
  return (
    <>
      <PageHeader
        title="Testing tools"
        lede="Nothing here changes your payroll, claims or balances."
      />
      <InvoiceChecks wsId={workspace.id} />
      <BackgroundJobs wsId={workspace.id} />
      <SelfTest />
      <Walkthroughs />
    </>
  );
}

interface Job {
  name: "payroll" | "archive" | "anchor" | "keepalive" | "sip" | "loans";
  everySecs: number;
  lastRunAt: string | null;
  lastOkAt: string | null;
  ok: boolean;
  problems: number;
  /** What the server can say about it in plain words: work it skipped, payments that failed. */
  note?: string | null;
  late: boolean;
}
const JOB: Record<Job["name"], { title: string; what: string }> = {
  payroll: { title: "Scheduled payroll", what: "Pays approved runs when they fall due" },
  archive: { title: "Payment history", what: "Saves wallet history before the network drops it" },
  anchor: { title: "Audit log", what: "Records each company's log on the blockchain" },
  keepalive: { title: "Contracts", what: "Keeps the blockchain contracts from expiring" },
  sip: { title: "Recurring buys", what: "Makes investment buys that are due" },
  loans: { title: "Unsafe loans", what: "Closes loans that no longer have enough locked" },
};
const every = (secs: number) => (secs === 60 ? "every minute" : secs === 3600 ? "every hour" : `every ${secs / 60} minutes`);

function jobState(j: Job): { text: string; cls: string } {
  if (!j.lastRunAt) return { text: "Not run yet", cls: "text-ink-soft" };
  if (j.late) return { text: "Late", cls: "text-alert" };
  if (!j.ok) return { text: "Failed", cls: "text-alert" };
  if (j.note) return { text: j.note, cls: "text-warn" };
  if (j.problems) return { text: j.problems === 1 ? "1 problem" : `${j.problems} problems`, cls: "text-warn" };
  return { text: "OK", cls: "text-ok" };
}

/** When the server last did its regular work. If one stops, nothing else on screen says so. */
function BackgroundJobs({ wsId }: { wsId: string }) {
  const { data, error, reload } = useLoad(() => api<{ jobs: Job[] }>(`/api/workspaces/${wsId}/admin/jobs`), [wsId]);
  const late = data?.jobs.filter((j) => j.late) ?? [];
  return (
    <Section title="Background jobs" help="The work the server does by itself, for every company on it.">
      {error && !data && <LoadError what="the background jobs" error={error} onRetry={() => void reload()} />}
      {!data && !error && <SkeletonRows rows={6} label="Loading background jobs" />}
      {late.length > 0 && (
        <div className="mb-3">
          <Notice tone="error">
            {late.map((j) => JOB[j.name].title).join(", ")} {late.length === 1 ? "hasn't" : "haven't"} run on time. Check the server's logs.
          </Notice>
        </div>
      )}
      {data && (
        <div className={`${tableWrap} overflow-x-auto`}>
          <table className={tableCls}>
            <thead>
              <tr>
                <th className={th}>Job</th>
                <th className={`${th} hidden sm:table-cell`}>Runs</th>
                <th className={th}>Last run</th>
                <th className={`${th} text-right`}>Result</th>
              </tr>
            </thead>
            <tbody>
              {data.jobs.map((j) => {
                const state = jobState(j);
                return (
                  <tr key={j.name}>
                    <td className={td}>
                      <span className="block text-ink">{JOB[j.name].title}</span>
                      <span className="block text-[13px] text-ink-soft">{JOB[j.name].what}</span>
                    </td>
                    <td className={`${td} hidden text-ink-soft sm:table-cell`}>{sentence(every(j.everySecs))}</td>
                    <td className={`${td} text-ink-soft tabular-nums`}>
                      {j.lastRunAt ? fmtDateTime(j.lastRunAt) : "None"}
                      {j.lastRunAt && state.text !== "OK" && j.lastOkAt && <span className="block text-[13px]">Last OK {fmtDateTime(j.lastOkAt)}</span>}
                    </td>
                    <td className={`${td} text-right font-medium ${state.cls}`}>{state.text}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

function InvoiceChecks({ wsId }: { wsId: string }) {
  const [data, setData] = useState<{ cases: CheckCase[] } | null>(null);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]["id"]>("all");
  const [open, setOpen] = useState<string | null>(null);
  const run = useAction(async () => setData(await api<{ cases: CheckCase[] }>(`/api/workspaces/${wsId}/admin/invoice-check`, { method: "POST" })));
  const cases = data?.cases ?? [];
  const pass = cases.filter((k) => k.verdict === "PASS").length;
  const shown = cases.filter((k) => (filter === "all" ? true : filter === "gaps" ? k.verdict !== "PASS" : k.group === filter));

  return (
    <Section
      title="Invoice checks"
      help="Made-up invoices go through the same checks as a real claim."
      aside={<Button variant={data ? "quiet" : "primary"} onClick={() => void run.run()} busy={run.busy}>{data ? "Run again" : "Run invoice checks"}</Button>}
    >
      {run.error && <div className="mb-3"><Notice tone="error">{run.error}</Notice></div>}
      {!data ? (
        <Card>
          <p className="max-w-2xl text-sm text-ink-soft">
            See how real, fake and over-budget receipts would be decided if any allowed amount could be approved automatically.
          </p>
        </Card>
      ) : (
        <>
          <div className="admin-score pane mb-4 flex flex-wrap items-center gap-x-8 gap-y-3 rounded-[14px] px-5 py-4">
            <p className="text-sm text-ink-soft">
              <span className="mr-1.5 text-2xl font-semibold tracking-tight text-ink tabular-nums">{pass} of {cases.length}</span>
              handled as expected
            </p>
            <p className="text-sm text-ink-soft">
              {cases.length === pass ? (
                "No gaps to fix"
              ) : (
                <>
                  <span className="font-medium text-ink tabular-nums">{cases.length - pass}</span> {cases.length - pass === 1 ? "gap" : "gaps"} to fix
                </>
              )}
            </p>
          </div>
          <div role="group" aria-label="Show cases" className="mb-3 flex flex-wrap gap-1.5">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                aria-pressed={filter === f.id}
                onClick={() => setFilter(f.id)}
                className="chip-key min-h-9 rounded-full border border-rule px-3 text-[13px] text-ink-soft aria-pressed:border-ink/20 aria-pressed:bg-ink aria-pressed:text-sheet"
              >
                {f.label}
              </button>
            ))}
          </div>
          <div className={`${tableWrap} overflow-x-auto`}>
            <table className={tableCls}>
              <thead>
                <tr>
                  <th className={th}>Case</th>
                  <th className={`${th} hidden md:table-cell`}>Kind</th>
                  <th className={`${th} hidden sm:table-cell`}>Expected</th>
                  <th className={th}>Ledgerline decided</th>
                  <th className={`${th} text-right`}>Result</th>
                </tr>
              </thead>
              <tbody>
                {shown.length === 0 && (
                  <tr>
                    <td colSpan={5} className={`${td} text-ink-soft`}>
                      {filter === "gaps" ? "No gaps: every case was handled as expected." : "No cases of this kind."}
                    </td>
                  </tr>
                )}
                {shown.map((k) => {
                  const isOpen = open === k.id;
                  return (
                    <Fragment key={k.id}>
                      <tr data-open={isOpen ? "" : undefined} className={`${rowHover} cursor-pointer`} onClick={() => setOpen(isOpen ? null : k.id)}>
                        <td className={td}>
                          <button
                            className="flex items-start gap-2 text-left"
                            aria-expanded={isOpen}
                            aria-controls={`case-${k.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpen(isOpen ? null : k.id);
                            }}
                          >
                            <ChevronRight className={`mt-0.5 size-4 shrink-0 text-ink-faint transition-transform duration-150 ${isOpen ? "rotate-90" : ""}`} aria-hidden />
                            <span className="font-medium text-ink">{k.title}</span>
                          </button>
                        </td>
                        <td className={`${td} hidden text-ink-soft md:table-cell`}>{GROUP[k.group]}</td>
                        <td className={`${td} hidden whitespace-nowrap sm:table-cell`}>{DECISION[k.expected]}</td>
                        <td className={`${td} whitespace-nowrap`}>{k.decision ? DECISION[k.decision] : <span className="text-ink-soft">Refused at submit</span>}</td>
                        <td className={`${td} text-right`}>
                          <span className={`verdict inline-flex h-6 items-center rounded-full px-2.5 text-xs font-medium whitespace-nowrap ${k.verdict === "PASS" ? "verdict-ok" : "verdict-gap"}`}>
                            {k.verdict === "PASS" ? "As expected" : "Gap"}
                          </span>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr id={`case-${k.id}`}>
                          <td colSpan={5} className="px-3 pt-1 pb-5">
                            <div className="grid gap-4 pl-6 xl:grid-cols-[minmax(0,1fr)_auto]">
                              <div className="min-w-0 space-y-3 text-sm">
                                <p className="text-ink-soft"><span className="font-medium text-ink">Why: </span>{sentence(k.why)}.</p>
                                {k.read && (
                                  <p className="text-ink-soft">
                                    <span className="font-medium text-ink">Read: </span>
                                    {k.read.vendor ?? "no vendor"}, {k.read.amount ?? "no amount"}, {k.read.date ?? "no date"}, {k.read.category}
                                  </p>
                                )}
                                {(k.summary || k.refused) && <p className="text-ink-soft"><span className="font-medium text-ink">Rules: </span>{k.summary ?? k.refused}</p>}
                                {k.misses.length > 0 && (
                                  <Notice tone="error">{k.misses.map(plainMiss).join(". ")}.</Notice>
                                )}
                                <p className="text-xs text-ink-faint">Case {k.id}</p>
                              </div>
                              {k.text && (
                                <pre className="specimen w-fit max-w-full min-w-0 overflow-x-auto rounded-xl border border-rule bg-card p-4 font-mono text-[11px] leading-[18px] text-ink-soft">
                                  {k.upload === "png" ? `(Uploaded as an image. The text of the same document:)\n\n${k.text}` : k.text}
                                </pre>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Section>
  );
}

function SelfTest() {
  return (
    <Section title="Testnet self-test">
      <LiveTest cta="Run self-test" />
    </Section>
  );
}

function Walkthroughs() {
  const { identity, workspace } = useSession();
  return (
    <Section title="Walkthroughs">
      <Card>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="quiet"
            onClick={() => {
              if (identity && workspace) resetTour(identity.publicKey, workspace.id);
              location.assign("/");
            }}
          >
            Show quick tour
          </Button>
          <Button
            variant="quiet"
            onClick={() => {
              localStorage.setItem("ledgerline.guided", "1");
              localStorage.removeItem("ledgerline.demoStep");
              location.assign("/");
            }}
          >
            Restart guided demo
          </Button>
        </div>
      </Card>
    </Section>
  );
}
