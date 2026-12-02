---
name: Switchyard
description: A personal LLM router's console. True black, a soft light from above, lit card edges, Geist throughout, colour only for state and per-provider chart lines.
colors:
  bg: "#000000"
  card: "#0a0a0b"
  card-2: "#121214"
  raised: "#1a1a1d"
  line: "rgba(255,255,255,0.075)"
  line-2: "rgba(255,255,255,0.12)"
  fg: "#fafafa"
  fg-2: "#d4d4d8"
  muted: "#8f8f98"
  faint: "#5f5f68"
  ok: "#4ade80"
  low: "#fbbf24"
  bad: "#f87171"
typography:
  sans: "Geist (variable, bundled latin woff2), system fallback"
  mono: "Geist Mono (variable, bundled), for the base URL and ids"
  base: 14px/1.5, tabular numbers everywhere
  display: 28px page titles and 34-56px figures, weight 600, tracking -0.035em to -0.05em
rounded:
  card: 16px
  control: 10px
  pill: 999px
layout:
  sidebar: 252px with group labels and a status footer, collapsible to 72px
  breakpoints: [1180px, 860px, 640px]
---

# Switchyard design

The console is modelled on a quota-management screen the owner liked (left
sidebar, dark cards, pill selection, one large chart per quota pool) and
grounded in the "Agentic Infrastructure" entry of the owner's design library:
true black, light as the only material, a geometric sans. It replaced the
earlier black-and-white monospace "instrument readout", which was hard to
read, and then a flatter system-font pass that felt generic.

## Principles

- **Readable first.** Geist at 14px is the body face; Geist Mono appears only
  for the base URL, ids and keys. All numbers use tabular figures.
- **Light, not decoration.** A soft white radial glow falls on the top of every
  page over a faint dot field that fades out. Cards carry a 1px lit top edge
  (`inset 0 1px 0`) and a barely-there gradient fill. Big figures fade from
  white to 55% white.
- **Colour means something.** Green, amber and red mark state (ok, low, bad).
  Each provider has one colour, used for its mark and its chart line. Amber
  (`accent`) is the brand tick and the text-selection colour. Nothing else is
  coloured.
- **Depth by light, not shadows.** Surfaces step up from `bg` to `card` to
  `raised`. Borders are hairline white at 7.5% or 12%. No drop shadows on
  cards; the only glows are on live status dots and the primary button.
- **Selection is a filled pill.** Tabs and segmented controls fill the chosen
  option with `raised`. The one primary action per view is a white button with
  dark text.

## Shell

- Sidebar: the switchyard wordmark and rail-switch logo, then Dashboard and
  three labelled groups (Routing: Providers, Quota Management; Activity:
  Usage, Logs; System: Settings). The active item is a lit pill with a glowing
  2px rail on the left edge. A footer card shows "Router online" with a pulsing
  dot and today's request count, and the base URL as a copy button. The
  collapsed state is kept in `localStorage` under `direct.sidebar`.
- Every screen enters once: its blocks rise 8px and fade in, staggered 50ms.
- Below 860px the sidebar becomes a sticky top bar and the grid is
  `minmax(0, 1fr)`, so wide content never widens the page.
- The browser and mobile home-screen icon is a dark tile with a white route
  splitting into a blue active route; its master is `ui/favicon.svg`.

## Components

| Component | Shape |
| --- | --- |
| Card | lit gradient over `card`, 1px `line`, inset top highlight, 16px radius, header row with title and an arrow link |
| Button | faint white gradient, 1px `line-2`, inset top highlight, 10px radius |
| Primary button | white-to-zinc gradient, near-black text, soft white glow |
| Segmented control (`.seg`) | `card` track with 3px padding; the chosen option fills `raised` |
| Tabs (`.tabs`) | Transparent pills, 15px text, count in `faint`; the chosen tab fills `raised` |
| Chip | 24px pill. `chip-ok`, `chip-low` and `chip-bad` use the state colour on a 10% wash |
| Alert | Full-width row with a red dot, the reason, and a Dismiss button |
| Provider mark | Small SVG glyph in the provider's colour |

Provider colours: Antigravity `#5b9cff`, Claude Code `#e07b53`, NVIDIA
`#76b900`, amd `#ef4444`, OpenCode `#d4d4d8`, anything else `muted`.

## Dashboard

- Header: title, today's date and "N of M accounts ready", and a live pill
  that pulses while requests are in flight.
- Four tiles: Requests, Tokens, Success rate, Latency. Each has a 34px figure,
  a faint sub-line and a masked hourly sparkline in its lower right.
- Traffic by hour: rounded bars, successes in fading white, failures in red on
  top, dashed grid, hours still to come as baseline ticks.
- Recent requests with provider marks; an Accounts column grouped by provider
  with a quota bar per account.

## Quota pool card

Each pool gets one card:

- Top row: the pool name, an account-count pill, and a large figure for the
  pool's share left ("100% left across 7 accounts"). Every pool number
  (axis, resets, burn) is a share of the whole pool, never a sum of
  per-account percents.
- Stats row: **Pool empty**, **First empty**, **Next reset** (or "Resets …"
  when the reset adds no quota) and **Burn** (%/h).
- Chart: a stepped line for recorded remaining quota, a dashed line for the
  projection, and an area fill fading from 32% of the provider colour. A
  vertical "Now" line, `+N%` labels at resets, and an "Empty …" marker where
  the projection hits zero. Hover shows time, value, and recorded or
  projected.
- Controls above the pools: Remaining / Drain rate, burn window (1h, 3h,
  6h), future usage (Same as now, No usage, Double), an Accounts toggle, and
  a 14-day range that pages by week with a Today button.
- Provider tabs across the top, each with its mark and pool count.

## Motion

Transitions run 120ms on `cubic-bezier(0.2, 0.8, 0.2, 1)` and touch only
background, border and opacity. `prefers-reduced-motion` turns them off.
