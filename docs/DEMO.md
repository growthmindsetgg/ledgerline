# Demo: one company, three people, one browser

About 10 minutes on Stellar testnet. Open the demo at https://ledgerline-stellar.vercel.app/demo, or start the app locally (`pnpm dev:api`, `pnpm dev:web`) and open http://localhost:5173/demo. Use **Acting as** at the bottom of the sidebar (on small screens, your initials at the top right) to switch between people; each person is a separate Stellar key kept in this browser. Its menu lists every company under **Business** (where the person is owner or manager) and **Employee**, so one click opens the business view or the employee view. With the guided demo on, each step says who you're acting as and offers a **Switch to …** button when the step is for someone else.

Proofs are made in the browser tab. A registration proof takes about 10 seconds and a payment about 15; the whole wallet setup takes under a minute.

**Two-minute version:** on /demo choose **Set up a test company for me**. It runs the same calls as the steps below with three demo people (Olivia the owner, Ana the employee, Avery the auditor): it creates the company, funds the treasury with 1,000 test dollars, sets up Ana, pays her 250 privately and sets aside a 100 tUSDC expense allowance for 30 days. Then **Open Test company · … as Olivia** and continue from section 4, switch to Avery and open **Audit** to see the payment decrypted, or pay the next month with one signature (section 6, step 4; set aside 300 instead of 1,500). To watch the money flow without any account, open **/proof** and choose **Run a live test on Stellar testnet**.

## 1. Owner: create the company (2 min)

1. Open **/demo** (on the landing page: **Try the demo**). Keep **Log in as Company** selected, enter "Olivia" and choose **Create demo account**. This signs you in with a fresh testnet key. (With a Stellar wallet set to Testnet, choose **Sign in** at the bottom, enter your name and **Connect** instead. Before you can pay anyone you approve up to six requests: a sign-in message, the company's deployment, the same unlock message twice, a tUSDC trustline and your registration. Joining someone else's company takes up to five.)
2. **Create company:** "Northwind Studio". Watch the steps:
   - Your account is funded.
   - The server prepares the company's agent and two operator keys.
   - **An auditor key is created in your browser and registered on chain.**
   - **Your browser deploys the company's confidential token and allowlist through the factory.**
   - If a step fails, choose **Try again from step …**: finished steps are kept, so the token is never deployed twice.
3. **Your wallet is set up in the same run** (no extra click; with a real wallet, approve the same message twice first, to unlock your private balance): your account may hold test dollars (trustline), joins the company's approved list (allowlist), then gets its private balance with a proof made in this tab.
4. The page then says **Northwind Studio is ready**. **Get test dollars** sends 5,000 tUSDC to your public balance; choose **Open Treasury** next.

## 2. Owner: fund the treasury (1 min)

On **Treasury**:

1. Choose **Add funds**. If you skipped **Get test dollars**, request 5,000 tUSDC from the faucet. This is public.
2. In the same window, move 4,500 into your private balance. The amount you move in is public; the balance shows as a sealed strip and is decrypted only in this browser.
3. Under **Automatic payments**, choose **Turn on** beside **Expenses** and set aside 400 for 30 days. The balance drops by 400, because the token holds that money as an on-chain allowance for the expense operator.

## 3. Owner: add your team (1 min)

On **Team**:

1. Choose **Add team member** and create an invite for "Ana Ruiz" (employee). Copy the link.
2. Choose **Add another** and create one for "Priya" (auditor). The auditor link carries the auditor key after `#k=`; that part of a URL is never sent to the server.
3. Open Ana's link (also listed under **Pending invites**). Olivia is already in the company, so the page asks for the invited person's name: keep or enter "Ana Ruiz", choose **Accept invite**. Ana's wallet now waits for the owner's approval, so nobody can slip another address in: open the account menu, switch to Olivia under **Business**, open **Team** and choose **Approve wallet** on Ana's row (the full address is shown to check). Leave the pay empty for now. Switch back to Ana under **Employee**: her setup starts by itself (with a connected wallet, choose **Set up wallet**). Then choose **Skip to Overview**: her balance, latest payslip, pending bill payments and history.

Someone joining on their own device chooses **Log in as Employee** on the sign-in page instead, then pastes the invite link (or its code).

## 4. Employee: claims that pay themselves, and claims that don't (2 min)

