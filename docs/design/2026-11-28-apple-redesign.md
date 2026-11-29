# Switchyard UI redesign: Apple / Liquid Glass

Goal: rebuild the whole dashboard frontend so it feels like a native macOS app. Same features and API, new visuals, UX and motion. Light and dark follow the system, with a manual override.

Sources: the `apple-design` skill (WWDC fluid interfaces, materials, typography, principles), the `liquid-glass-design` skill (glass materials, containers, morphing, interactive glass), and the taste skill's system rules (one system, one button pair, one card family, hover and press on every control, no violet, no scroll-reveal fades). The taste skill's landing-page section gate does not apply to an app.

Reference mockup: `docs/design/apple-mockup.html` (shell + Overview). Toggle `data-theme` on `<html>` to see dark.

## 1. Constraints

- Preact 10, esbuild, no runtime deps added. CSP is `style-src 'self'; script-src 'self'`, so no inline `<style>` or CDN. Setting `el.style` from JS is fine.
- Bundle stays under the 250 KB limit in `scripts/build-ui.ts`.
- `npm run typecheck`, `npm test` and `npm run build:ui` stay green.
- Every screen keeps every capability it has today.

## 2. Tokens (`ui/css/tokens.css`)

All colour lives in tokens on `:root`, redefined for dark under `@media (prefers-color-scheme: dark)` guarded by `:root:not([data-theme="light"])`, and again under `:root[data-theme="dark"]`. Values as in the mockup:

| Token | Light | Dark | Use |
|---|---|---|---|
| `--canvas` | `#eceef3` | `#0a0b0e` | window ground under the wash |
| `--wash-1/2/3` | blue / teal / amber radial glows | same, deeper | static atmosphere behind glass |
| `--glass`, `--glass-thick` | white 58% / 72% | graphite 52% / 70% | light material (controls) / heavy material (sidebar, popovers) |
| `--glass-edge`, `--glass-line` | top highlight, hairline | | `inset 0 0.5px 0 edge, 0 0 0 0.5px line` |
| `--surface` | white 82% | graphite 72% | cards |
| `--fg --fg-2 --muted --faint` | Apple label colours | | text tiers |
| `--fill --fill-2 --sep` | Apple fills, separator | | selection, hover, rules |
| `--accent` | `#007aff` | `#0a84ff` | system blue, the one accent |
| `--green --orange --red --teal` | Apple system colours | dark variants | status and charts |

Radii: window 14, card 18, control 9, pill 999. Spacing in rem on a 4px grid.

Never stack light glass on light glass. Cards and tables are `--surface` (mostly opaque) with no backdrop blur, so text never sits on raw blur. The log sheet is `--surface-solid`. Glass is reserved for chrome: sidebar, toolbar controls, popovers, segmented thumbs. Blur under large or moving surfaces is re-sampled every frame and cost Firefox two thirds of its frame rate on the Logs screen.

## 3. Typography

- `--font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif`; display variant uses "SF Pro Display". Mono: `ui-monospace, "SF Mono", "Geist Mono", Menlo`. Keep the bundled Geist Mono as the non-Apple fallback; drop Schibsted Grotesk.
- Size-specific tracking: large title 32/1.05 at -0.028em, card title 15 at -0.012em, body 13 near 0, caption 11–12 at +0.01em.
- `font-variant-numeric: tabular-nums` on every number column and stat.

## 4. Shell

