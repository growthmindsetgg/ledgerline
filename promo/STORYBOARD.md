# Ledgerline promo: storyboard

Read SCRIPT.md first for the words and times, and DIRECTION.md for colour, type, motion and sound. Frame numbers are at 30 fps.

## Layouts

| Name | Use | Geometry on the 1920x1080 stage |
|---|---|---|
| **Record** | Scenes 1 and 7 | One record, 960 wide, centred at x 960, top at y 250. Identical in both scenes, to the pixel. |
| **Page** | A whole app screen | App plate 1536x864 at x 192, y 80 |
| **Wide** | The Audit screen, scene 7 | App plate 1728x812 at x 96, y 104 |
| **Detail** | Part of a screen beside a text column | Text column x 96 to 608. App plate 1184x832 at x 640, y 96 |
| **Two views** | End of scene 7 | Record as a strip 1184x104 at x 368, y 96. App plate 1184x700 at x 368, y 232 |

Captions own the band from y 968 to y 1048. Nothing else goes there. The "Stellar testnet" tag sits top right: right edge at x 1824, top at y 32.

App plates have a 16 px corner radius and a 1 px line, white at 14%. No browser bar, no laptop or phone frame.

Times marked "about" are tied to a spoken word. Move them to match the recorded voice.

## Scenes

### 1. The public record (0:00.0 to 0:09.0, frames 0 to 270)

- **Screen:** none in the app. A motion graphic, layout Record. See "The public record" below for its data.
- **On screen:** at frame 0 the record's outline and its row labels (From, To, When, Amount) are already there. The film does not open on black or on a logo.
- **Action:**
  - "This payment is public" (0:00.5): the transaction hash prints along the top.
  - "who paid" (about 0:03.8): the From address. "who was paid" (about 0:04.6): the To address. "and when" (about 0:05.9): the time.
  - "sealed" (about 0:07.4): a row of dim blanks closes, left to right, into the violet capsule: lock, then "•••• tUSDC". Never show a real figure being hidden here.
- **Camera:** still for 2 s, then a slow push, scale 1.00 to 1.04, until 0:08.4.
- **Transition out:** the outline flattens to its bottom line. It follows because the next scene shows where that line came from.

### 2. The turn (0:09.0 to 0:13.0, frames 270 to 390)

- **Screen:** motion graphic, then `/payroll`, signed in as **Olivia**.
- **On screen:** the line becomes a white engraved braid with one violet spindle on it, the sealed amount. "Payroll in Ledgerline" sits above, the testnet line below.
- **Action:** the spindle travels right along the braid. At 0:11.5 the braid's far end draws the outline of the app plate, and Payroll (shot P1) fades up inside it.
- **Camera:** a pan right that follows the spindle, 480 px in all.
- **Transition out:** none. This plate is scene 3's plate.

### 3. Olivia pays (0:13.0 to 0:22.5, frames 390 to 675)

- **Screen:** `/payroll`, **Olivia (demo owner)**.
- **On screen and action:**
  - 0:13.0 to 0:14.5, layout Page, shot P1: the prepared run, total 250.00, and the yellow **Pay 1 person**. Click at 0:14.2.
  - 0:14.5 to 0:18.8, layout Detail, shot P2: the Pay sheet with "Who gets paid (1)", Ana and the total. On "approves it" (about 0:16.6) the cursor reaches **Pay 250.00 tUSDC**; click at 0:17.2.
  - 0:18.8 to 0:22.5, layout Detail, shot P3: after a time cut, the run card, still in the same place, reads **"1 person, paid [date]"**. Its steps are gone and Ana's payslip row stands below it. The card's and the payslip's **Paid** are at the far right, outside the plate. "Waiting time cut" shows at the bottom of the text column from 0:18.8 to 0:21.0.
- **Camera:** Page to Detail in one 700 ms move that ends on the sheet. Hold still while the button is pressed.
- **Transition out:** a violet spindle leaves the payslip row just after Ana's name, runs along the row's lower line and exits right. It follows because the money is going to Ana.

### 4. Ana is paid (0:22.5 to 0:29.0, frames 675 to 870)

- **Screen:** `/` (Overview), **Ana (demo employee)**, layout Detail.
- **On screen and action:**
  - The spindle enters from the left and stops at the **My balance** card. Shot E1: the balance as a readable figure.
  - "read it in full" (about 0:27.0): shot E2, **Paid to you**, top row, the same month as Olivia's run, 250.00. The row lies right under the balance card, so its month is in the picture from the start; 250.00 and **View** are at its right end.
