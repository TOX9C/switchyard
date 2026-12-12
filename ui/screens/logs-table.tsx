import type { JSX } from "preact";
import type { CallListItem } from "../api/types.ts";
import { LiveDot, ProviderLogo, Skeleton, SortHeader } from "../components.tsx";
import { formatCacheRate, formatClock, formatDateTime, formatDuration, formatTokens, formatTps, UNKNOWN } from "../format.ts";
import type { SortDir, SortKey } from "./logs-model.ts";

export type RowsProps = {
	rows: readonly CallListItem[];
	selected: string | null;
	entering: ReadonlySet<string>;
	onOpen: (id: string) => void;
};

const COLUMNS: readonly [key: SortKey, label: string, numeric?: boolean][] = [
	["state", "Status"],
	["time", "Time"],
	["provider", "Provider"],
	["model", "Model"],
	["account", "Account"],
	["ttft", "TTFT", true],
	["tps", "TPS", true],
	["duration", "Duration", true],
	["tokens", "Tokens in → out", true],
	["cache", "Cache %", true],
	["client", "Client"],
];

function account(row: CallListItem): string {
	return row.accountLabel ?? row.accountId ?? UNKNOWN;
}

function tokensTitle(row: CallListItem): string | undefined {
	const t = row.tokens;
	if (t === null) return undefined;
	const unclassified = t.unclassified > 0 ? ` · unclassified ${formatTokens(t.unclassified)}` : "";
	return `in ${formatTokens(t.input.total)} · out ${formatTokens(t.output.total)} · cache read/write ${formatTokens(t.input.cacheRead)}/${formatTokens(t.input.cacheWrite)}${unclassified}`;
}

function tokensText(row: CallListItem): string {
	return row.tokens === null ? UNKNOWN : `${formatTokens(row.tokens.input.total)} → ${formatTokens(row.tokens.output.total)}`;
}

function StickyTag(props: { sticky: CallListItem["sticky"] }): JSX.Element | null {
	if (props.sticky === null) return null;
	return <span class={`sticky-tag${props.sticky === "rebound" ? " rebound" : ""}`}>{props.sticky}</span>;
}

function rowClass(row: CallListItem, p: RowsProps, base: string): string {
	return `${base}${row.id === p.selected ? " selected" : ""}${p.entering.has(row.id) ? " entering" : ""}`;
}

function onActivate(id: string, open: (id: string) => void) {
	return (e: KeyboardEvent) => {
		if (e.key !== "Enter" && e.key !== " ") return;
		e.preventDefault();
		open(id);
	};
}

export function LogsTable(props: RowsProps & { sort: { key: SortKey; dir: SortDir }; onSort: (key: SortKey) => void; loading: boolean }): JSX.Element {
	return (
		<div class="tbl-wrap logs-tbl-wrap">
			<table class="tbl logs-tbl" aria-busy={props.loading}>
				<thead>
					<tr>
						{COLUMNS.map(([key, label, numeric]) => (
							<SortHeader
								key={key}
								label={label}
								column={key}
								active={props.sort.key}
								dir={props.sort.dir}
								onSort={props.onSort}
								align={numeric ? "right" : "left"}
							/>
						))}
					</tr>
				</thead>
				<tbody>
					{props.loading && props.rows.length === 0
						? Array.from({ length: 8 }, (_, i) => (
							<tr key={`sk${i}`} class="skel-row">
								<td colspan={COLUMNS.length}><Skeleton height={12} /></td>
							</tr>
						))
						: props.rows.map((row) => (
							<tr
								key={row.id}
								data-call={row.id}
								class={rowClass(row, props, "clickable")}
								tabindex={0}
								aria-selected={row.id === props.selected}
								onClick={() => props.onOpen(row.id)}
								onKeyDown={onActivate(row.id, props.onOpen)}
							>
								<td class="logs-status"><LiveDot state={row.state} /></td>
								<td class="num" title={formatDateTime(row.startedAt)}>{formatClock(row.startedAt)}</td>
								<td><span class="state-cell"><ProviderLogo id={row.provider} size={14} />{row.provider}</span></td>
								<td class="mono truncate" title={row.model}>{row.model}</td>
								<td class="truncate" title={account(row)}>
									<span class="state-cell">{account(row)}<StickyTag sticky={row.sticky} /></span>
								</td>
								<td class="num">{row.ttftMs === null ? UNKNOWN : formatDuration(row.ttftMs)}</td>
								<td class="num">{formatTps(row.tps)}</td>
								<td class="num">{formatDuration(row.durationMs)}</td>
								<td class="num" title={tokensTitle(row)}>{tokensText(row)}</td>
								<td class="num" title={tokensTitle(row)}>{formatCacheRate(row.tokens?.input)}</td>
								<td class="truncate logs-client" title={row.client}>{row.client}</td>
							</tr>
						))}
				</tbody>
			</table>
		</div>
	);
}

// Phone widths: each call is a two-line row instead of a cramped table.
export function LogsCompactList(props: RowsProps & { loading: boolean }): JSX.Element {
	if (props.loading && props.rows.length === 0) {
		return <div class="card logs-compact"><div class="logs-compact-skel"><Skeleton rows={6} height={30} /></div></div>;
	}
	return (
		<div class="card logs-compact" aria-busy={props.loading}>
			{props.rows.map((row) => (
				<button
					key={row.id}
					type="button"
					data-call={row.id}
					class={rowClass(row, props, "lrow")}
					aria-current={row.id === props.selected ? "true" : undefined}
					onClick={() => props.onOpen(row.id)}
				>
					<span class="lrow-glyph"><LiveDot state={row.state} /></span>
					<span class="lrow-main">
						<span class="lrow-line">
							<ProviderLogo id={row.provider} size={14} />
							<span class="mono lrow-model">{row.model}</span>
							<span class="lrow-time" title={formatDateTime(row.startedAt)}>{formatDuration(row.durationMs)} · {formatClock(row.startedAt)}</span>
						</span>
						<span class="lrow-line lrow-sub">
							<span class="lrow-who">{account(row)} · {row.client}</span>
							<span class="lrow-nums">{tokensText(row)} · Cache {formatCacheRate(row.tokens?.input)}</span>
						</span>
					</span>
				</button>
			))}
		</div>
	);
}
