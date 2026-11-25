---
name: OmniRoute Direct
description: A personal LLM router's operator console, drawn as a black-and-white instrument readout.
colors:
  void: "#000000"
  lumin: "#ffffff"
  dim-text: "rgba(255,255,255,0.64)"
  faint-text: "rgba(255,255,255,0.40)"
  rule: "rgba(255,255,255,0.24)"
  rule-strong: "rgba(255,255,255,0.55)"
  wash: "rgba(255,255,255,0.06)"
typography:
  display:
    fontFamily: "Departure Mono, ui-monospace, SF Mono, Menlo, monospace"
    fontSize: 30px
    fontWeight: 400
    lineHeight: 1
    letterSpacing: 0.02em
  reading:
    fontFamily: "Departure Mono, ui-monospace, SF Mono, Menlo, monospace"
    fontSize: 34px
    fontWeight: 400
    lineHeight: 1
  title:
    fontFamily: "Departure Mono, ui-monospace, SF Mono, Menlo, monospace"
    fontSize: 15px
    fontWeight: 400
    letterSpacing: 0.02em
  body:
    fontFamily: "ui-monospace, SF Mono, Cascadia Mono, Menlo, monospace"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.5
    fontFeature: "tnum"
  label:
    fontFamily: "ui-monospace, SF Mono, Cascadia Mono, Menlo, monospace"
    fontSize: 10px
    fontWeight: 400
    letterSpacing: 0.14em
rounded:
  none: 0px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 14px
  xl: 20px
components:
  button:
    backgroundColor: "{colors.void}"
    textColor: "{colors.lumin}"
    rounded: "{rounded.none}"
    padding: 7px 12px
  button-hover:
    backgroundColor: "{colors.lumin}"
    textColor: "{colors.void}"
  button-primary:
    backgroundColor: "{colors.lumin}"
    textColor: "{colors.void}"
    rounded: "{rounded.none}"
    padding: 7px 26px
  chip:
    textColor: "{colors.dim-text}"
    rounded: "{rounded.none}"
    padding: 0 7px
  chip-bad:
    backgroundColor: "{colors.lumin}"
    textColor: "{colors.void}"
  input:
    backgroundColor: "{colors.void}"
    textColor: "{colors.lumin}"
    rounded: "{rounded.none}"
    padding: 7px 10px
---

# Design System: OmniRoute Direct

## Overview

**Creative North Star: "The Instrument Readout"**

Traffic through the router is treated as a measured signal. Every screen reads like a bench instrument: pure black, white numerals, hairline modules, and bar fields whose density is the measurement. The owner glances at it many times a day while coding, so density beats decoration and problems must be visible without searching.

Colour is absent by choice. The owner picked this world over a coloured-chip dashboard, so state is carried by inversion (a broken or active thing turns into a white block) and hatching (low quota), never by hue.

**Key Characteristics:**
- Pure #000 / #FFF with white at reduced opacity for secondary text and rules.
- Departure Mono (pixel monospace, bundled, SIL OFL) for headings, names and large readings; the system monospace for everything else, always tabular.
- 1px hairline modules, zero radius, no shadows.
- Vertical-hairline bar fields encode amounts (share of requests, quota left, requests per hour).
- Inversion = broken or active; diagonal hatching = low.

## Colors

A two-value palette: void and lumin, with lumin at fixed opacities for hierarchy.

