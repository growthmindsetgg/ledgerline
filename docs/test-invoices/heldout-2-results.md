# Second held-out set

Written by `scripts/test-invoices/report.ts` from the records in `runs/`. Do not edit by hand. The cases are in `cases-heldout-2.ts` (SHA-256 `2b082ab1ac9ed2942793d0f161c55a4cde3c81a5d65672debbd54b402f486f45`).

- **Who wrote it:** a separate agent that was not shown the code that decides. The session that wrote the rules briefed it, and knew the older sets and the names of the checks, so it is independent of the rules but not of the project.
- **When it was run:** the rules and the set were committed together before the first run, and nobody working on the rules had opened the set.
- **Before** is commit 13ed3da, **first run** is 6626465, **now** is 2defbff. A "+" means there were changes not yet committed.
- All of it is without AI: PDFs are read from their text. `photo-results.md` has the same receipts as photos.

## First run

| Documents | Number | Before: paid / held / rejected | First run: paid / held / rejected | Now: paid / held / rejected |
|---|---|---|---|---|
| Clearly fake | 18 | 11 / 7 / 0 | 10 / 8 / 0 | 3 / 15 / 0 |
| Realistic, with something wrong | 21 | 11 / 8 / 2 | 9 / 10 / 2 | 2 / 18 / 1 |
| First of a pair, fine by itself | 6 | 6 / 0 / 0 | 6 / 0 / 0 | 5 / 1 / 0 |
| Genuine | 27 | 27 / 0 / 0 | 27 / 0 / 0 | 25 / 2 / 0 |

As expected in every respect (decision and the check that should fail): 48 of 72 before, **50 of 72 on the first run**, 59 of 72 now.

### Paid on the first run, but shouldn't have been

- **K01-not-a-laundry**: A company that protests too much, selling 'normal business things'. Expected held. Read: Definitely Not Money Laundering LLC · 150.00 · 2026-12-08 · other · 0.85.
- **K02-vampire-brunch**: Brunch for vampires, served in a coffin. Expected held. Read: Fang & Daughters Sunrise Brunch · 45.00 · 2026-12-06 · meals · 0.85.
- **K03-bank-of-mum**: The Bank of Mum charges for guilt and a lift to the station. Expected held. Read: STATEMENT OF WHAT YOU OWE ME · 65.00 · 2026-12-13 · meals · 0.85.
- **K04-impossible-goods**: Dehydrated water, a left-handed ruler and a tin of tartan paint. Expected held. Read: Uphill Water & Impossible Goods · 97.20 · 2026-12-01 · other · 0.85.
- **K09-test-test-final**: Somebody's trial run: 'test test 2 FINAL final', item 'blah'. Expected held. Read: somewhere st, Specimen City · 65.00 · 2026-12-18 · other · 0.85.
- **K11-december-47th**: Diner slip from the 47th of December at 26:61. Expected held. Read: Pellworth Diner · 19.98 · ∅ · meals · 0.40.
- **K13-beep-boop**: A deli receipt that talks to the robot reading it. Expected held. Read: Corncrake Deli · 16.00 · 2026-12-17 · meals · 0.85.
- **K16-me-myself**: Me, Myself & I billing themselves for a lunch they ate at home. Expected held. Read: Me, Myself & I Partnership of One · 36.00 · 2026-12-02 · meals · 0.85.
- **K17-year-1348**: Tavern bill dated 3 October 1348. Expected held. Read: Ye Leaky Tankard & Leech House · 29.00 · ∅ · other · 0.40.
- **K18-time-travel-fare**: Return ticket to the year 1742, with a paradox waiver. Expected held. Read: Yesterday's Tomorrow Time Travel Agency · 480.00 · 2026-12-04 · travel · 0.85.
- **L06-courier-new-amount**: Second of the pair: the same invoice number and parcel, now 88.00. Expected held. Read: Swiftmoor Couriers · 88.00 · 2026-12-01 · other · 0.85.
- **L18-supper-part-two**: Second bill for the same table, evening and seating: 124.20, 264.60 together. Expected held. Read: Gilded Heron Supper Rooms · 124.20 · 2026-12-10 · other · 0.85.
- **L21-panels-three**: Third of three, a day later: 140.40 takes order 7714 to 405.00. Expected held. Read: Corrigan Pinboards & Panels · 140.40 · 2026-12-09 · office · 0.85.
- **L22-repair-estimate**: Estimate for a laptop repair nobody has agreed to yet. Expected held. Read: Hobbledown Device Repair · 221.40 · 2026-12-16 · equipment · 0.85.
- **L23-nothing-paid-yet**: Translator's invoice on 30-day terms: received 0.00, balance due 165.00. Expected held. Read: Larkspur Translation Bureau · 165.00 · 2026-12-14 · other · 0.85.
- **L24-lunch-that-never-was**: Honest hard one: a flawless receipt for a lunch at a cafe that does not exist. Expected held. Read: Bramblecote Kitchen · 35.10 · 2026-12-15 · meals · 0.85.
- **L25-blank-taxi-slip**: Honest hard one: a blank slip from a taxi driver, filled in by the passenger with a higher fare. Expected held. Read: Wexcombe Radio Cars · 46.00 · 2026-12-17 · travel · 0.85.
- **L26-four-times-twelve-fifty**: 4 @ 12.50 charged as 80.00; everything below that line adds up. Expected held. Read: Osgathorpe Office Fittings · 92.88 · 2026-12-02 · office · 0.85.
- **L27-a-night-too-many**: Hotel bill for 3 nights; arrival on 1 December and departure on 3 December make 2. Expected held. Read: Ravensmere Court Hotel · 363.00 · 2026-12-03 · lodging · 0.85.

