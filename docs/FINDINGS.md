# Technical findings and roadmap

Researched and measured between 17 and 21 December 2026. **Built** and **planned** are kept apart below. The trading, SIP and lending plan is a separate document, [INVESTING-PLAN.md](INVESTING-PLAN.md).

## 1. What we stand on, and who made it

| Part | Made by | Audit |
| --- | --- | --- |
| Confidential token contracts and circuits, v0.8.0 | OpenZeppelin | Its own auditors, [20 October 2026](https://github.com/OpenZeppelin/stellar-contracts/tree/main/audits) |
| Proof verifier | Nethermind | OpenZeppelin, [18 September 2026](https://github.com/NethermindEth/rs-soroban-ultrahonk#audit-status), for one stated revision |
| Proof tools (Noir, Barretenberg) | Aztec | Not checked by us |
| Browser and Node SDK | `brozorec/stellar-confidential-token-sdk` | None found |
| `AuditAnchor`, SealedPay, the app | Us | **None** |

Stellar still calls confidential tokens a [developer preview](https://stellar.org/blog/developers/developer-preview-confidential-tokens-on-stellar), not approved for mainnet.

## 2. The privacy gap to know about

Our proofs are not zero-knowledge, and the v0.8.0 audit shows why that matters. Finding **CR-03**: with the circuits as they were before the fix, someone watching only public proofs could learn parts of balances. In one test they recovered an account's viewing secret from about 700 proofs and decrypted all of its amounts. That secret alone does not let anyone move money.

- **We use the fixed circuits.** The fix ([OpenZeppelin PR 945](https://github.com/OpenZeppelin/stellar-contracts/pull/945)) is in v0.8.0. On 21 December we compared the six verification keys in our SDK with OpenZeppelin's v0.8.0 files: identical, byte for byte.
- **That closes one leak, not the whole question.** OpenZeppelin says other parts of a non-zero-knowledge proof have not been shown to be safe.
- **The full fix is closer.** Nethermind's verifier can now be [deployed for zero-knowledge proofs](https://github.com/NethermindEth/rs-soroban-ultrahonk/pull/160) (merged 18 December). Their example costs 87.8M instructions instead of 55.4M.
- **We cannot switch yet.** OpenZeppelin's token does not use it, including in v0.9.0-rc.1. Nethermind is also [moving to a newer Barretenberg](https://github.com/NethermindEth/rs-soroban-ultrahonk/pull/38), so the prover would change too.

Until then: test assets only, and never say that privacy is proven.

## 3. What we measured on testnet

| Question | Answer |
| --- | --- |
| Can a contract, instead of a server key, spend a confidential allowance? | Yes |
| Can a contract check that a hidden payment equals a hidden approved claim without a new circuit? | Yes. Both are commitments, so it checks that they differ only in blinding |
| Compute per sealed payment | About 150M of the 400M instruction limit |
| Fee per sealed payment | About 0.29 XLM. About 97% is storage rent, because the token extends its own entries by 30 days. We expect that part to recur about monthly rather than on every payment |
| Attacks refused | All of them: taking someone's claim id, paying on the approval of someone removed since (twice), early payment, self-approval, wrong amount (twice), wrong payee, bypassing the contract, paying twice, reusing a receipt |

The contract, the test script and the app changes are in the SealedPay pull request ([#1](https://github.com/growthmindsetgg/ledgerline/pull/1)).

## 4. x402: paying vendors and AI agents

x402 lets software pay for an API call over HTTP. Ordinary x402 on Stellar is already covered by others, so the useful gap is **confidential** and **batched** payment.

- The reference Stellar code accepts plain transfers and caps fees at 50,000 stroops by default. Our confidential operator payments cost at least 104,890.
- Batching many requests into one payment has [no Stellar specification yet](https://github.com/x402-foundation/x402/issues/3341). That issue notes that Stellar's built-in authorisation expires within 180 days, so vouchers need their own signature.
- An allowance is not safe for vendors, because the owner can revoke it after receiving the service. The funds have to be locked in a channel, with a waiting period before a refund.

**Design:** the company locks funds in a channel contract. An approver sets the budget. Each API call carries a signed voucher for a hidden running total. The vendor closes the channel with one hidden payment that must match the last voucher, using the same check as SealedPay.

**Not proven:** a contract that holds confidential funds itself, rather than spending an allowance. Test that first; the design depends on it.

Prior work to read: [ACAN](https://github.com/phoenix-2203/acan) (confidential vouchers), [one-way-channel](https://github.com/stellar-experimental/one-way-channel) (Stellar's locked channel, public amounts), [rail402](https://github.com/tolgayayci/rail402) (facilitator and discovery).

## 5. Roadmap

| # | Work | Why | State |
| --- | --- | --- | --- |
| 1 | Reviewed expenses through SealedPay | Once filed and signed, a hacked server cannot change a claim's amount or payee (substituting a claim or approver is left to the full-address checks; contract not audited) | Built, in [#1](https://github.com/growthmindsetgg/ledgerline/pull/1) |
| 2 | Adjustable SIP on test assets | Employees invest from their pay | Built: contract, Soroswap testnet buys, keeper and Invest screen; live on the hosted site. Spec: [SIP-SPEC.md](SIP-SPEC.md) |
| 3 | Payroll through SealedPay | A hacked server could spend the payroll allowance on any allowlisted account. Now the owner can approve each run on chain and grant no payroll allowance | Built. Optional; companies on an earlier SealedPay contract don't have it |
| 4 | CI on every pull request | Typecheck, unit tests, the site build and contract tests run on each pull request and push to `main` or `overnight` | Built: [`.github/workflows/ci.yml`](../.github/workflows/ci.yml). Testnet runs (`pnpm judge*`) stay manual |
| 5 | Event archive | Public RPC keeps about 7 days, which limited the auditor view and balances on a new device | Built: `apps/api/src/event-archive.ts` copies each company's events about every half hour |
| 6 | Encrypt salaries and claims in the browser | The server can read them today (ARCHITECTURE, D5) | Planned |
| 7 | Confidential x402 vendor channel | Section 4 | Design only |
| 8 | Zero-knowledge proofs | Section 2 | Waiting on OpenZeppelin |
| 9 | Hidden spending limits proven on chain | Policy would no longer depend on our server. Needs a new circuit | Idea; do it after 8 |

### Payroll through SealedPay: the shape of it

The owner approves a run once (`approve_payroll`): a list of payees and hidden amounts. Each payslip can then be paid once, only to that payee and only for that amount. Payees sign nothing, and no manager can approve or stop pay. The owner takes back what is unpaid with `cancel`. Payslip ids carry the owner's tag, so nobody can take one first and block a run, and follow from the person and the month, so a month is approved once. Deployed SealedPay contracts cannot be upgraded, so companies on an earlier one keep the payroll operator or pay from the treasury.