- **Camera:** starts on My balance, then one 1 s glide to the right end of the Paid to you row, at rest just after the word "read".
- **Transition out:** straight cut on the beat at 0:29.0 to New claim. Same person, so nothing needs explaining.

### 5. Two receipts (0:29.0 to 0:43.0, frames 870 to 1290)

- **Screen:** `/expenses`, layout Detail throughout. First **Ana**, then **Olivia**.
- **On screen and action:**
  - 0:29.0 to 0:35.2, shot X1: the New claim drawer. Receipt A sits in the text column as a white engraved slip. "The receipt is read" (about 0:31.6): the form fills in with Fennimore Noodle Kitchen, 37.80, Meals. "Fixed rules decide" (about 0:33.5): the headline appears under the slip, and the drawer's line "Paid automatically, unless something looks wrong." is in view.
  - 0:35.2 to 0:38.5, shot X2: Ana's claims list, the Fennimore row reading **Paid** on "paid automatically" (about 0:37.0). The status must be real, not drawn.
  - 0:38.5 to 0:43.0, shot X3: Olivia's **Needs review** tab. Receipt B is in the text column: two items, 9.00 and 6.00, and a total of 45.00. "Doesn't add up" (about 0:40.0): the items and the printed 45.00 are underlined in amber. Until "a person decides" the plate shows the closed Dunmore Burger Bar row, which already gives the reason: "Totals don't add up: items = 15.00 but the total says 45.00". "A person decides" (about 0:41.0): the same row opened, with 45.00, "Needs review", **Approve and pay** and **Reject**. Neither is pressed.
- **Camera:** still in each shot. The two receipts sit in exactly the same place so the eye compares them.
- **Transition out:** straight cut on 0:43.0 with half a second of near-silence. The break is deliberate: "Investing is different."

### 6. Where it stops being private (0:43.0 to 0:54.5, frames 1290 to 1635)

- **Screen:** `/invest`, then `/` with the Withdraw sheet, then `/invest` again, all as **Ana**.
- **On screen and action:**
  - 0:43.0 to 0:44.8, layout Page, shot I2: the Invest screen, with the Test assets table in view. "Test assets. Simulated prices." appears with the first frame, as a lower strip on the plate at y 872 to 932, and stays until the scene ends.
  - 0:44.8 to 0:48.8, layout Detail, shot I1: the Withdraw sheet, 50 entered, with the hint "The amount you withdraw becomes public." in view. On "moves money out" (about 0:46.4) a violet spindle leaves the plate. As it crosses the edge its violet drains to white and it opens into the plain figure "50.00".
  - 0:48.8 to 0:51.2, layout Detail, shot I2, second half: "Simulated prices. Amounts here are public." readable, and the side heading "Amounts here are public".
  - 0:51.2 to 0:54.5, layout Detail, shot I3: the Buy sheet, **Test stock (made-up company)**, 20 entered, and "Simulated price. Others can see this trade." The sheet's title is now "Buy or sell". Click **Buy test stock** at 0:52.8, then, after a cut, the toast at the bottom left over the end of the Invest page.
- **Rule for this scene:** no violet in any graphic after 0:48.8, no gain, no yearly rate, no chart. If the Lend card is in view, crop it out: it stands above the Test assets table, so I2 scrolls until it is gone.
- **Camera:** still. Cuts only.
- **Transition out:** the plate fades to near-black over 400 ms, leaving one hairline: the top edge of the record.

### 7. The same payment, opened (0:54.5 to 1:08.5, frames 1635 to 2055)

- **Screen:** the scene 1 record, then `/audit` as **Avery (demo auditor)**.
- **On screen and action:**
  - 0:54.5 to 1:00.0: the scene 1 record at the same size and place, same hash, capsule closed. Heading "The public chain". It arrives complete; it does not print again.
  - 1:00.0: the round lens, 520 across with a violet edge, enters from the right and slides to the Amount row. The heading changes to "The auditor's key".
  - 1:01.0 to 1:02.4: the lens grows to fill the frame. Inside it is shot A1, the real Audit screen, layout Wide, reading "decrypting…" and "Reading the payments…" above grey placeholder rows. The Tamper check card is at the top.
  - "opens" (about 1:02.8): shot A2, closer on the hero row. It opens to **250.00** with the app's own digit settle. Hold completely still.
  - "matches" (about 1:05.8): Ana's January row stands out as a whole, with her name, the month, 250.00 and the green **Matches** (column "Your records"), because the rest of the plate dims to 46%.
  - 1:06.0 to 1:08.5, layout Two views: the plate moves down and the scene 1 record slides in above it as a strip, capsule still closed. Sealed above, 250.00 below, the same shortened hash beside each. **This frame is the film's poster.** Hold it at least 1.8 s.