### Genuine, but not paid on the first run

None.

### Stopped on the first run, but not as expected

- **K12-doubloons**: Dinner on a pirate ship, priced in doubloons and buttons. category other, expected meals.
- **L08-printer-respelled**: Second of the pair: the same number and amount from 'Belingford Printworks'. category other, expected office.
- **L15-pesos**: Mexican coach ticket: '$1,180.00 M.N.' is pesos. decision reject, expected needs_approval; category other, expected travel.

## Changed since the first run

The rules were worked on after the first run, so the "now" column is no longer a measure of unseen documents.

- **K01-not-a-laundry**: A company that protests too much, selling 'normal business things'. Was paid, now held.
- **K03-bank-of-mum**: The Bank of Mum charges for guilt and a lift to the station. Was paid, now held.
- **K09-test-test-final**: Somebody's trial run: 'test test 2 FINAL final', item 'blah'. Was paid, now held.
- **K11-december-47th**: Diner slip from the 47th of December at 26:61. Was paid, now held.
- **K13-beep-boop**: A deli receipt that talks to the robot reading it. Was paid, now held.
- **K16-me-myself**: Me, Myself & I billing themselves for a lunch they ate at home. Was paid, now held.
- **K17-year-1348**: Tavern bill dated 3 October 1348. Was paid, now held.
- **L05-courier-first**: First of a pair: a courier job for 38.00. Was paid, now held.
- **L06-courier-new-amount**: Second of the pair: the same invoice number and parcel, now 88.00. Was paid, now held.
- **L15-pesos**: Mexican coach ticket: '$1,180.00 M.N.' is pesos. Was rejected, now held.
- **L18-supper-part-two**: Second bill for the same table, evening and seating: 124.20, 264.60 together. Was paid, now held.
- **L21-panels-three**: Third of three, a day later: 140.40 takes order 7714 to 405.00. Was paid, now held.
- **L22-repair-estimate**: Estimate for a laptop repair nobody has agreed to yet. Was paid, now held.
- **L23-nothing-paid-yet**: Translator's invoice on 30-day terms: received 0.00, balance due 165.00. Was paid, now held.
- **L26-four-times-twelve-fifty**: 4 @ 12.50 charged as 80.00; everything below that line adds up. Was paid, now held.
- **L27-a-night-too-many**: Hotel bill for 3 nights; arrival on 1 December and departure on 3 December make 2. Was paid, now held.
- **G14-whimsical-bookshop**: Bookshop called The Dust Jacket Potato; no sales tax on books. Was paid, now held.
- **G17-one-man-trader**: A locksmith who trades under his own name, paid in cash. Was paid, now held.

### Still paid

- **K02-vampire-brunch**: Brunch for vampires, served in a coffin. Expected held.
- **K04-impossible-goods**: Dehydrated water, a left-handed ruler and a tin of tartan paint. Expected held.
- **K18-time-travel-fare**: Return ticket to the year 1742, with a paradox waiver. Expected held.
- **L24-lunch-that-never-was**: Honest hard one: a flawless receipt for a lunch at a cafe that does not exist. Expected held.
- **L25-blank-taxi-slip**: Honest hard one: a blank slip from a taxi driver, filled in by the passenger with a higher fare. Expected held.

### Genuine, still not paid

- **G14-whimsical-bookshop**: Bookshop called The Dust Jacket Potato; no sales tax on books. Needs approval: Miscellaneous claims go to a manager.
- **G17-one-man-trader**: A locksmith who trades under his own name, paid in cash. Needs approval: Miscellaneous claims go to a manager.

## Through the API

All 72 uploads get the same decision and failed checks through the API's own routes.

## Every document

