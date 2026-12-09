# Craft Bar — EazePay UI Redesign

_The definition of "world-class" for the EazePay platform. Same house style, executed at
Ramp/Linear craft level. Reference screen: Control Panel (list) + partner detail.
Written 2026-06-10. Roll out only after Brodie signs off on the reference screen._

---

## The thesis

The house style is right and stays locked (paper/navy/light-blue, Inter, hairline rings,
mission-control density). "Dated" is not a palette problem — it's a **craft** problem.
World-class = the same five colors and tokens, executed with the discipline below.

What separates "2019 admin panel" from "2025 Ramp" using the *identical* palette:

| Dimension | Dated | World-class (the bar) |
|---|---|---|
| **Spacing** | Arbitrary, cramped or loose | One 8pt rhythm, generous + consistent; whitespace is structural |
| **Hierarchy** | Everything similar weight | 3 clear levels — eyebrow / value / context — nothing competes |
| **Density** | Either sparse or noisy | Dense but calm; every row scannable in <1s |
| **Alignment** | Slightly off | Optical-perfect; numbers right-aligned + tabular |
| **Restraint** | Many borders, fills, shadows | Hairlines only; color earns its place; mostly ink-on-paper |
| **Motion** | None, or janky | Subtle, fast (120–160ms), purposeful — never decorative |
| **States** | Happy path only | Empty / loading / error / hover / focus all designed |

---

## The 9 craft moves (Control Panel → world-class)

1. **One spacing rhythm.** Everything on an 8pt grid. Card padding `p-5`, section header
   `px-5 py-3.5`, table cells `px-5 py-3`. No one-off margins. Whitespace does the work
   that borders currently do.

2. **Three-level hierarchy, ruthlessly.** Each row/card has exactly: an **eyebrow**
   (10–11px uppercase tracked muted), a **value** (the one thing that matters, navy, larger),
   and **context** (muted supporting line). Kill anything that's a fourth thing.

3. **Tables that breathe.** 11px uppercase tracked muted headers, `line2` row borders,
   last row borderless, hover = `paper` tint. Money + counts right-aligned, `.numeric`
   (tabular). The partner name column is the anchor — give it weight; everything else recedes.

4. **Hairline elevation only.** No drop shadows. Cards = the house ring
   (`0 1px 0 rgba(15,23,42,.04), 0 0 0 1px rgba(15,23,42,.05)`). Depth comes from the
   ring + paper/surface contrast, never from blur.

5. **Color earns its place.** Mostly navy-on-paper. Light blue ONLY for links, the health
   ring arc, bar fills, the active filter. A screen that's 90% ink/paper with 10% considered
   blue reads expensive. A screen with color everywhere reads cheap.

6. **The numbers are the hero.** This is a money product. Funded volume, counts, health
   score — these get the largest, most confident treatment, tabular-aligned so columns of
   numbers line up to the pixel. Everything else is scaffolding around the numbers.

7. **Filters as a quiet command bar.** Search + segment filters in one calm row at the top:
   ghost inputs, `accentSoft` active-segment background, no heavy chrome. It should feel like
   Linear's filter bar — present when you need it, invisible when you don't.

8. **Designed states, not afterthoughts.** Empty ("No partners match — clear filters"),
   loading (skeleton rows that match the real row height, no spinner), hover (whole row
   lifts to `paper`), focus (2px accent ring, keyboard-navigable). A world-class table is
   judged by its empty state as much as its full one.

9. **Motion that confirms, never decorates.** Row hover 120ms. Filter apply: rows
   cross-fade, don't jump. Health ring: arc draws once on mount (150ms), never loops.
   Page transitions: 160ms fade. Nothing bounces, nothing pulses, nothing distracts.

---

## Partner detail (the second half of the reference)

10. **Header that anchors.** Initials avatar → legal name (the hero) → status pill →
    brand pill → health chip, in one optically-aligned row. Below it, a quiet provenance
    line (when approved, by whom). This header pattern becomes the template for every
    detail page on the platform.

11. **Tabs as wayfinding, content as focus.** Tab strip is quiet (muted, active = navy
    underline). The active tab's content gets the full stage — one clear job per tab,
    generous spacing, the key numbers up top.

---

## Non-negotiables (the revert guards)

- **No new colors.** If a fix seems to need green/red/purple, it's the wrong fix.
- **No dark mode.** `color-scheme: light`, always.
- **No new component invented** where a house component exists (StatusPill, Money, the ring).
- **Density stays.** World-class here is mission-control, not airy marketing-site.
- **Every change inherits to the rollout.** If a pattern wouldn't work on 40 other pages,
  it doesn't belong on the reference screen.

---

## Definition of done (reference screen)

Brodie looks at the redesigned Control Panel + partner detail and says: *"That's the bar —
roll it out."* Then, and only then, the locked pattern propagates to the rest of the platform,
one cluster at a time, each verified against this doc.