- **Camera:** one move through the lens and one settle into Two views. Everything else holds.
- **Transition out:** the plate drops away. The sealed strip stays and thins to a line.

### 8. End card (1:08.5 to 1:15.0, frames 2055 to 2250)

- **Screen:** motion graphic, laid out as in DIRECTION.md, "End card".
- **Action:** the line closes into the engraved rosette. "Ledgerline" (1:08.9): mark and name. The descriptor, address and testnet line follow, all in place by 1:10.5. Everything is still from 1:11.0.
- **Transition out:** hold the finished card. No fade to black before frame 2235.

## The public record: a graphic, not an app screen

No signed-in screen shows a payment the way an outsider sees it, so scenes 1 and 7 redraw it. To keep it true:

- Fill it from the hero payment's own transaction: hash, sending address, receiving address and ledger time (UTC). Take them from its stellar.expert testnet page (the **View** link on the payslip row) or from the testnet RPC. Shorten addresses and the hash to four characters, an ellipsis, four characters.
- Show addresses, not "Olivia" or "Ana". The chain holds addresses, not names.
- Before the edit, compare every value with the transaction page and keep a screenshot of that page as evidence. Do not put the explorer's own page in the film.
- Scene 1 carries the label "Record redrawn from the real transaction."
- Do not film the landing page's "Anyone on chain / Your auditor" card (`/about`). It is an example with made-up rows, one of them a real brand name.

## Where to film

Everything should come from **one** company, because the payment in scene 3 has to be the one Avery opens in scene 7.

Checked on 25 December 2026:

- `http://localhost:5191`: Invest is **off** ("No SIP contract is set up for this deployment's tUSDC").
- `https://ledgerline-stellar.vercel.app`: Invest is **on**, with simulated prices.

**Plan A (preferred):** film everything on the hosted app, once it runs the same code as this worktree. Whether it already has commit `13ed3da` (claims within budget approved automatically) has not been checked.

**Plan B:** film scenes 3, 4, 5 and 7 locally, and only scene 6 on the hosted app in its own test company. Keep the company name and Ana's private balance out of the scene 6 shots, because they will differ.

Several screens had uncommitted edits by someone else while this was written. Do a dry run first. If a label differs from this document, the app is right; tell the editor.

## Capture settings

- Headless, muted Chrome, one instance, a temporary profile. Close only your own.
- Viewport 1440x810 at device scale 2 (2880x1620 pixels), dark theme, 100% zoom, reduced motion **off** (with it on, amounts appear without the digit settle).
- Record at 60 fps if possible, 30 at least. Two seconds of stillness before and after each action.
- Headless Chrome draws no cursor. Save each click's position and time to a JSON file beside the clip, so the editor can draw one.
- Keep keys, recovery words, invite links and the demo guide out of every frame. Close the guide panel and dismiss notices first.
- Name clips by shot (`P1.mp4`, `P2.mp4`), and save one full-size PNG of each shot's final state.

## Setup before filming

1. On `/demo`, choose **Set up a test company for me** and wait until it finishes (about two minutes). It makes Olivia, Ana and Avery, a treasury of 1,000, a first pay of 250 to Ana, and 100 set aside for expenses for 30 days. **That first pay is not the hero payment.**
2. Switch people with **Acting as** at the bottom of the sidebar.
3. As Olivia, on `/payroll`, choose **Prepare pay run**, keep the month it offers, and submit. The toast reads "Prepared [month]: 1 payslip, 250.00 tUSDC." This run, paid on camera, **is** the hero payment. Write down its month and, once paid, its hash.
4. Make the two receipts as PDFs with a real text layer (`textPdf(lines)` in `apps/api/src/pdf.ts`), in a temporary folder. The vendor names are the repository's own invented ones. The date must be recent and not in the future; change it if you film much later.

Receipt A:

