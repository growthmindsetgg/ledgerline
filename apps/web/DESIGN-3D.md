# Ledgerline 3D finish: "Machined ledger"

## Concept
Milled graphite and brass on a night desk: one bevelled plate per screen, flat panes around it, and keys that press down. Light sits on edges, never over text. The landing's "December payments" slab catches a specular highlight that follows the pointer along its rim. Behind it sits the memorable idea: the line engraving of a banknote (see "Line engraving").

## Light model
- **Key light:** one source, top-left, in every recipe.
- **Top edge:** a lit bevel. Lighter top border, plus `inset 0 1px 0 white/x`.
- **Bottom edge:** shaded; drop shadows fall straight down.
- **Rim light:** a 1px 160deg edge gradient.
- **Specular sheen:** a radial highlight in the hero slab's border box. The fill inside rises at most 2% white, so text contrast holds.
- **Pressed:** the key sinks 1px. Its drop shadow collapses, an inner top shadow appears, and the gradient inverts (concave).

## Tokens
- paper `#0b0c0f`, sheet `#121318`, card `#16181d`
- card gradient `#1b1d24 → #14161b`, with a white 4%→0 top sheen
- input well `#0f1015`
- primary `#ffe14d → #f5cd17`; pressed `#e3c210 → #f2d02a`
- quiet `#2b2e37 → #1f2128`
- danger `#3d2124 → #2b1719`, with text `#f2726b`
- seal capsule: seal at 12% plus a black 20% bottom shade

Elevation tokens (`:root` in `index.css`):
- `--surface-shadow` for the raised plate: `inset 0 1px 0 #ffffff0d, 0 1px 2px #00000066, 0 18px 36px -18px #000000c0`
- `--lift-key` for icon tiles and the theme switch (buttons have their own `--btn-*-shadow`): `0 1px 1px #00000080, 0 6px 14px -6px #000000b3`
- `--lift-slab` for the hero: a deep drop plus a faint warm yellow bounce

## Buttons
Recipes are `.btn` plus `.btn-{primary,quiet,danger,ghost}`. sm/md sizes are unchanged.
- **Rest:** gradient fill, 1px bevel border, a skirt and a drop shadow (`--btn-*-shadow`). Ghost has none of these. The primary's rim is lit along its top edge; there is no gloss on any cap.
- **Hover:** a brighter fill; nothing rises. Only the yellow primary has the reflection that sweeps across once in 700ms.
- **Pressed (`:active`):** `translateY(1px)`, an inner `inset 0 2px 3px` shadow, an inverted gradient. 90ms in, 140ms out.
- **Focus-visible:** the existing 2px yellow outline, not a shadow.
- **Busy:** `aria-disabled` with a spinner, not `disabled`, so the keyboard focus stays on the button.
- **Disabled:** flat; gradient, shadow and transform reset. Primary becomes `veil-2` with `ink-faint` text.
- **Primary:** brass yellow with dark `#0b0c0f` text, at least 11:1 on fill stops (7.3:1 pressed), and a faint warm glow beneath.
- **Secondary** (`btnSecondary`) is quiet. **Ghost** stays transparent until hover.

## Surfaces
Raised means important, so a screen has **one** raised plate and everything else is flat.

`.pane` is flat: the card fill and a 1px rule, no shadow. It is what `Card` draws by default.

`.surface` (`<Card raised>`) is the plate:
- the card gradient
- border `#ffffff2b` on top, `#ffffff12` on the sides, `#00000066` at the bottom
- `--surface-shadow`
- a fixed light in the top-left corner (`--glint`) and along the rim (`--glint-rim`). It does not follow the pointer.
- a brass band (`--shine`) that crosses the plate once when `data-shine` flips between `a` and `b`

Tables have no card: `table.ledger` draws the lines, level with the text. Segmented controls are a recessed `.seg-track` holding one raised `.seg-key`. The active nav item is the same key. The hero headline (`.text-lit`) is lit white to steel `#b4b8c3` (9.9:1).

## Sealed amount pill
A violet glass capsule:
- a lit top line, `inset 0 1px 0 white/20%`
- a violet rim, `inset 0 0 0 1px seal/30%`
- a shaded bottom

Text stays `#9a8cff` (5.1:1). No backdrop blur: it repeats per row.

## Inputs
Recessed wells: `#0f1015` fill, inner top shadow; the `field` border is at least 3.4:1 on card, sheet and well.

## Motion
- **Hero sheen:** one `pointermove` listener on the slab writes `--sx`/`--sy` once per rAF, with no React state. Fine hover pointers only; off under reduced motion, where the light rests top-left. `@property` eases it back on leave.
Inside the app there are six movements, each saying one thing:
1. A row or section opens (`.fold`, 160ms). Closing is instant.
2. A row that is new or changed is tinted for 900ms (`.row-changed`), never on the first load.
3. The pay-run bar fills as payments go through (`.run-fill`, 200ms).
4. A balance rolls to its new value (`useRoll`, 400ms).
5. A key sinks 1px: 90ms in, 140ms out.
6. Dialogs, the drawer, menus, messages, pages and chart bars arrive as they always did.

And the light moves in these places only:
1. The yellow button's sweep, on hover.
2. The band crosses the pay-run plate once when the run completes while the page is open.
3. The band crosses the Tamper check plate once when every record checks out, never when something differs.
4. The band crosses the balance plate once when the balance goes up while the page is open.

Under reduced motion every one of these is at its end state at once, with no band and no sweep. Forced colours have no band either.

