---
name: OmniRoute Direct
description: A personal LLM router's console. Calm dark cards, a clean system sans, colour kept for state and per-provider chart lines.
colors:
  bg: "#050506"
  card: "#0e0e10"
  card-2: "#141417"
  raised: "#1b1b1f"
  hover: "#17171a"
  line: "#1d1d21"
  line-2: "#2a2a30"
  fg: "#fafafa"
  fg-2: "#d4d4d8"
  muted: "#a1a1aa"
  faint: "#71717a"
  ok: "#4ade80"
  low: "#fbbf24"
  bad: "#f87171"
  accent: "#f5a524"
typography:
  sans: "-apple-system, BlinkMacSystemFont, SF Pro Text, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
  mono: "ui-monospace, SF Mono, Menlo, monospace"
  base: 14px/1.5, tabular numbers everywhere
rounded:
  card: 14px
  control: 10px
  pill: 999px
layout:
  sidebar: 248px, collapsible to icons
  breakpoints: [1180px, 860px, 640px]
---

# OmniRoute Direct design

The console is modelled on a quota-management screen the owner liked: a left
sidebar, soft-bordered dark cards, filled pills for selection, and one large
chart per quota pool. It replaced the earlier black-and-white monospace
"instrument readout", which was hard to read.

## Principles

- **Readable first.** The system sans at 14px is the body face. Mono appears
  only for ids, keys and code. All numbers use tabular figures.
- **Colour means something.** Green, amber and red mark state (ok, low, bad).
  Each provider has one colour, used for its mark and its chart line. Amber
  (`accent`) is the brand tick and the text-selection colour. Nothing else is
  coloured.
- **Depth by steps, not shadows.** Surfaces step up from `bg` to `card` to
  `card-2` to `raised`. Borders are 1px `line` or `line-2`. No drop shadows.
- **Selection is a filled pill.** Tabs and segmented controls fill the chosen
  option with `raised`. The one primary action per view is a white button with
  dark text.

## Shell

- Sidebar groups: Dashboard · Providers · Quota Management, Usage, Logs ·
  Settings. The active item is filled `raised`. The collapsed state is kept in
  `localStorage` under `direct.sidebar`.
- Below 860px the sidebar becomes a sticky top bar and the grid is
  `minmax(0, 1fr)`, so wide content never widens the page.

## Components

| Component | Shape |
| --- | --- |
| Card | `card` fill, 1px `line`, 14px radius, header row with title and a muted link |
| Button | `card-2` fill, 1px `line-2`, 10px radius; hover steps to `raised` |
| Primary button | `fg` fill, near-black text, weight 550 |
| Segmented control (`.seg`) | `card` track with 3px padding; the chosen option fills `raised` |
| Tabs (`.tabs`) | Transparent pills, 15px text, count in `faint`; the chosen tab fills `raised` |
| Chip | 24px pill. `chip-ok`, `chip-low` and `chip-bad` use the state colour on a 10% wash |
| Alert | Full-width row with a red dot, the reason, and a Dismiss button |
| Provider mark | Small SVG glyph in the provider's colour |

Provider colours: Antigravity `#5b9cff`, Claude Code `#e07b53`, NVIDIA
`#76b900`, amd `#ef4444`, OpenCode `#d4d4d8`, anything else `muted`.

## Quota pool card

Each pool gets one card:

- Top row: the pool name, its accounts, and a large "% left" figure.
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
