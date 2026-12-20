# Ledgerline 3D finish: "Machined ledger"

## Concept
Milled graphite and brass on a night desk: bevelled plates and keys that press down. Light sits on edges, never over text. The one memorable idea: the landing's "December payments" slab catches a specular highlight that follows the pointer along its rim. Everything else holds still.

## Light model
- **Key light:** one source, top-left, in every recipe.
- **Top edge:** a lit bevel. Lighter top border, plus `inset 0 1px 0 white/x`.
- **Bottom edge:** shaded; drop shadows fall straight down.
- **Rim light:** a 1px 160deg edge gradient.
- **Specular sheen:** a radial highlight in the hero slab's border box. The fill inside rises at most 2% white, so text contrast holds.
- **Pressed:** the key sinks 1px. Its drop shadow collapses, an inner top shadow appears, and the gradient inverts (concave).

## Tokens
- paper `#0b0c0f`, sheet `#121318`, card `#16181d`
- card gradient `#1a1c22 → #15171c`
- input well `#0f1015`
- primary `#ffe14d → #f5cd17`, with a white 30%→0 top sheen; pressed `#e3c210 → #f2d02a`
- quiet `#2b2e37 → #1f2128`
- danger `#3d2124 → #2b1719`, with text `#f2726b`
- seal capsule: seal at 12% plus a black 18% bottom shade

Elevation tokens (`:root` in `index.css`):
- `--lift-plate` for cards: `inset 0 1px 0 #ffffff08, 0 1px 2px #00000059, 0 12px 28px -14px #000000a6`
- `--lift-key` for buttons: `0 1px 1px #00000080, 0 6px 14px -6px #000000b3`
- `--lift-slab` for the hero: a deep drop plus a faint warm yellow bounce

## Buttons
Recipes are `.btn` plus `.btn-{primary,quiet,danger,ghost}`. sm/md sizes are unchanged.
- **Rest:** gradient fill, 1px bevel border, `--lift-key`.
- **Hover:** brighter fill, deeper shadow, no movement.
- **Pressed (`:active`):** `translateY(1px)`, an inner `inset 0 2px 3px` shadow, an inverted gradient. 90ms in, 140ms out.
- **Focus-visible:** the existing 2px yellow outline, not a shadow.
- **Disabled:** flat; gradient, shadow and transform reset. Primary becomes `veil-2` with `ink-faint` text.
- **Primary:** brass yellow with dark `#0b0c0f` text, at least 11:1 on fill stops (7.3:1 pressed), and a faint warm glow beneath.
- **Secondary** (`btnSecondary`) is quiet. **Ghost** stays transparent until hover.

## Surfaces
`.surface` is a plate:
- the card gradient
- border `#ffffff1f` on top, `#ffffff12` on the sides, `#00000059` at the bottom
- `--lift-plate`

Segmented controls are a recessed `.seg-track` holding one raised `.seg-key`. The active nav item is the same key. The hero headline (`.text-lit`) is lit white to steel `#b4b8c3` (9.9:1).

## Sealed amount pill
A violet glass capsule:
- a lit top line, `inset 0 1px 0 white/14%`
- a violet rim, `inset 0 0 0 1px seal/30%`
- a shaded bottom

Text stays `#9a8cff` (5.1:1). No backdrop blur: it repeats per row.

## Inputs
Recessed wells: `#0f1015` fill, inner top shadow; the `field` border is at least 3.4:1 on card, sheet and well.

## Motion
- **Hero sheen:** one `pointermove` listener on the slab writes `--sx`/`--sy` once per rAF, with no React state. Fine hover pointers only; off under reduced motion, where the light rests top-left. `@property` eases it back on leave.
- **Buttons:** press only.

## Forced colours
Buttons get a `ButtonText` border (disabled: `GrayText`); the selected segment and active nav item get a `Highlight` outline.

## Not done, on purpose
- No glossy 50% split highlights, embossed text, neon glows, tilt or parallax, and no WebGL.
- No backdrop blur on large areas. The hero's old `.glass` blur is gone.
- No new text tokens. Contrast was checked at the lightest and darkest stop of every gradient.
- No pseudo-elements in shared recipes (pages already use `::before`).
- No changes to copy, layout or routes.
