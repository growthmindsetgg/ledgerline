import type { ReactNode } from "react";
import { WARNINGS_BEFORE_REVIEW } from "@ledgerline/core";
import { Amount, Card, CardLink, LoadError, PageHeader, PanelTitle, colMain, colSide, pageGrid, useLoad } from "../components/ui";
import { api } from "../lib/api";
import type { AutoMonth } from "../lib/claim-form";
import { useSession } from "../lib/session";

/** Every rule a claim goes through, on one page, for everybody in the company. The rules themselves are in packages/core/src/policy.ts. */
export function ClaimRules() {
  const { workspace } = useSession();
  const auto = useLoad(() => api<AutoMonth>(`/api/workspaces/${workspace?.id}/auto-approval`), [workspace?.id]);
  if (!workspace) return null;
  const isOwner = workspace.me.role === "owner";
  const over = auto.data?.newShopOver;
  return (
    <div>
      <PageHeader title="How claims are checked" lede="Every claim goes through the same rules. If something looks wrong, a manager decides." />
      <div className={pageGrid}>
        <div className={colMain}>
          <Rules id="paid" title="Paid automatically">
            <li>It is a work expense, within the limits, and every check below passes.</li>
          </Rules>
          <Rules id="manager" title="Sent to a manager">
            <li>The totals don't add up, or the date can't be right.</li>
            <li>It looks like an earlier claim, or its invoice number was claimed before.</li>
            <li>The shop or amount doesn't match the receipt, or it is billed to someone else.</li>
            <li>It is an estimate, or a bill nobody has paid yet.</li>
            <li>The receipt tells the AI or the reviewer what to decide.</li>
            <li>AI sees something that can't be real, or a receipt marked as a sample.</li>
            <li>One bill or order is split into claims that together go over the limit, or two people claim under one order number.</li>
            <li>
              {over === undefined ? "It is a large first claim from a new shop." : BigInt(over) === 0n ? "It is from a new shop." : <>It is from a new shop and over <span className="tabular-nums"><Amount units={over} /></span> tUSDC, alone or with earlier claims.</>}{" "}
              A shop stops being new once a person approves a claim from it.
            </li>
            <li>The same person has {WARNINGS_BEFORE_REVIEW} other claims this month with something to check. Approved claims don't count.</li>
            {auto.data?.spotCheckPercent ? <li>It was picked at random. That happens to {auto.data.spotCheckPercent} in 100 claims that would be paid automatically, and says nothing about you.</li> : null}
            <li>It is over a limit or a cap, has no receipt where one is needed, or is miscellaneous.</li>
          </Rules>
          <Rules id="rejected" title="Rejected">
            <li>The same receipt file was already claimed.</li>
            <li>It is a refund, a credit note or zero.</li>
            <li>It is personal spending, or the expense policy forbids it. You can ask a manager to look.</li>
          </Rules>
          {auto.error && !auto.data ? <LoadError what="the company's amounts" error={auto.error} onRetry={() => void auto.reload()} /> : null}
        </div>
        <div className={colSide}>
          <Card as="section" aria-labelledby="ai-title">
            <PanelTitle id="ai-title" title="What AI can do" />
            <ul className="mt-2 mb-0 list-disc space-y-2 pl-5 text-sm text-ink-soft">
              <li>It reads the receipt and says what looks wrong.</li>
              <li>It never pays or approves a claim, and never calls anyone dishonest.</li>
              <li>It can miss a well-made fake. Limits and caps keep the loss small.</li>
            </ul>
          </Card>
          {isOwner ? (
            <Card as="section" aria-labelledby="stricter-title">
              <PanelTitle id="stricter-title" title="Your amounts" aside={<CardLink to="/expenses?policy=1">Edit limits</CardLink>} />
              <p className="mt-2 text-sm text-ink-soft">You choose the limits and the amount for new shops. The other checks are always on.</p>
            </Card>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function Rules({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <Card as="section" aria-labelledby={`${id}-title`}>
      <PanelTitle id={`${id}-title`} title={title} />
      <ul className="mt-2 mb-0 list-disc space-y-2 pl-5 text-sm leading-relaxed text-ink">{children}</ul>
    </Card>
  );
}
