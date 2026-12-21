# Security and privacy notes

Ledgerline is a hackathon build on **Stellar testnet**. Nothing here is audited. The confidential token contracts (OpenZeppelin `stellar-contracts` v0.8.0) and the client SDK (`brozorec/stellar-confidential-token-sdk` at `aad1706`) are developer previews.

## What is private, and from whom

| Data | On chain | In the Ledgerline database |
| --- | --- | --- |
| Confidential balances | Encrypted (commitments). Readable by the holder and the workspace auditor. | Not stored |
| Payroll and reimbursement amounts | Encrypted. Readable by sender, recipient, auditor. | Encrypted at rest (AES-256-GCM, server key) |
| Who paid whom, and when | **Public** | Stored |
| Wrap (deposit) and unwrap (withdraw) amounts | **Public** | Not stored |
| Salaries, policy limits | Not on chain | Encrypted at rest (server key) |

An employee who unwraps a whole salary in one go reveals it. The wallet page says that unwrapped amounts are public.

## Keys

- **Demo accounts** keep their Stellar key in the browser's `localStorage`. This is acceptable for a testnet demo where several people share one browser.
- **Wallet accounts** keep no key in the browser: only the address and wallet id are stored. The confidential keys are derived from a SEP-53 signature over a fixed message, held in memory for the tab, never stored or sent. Before registration the wallet must give the same signature twice (a wallet that signs non-deterministically would bind keys it can never rebuild); after it, the derived key must equal the one registered on chain.
- **Confidential keys** are derived in the browser from the Stellar key through a SEP-53 signature. They are never sent anywhere.
- **The auditor key** is generated in the owner's browser. It is delivered only in the invite link's fragment (`#k=…`), which browsers do not send to servers. The join page removes it from the address bar after saving it.
- **Server keys:** the agent and two operators per workspace, encrypted at rest with `LEDGERLINE_DATA_KEY` (or a generated `.secrets/data-key`).
  - The agent can add and remove allowlist members and write audit anchors. It cannot move funds.
  - The operators can spend only what the owner grants with `set_spender`, until expiry. Revoking ends that at once. The contract refuses replays (3506), revoked allowances (3504) and expired ones (3505); `pnpm judge` shows the first two on chain.
- **No secret is committed.** Shared-contract admin keys, the data key and the local database live in `.secrets/`, `.local/` and `data/`, all gitignored.
- **The live site** keeps its admin keys, data key and cron secret as sensitive Vercel environment variables (not readable back from the dashboard), with a local copy in `.hosted/` (gitignored). Its database is Turso; amounts and server keys in it are encrypted with that data key, as locally.

## Enforced limits

- **Expense policy** is deterministic code (`packages/core/src/policy.ts`, 17 tests). Claude's output only fills form fields. Receipt text is treated as untrusted data, and the system prompt tells the model to ignore instructions written on receipts. Even a manipulated extraction cannot approve anything: hard limits reject, low confidence or edited fields need a human, and auto-approval needs every check to pass.
- **Separation of duties:** nobody can approve their own claim. Managers can invite employees only. Only the owner changes policy, pays from the treasury, grants allowances or offboards.
- **On-chain caps:** operator payments cannot exceed the allowance. A compromised API can at most spend the remaining allowances, and only to accounts on the company allowlist.
- **Sealed claims (optional).** When the owner turns them on, a claim that needs a person's approval is paid by the SealedPay contract, from its own allowance. The server cannot pay it without that approval; see below.

## Sealed claims: what a hacked server can and cannot do

The employee signs a claim holding a sealed amount (`amount*G + blinding*H`) and their own address. The approver's browser reads that claim from the chain, checks that it opens to the amount and address on screen, and signs it. The contract then releases only a transfer of that amount to that address, once.

| A hacked API, holding all its keys, tries to | Result |
| --- | --- |
| Pay a claim nobody approved, or pay one twice | Refused by the contract (4006) |
| Change the amount | Refused by the contract (4007) |
| Send the approved amount to someone else | Refused by the token: the proof is bound to the payee (3506) |
| Use the contract's allowance without the contract | Refused: the token asks the contract, which never agreed |
| Show an approver a false amount or address | Their browser refuses to sign |

What it does **not** cover:

- Claims the policy auto-approves still use the expense operator. A hacked server can spend what is left of that allowance, so keep it small and give SealedPay the larger one.
- Payroll still uses the payroll operator.
- The checks run in the web app. Someone who can replace the web app's own code can change what it checks; a separate wallet still shows each transaction before it is signed.
- A fake receipt, or an approver who agrees to one.
- The server knows claim amounts and blinding factors (encrypted at rest).
- Approver rights live on chain. After a manager leaves or changes role, the owner must choose **Update approvers** on Treasury.

## Privileged roles in the shared contracts

| Contract | Role | Holder |
| --- | --- | --- |
| Verifier | manager (can change verification keys; a wrong key would accept forged proofs) | Deployer key |
| Auditor registry | manager (registers auditor public keys) | Deployer key; the API registers keys on request |
| Factory | deploys company tokens | Anyone |
| Company token | admin, config, freeze, clawback | The company owner |
| Company allowlist | admin: owner; manager: workspace agent | |
| SealedPay (one per company) | owner: chooses approvers and grants the allowance. No upgrade function | The company owner |
| AuditAnchor | writer per stream, set once at registration | The workspace agent |

On the canonical testnet deployment the deployer key has not been burned, because this is testnet. Production would move the verifier manager to a multisig or burn it.

## Known gaps

- **Proofs are not yet zero-knowledge.** OpenZeppelin's confidential token v0.8.0 verifier accepts only the non-zk UltraHonk flavour, so OpenZeppelin does not guarantee that proofs keep balances and amounts private ([package README, "Zero-knowledge setting"](https://github.com/OpenZeppelin/stellar-contracts/blob/v0.8.0/packages/confidential/README.md)). The v0.8.0 audit (finding CR-03) showed how much this can matter: before a fix, public proofs alone could reveal balances and, after about 700 proofs, an account's viewing secret. We use the fixed circuits, but the fix closes that one leak and does not make proofs zero-knowledge. Nethermind's verifier now supports zero-knowledge proofs; OpenZeppelin's token does not use it yet. Details and sources: [FINDINGS.md](FINDINGS.md#2-the-privacy-gap-to-know-about). Treat amount privacy as unproven and use test assets only.

- The SDK does not check on chain that a registered public key matches the derived keys. This is the SDK's documented gap.
- The public RPC keeps events for about 7 days. Balance state is cached per browser, and the auditor view covers the retained window.
- The server can read salaries and claim amounts (D5 in ARCHITECTURE.md). Client-side encryption with a workspace key would remove that.
- Owner-signed payments are checked on chain for success, sender and contract. The recipient and amount are encrypted, so they are verified through the auditor view, not by the server.
- Sessions are bearer tokens valid for 7 days, stored in `localStorage`.
- The live site is an open testnet demo: anyone can create a company, and its faucet mints test dollars for anyone. Rate limits, counted in the database and keyed by a keyed hash of the IP or user id: the faucet allows 30 calls an hour per IP; sign-in 60 challenges and 60 verifications per 10 minutes per IP; reading receipts and submitting claims 30 each per 10 minutes per user; workspace creation 10 an hour per user (drafts, which fund an account from Friendbot, also 30 an hour per IP). Other routes have no limit of their own; production should add one at the edge too. Claude receipt reading has a per-company daily token budget (`AI_DAILY_TOKEN_CAP`, default 200,000). Details: [AI-AGENTS.md](AI-AGENTS.md).

## Reporting

This is a hackathon project. Open an issue on the repository.
