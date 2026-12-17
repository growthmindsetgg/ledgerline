# Demo: one company, three people, one browser

About 10 minutes on Stellar testnet. Open the live site, https://ledgerline-stellar.vercel.app, or start the app locally (`pnpm dev:api`, `pnpm dev:web`) and open http://localhost:5173. Use **Acting as** at the bottom of the left rail to switch between people; each person is a separate Stellar key kept in this browser.

Proofs are made in the browser tab. A registration takes about 10 seconds; a payment about 15.

## 1. Owner: create the company (2 min)

1. On the landing page choose **Try the guided demo** (or **Launch app**). Under **Use a demo account** enter "Olivia". This signs you in with a fresh testnet key. (With a Stellar wallet set to Testnet you can **Connect** instead; you will approve a sign-in message, and one more to unlock your private balance.)
2. **Create workspace:** "Northwind Studio". Watch the steps:
   - Your account is funded.
   - The server prepares the workspace agent and two operator keys.
   - **An auditor key is created in your browser and registered on chain.**
   - **Your browser deploys the company's confidential token and allowlist through the factory.**
3. **Set up wallet:** trustline, allowlist, then registration with a zero-knowledge proof made in this tab.

## 2. Owner: fund the treasury (1 min)

On **Treasury**:

1. Request 3,000 tUSDC from the faucet. This is public.
2. Wrap 2,500. The wrapped amount is public; the balance shows as a sealed strip and is decrypted only in this browser.
3. Grant the **expense operator** an allowance of 400 for 30 days. The balance drops by 400, because the allowance is escrowed by the token.

## 3. Owner: invite people (1 min)

On **People**:

1. Create an invite for "Ana Ruiz" (employee).
2. Create an invite for "Priya" (auditor). The auditor link carries the auditor key after `#k=`; that part of a URL is never sent to the server.
3. Open Ana's link. Choose **Join as someone new instead**, then accept and run **Set up wallet**.

## 4. Employee: claims that pay themselves, and claims that don't (2 min)

As Ana, on **Expenses**, paste this receipt and choose **Read receipt**, then **Submit claim**:

```
Blue Bottle Coffee
Date: 2026-12-15
2x Latte 11.00
TOTAL $18.40
```

All checks pass and the claim is under the meals auto-approve amount, so the **expense operator pays it from its allowance**. Its status goes from `paying` to `paid`.

Then paste a hotel folio:

```
Hilton Garden Inn Austin Downtown
Arrival 2026-12-09  Departure 2026-12-11
Room 2 nights @ 179.00
Date: 2026-12-11
TOTAL DUE $400.96
```

Change any field and submit. It goes to review: lodging is never auto-approved, there is no receipt file, and edited fields lower confidence. The expanded claim lists each check.

To see a hard limit, submit a claim of 5,000 in "equipment". It is rejected outright.

## 5. Owner: review, and watch the on-chain cap hold (2 min)

Switch to Olivia, then go to **Expenses**, **Waiting for your review**:

1. **Approve and pay** the hotel claim. The expense operator has only 381.60 left, so the payment is refused before anything is sent. The claim stays approved and says why.
2. **Pay from treasury now.** Your browser makes the proof, and the server checks the transaction on chain before marking the claim paid.

## 6. Owner: payroll, two ways (2 min)

1. On **People**, add Ana to payroll at 1,200 per month.
2. On **Payroll**, prepare "December 2026".
3. First choose **Pay with payroll operator** without an allowance: the run is refused and says to grant one.
4. Then choose **Pay 1 now from treasury**.
5. On **Treasury**, grant the payroll operator 1,500, prepare "January 2027", and **Pay with payroll operator**. It pays without your signature.

## 7. Auditor: check the books against the chain (1 min)

Open Priya's auditor link (from **People**) and join as someone new. On **Audit**, choose **Decrypt with auditor key**:

- Every confidential payment on the company token is decrypted in this browser and matched to its payroll or expense record (✓).
- The activity log shows its hash chain is intact and when it was last anchored on chain.

## 8. Employee: cash out, and offboarding (1 min)

1. As Ana, open **My wallet**. Her balance is decrypted locally. Unwrap 100; the unwrapped amount becomes public.
2. As Olivia, on **People**, **Offboard** Ana. She is taken off payroll and her access is limited to cashing out, while she stays on the allowlist.
3. **Close account** removes her from the allowlist on chain. After that the token refuses any withdrawal or payment involving her account; `pnpm judge` shows both refusals.