## Line engraving
The landing and the sign-in frame borrow from banknote printing: fine repeated lines that are hard to forge and pleasant to look at. The print never stops moving. `components/landing/engraving.tsx` draws it, and there are no image files, video or WebGL.
- **One clock (`engraving-motion.tsx`):** the rosette, the payroll strands and the amount bands are 2D canvases that share one animation frame. It stops when none of them is on screen or the tab is hidden. Pixel ratio is capped at 2, and displays faster than 80Hz skip frames.
- **Rosette (`EngravedGround`):** four rings of waves turn in alternating directions, the inner ones faster, and every other line in a ring turns back, so the petals open and close. With `lit`, a pool of gold light circles the print and comes to the pointer when there is one.
- **Payroll:** one turning braid unwinds into a strand per person. Every 7s a gold run travels out, and each person's sealed violet amount lights when it arrives.
- **Expenses:** receipts feed up and down under a yellow "Your limit" rule; a dashed one goes over it and waits. These are SVG with CSS keyframes.
- **Auditor view:** amounts are turning violet bands. A lens visits each row and shows its figure, marked "Example"; it follows the pointer instead when there is one.
- **Headline:** the second line settles out of violet ciphertext once per page load, in 1.1s. Screen readers get the plain sentence.
- **Colour keeps its meaning:** violet is only ever a confidential value, yellow only the main action, the limit or the light.
- **Stopping it:** `MotionToggle` pauses everything (WCAG 2.2.2) and sits in the corner of the hero and of the sign-in page. Any new page that shows the engraving needs one.
- **Reduced motion:** no ciphertext, every drawing holds one complete frame, the lens rests on a row, and the pause button is hidden. **Forced colours:** the hero print is hidden and the drawings use `CanvasText`.

## Forced colours
Buttons get a `ButtonText` border (disabled: `GrayText`); the selected segment and active nav item get a `Highlight` outline.

## Not done, on purpose
- No embossed text, neon glows, pointer tilt or parallax, and no WebGL.
- No backdrop blur on large areas. The hero's old `.glass` blur is gone; the exceptions are the light-mode slab (a single element, `--slab-blur`), the two sticky top bars (app and landing) and the backdrop behind dialogs.
- No new text tokens. Contrast was checked at the lightest and darkest stop of every gradient.
- No pseudo-elements in shared recipes, because pages already use `::before`. The exceptions are the yellow button's sweep (`.btn-primary::after`) and the status pill's dot.
- No changes to routes. The engraving pass did change the landing's layout and added one statement under the hero; the 3D pass changed neither copy nor layout.

## Light mode: "Porcelain and aluminium"
White porcelain plates and aluminium keys in daylight, under the same top-left key light. `lib/theme.ts` sets `<html data-theme="light">`, and one `:root[data-theme="light"]` block in `index.css` swaps every token and recipe variable. Recipes are written once against variables, and the dark values are the original literals.

### What the references do
- **Coinbase CDS** ([theming](https://cds.coinbase.com/getting-started/theming/)): both elevations are white in light, so shadows (not lightness) separate layers. Lines are translucent cool grey, and primary darkens on white.
- **Stellar Design System** ([theme.scss](https://github.com/stellar/stellar-design-system)): `gold-09 #fdda24` stays a fill, `gold-11 #946800` is gold on white, and violet text is `lilac-11 #5746af`.
- **Stripe** ([accessible colour](https://stripe.com/blog/accessible-color-systems)): choose by perceptual lightness. Dark yellow doesn't exist, so yellow is never text on white.
- **Linear** ([redesign](https://linear.app/now/how-we-redesigned-the-linear-ui)): less accent goes into neutrals, and light-mode text is darker.
- **Apple HIG** ([materials](https://developer.apple.com/design/human-interface-guidelines/materials)): thicker glass holds text legibility. Clear glass sits only over rich content.
- **Mercury** (mercury.com stylesheets): cool neutrals (`#fbfcfd`, `#f4f5f9`, `#ededf3`), never cream. Cards use three navy-tinted layers (`0 10px 16px #1c1c2305, 0 6px 10px #1c1c230a, 0 0 3px #1c1c2317`); the 3px blur stands in for a border. There is also a `--background-frosted` token.
- **Ramp** (ramp.com stylesheets): stacked long shadows, each between 2% and 15%, such as `0 34px 7px #00000005 … 0 2px 3px #00000026`.
- Uniswap's theme file was a 404 at the guessed path. One search found no SCF or hackathon winner with a public light theme, so SDS stands in for the ecosystem.

### Recipes
- **Desk:** paper `#eef0f3`, sheet `#f7f8fa`, cards white. A plate has a lighter top border, a darker bottom border and layered navy shadows (6–19%, never black).
- **Primary:** the same yellow cap and dark label. On white it adds a deeper gold edge, a 3px skirt and a warm glow.
- **Gold on surfaces:** `intaglio` becomes `#835e00` and `on-intaglio` becomes white, so focus rings, markers and progress steps keep 3:1 or better. The button has its own `--btn-primary-*`.
- **Quiet key:** white to `#f1f3f6` with a grey skirt. **Segments:** a grey track holding a white key. `lift-2` is white, so popovers and sheets get `--lift-pop`.
- **Slab:** frosted white glass, 80% white with a 14px blur on this one element only. A white specular follows the pointer, the rim is steel, and the tilt is unchanged.
- **Headline:** ink to graphite, 6.9:1 at its lowest stop. **Mark:** keeps its dark key.
- **Switching:** colours ease for 200ms, only while `html.theme-switching` is set, and never under reduced motion.
