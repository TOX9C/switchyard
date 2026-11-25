---
version: 1
slug: "ui-screens-usage-tsx"
primary_target: "ui/screens/Usage.tsx"
related_targets: ["ui/screens/Overview.tsx","ui/screens/Quotas.tsx","ui/screens/Providers.tsx","ui/screens/Settings.tsx","ui/styles.css"]
---

# Surface brief: OmniRoute Direct dashboard (all screens; first surface: Usage)

Scope: the whole operator UI (Overview, Providers, Quotas, Usage, Logs, Settings). Visitor mode: Operate.
Audience and job: the single owner, a developer, on a laptop browser while coding (sometimes phone). Notices fastest: broken things, low quota, how much is used, speed.
Usage task: see requests, tokens, TPS, time to first token and request time for today / this month / all time, ranked by amount, folded by provider then model then account, with search, filters and a clear control.
Constraints: Preact, no external fonts or assets, no idle polling, JS+CSS < 250 KB. Accounts may be masked (display preference).
User-confirmed choices: chose Data Field (pure black and white) over coloured chips; problem states therefore use inversion and hatching, not hue.

## Direction contract

THESIS: Traffic is a measured signal, so the dashboard is an instrument readout: ranked numeric columns, hairline modules and bar fields, refusing the category's stat-cards-plus-coloured-chips dashboard.

OWN-WORLD: Pure #000 void and #FFF lumin only, no grey fills except 1px hairline rules at reduced opacity; one monospace face (system ui-monospace) in uppercase tracked labels and tabular numerals; data drawn as vertical hairline bar fields whose density encodes amount; state by inversion (white module, black type) for active or broken, diagonal hatching for low; buttons are ruled boxes with bar-code end caps.

STORY: The owner opens Usage, reads the total signal for the chosen range in one line, sees providers ranked by amount with each one's speed beside it, unfolds a provider to its ranked models and a model to its accounts, and narrows with search, range and filter, clearing back to the full field in one press.

FIRST VIEWPORT: Top: the readout strip (REQUESTS, TOKENS, TPS, TTFT, REQUEST TIME for the range) as large tabular numerals between hairlines, a bar field of hourly traffic behind it. Below: control rail (range TODAY / MONTH / ALL as an inverted segmented bar, search field, sort, provider filter, CLEAR). Then the ranked ledger: one row per provider, rank number, name, bar-field share of the total, requests, tokens, TPS, TTFT, time; unfolded rows step down to models and accounts.

FORM: Data Field (ikeda-datamatics challenger, chosen by the user over the assigned Engineer's Logbook, my list position 7 assigned); seed key f6a09389.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
