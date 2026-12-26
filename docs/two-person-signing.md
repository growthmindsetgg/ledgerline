# Two-person signing

One stolen key should not be able to empty a company. Under **Settings, Two-person signing** the owner can choose one
or two people who sign together with them. It is off until the owner turns it on.

## How it works

The owner's Stellar account gets the chosen people as extra signers. Every key counts one, and all three thresholds of
the account become two (`packages/core/src/co-sign.ts`). Stellar itself then refuses anything with one signature. No
contract changed.

1. The owner does something as usual and signs it.
2. The page asks the server to pass the signed request on, and waits for up to 30 minutes.
3. The second person opens **Second signature**. Their own browser reads the request and says in words what it does.
   The server's description is not used.
4. They sign or decline. The owner's page then sends the transaction with both signatures.

Settings that need the owner's signature (limits, caps, roles, pay) need both signatures too. The server checks the
second one before it changes anything.

## What it does not do

- Somebody with the owner's key can still sign in and **read** what the owner reads.
- It does not bring back a lost key. If the only second person loses theirs, the money is stuck for good. A backup
  person avoids that.
- It covers the owner's account. Automatic payments go on from the allowance the owner set aside, without a new
  signature each time.
- The second person sees who a private payment goes to but not how much: the amount is encrypted.
- An account that already needs two signatures can't create another company.
- Each signer holds 0.5 XLM of the owner's balance in reserve.

## What was tried

On 26 December 2026, on Stellar testnet, through the app in a browser with throwaway accounts:

| Tried | Result |
| --- | --- |
| Turn it on | On after one signature by the owner |
| Pay out, turn it off or merge the account with the owner's key alone | Refused by Stellar, `tx_bad_auth` |
| The same three with the second person's key alone | Refused by Stellar, `tx_bad_auth` |
| Withdraw 5.00 tUSDC | Paid after the second signature |
| Change a spending limit, declined | Nothing changed |
| Change a spending limit, signed | Saved |
| Prepare and pay a pay run | Paid after the second signature |
| Set 300.00 tUSDC aside for automatic payroll | Set aside after the second signature |
| Turn it off | Off after both signatures |

Most of these used the app's own test accounts. Turning it on and setting money aside used two wallet accounts, with a script answering in place of the Freighter extension. It has not been tried with two real extensions or hardware wallets.
The tests are in `packages/core/src/co-sign.test.ts`, `apps/api/src/co-sign.test.ts` and `apps/web/test/co-sign.test.ts`.
