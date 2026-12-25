# Ledgerline promo: direction

**Feel:** a well-printed banknote being read by someone calm. Precise, quiet, unhurried. The film shows one payment from two sides and lets that make the case.

## Colour

Values are from the app's dark theme, `apps/web/src/index.css`.

| Use | Value | Rule |
|---|---|---|
| Stage | `#0b0c0f` | Every background. No gradients or glows. |
| Panels we draw | `#121318`, `#16181d` | The record, the text strip in scene 6 |
| Text | `#edeef2`; second level `#a3a8b4` | |
| Lines | white at 8% and 14% | |
| Engraving | white at about 30% | |
| **Violet** `#9a8cff` | A sealed or confidential amount, and the lens that opens it | Nothing else, except the mark's own violet line. In scene 6 it goes away. |
| **Yellow** `#fdda24` | The one main action (the app's own button and the click ring on it), a small light on the engraving, the end card's underline | We add at most one yellow thing at a time |
| Green `#5bd69a` | "Paid" and "matches" | Only after it has happened on screen |
| Amber `#f5b544` | The receipt that doesn't add up | Scene 5 only |

Do not regrade the app footage.

## Type

Geist for words, Geist Mono for addresses, hashes and times. Both are in the repository (`@fontsource-variable/geist`, `@fontsource-variable/geist-mono`, under `apps/web/node_modules`).

| Style | Size / line | Weight | Tracking |
|---|---|---|---|
| Headline | 72 / 76 | 500 | -0.045em |
| Side heading | 48 / 54 | 500 | -0.035em |
| Record rows | 40 / 56, values in mono | 400 | 0 |
| Labels, testnet tag | 26 / 34 | 400 | 0 |
| Captions | 36 / 46 | 500 | -0.01em |

- Sentence case, left aligned. Only captions and the end card are centred.
- 26 px is the smallest text we set. App text the story depends on must be at least 24 px high on the final frame; crop in until it is.
- At most two text items at once, besides the caption and the testnet tag.
- Any text stays at least 1.5 s. The testnet and test asset lines stay at least 3 s.
- Figures are tabular.

**Captions:** burned in, plus an `.srt`. White on `#0b0c0f` at 80%, 12 px padding, 8 px corners, centred in y 968 to 1048. One cue at a time, no word-by-word highlighting, no coloured words. Leave them off the end card's last line if they would touch it.

## The graphic language

Three shapes, all from the landing page's engravings. Redraw them as vector; do not screen-record them.

- **The braid:** fine white lines twisted into one thread. A payment.
- **The spindle:** a violet knot on the braid. A sealed amount. Its closed text form is the app's own capsule: lock, "•••• tUSDC".
- **The lens:** a circle with a violet edge. The auditor's key.

The rosette appears on the end card only. If a graphic is not one of these, a receipt slip or the record, leave it out.

## Motion

- **Easing:** `cubic-bezier(0.2, 0.8, 0.2, 1)` for what arrives or moves; `cubic-bezier(0.4, 0, 1, 1)` for what leaves. Linear only for the scene 1 push and the rosette.
- **Durations:** text in 400 ms (fade and 12 px rise), out 200 ms. Plate moves 700 ms. Capsule closing 600 ms. Lens fill 1,400 ms. The app's digit settle is 500 ms: keep it at real speed.
- **Cursor:** a plain white arrow, 32 px, drawn from the recorded click positions. One smooth curve, a 200 ms stop before the click, then one thin ring for 300 ms.
- **Time:** app footage plays at normal speed or is cut. Where the wait after Pay is removed, show "Waiting time cut".
- **Stillness is the emphasis.** When something matters (the click on Pay, the amount opening, the match), everything else stops.

**Never:** bounce or overshoot, spin, 3D tilt, parallax, lens flare, particles, glow, film grain, glitch, whip pans, motion blur on the interface, floating phones or laptops, coins, maps, charts going up, emoji, stock footage, people, or altered figures in the app footage.

## Editing rhythm

| Part | Time | Pace |
|---|---|---|
| The record | 0:00 to 0:13 | One continuous move, no cuts |
| Paying and being paid | 0:13 to 0:29 | A change every 3 to 4 s |
| Receipts | 0:29 to 0:43 | Two matching halves, straight cuts |
| Invest | 0:43 to 0:54.5 | The quickest cuts, and the plainest: one graphic (the spindle at 0:46.4), then only text |
| The same payment | 0:54.5 to 1:08.5 | The slowest part. Let it be almost silent. |
| End card | 1:08.5 to 1:15 | Still from 1:11 |

Scene boundaries are fixed, and all fall on a half second. The film must make sense with the sound off: watch it once muted, reading only what is on screen.

## Voice

Local Kokoro voice, English. Try `bf_emma` and `af_heart` first, choose the calmer one and use it throughout.

- **Pace:** about 145 words a minute. Full stops get 350 to 450 ms, commas about 150 ms.
- **Tone:** a colleague explaining something she knows well. Level and warm. No rise at the end of sentences, no trailer voice.
- **Record each line separately**, so it can be placed exactly.

| Line | Lean on | Note |
|---|---|---|
| 1 | "public", "sealed" | A clear pause before "The amount is sealed." |
| 2 | "Ledgerline" | Say "testnet" plainly, not hurried |
| 3 | "two hundred and fifty" | Matter of fact |
| 4 | "in full" | |
| 5 | "fixed rules" | "This one passes" and "This one doesn't add up" have the same melody |
| 6 | "different", "public" | The last sentence is as loud and as slow as the others. It is not small print. |
| 7 | "sealed", "opens" | About half a second of silence after "opens" |
| 8 | "payment", "pay" | Slower. A pause between the two sentences. |

**Pronunciation**

| Word | Say |
|---|---|
| Ledgerline | LEJ-er-line, one word, stress on the first part |
| Stellar | STEL-er |
| testnet | TEST-net |
| Olivia | oh-LIV-ee-uh |
| Ana | AH-nuh |
| simulated | SIM-yoo-lay-ted |
| tUSDC | Never spoken. The voice says "test dollars". |

Clean up: high-pass at 80 Hz, light compression, no added room.

## Music and sound

Made in code. No samples of existing music.

- **Tempo:** 120 beats a minute on the grid (one beat is 15 frames), felt at half that. Every scene boundary falls on a beat.
- **Key:** D minor. It turns to D major once, when the amount opens, and stays there.
- **Texture:** a soft low sine drone on D; a plucked, slightly woody tone (sine plus a little triangle, fast decay) playing sparse broken chords; from scene 3, a quiet felt pulse on every second beat. No drum kit, risers, drops or choir.
- **Level:** music 18 to 20 dB under the voice, lifting about 4 dB in gaps longer than a second. Whole mix about -14 LUFS, true peak under -1 dB.
- **Two signature sounds:** *closing* is two soft notes falling, A to D, with a paper-like tick. *Opening* is the same two notes rising, D to A. Use them only when a sealed amount closes or opens.

Move any hit tied to a word along with its picture.

| Time | Sound |
|---|---|
| 0:00.0 | Drone already sounding, very low |
| 0:00.5 to 0:06.4 | Fine dry ticks as each row prints, barely there |
| 0:07.4 | **Closing** |
| 0:09.0 | First plucked chord, D minor |
| 0:13.0 | Felt pulse starts |
| 0:14.2, 0:17.2 | Soft clicks. The second is the payment: add a low D |
| 0:19.0 | "Paid": one clear pluck, F |
| 0:22.5 | The spindle arrives: a soft pluck, A |
| 0:29.0 | Pulse moves to every beat |
| 0:31.6 to 0:33.2 | Four light ticks as the form fills |
| 0:37.0 | Paid: the same F pluck |
| 0:40.0 | The mismatch: two quiet plucks a semitone apart, unresolved. Not an alarm. |
| 0:43.0 | Pulse stops. Drone only for half a second, then sparse plucks |
| 0:46.9 | **Opening**, dry and quiet, as the withdrawn amount becomes public |
| 0:52.8 | Soft click |
| 0:54.5 | Everything stops but the drone |
| 1:01.0 | A slow swell under the lens |
| 1:02.8 | **Opening**, full, and the chord turns to D major. The largest musical moment, still under the voice |
| 1:05.8 | "Matches": an F-sharp pluck |
| 1:08.5 | Broken D major chord |
| 1:11.0 to 1:15.0 | Last notes ring out; silence by the final frame |

Tests and previews must be silent on the user's machine: check levels with a meter, not the speakers.

## End card

Centred on the stage, over the engraved rosette (white at 18%, one small gold-lit patch, turning at 2.4 degrees a second and coming to rest by 1:11).

1. The mark, 96 px, and the name **Ledgerline**, 88 px, weight 600, tracking -0.02em, side by side. Original artwork: `apps/web/src/components/brand.tsx` (two lines on a rounded tile, the shorter one violet).
2. "Payroll and expenses with sealed amounts", 40 px.
3. "ledgerline-stellar.vercel.app", 32 px mono, thin yellow underline.
4. "Stellar testnet. Test dollars and test assets only. Not audited.", 26 px, `#a3a8b4`, on screen for at least 3 s.

All four sit above y 900, clear of the caption band. No partner logos, no Stellar logo, no "coming soon".

## Final check before delivery

- 75 s, 1920x1080, 30 fps, H.264 with AAC, plus the `.srt`.
- The hash in scenes 1 and 7 is the hero payment's, checked against its transaction page.
- Violet we add is only on sealed amounts, the lens and the mark.
- "Stellar testnet" is readable in every scene, and "Test assets. Simulated prices." through all of scene 6.
- No key, invite link, real brand or real person's name in any frame.
- Every spoken and printed claim is in SCRIPT.md's list.
