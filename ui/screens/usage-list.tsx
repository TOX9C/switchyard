import { useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { UsageDir, UsageGroupNode, UsageReport, UsageSort } from "../api/types.ts";
import { Card, CardHeader, Icon, ProviderLogo, SegmentedControl } from "../components.tsx";
import { formatCount, formatTokens } from "../format.ts";
import {
	compareUsageNodes,
	costLabel,
	inputTitle,
	modelPart,
	outputTitle,
	providerOf,
	regroupByAccount,
	totalTokens,
} from "./usage-tree.ts";

export const GROUPS = [
	{ value: "provider", label: "Provider" },
	{ value: "account", label: "Account" },
] as const;
export type GroupBy = (typeof GROUPS)[number]["value"];

type Ctx = {
	groupBy: GroupBy;
	grandTotal: number;
	isOpen: (path: readonly string[], depth: number) => boolean;
	onToggle: (path: readonly string[], depth: number) => void;
};

function shareText(share: number): string {
	if (share < 0.05) return "";
	return `${share < 10 ? share.toFixed(1) : Math.round(share)}%`;
}

function NodeLabel(props: { node: UsageGroupNode; depth: number; groupBy: GroupBy }): JSX.Element {
	const { node, depth, groupBy } = props;
	const display = depth === 1 ? modelPart(node.key) : node.key;
	const dimmed = display === "(all models)" || display === "(unknown)";
	const isProvider = depth === 0 && groupBy === "provider";
	return (
		<>
			{isProvider && <ProviderLogo id={node.key} size={22} />}
			{depth === 1 && node.key.includes("/") && <ProviderLogo id={providerOf(node.key)} size={14} />}
			<span class={isProvider ? "u-pname" : dimmed ? "mono u-trunc dim" : "mono u-trunc"} title={node.key}>
				{display}
			</span>
		</>
	);
}

function NodeRow(props: { node: UsageGroupNode; depth: number; path: readonly string[]; ctx: Ctx }): JSX.Element {
	const { node, depth, path, ctx } = props;
	const pathKey = [...path, node.key];
	const expandable = node.children.length > 0;
	const open = expandable && ctx.isOpen(pathKey, depth);
	const share = ctx.grandTotal > 0 ? (totalTokens(node) / ctx.grandTotal) * 100 : 0;
	const cost = costLabel(node);
	const toggle = () => ctx.onToggle(pathKey, depth);

	return (
		<div class={`u-node u-d${Math.min(depth, 2)}`}>
			<div class={`u-row${expandable ? " expandable" : ""}`} role="row" onClick={expandable ? toggle : undefined}>
				<span class="u-name" role="cell" style={{ paddingLeft: `${depth * 22}px` }}>
					{expandable ? (
						<button
							type="button"
							class={open ? "u-chev on" : "u-chev"}
							aria-expanded={open}
							aria-label={`${open ? "Collapse" : "Expand"} ${node.key}`}
							onClick={(e) => {
								e.stopPropagation();
								toggle();
							}}
						>
							<Icon name="chevronRight" size={12} weight={2.4} />
						</button>
					) : (
						<span class="u-chev-sp" />
					)}
					<NodeLabel node={node} depth={depth} groupBy={ctx.groupBy} />
				</span>
				<span class="num" role="cell" title={node.failures > 0 ? `${formatCount(node.failures)} failed` : undefined}>
					{formatCount(node.requests)}
					{node.failures > 0 && <span class="u-fail">{formatCount(node.failures)} failed</span>}
				</span>
				<span class="num" role="cell" title={inputTitle(node)}>{formatTokens(node.input.total)}</span>
				<span class="num" role="cell" title={outputTitle(node)}>{formatTokens(node.output.total)}</span>
				<span class="num u-strong" role="cell">{formatTokens(totalTokens(node))}</span>
				<span class="num" role="cell" title={cost.unpriced > 0 ? `${formatTokens(cost.unpriced)} tokens unpriced` : undefined}>
					<span class="u-strong">{cost.text}</span>
					{cost.unpriced > 0 && <span class="u-fail dim">{node.cost.usd === null ? "unpriced" : `+${formatTokens(cost.unpriced)} unpriced`}</span>}
				</span>
				<span class="u-share" role="cell">
					<span class="u-share-bar" aria-hidden="true"><i style={{ width: `${Math.min(100, share)}%` }} /></span>
					<span class="num">{shareText(share)}</span>
				</span>
			</div>
			{expandable && (
				<div class={open ? "u-kids open" : "u-kids"} inert={!open}>
					<div class="u-kids-in">
						{node.children.map((c) => (
							<NodeRow key={c.key} node={c} depth={depth + 1} path={pathKey} ctx={ctx} />
						))}
					</div>
				</div>
			)}
		</div>
	);
}

function SortCell(props: { label: string; column?: UsageSort; sort: UsageSort; dir: UsageDir; onSort: (c: UsageSort) => void; num?: boolean }): JSX.Element {
	const { column } = props;
	const on = column !== undefined && column === props.sort;
	const cls = props.num ? "num" : "";
	if (column === undefined) return <span class={cls} role="columnheader">{props.label}</span>;
	return (
		<span class={cls} role="columnheader" aria-sort={on ? (props.dir === "asc" ? "ascending" : "descending") : "none"}>
			<button type="button" class={on ? "u-sort on" : "u-sort"} onClick={() => props.onSort(column)}>
				{props.label}
				{on && <Icon name={props.dir === "asc" ? "sortAsc" : "sortDesc"} size={11} />}
			</button>
		</span>
	);
}

// Inset grouped list: provider -> model -> account (or account -> model),
// each level a disclosure row whose children expand on a spring.
export function UsageList(props: {
	report: UsageReport;
	groupBy: GroupBy;
	onGroupBy: (g: GroupBy) => void;
	sort: UsageSort;
	dir: UsageDir;
	onSort: (col: UsageSort) => void;
	stale: boolean;
}): JSX.Element {
	const { report, groupBy, sort, dir, onSort } = props;
	const roots = useMemo(() => {
		if (groupBy === "provider") return report.groups;
		return regroupByAccount(report.groups).sort((a, b) => compareUsageNodes(a, b, sort, dir));
	}, [report, groupBy, sort, dir]);

	const [openMap, setOpenMap] = useState<ReadonlyMap<string, boolean>>(new Map());
	// Provider mode opens provider rows to show models; account mode starts closed.
	const defaultDepth = groupBy === "provider" ? 1 : 0;
	const ctx: Ctx = {
		groupBy,
		grandTotal: totalTokens(report.totals),
		isOpen: (path, depth) => openMap.get(JSON.stringify(path)) ?? depth < defaultDepth,
		onToggle: (path, depth) => {
			const k = JSON.stringify(path);
			setOpenMap((m) => new Map(m).set(k, !(m.get(k) ?? depth < defaultDepth)));
		},
	};

	return (
		<Card class={`u-list-card${props.stale ? " stale" : ""}`}>
			<CardHeader
				title="Breakdown"
				sub={groupBy === "provider" ? "Provider, model, account" : "Account, model"}
				right={<SegmentedControl label="Group by" options={GROUPS} value={groupBy} onChange={props.onGroupBy} />}
			/>
			<div class="u-scroll">
				<div class="u-list" role="table" aria-label="Usage breakdown">
					<div class="u-row u-head" role="row">
						<SortCell label="Name" column="name" sort={sort} dir={dir} onSort={onSort} />
						<SortCell label="Requests" column="requests" sort={sort} dir={dir} onSort={onSort} num />
						<SortCell label="Input" sort={sort} dir={dir} onSort={onSort} num />
						<SortCell label="Output" sort={sort} dir={dir} onSort={onSort} num />
						<SortCell label="Tokens" column="tokens" sort={sort} dir={dir} onSort={onSort} num />
						<SortCell label="Est. cost" column="cost" sort={sort} dir={dir} onSort={onSort} num />
						<SortCell label="Share" sort={sort} dir={dir} onSort={onSort} num />
					</div>
					{roots.map((n) => (
						<NodeRow key={n.key} node={n} depth={0} path={[]} ctx={ctx} />
					))}
				</div>
			</div>
		</Card>
	);
}