### Neutral
- **Void** (#000000): every background, inside and outside modules.
- **Lumin** (#FFFFFF): primary text, numerals, filled bars, inverted states.
- **Dim** (white 64%): secondary text, labels, column headers, units (7:1 on void).
- **Faint** (white 40%): placeholders and idle marks only, never body text.
- **Rule** (white 24%): module borders and table rules.
- **Rule strong** (white 55%): control borders and focused emphasis.
- **Wash** (white 6%): row hover and the lightest separators.

### Named Rules
**The No-Hue Rule.** No colour anywhere. A state that needs attention inverts (white block, black text) or hatches; it never turns red, amber or green.

**The Inversion Means Attention Rule.** A white block is reserved for three things: the active control (selected tab, pressed segment, open row), a broken thing (turned-off account, failed request, error), and the primary action. Nothing decorative is ever inverted.

## Typography

**Display Font:** Departure Mono (bundled woff2, fallback ui-monospace)
**Body Font:** ui-monospace / SF Mono / Menlo
**Label Font:** same as body, uppercase, tracked

**Character:** a pixel monospace for anything you read at a glance, a quiet system monospace for everything you read closely; both tabular, so numbers line up in every column.

### Hierarchy
- **Display** (Departure Mono, 30px, line-height 1, uppercase): page titles.
- **Reading** (Departure Mono, 34px Usage / 28px Overview): headline measurements.
- **Title** (Departure Mono, 15–16px, uppercase): provider and account names in lists.
- **Body** (system mono, 13px, line-height 1.5, tabular): rows, values, copy.
- **Label** (system mono, 10–11px, 0.14em tracking, uppercase, dim): column headers, reading labels, button text.

### Named Rules
**The Tabular Rule.** Every number is tabular and right-aligned in its column; unknown is an em dash, never 0.

## Layout

Max content width 1280px with 20px gutters (16px on phones). Screens are stacks of full-width hairline modules; Overview is a 3:1 grid with a sticky accounts column on the right. Lists are collapsible ledgers: provider rows open to models, models open to accounts, and large lists show their top 15 first. Below 1080px the side column stacks and secondary columns drop; below 720px speed figures move to a second line under each name. No page scrolls sideways at 390px.

## Elevation & Depth

Flat. No shadows anywhere. Depth is conveyed only by inversion (an open row becomes a white band) and by the scrim behind the side panel, itself a faint hairline field. The only `box-shadow` in the system is the ring around the broken-status mark.

## Shapes

Zero radius everywhere: modules, buttons, inputs, chips, status marks. Status marks are 7px squares: filled = ready, outlined = idle, hatched = low, filled with an outer ring = broken. Bars are vertical hairlines (1px every 3px filled, 1px every 4px faint for the track).

## Components

### Buttons
- **Shape:** square (0px).
- **Default:** void ground, 1px rule-strong border, 11px uppercase label tracked 0.12em, 7px 12px padding.
- **Hover / Focus:** inverts to lumin ground with void text; focus adds a 1px white outline offset 2px.
- **Primary:** lumin ground, void text, barcode end caps (hairline fields 10px wide at both ends).
- **Ghost:** rule border, dim text; inverts on hover.

### Chips
- **Style:** 20px tall, 1px rule border, 11px text, dim.
- **State:** ok = white text, stronger border; low = white border over diagonal hatching; bad = inverted (white block, black text).

### Modules (containers)
- **Corner Style:** 0px. **Background:** void. **Border:** 1px rule. **Header:** label row separated by a rule. **Padding:** 12px 14px.

### Inputs
- **Style:** void ground, 1px rule-strong border, 0px radius, uppercase tracked placeholder.
- **Focus:** border turns lumin with a 1px inset lumin ring. Selects use a drawn chevron; search carries a small bar-field glyph.

### Navigation
- Top bar 48px with a barcode wordmark; items are 11px uppercase tracked links; the active item is an inverted block the full height of the bar. On phones the item row scrolls inside the bar.

### Usage Ledger (signature component)
A ranked table: rank, name, share as a hairline bar field, requests, tokens, TPS, time to first token, request time. Column headers sort (second click reverses; unmeasured values always last). An open provider row inverts; its models and accounts step in beneath it.

## Do's and Don'ts

### Do:
- **Do** encode amounts as hairline bar fields (`repeating-linear-gradient` at 1px/3px filled, 1px/4px track).
- **Do** mark broken things by inversion and low things by hatching.
- **Do** keep every number tabular and every unknown an em dash.
- **Do** fold long lists by default and show a meaningful summary in the collapsed row.

### Don't:
- **Don't** introduce any hue, gradient fill, shadow or rounded corner.
- **Don't** use the inverted block for decoration; it means active, broken, or primary action.
- **Don't** put small labels above headings; the heading carries itself.
- **Don't** show 0 for something that was not measured.