- Floating sidebar: inset 10px from the window edge, heavy material, radius 14. Groups "Monitor" (Overview, Logs, Usage, Quotas) and "Manage" (Providers, Settings). SF-style 16px line icons tinted `--accent`. Counts right-aligned. One selection pill that slides between items on a spring (the glass morph from `glassEffectID`), never a per-item background swap.
- Sidebar footer: router status dot, host in mono (click copies), theme button cycling System → Light → Dark.
- Collapsible to icons only (keeps today's `direct.sidebar` key), width animated on a spring.
- Toolbar: sticky 52px strip, transparent until content scrolls under it, then a glass layer with a soft bottom mask (scroll edge effect, no 1px border). Holds screen controls (search, segmented filters, primary action).
- Large title per screen (32px) that the toolbar picks up as a 13px inline title once scrolled past, like a macOS/iOS large title.
- Keyboard: ⌘1–⌘6 switch screens; `/` focuses the screen's search.
- Below 900px the sidebar becomes a bottom tab bar (glass, floating, pill-shaped) and sheets become bottom sheets.

## 5. Motion

Build the lever: `scripts/gen-springs.ts` computes CSS `linear()` easing strings from Apple's damping ratio + response and writes `ui/css/springs.css` with custom properties:

| Token | Damping | Response | Use |
|---|---|---|---|
| `--spring-default` | 1.0 | 0.35 s | state changes, nav pill, segmented thumb |
| `--spring-snappy` | 1.0 | 0.25 s | hover lifts, small toggles |
| `--spring-sheet` | 0.8 → only after a flick | 0.3 s | sheets and inspectors |
| `--spring-move` | 1.0 | 0.4 s | reposition, sidebar width |

Each token carries its duration (`--spring-default-dur`), since `linear()` needs one.

For gestures, `ui/motion/spring.ts`: a small interruptible spring integrator (rAF, Apple params, starts from the live value and live velocity, retargets without a velocity cut), plus `project(velocity, rate)` from the skill and `rubberband()`. Used by the sheet drag-to-dismiss and anything else that follows the pointer.

Rules:
- Press feedback on pointer-down: controls scale to 0.97 at once; release springs back.
- Hover: linked cards lift 2px with a deeper shadow; rows tint `--fill-2`.
- Route change: content cross-fades and rises 6px on `--spring-default`. No scroll-reveal anywhere.
- Sheets enter from the edge they live on and leave the same way. Popovers scale from their trigger (`transform-origin` at the trigger).
- Glass surfaces materialize: blur and scale animate together with opacity on enter and exit.
- Numbers that change (stats, counts) roll with a short opacity+translate on change, never a counter tween on load.
- `prefers-reduced-motion`: cross-fades only, no transforms, no springs. `prefers-reduced-transparency`: glass goes solid, blur off. `prefers-contrast: more`: solid surfaces with visible borders.

## 6. Components (`ui/components.tsx`, `ui/css/components.css`)

One family each: Button (`primary`, `secondary` glass, `plain`, `destructive`), IconButton, SegmentedControl (sliding thumb), Card + CardHeader, Chip/Badge (status tones), StatusDot, Toggle (iOS switch), PopUpButton (native `<select>` styled as a macOS pop-up), SearchField (pill, ⌘K hint), Sheet (side inspector on desktop, bottom sheet on narrow, drag-to-dismiss, Esc closes, focus trapped and restored), Popover/Menu, Toast (bottom-center glass capsule for copy/save/error feedback), EmptyState, Skeleton (shimmer-free pulse of fills), Ring and Sparkline (SVG, token colours), ProviderLogo (keep).

Feedback kinds: status (chips), completion (toast), warning (inline banner), error (inline under the field, toast for failed actions).

## 7. Screens

- **Overview.** Header chip "All systems normal" or a warning banner listing what needs attention (benched accounts, failures, exhausted pools), placed first, not last. Four stat tiles (requests today with trend vs yesterday when the data allows, tokens in/out, estimated cost, failures last hour) with sparklines from the 24h usage series. Two columns: Recent calls (live dot, row opens the call in the Logs inspector) and Quota health as rings with a Pools / Accounts segmented control. Pool percent is the mean remaining fraction across accounts (0–100%), never a sum like "700%"; the account count sits in the subtitle.
- **Logs.** Toolbar holds the All / Running / Failed segmented control and search. Filters as a row of pop-up buttons with a Clear action when any is set. Table: status glyph, time, provider logo + name, model mono, account, numbers right-aligned and tabular. Selecting a row opens the detail in a right inspector sheet (URL keeps the selected id so it deep-links and Back closes it), arrow keys move the selection, Esc closes.
- **Usage.** Range as a segmented control in the toolbar. Hero chart card, then the usage tree as an inset grouped list with disclosure rows that expand on a spring.
- **Quotas.** Provider sections as cards; each pool as a ring + bar list; account rows with reset countdowns. Same Pools / Accounts switch as Overview.
- **Providers.** Grid of provider cards (logo, name, account count, health). Add provider opens a sheet with a step flow (pick provider → auth method → OAuth box or key form → done) with a clear back path. Account rows: toggle, rename, remove behind a confirm only for removal.
- **Settings.** macOS System Settings style: grouped inset sections with label left, control right. New Appearance section: System / Light / Dark segmented. Pricing editor keeps its table, restyled, inside its own group.

Every screen has a designed loading state (skeleton rows), empty state (icon, one line, one action) and error state (inline banner with Retry).

## 8. Accessibility

Visible focus ring (`--accent` 3px halo) on every control, 44px targets on touch widths, `aria-current` on nav, sheets are `role="dialog"` with `aria-modal`, segmented controls are radio groups, all icons labelled or hidden. Text contrast AA on both themes, glass included.
