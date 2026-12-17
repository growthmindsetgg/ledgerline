import type { ReactNode } from "react";

/**
 * Every hash, ID and figure the landing page shows, in one place, so each can
 * be checked against its source:
 *   README.md ("Deployed contracts", "Evidence run", "Try it live")
 *   deployments/judge-run.json (the 17 Dec 2026 run of `pnpm judge`)
 */

export const REPO = "https://github.com/growthmindsetgg/ledgerline";
export const DOCS = {
  readme: `${REPO}/blob/main/README.md`,
  demo: `${REPO}/blob/main/docs/DEMO.md`,
  architecture: `${REPO}/blob/main/docs/ARCHITECTURE.md`,
  security: `${REPO}/blob/main/docs/SECURITY.md`,
  judgeRun: `${REPO}/blob/main/deployments/judge-run.json`,
  contracts: `${REPO}/blob/main/README.md#deployed-contracts-stellar-testnet`,
};

export const explorerTx = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const explorerContract = (id: string) => `https://stellar.expert/explorer/testnet/contract/${id}`;

/** Canonical testnet deployment, from the README table (deployments/testnet.json). */
export const CONTRACTS: { name: string; id: string }[] = [
  { name: "Token factory", id: "CB5HGXJBONALA2D4JWCQDXEU6IFAWTD72MBYAXWEMH62LCPK4ZVT4FW7" },
  { name: "Verifier", id: "CB53IC7GYUU5FF6XKZS6XBMDQSFJW62EBOJBT3O2RFECNAPC7CWSXKIC" },
  { name: "Auditor registry", id: "CBPSOD5MQVR2NW77VYSVD5E2MQDZYUJCVYVCGSQJ6CF4MXMHQZYGCOHO" },
  { name: "AuditAnchor", id: "CCGFEDCZT2PXTXNG6CXV7KQOBAQ2DIFLNS5YVEIVW54NP4Z2TS3KHZYO" },
  { name: "tUSDC (SAC)", id: "CC62AOH5R2JHLSAI3D2KDZQMLPQIDAXATALWKTLSNR2DEDUDVAKQEI3C" },
];

/** The company token the evidence run created through the factory. */
export const RUN_TOKEN = "CB7TCRBTTT4M3BFH4PQB6CEKB7SS6MU37UXCF2KQQLT3SFXIHJDEYKNP";

/** Transactions from deployments/judge-run.json. */
export const TX = {
  wrap: "643173bbab194984f2ba7f2a2f7572f829d5dc439d0fcb3b5f92ba5962e9630a",
  payAna: "d9259e2ea084c442c20f292615cc788cf63e6bfc96398d5c24e219eac12685cf",
  payRavi: "48791ae3b1cad48ec9be0b173721eb803ad49df7ea49c9334ff0f00422127ef0",
  grant: "b9178be6697bf2ca4441e59b2c7aed555fa8cf6a137556f833936bfdcfc85cce",
  operatorPaysAna: "8ccfea69c415cd92718048833bfb39924c711bcbec9dfd17f2a104bec15c784a",
  operatorPaysRavi: "2f087d64486d9852ab4c20833c7931c2e521a1a1f7b28d5f394279cbbd2612c2",
  revoke: "6de16a175cc3238ca808973661b0e6bac5df1dc9f10a598a0c65f694bfc64724",
  anaUnwraps: "19a582811bfc3390e027f1643b7d9ef977e8d8948687462cd9a742a8661d6a68",
  removeRavi: "36eaaf85b2951c42922dd14a763d090ec47b0d1d22210b9636a240583ef3e1c6",
  registerStream: "1c0cad592039fc2d95e794816ce44eb0531eebf578e78f1274945d20105dba6e",
  anchor: "24a71ec265bb874cae58025c8b22fb53fad3f322102d672087ef64cdba343033",
} as const;

export const linkCls = "text-intaglio underline decoration-intaglio/40 underline-offset-[3px] hover:decoration-intaglio";

/** An external link that opens in a new tab and says so to screen readers. */
export function Ext({ href, children, className = linkCls }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={className}>
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/** A transaction hash, shortened, linked to stellar.expert testnet. */
export function TxHash({ hash, className = "" }: { hash: string; className?: string }) {
  return (
    <a
      href={explorerTx(hash)}
      target="_blank"
      rel="noreferrer"
      className={`-my-[13px] inline-block py-[13px] font-mono text-intaglio underline decoration-intaglio/40 underline-offset-[3px] hover:decoration-intaglio ${className}`}
      aria-label={`Transaction ${hash.slice(0, 8)} on stellar.expert (opens in a new tab)`}
    >
      {hash.slice(0, 8)}…
    </a>
  );
}