As Ana, on her **Overview** choose **New claim** (also on **Expenses**), then **Paste receipt text instead**, paste this receipt and choose **Read receipt**. Under **What was it for?** write "Coffee with a client", then **Submit claim**:

```
Blue Bottle Coffee
Date: 2026-12-15
2x Latte 11.00
Croissant 7.40
TOTAL $18.40
```

The claim is within the meals budget and nothing looks wrong, so the **expense operator pays it from its allowance**. Its status goes from `paying` to `paid`.

Then choose **New claim** again and paste a hotel folio, for "Client visit in Austin":

```
Hilton Garden Inn Austin Downtown
Arrival 2026-12-09  Departure 2026-12-11
Room 2 nights @ 179.00
Taxes and fees 42.96
Date: 2026-12-11
TOTAL DUE $400.96
```

Submit it. It goes to review, and shows under **Claims in progress** on her Overview: lodging always needs a receipt file, and pasted text isn't one. With the same receipt as a PDF it would be approved automatically: it is within the 800 limit. The expanded claim lists each check.

To see a limit, submit a claim of 5,000 in "equipment". It isn't paid by itself: it is over the 2,000 a new company lets managers approve, so only the owner can, and the review says which limit it goes over. She can take it back with **Withdraw claim**. To see a rejection (with AI on), claim 10 for beers at a pub with "Friday night out" as the reason. **Ask a manager** on that claim sends it to a person.

## 5. Owner: review, and watch the on-chain cap hold (2 min)

Switch to Olivia with **Acting as**, under **Business** (or the guide's **Switch to Olivia**), then go to **Expenses**, **Needs review**, and open the hotel claim:

1. **Review** the hotel claim, then **Approve and pay**. The expense operator has only 381.60 left, so the payment is refused before anything is sent. The claim shows **Not paid yet**, stays under **Needs review** and says why.
2. **Pay from treasury now.** Your browser makes the proof, and the server checks the transaction on chain before marking the claim paid.

## 6. Owner: payroll, two ways (3 min)

1. On **Team**, choose **Set pay** on Ana's row and add her to payroll at 1,200 per month. (The Overview's setup steps link here too.)
2. On **Payroll**, choose **Prepare pay run** for "December 2026".
3. Choose **Pay 1 person**. A review lists who gets paid, the total and your private balance; confirm with **Pay 1,200.00 tUSDC**.
4. **One signature for the whole run.** On **Treasury**, under **Automatic payments**, open **Advanced** and choose **Turn on** beside **Sealed claims and pay**. After about half a minute it lists who may approve: choose **Sign 1 change**, then **Set money aside** and enter 1,500. On **Payroll**, prepare "January 2027" and choose **Approve and pay 1 person**. The list shows each person, their full address and the amount; **Approve 1,200.00 tUSDC** signs it once, however many people are in it (up to 50 per signature), and the SealedPay contract pays exactly those people those amounts. Not audited yet.

## 7. Auditor: check the books against the chain (1 min)

Open Priya's auditor link (from **Team**, **Pending invites**); as before, the page asks for the invited person's name, so join as Priya. On **Audit**, choose **Show amounts**:

- Every confidential payment on the company token is decrypted in this browser and matched to its payroll or expense record (✓).
- The **Tamper check** card compares the log with its last stamp on Stellar and says, for example, "Entries 1 to 14 match the stamp on Stellar". Open any activity row for its details.

## 8. Employee: cash out, and offboarding (1 min)

1. As Ana, on her **Overview** (or **My wallet**), her balance is decrypted locally. Choose **Withdraw** and move 100 to her public balance; that amount becomes public.
   - Optional: **Transfer**, **Teammate (private)** sends from her private balance to another member with a set-up wallet; the chain shows who paid whom, not how much. **Any address (public)** sends public tUSDC (the 100 just withdrawn) to any testnet address with a tUSDC trustline; amount and addresses are public.
2. As Olivia, on **Team**, open **More** (the three dots) on Ana's row, choose **Offboard** and confirm. She is taken off payroll and her access is limited to cashing out, while she stays on the allowlist.
3. **Close account** (confirm again) removes her from the allowlist on chain. After that the token refuses any withdrawal or payment involving her account; `pnpm judge` shows both refusals.