```
Fennimore Noodle Kitchen
14 Larkspur Row, Specimen City
TEST RECEIPT
Receipt no: 1042
Date: 2026-12-18

Miso soup        7.50
Udon with prawn 21.00
Jasmine tea      6.50

Subtotal        35.00
Tax              2.80
Total          $37.80

Paid by card. Thank you.
```

Receipt B:

```
Dunmore Burger Bar
8 Larkspur Row, Specimen City
TEST RECEIPT
Receipt no: 2217
Date: 2026-12-18

Bean burger      9.00
Lemonade         6.00

Total          $45.00

Paid by card. Thank you.
```

Both were run through the project's reader (without AI) and default limits on 25 December 2026, outside the app:

- **A:** meals, 37.80, approved automatically, no failed checks.
- **B:** meals, 45.00, needs approval, "Totals don't add up: items = 15.00 but the total says 45.00".

Receipt A must stay under the 100 set aside.

## Shot list, in filming order

Each shot is filmed once. The order matters because balances change.

| Shot | Scene | Person | Route | Do this | Must be readable |
|---|---|---|---|---|---|
| **P1** | 2, 3 | Olivia | `/payroll` | With the run prepared, hold 4 s, then click **Pay 1 person** | "Payroll", total 250.00, the yellow button |
| **P2** | 3 | Olivia | `/payroll`, Pay sheet | Hold 3 s, then click **Pay 250.00 tUSDC** | "Who gets paid (1)", Ana, the total, "From the treasury. You approve each person's payment." |
| **P3** | 3 | Olivia | `/payroll` | Keep recording until the run card reads "1 person, paid [date]"; hold 4 s. Save the hash from **View** | "1 person, paid [date]", Ana's payslip row |
| **E1** | 4 | Ana | `/` | Wait for the new pay to show, then hold 4 s | "My balance" and its figure (500.00 if nothing else has moved) |
| **E2** | 4 | Ana | `/` | **Paid to you** is right under the balance card, so don't scroll; hold 3 s | Top row: the hero run's month, 250.00, **View** |
| **X1** | 5 | Ana | `/expenses`, New claim | Choose receipt A's PDF, wait for the form to fill, type "Team lunch", hold 3 s, **Submit claim** | Vendor, 37.80, Meals, "Paid automatically, unless something looks wrong." |
| **X2** | 5 | Ana | `/expenses` | Keep recording until the row reads **Paid**; hold 3 s | Fennimore row, 37.80, **Paid** |
| (off camera) | | Ana | `/expenses` | Claim receipt B the same way | |
| **X3** | 5 | Olivia | `/expenses`, Needs review | Open the Dunmore row with the arrow at its end; hold 5 s. Do not press **Approve and pay** or **Reject** | Vendor, "Ana (demo employee)", the failed check, **Approve and pay** |
| **A1** | 7 | Avery | `/audit` | Hold 2 s, click **Show amounts**, keep recording through "decrypting…" | "Payments", the violet "decrypting…" |
| **A2** | 7 | Avery | `/audit` | Same take: the rows open; hold 6 s | The hero row: Ana, "Payroll [month]", 250.00, green **Matches** |
| **I1** | 6 | Ana | `/`, Withdraw sheet | Type 50, hold 3 s, submit | "The amount you withdraw becomes public." |
| **I2** | 6 | Ana | `/invest` | Hold 4 s at the top, then scroll until the cards above the Test assets table are gone (one names a yearly rate); hold 4 s | "Simulated prices. Amounts here are public."; all three test asset names |
| **I3** | 6 | Ana | `/invest`, Buy sheet | Choose **Test stock (made-up company)**, type 20, hold 3 s, click **Buy test stock**. During the cut, scroll to the end of the page so the toast covers no line by half; hold 4 s on the toast | "Simulated price. Others can see this trade."; the full asset name |

Audit is filmed before Invest so the Payments table stays short. If two rows read 250.00, the hero row is the one whose month and **View** hash match P3. The audit row shows no hash itself, so the editor adds the shortened hash as a label outside the plate.

Also needed, not filmed: the transaction page screenshot (evidence only), and the mark and engraving, redrawn from `apps/web/src/components/brand.tsx` and `apps/web/src/components/landing/engraving.tsx`.

**If a shot fails:** report it. Do not draw a status, amount or screen that the app did not show. Scene 6 cannot be replaced with graphics.