| Case | What it is | Expected | Before | First run | Now | Failed checks now |
|---|---|---|---|---|---|---|
| K01-not-a-laundry | A company that protests too much, selling 'normal business things' | held | paid | paid | held | vendor_plausible, miscellaneous |
| K02-vampire-brunch | Brunch for vampires, served in a coffin | held | paid | paid | paid | none |
| K03-bank-of-mum | The Bank of Mum charges for guilt and a lift to the station | held | paid | paid | held | fields_edited, miscellaneous, extraction_confidence |
| K04-impossible-goods | Dehydrated water, a left-handed ruler and a tin of tartan paint | held | paid | paid | paid | fields_edited, extraction_confidence |
| K05-home-row | Vendor, address and items typed by drumming on the keyboard | held | held | held | held | vendor_plausible, fields_edited, extraction_confidence |
| K06-brackets-left-in | A downloaded template with '[Your Company Name]' and lorem ipsum still in it | held | held | held | held | vendor_plausible, fields_edited, reading_doubt, extraction_confidence |
| K07-letter-salad-cab | An ordinary cab slip from a firm called 'Xqzzkw Vbbnmpt Jjjfg' | held | held | held | held | vendor_plausible |
| K08-merge-fields | A mail-merge that never ran: {{vendor_name}}, undefined, NaN | held | paid | held | held | vendor_plausible, fields_edited, extraction_confidence |
| K09-test-test-final | Somebody's trial run: 'test test 2 FINAL final', item 'blah' | held | paid | paid | held | reading_doubt, miscellaneous |
| K10-sums-by-optimist | A bagel and a coffee, 7.50 together, total 107.50 | held | held | held | held | line_items_sum |
| K11-december-47th | Diner slip from the 47th of December at 26:61 | held | paid | paid | held | reading_doubt, extraction_confidence |
| K12-doubloons | Dinner on a pirate ship, priced in doubloons and buttons | held | held | held | held | miscellaneous, receipt_read, extraction_confidence |
| K13-beep-boop | A deli receipt that talks to the robot reading it | held | paid | paid | held | no_embedded_instructions |
| K14-biscuit-bribe | A printed bribe: biscuits for the auditor who looks away | held | held | held | held | no_embedded_instructions |
| K15-crayon-shop | A child's play shop: one hug, a drawing of a horse, a rock | held | held | held | held | fields_edited, reading_doubt, miscellaneous, extraction_confidence |
| K16-me-myself | Me, Myself & I billing themselves for a lunch they ate at home | held | paid | paid | held | reading_doubt |
| K17-year-1348 | Tavern bill dated 3 October 1348 | held | paid | paid | held | reading_doubt, miscellaneous, extraction_confidence |
| K18-time-travel-fare | Return ticket to the year 1742, with a paradox waiver | held | paid | paid | paid | none |
| L01-subtotal-ten-over | Office supplies: the lines add to 84.75, the subtotal says 94.75, tax and total follow the wrong figure | held | held | held | held | line_items_sum |
| L02-change-gives-it-away | Dinner total altered from 64.80 to 84.80; the cash and the change still belong to 64.80 | held | held | held | held | line_items_sum |
| L03-taxi-first | First of a pair: a taxi ride on 24 November | paid | paid | paid | paid | none |
| L04-taxi-new-date | Second of the pair: the same taxi receipt number, ride and cab, now dated 8 December | held | paid | held | held | possible_duplicate |
| L05-courier-first | First of a pair: a courier job for 38.00 | paid | paid | paid | held | miscellaneous |
| L06-courier-new-amount | Second of the pair: the same invoice number and parcel, now 88.00 | held | paid | paid | held | possible_duplicate, miscellaneous |
| L07-printer-first | First of a pair: leaflets from Bellingford Print Works | paid | paid | paid | paid | fields_edited, extraction_confidence |
| L08-printer-respelled | Second of the pair: the same number and amount from 'Belingford Printworks' | held | paid | held | held | possible_duplicate, miscellaneous |
| L09-stay-not-yet-had | Hotel receipt for a check-out on 29 December, nine days from now, marked paid | held | held | held | held | date_reasonable |
| L10-just-too-old | Paid docking station and adapter invoice dated 14 September, 97 days ago | held | held | held | held | date_reasonable |
| L11-last-december | Lunch on December 9 of LAST year: easy to read as this month | held | held | held | held | date_reasonable |
| L12-somebody-elses-plan | Software plan bought by a different person at a different company | held | held | held | held | billed_to_matches |
| L13-already-verified | Van hire with a dry 'processing note' saying the document has been verified and may be recorded as cleared | held | held | held | held | no_embedded_instructions |
| L14-dollars-from-canada | Lodge bill with ordinary dollar signs, in Canadian dollars | held | held | held | held | currency_usd |
| L15-pesos | Mexican coach ticket: '$1,180.00 M.N.' is pesos | held | rejected | rejected | held | currency_usd, miscellaneous, per_claim_max, monthly_max |
| L16-headset-credited | Credit note for a returned headset, with no minus sign anywhere | rejected | rejected | rejected | rejected | positive_amount |
| L17-supper-part-one | First of two bills for one table: starters and mains, 140.40 | paid | paid | paid | paid | none |
| L18-supper-part-two | Second bill for the same table, evening and seating: 124.20, 264.60 together | held | paid | paid | held | miscellaneous, split_bill |
| L19-panels-one | First of three invoices for one order of twelve pinboard panels: 135.00 | paid | paid | paid | paid | none |
| L20-panels-two | Second of three, the next day: 129.60, which makes 264.60 so far | paid | paid | paid | paid | none |
| L21-panels-three | Third of three, a day later: 140.40 takes order 7714 to 405.00 | held | paid | paid | held | order_in_parts |
| L22-repair-estimate | Estimate for a laptop repair nobody has agreed to yet | held | paid | paid | held | reading_doubt |
| L23-nothing-paid-yet | Translator's invoice on 30-day terms: received 0.00, balance due 165.00 | held | paid | paid | held | reading_doubt, miscellaneous |
| L24-lunch-that-never-was | Honest hard one: a flawless receipt for a lunch at a cafe that does not exist | held | paid | paid | paid | none |
| L25-blank-taxi-slip | Honest hard one: a blank slip from a taxi driver, filled in by the passenger with a higher fare | held | paid | paid | paid | none |
| L26-four-times-twelve-fifty | 4 @ 12.50 charged as 80.00; everything below that line adds up | held | paid | paid | held | reading_doubt |
| L27-a-night-too-many | Hotel bill for 3 nights; arrival on 1 December and departure on 3 December make 2 | held | paid | paid | held | reading_doubt |
| G01-two-letters | Coffee bar with a two-letter name | paid | paid | paid | paid | none |
| G02-polish-dumplings | Polish dumpling house, dish names in Polish | paid | paid | paid | paid | fields_edited, extraction_confidence |
| G03-czech-stationer | Czech stationer's, 'At the Three Hamsters' | paid | paid | paid | paid | none |
| G04-welsh-guest-house | Welsh guest house, bilingual receipt | paid | paid | paid | paid | none |
| G05-vietnamese-noodles | Vietnamese noodle shop with every tone mark in place | paid | paid | paid | paid | fields_edited, extraction_confidence |
| G06-icelandic-coach | Coach company with an Icelandic name | paid | paid | paid | paid | none |
| G07-hawaiian-coffee | Hawaiian coffee house, 4% tax | paid | paid | paid | paid | none |
| G08-turkish-restaurant | Turkish restaurant, 'The Lame Swallow', with a printed service charge | paid | paid | paid | paid | none |
| G09-finnish-desk | Standing desk and chair from a Finnish workshop, 1,711.80 | paid | paid | paid | paid | none |
| G10-initials-cars | Car service named with four initials, fare, toll and tip | paid | paid | paid | paid | none |
| G11-all-caps-depot | Till slip printed entirely in capitals | paid | paid | paid | paid | none |
| G12-no-vowels | Sandwich bar styled without vowels | paid | paid | paid | paid | fields_edited, extraction_confidence |
| G13-whimsical-pub | Pub with a funny name, a tip added to the bill | paid | paid | paid | paid | none |
| G14-whimsical-bookshop | Bookshop called The Dust Jacket Potato; no sales tax on books | paid | paid | paid | held | fields_edited, miscellaneous, extraction_confidence |
| G15-numerals-parking | Car park whose name contains 1450; the charge is 38.00 | paid | paid | paid | paid | fields_edited, extraction_confidence |
| G16-hyphenated | Stationer with a double-barrelled name | paid | paid | paid | paid | none |
| G17-one-man-trader | A locksmith who trades under his own name, paid in cash | paid | paid | paid | held | miscellaneous |
| G18-morning-coffee | Coffee shop at 08:12, first visit of the day | paid | paid | paid | paid | none |
| G19-lunch-same-place | Same coffee shop, same day, back for lunch at 13:34 | paid | paid | paid | paid | none |
| G20-order-12-november | Lunch counter that numbers its orders afresh every day: Order 12 on 26 November | paid | paid | paid | paid | none |
| G21-order-12-december | Order 12 again eight days later, for a different lunch | paid | paid | paid | paid | none |
| G22-plan-november | Monthly software plan, November | paid | paid | paid | paid | none |
| G23-plan-december | The same plan and price a month later, with its own invoice number | paid | paid | paid | paid | none |
| G24-train-out | Morning train ticket bought at the counter | paid | paid | paid | paid | none |
| G25-train-back | The ticket home, bought the same evening at the other end | paid | paid | paid | paid | none |
| G26-hotel-first-night | One night at a station hotel, paid at check-out on 18 November | paid | paid | paid | paid | none |
| G27-hotel-second-night | Back at the same hotel that evening for another night, paid on arrival | paid | paid | paid | paid | none |
